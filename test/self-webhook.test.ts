// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The Self webhook on the in-memory store: only signed deliveries count, each
// recorded outcome maps to the right state, a replay changes nothing, nothing
// personal is kept, one person cannot be verified as two recipients of one
// principal, and a result reaches only the tenant its row belongs to. The
// same flow on Postgres is in self-webhook.db.test.ts.

import { randomBytes, randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { SELF_VERIFICATION_VALIDITY_MS } from '../src/identity/self/config.js';
import { IdentityConflictError } from '../src/identity/self/errors.js';
import {
  hmacSelfWebhookVerifier,
  SELF_SIGNATURE_HEADER,
  selfSignature,
} from '../src/identity/self/signature.js';
import { createSelfWebhook } from '../src/identity/self/webhook.js';
import {
  FakeSelfProvider,
  MemorySelfStore,
  RecordingAlerts,
  selfWorld,
  tenant,
  TEST_NOW_SECONDS,
  TEST_SELF_CONFIG,
  type SelfWorld,
} from './self-helpers.js';

const later = (seconds: number): number => TEST_NOW_SECONDS + seconds;

function row(w: SelfWorld, recipientId = w.recipientId) {
  const found = w.store.byRecipient(recipientId);
  if (found === undefined) throw new Error('no Self row');
  return found;
}

describe('signatures', () => {
  it('a bad signature is refused, and changes nothing', async () => {
    const w = selfWorld();
    const { id } = w.pending();
    const body = w.provider.body({ externalUuid: id, status: 'valid' });
    const forged = w.provider.sign(body, TEST_NOW_SECONDS, { secret: randomBytes(32) });
    expect(await w.webhook(forged)).toEqual({ ok: false, code: 'WEBHOOK_SIGNATURE_INVALID' });

    // Signed correctly, then one byte of the body changed.
    const good = w.provider.sign(body);
    const tampered = Uint8Array.from(good.rawBody);
    tampered[tampered.length - 2] = 0x20;
    expect(await w.webhook({ ...good, rawBody: tampered })).toMatchObject({ ok: false });

    // No header, a header in the wrong form, and a stale signed time.
    expect(await w.webhook({ rawBody: good.rawBody, headers: {} })).toMatchObject({ ok: false });
    expect(
      await w.webhook({ rawBody: good.rawBody, headers: { [SELF_SIGNATURE_HEADER]: 'v1=zz' } }),
    ).toMatchObject({ ok: false });
    expect(await w.webhook(w.provider.sign(body, later(-301)))).toMatchObject({ ok: false });
    expect(row(w).status).toBe('pending');
    expect(w.store.events).toEqual([]);
    expect(w.lines.every((line) => line.startsWith('event=self_webhook_refused'))).toBe(true);
  });

  it('the same JSON with different bytes is refused: the signature covers the body as sent', async () => {
    const w = selfWorld();
    const { id } = w.pending();
    const body = w.provider.body({ externalUuid: id, status: 'valid' });
    const signed = w.provider.sign(body);
    const reformatted = new TextEncoder().encode(JSON.stringify(body, null, 2));
    expect(await w.webhook({ ...signed, rawBody: reformatted })).toEqual({
      ok: false,
      code: 'WEBHOOK_SIGNATURE_INVALID',
    });
    expect(row(w).status).toBe('pending');
  });

  it('accepts a delivery within the tolerance either way, and either of two rotated secrets', async () => {
    const w = selfWorld();
    const { id } = w.pending();
    expect(
      await w.webhook(
        w.provider.sign(w.provider.body({ externalUuid: id, status: 'expired' }), later(300)),
      ),
    ).toEqual({ ok: true, result: 'applied' });

    const old = randomBytes(32);
    const verifier = hmacSelfWebhookVerifier([w.provider.secret, old], 300);
    const raw = new TextEncoder().encode('{}');
    const both = w.provider.sign({}, TEST_NOW_SECONDS, { secret: old });
    expect(verifier.verify(raw, both.headers, TEST_NOW_SECONDS)).toEqual({ ok: true });
  });

  it('refuses short secrets when it is built', () => {
    expect(() => hmacSelfWebhookVerifier([], 300)).toThrow(RangeError);
    expect(() => hmacSelfWebhookVerifier([randomBytes(16)], 300)).toThrow(RangeError);
  });

  it('a body that is not JSON, not the schema, or valid with no nullifier is refused, even when signed', async () => {
    const w = selfWorld();
    const { id } = w.pending();
    expect(await w.webhook(w.provider.sign(null, TEST_NOW_SECONDS, { raw: '{not json' }))).toEqual({
      ok: false,
      code: 'WEBHOOK_PAYLOAD_INVALID',
    });
    // Bytes that are not UTF-8 at all, signed as they are.
    const notText = Uint8Array.from([0xff, 0xfe]);
    const signature = selfSignature(w.provider.secret, TEST_NOW_SECONDS, notText);
    expect(
      await w.webhook({
        rawBody: notText,
        headers: { [SELF_SIGNATURE_HEADER]: `t=${String(TEST_NOW_SECONDS)},v1=${signature}` },
      }),
    ).toEqual({ ok: false, code: 'WEBHOOK_PAYLOAD_INVALID' });
    const noNullifier = w.provider.body({ externalUuid: id, status: 'valid', nullifier: null });
    expect(await w.webhook(w.provider.sign(noNullifier))).toEqual({
      ok: false,
      code: 'WEBHOOK_PAYLOAD_INVALID',
    });
    expect(await w.webhook(w.provider.sign({ type: 'other' }))).toEqual({
      ok: false,
      code: 'WEBHOOK_PAYLOAD_INVALID',
    });
    expect(row(w).status).toBe('pending');
  });
});

describe('recorded outcomes', () => {
  it('valid: verified at document_zk for 365 days, the session cleared', async () => {
    const w = selfWorld();
    const { id } = w.pending();
    const completedAt = later(-10);
    expect(
      await w.webhook(w.provider.deliver({ externalUuid: id, status: 'valid', completedAt })),
    ).toEqual({ ok: true, result: 'applied' });
    expect(row(w)).toMatchObject({
      status: 'verified',
      assurance: 'document_zk',
      expiresAt: new Date(completedAt * 1000 + SELF_VERIFICATION_VALIDITY_MS),
      providerStatus: 'valid',
      flowRef: 'flow_prekyc@1',
      pendingSession: null,
      failureReason: null,
      lastCheckedAt: new Date(completedAt * 1000),
    });
  });

  it('invalid: rejected', async () => {
    const w = selfWorld();
    const { id } = w.pending();
    await w.webhook(w.provider.deliver({ externalUuid: id, status: 'invalid' }));
    expect(row(w)).toMatchObject({
      status: 'rejected',
      failureReason: 'invalid',
      assurance: 'none',
      nullifierHmac: null,
    });
  });

  it('error: stays pending so the recipient can try again', async () => {
    const w = selfWorld();
    const { id } = w.pending();
    await w.webhook(w.provider.deliver({ externalUuid: id, status: 'error' }));
    expect(row(w)).toMatchObject({ status: 'pending', failureReason: 'provider_error' });
    expect(w.alerts.credits).toEqual([]);
  });

  it('error with exhausted credits alerts operations and is not the recipient fault', async () => {
    const w = selfWorld();
    const { id } = w.pending();
    await w.webhook(
      w.provider.deliver({
        externalUuid: id,
        status: 'error',
        errorCode: 'SELF_CREDITS_EXHAUSTED',
      }),
    );
    expect(row(w)).toMatchObject({ status: 'pending', failureReason: 'provider_unavailable' });
    expect(w.alerts.credits).toEqual([{ environment: 'test', correlationId: 'trace-webhook' }]);
  });

  it('expired: the session lapsed, the row stays pending', async () => {
    const w = selfWorld();
    const { id } = w.pending();
    await w.webhook(w.provider.deliver({ externalUuid: id, status: 'expired' }));
    expect(row(w)).toMatchObject({ status: 'pending', failureReason: 'session_expired' });
  });

  it('a replay of the same verification is applied once, even with a fresh signature', async () => {
    const w = selfWorld();
    const { id } = w.pending();
    const body = w.provider.body({ externalUuid: id, status: 'valid' });
    expect(await w.webhook(w.provider.sign(body))).toEqual({ ok: true, result: 'applied' });
    const first = row(w);
    expect(await w.webhook(w.provider.sign(body, later(5)))).toEqual({
      ok: true,
      result: 'duplicate',
    });
    expect(row(w)).toEqual(first);
    expect(w.store.events).toHaveLength(1);
    expect(w.store.events[0]).toMatchObject({
      provider: 'self',
      providerAccount: 'test:flow_prekyc',
      eventKey: `${String(body['verification_id'])}-completed`,
    });
  });

  it('out of order: an older result, or a lapsed session after a result, changes nothing', async () => {
    const w = selfWorld();
    const { id } = w.pending();
    await w.webhook(w.provider.deliver({ externalUuid: id, status: 'valid' }));
    const verified = row(w);
    const older = w.provider.deliver({
      externalUuid: id,
      status: 'invalid',
      completedAt: later(-60),
    });
    expect(await w.webhook(older)).toEqual({ ok: true, result: 'stale' });
    const lapsed = w.provider.deliver({
      externalUuid: id,
      status: 'expired',
      completedAt: later(60),
    });
    expect(await w.webhook(lapsed)).toEqual({ ok: true, result: 'stale' });
    const errored = w.provider.deliver({
      externalUuid: id,
      status: 'error',
      completedAt: later(61),
    });
    expect(await w.webhook(errored)).toEqual({ ok: true, result: 'stale' });
    expect(row(w)).toEqual(verified);
    // Each was still recorded, so a retry of any of them is a duplicate.
    expect(w.store.events).toHaveLength(4);
  });

  it('a newer final result replaces an older one', async () => {
    const w = selfWorld();
    const { id } = w.pending();
    await w.webhook(w.provider.deliver({ externalUuid: id, status: 'invalid' }));
    await w.webhook(
      w.provider.deliver({ externalUuid: id, status: 'valid', completedAt: later(30) }, later(30)),
    );
    expect(row(w).status).toBe('verified');
  });

  it('an unknown row takes nothing from the event and records nothing', async () => {
    const w = selfWorld();
    expect(
      await w.webhook(w.provider.deliver({ externalUuid: randomUUID(), status: 'valid' })),
    ).toEqual({ ok: true, result: 'ignored' });
    expect(w.store.events).toEqual([]);
  });
});

describe('nothing personal is stored', () => {
  it('stored row has only the allowed fields', async () => {
    const w = selfWorld();
    const { id } = w.pending();
    const nullifier = 'nullifier-of-a-real-person';
    await w.webhook(w.provider.deliver({ externalUuid: id, status: 'valid', nullifier }));
    const stored = row(w);
    expect(Object.keys(stored).sort()).toEqual(
      [
        'id',
        'projectId',
        'recipientId',
        'provider',
        'status',
        'assurance',
        'expiresAt',
        'providerRef',
        'providerStatus',
        'flowRef',
        'nullifierHmac',
        'pendingSession',
        'failureReason',
        'rawSha256',
        'lastCheckedAt',
        'createdAt',
        'updatedAt',
      ].sort(),
    );
    const text = JSON.stringify([stored, w.store.events, w.lines]);
    for (const marker of [nullifier, 'PROOF-MARKER', 'CONTEXT-MARKER', 'publicSignals']) {
      expect(text).not.toContain(marker);
    }
    expect(stored.nullifierHmac).toMatch(/^[0-9a-f]{64}$/);
    expect(stored.rawSha256).toMatch(/^[0-9a-f]{64}$/);
    // Nor the verification id, which Self could map back to the person.
    expect(w.lines.join('\n')).not.toContain(String(stored.providerRef));
  });

  it('refuses a nullifier key shorter than 32 bytes', () => {
    expect(() =>
      createSelfWebhook({
        store: new MemorySelfStore(),
        verifier: hmacSelfWebhookVerifier([randomBytes(32)], 300),
        alerts: new RecordingAlerts(),
        config: TEST_SELF_CONFIG,
        nullifierKey: randomBytes(16),
      }),
    ).toThrow(RangeError);
  });
});

describe('duplicate people', () => {
  it('same nullifier for two recipients gives duplicate_person', async () => {
    const w = selfWorld();
    const second = w.store.addRecipient(w.tenant);
    const one = w.pending();
    const two = w.pending(second);
    const nullifier = 'same-person';
    await w.webhook(w.provider.deliver({ externalUuid: one.id, status: 'valid', nullifier }));
    await w.webhook(w.provider.deliver({ externalUuid: two.id, status: 'valid', nullifier }));
    expect(row(w).status).toBe('verified');
    expect(row(w, second)).toMatchObject({
      status: 'rejected',
      failureReason: 'duplicate_person',
      assurance: 'none',
    });
    expect(w.alerts.duplicates).toEqual([
      { tenant: w.tenant, recipientId: second, existingRecipientId: w.recipientId },
    ]);
  });

  it('catches the same person across two projects of one principal', async () => {
    const store = new MemorySelfStore();
    const provider = new FakeSelfProvider();
    const a = selfWorld({ store, provider });
    const b = selfWorld({
      store,
      provider,
      nullifierKey: a.nullifierKey,
      tenant: tenant(a.tenant.principalId),
    });
    const nullifier = 'same-person';
    await a.webhook(
      a.provider.deliver({ externalUuid: a.pending().id, status: 'valid', nullifier }),
    );
    await b.webhook(
      b.provider.deliver({ externalUuid: b.pending().id, status: 'valid', nullifier }),
    );
    expect(row(b)).toMatchObject({ status: 'rejected', failureReason: 'duplicate_person' });
  });

  it('the same person under another principal is not a duplicate', async () => {
    const store = new MemorySelfStore();
    const provider = new FakeSelfProvider();
    const a = selfWorld({ store, provider });
    const b = selfWorld({ store, provider, nullifierKey: a.nullifierKey });
    const nullifier = 'same-person';
    await a.webhook(
      a.provider.deliver({ externalUuid: a.pending().id, status: 'valid', nullifier }),
    );
    await b.webhook(
      b.provider.deliver({ externalUuid: b.pending().id, status: 'valid', nullifier }),
    );
    expect(row(b).status).toBe('verified');
    expect(b.alerts.duplicates).toEqual([]);
  });

  it('a duplicate the store catches after the check passed is recorded the same way', async () => {
    const w = selfWorld();
    const second = w.store.addRecipient(w.tenant);
    const one = w.pending();
    const two = w.pending(second);
    const nullifier = 'racing-person';
    await w.webhook(w.provider.deliver({ externalUuid: one.id, status: 'valid', nullifier }));
    // The first check sees nobody, as if the other result had not committed yet.
    let hidden = true;
    const verifiedByNullifier = w.store.verifiedByNullifier.bind(w.store);
    w.store.verifiedByNullifier = async (t, hmac) => {
      if (hidden) {
        hidden = false;
        return undefined;
      }
      return verifiedByNullifier(t, hmac);
    };
    expect(
      await w.webhook(w.provider.deliver({ externalUuid: two.id, status: 'valid', nullifier })),
    ).toEqual({ ok: true, result: 'applied' });
    expect(row(w, second)).toMatchObject({ status: 'rejected', failureReason: 'duplicate_person' });
    expect(w.alerts.duplicates).toHaveLength(1);
    expect(w.lines.some((line) => line.includes('raced=true'))).toBe(true);
  });

  it('a conflict on a result that names no person is not swallowed', async () => {
    const w = selfWorld();
    const { id } = w.pending();
    w.store.applyResult = () => Promise.reject(new IdentityConflictError());
    await expect(
      w.webhook(w.provider.deliver({ externalUuid: id, status: 'invalid' })),
    ).rejects.toThrow(IdentityConflictError);
  });
});

describe('environment and flow', () => {
  it('a live event in test is refused', async () => {
    const w = selfWorld();
    const { id } = w.pending();
    const live = w.provider.deliver({ externalUuid: id, status: 'valid', environment: 'live' });
    expect(await w.webhook(live)).toEqual({ ok: false, code: 'WEBHOOK_REJECTED' });
    expect(row(w).status).toBe('pending');
  });

  it('a different flow id is refused', async () => {
    const w = selfWorld();
    const { id } = w.pending();
    const other = w.provider.deliver({ externalUuid: id, status: 'valid', flowId: 'flow_other' });
    expect(await w.webhook(other)).toEqual({ ok: false, code: 'WEBHOOK_REJECTED' });
    expect(w.store.events).toEqual([]);
  });
});

describe('tenant isolation', () => {
  it('a result changes only the row it names, in the tenant that row belongs to', async () => {
    const store = new MemorySelfStore();
    const provider = new FakeSelfProvider();
    const a = selfWorld({ store, provider });
    const b = selfWorld({ store, provider });
    const rowA = a.pending();
    const rowB = b.pending();
    await a.webhook(a.provider.deliver({ externalUuid: rowA.id, status: 'valid' }));
    expect(row(a).status).toBe('verified');
    expect(row(b)).toEqual(rowB);
    expect(store.events.map((e) => e.tenant)).toEqual([a.tenant]);
  });

  it('applies under the tenant the row belongs to, whoever the delivery claims', async () => {
    const store = new MemorySelfStore();
    const seen: string[] = [];
    const apply = store.applyResult.bind(store);
    store.applyResult = (t, input) => {
      seen.push(t.principalId);
      return apply(t, input);
    };
    const w = selfWorld({ store });
    const { id } = w.pending();
    await w.webhook(w.provider.deliver({ externalUuid: id, status: 'valid' }));
    expect(seen).toEqual([w.tenant.principalId]);
  });
});
