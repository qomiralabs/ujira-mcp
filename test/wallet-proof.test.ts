// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The wallet proof against a store held in memory that keeps the database's
// rules (a challenge spends once, a proof is recorded once, a method is
// verified once) and a chain stand in that checks SEP-53 with the SDK, with
// keypairs made here playing the recipient's wallet.

import { randomUUID } from 'node:crypto';

import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it } from 'vitest';

import type { EmbedCaller } from '../src/auth/embed-auth.js';
import { parseWalletMessage } from '../src/auth/wallet-message.js';
import {
  ChainError,
  DEFAULT_CALL_TIMEOUT_MS,
  PREPARE_TIMEOUT_MS,
  withDeadline,
  type CallOptions,
  type SigningRequest,
} from '../src/chain/adapter.js';
import type {
  NewSigningRequest,
  RecipientStatus,
  StorableCheck,
  StoredSigningRequest,
  WalletChallenge,
} from '../src/db/index.js';
import { EmbedError } from '../src/identity/embed.js';
import {
  createWalletProofService,
  WALLET_PROOF_RESEND_MS,
  WalletProofError,
  type WalletProofChain,
  type WalletProofInput,
  type WalletProofStore,
} from '../src/identity/wallet-proof.js';
import { deadlineClock, type DeadlineClock } from './deadline-clock.js';

const ORIGIN = 'https://ujira.co';
const NETWORK = 'stellar:testnet';
const ASSET = 'USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const CONTRACT = 'CASCGK3UEOVI7O7OXM5U6WUQ7ASYFXEB6S3LDSZTXMBVV5K7A2RCLS7F';
const T0 = new Date('2026-11-29T10:00:00.000Z');

type Receivability =
  | { receivable: true }
  | { receivable: false; reason: 'NO_ACCOUNT' | 'NO_TRUSTLINE' | 'NEEDS_MEMO' };

interface Row {
  id: string;
  payoutMethodId: string;
  message: string;
  expiresAt: Date;
  consumedAt: Date | null;
  proofSha256: string | null;
  provenAt: Date | null;
  acceptedAt: Date | null;
  createdAt: Date;
}

function world(
  options: {
    status?: RecipientStatus;
    mandateNetwork?: string;
    prepare?: (o: CallOptions) => Promise<SigningRequest>;
    tokens?: number;
  } = {},
) {
  const wallet = Keypair.random();
  const clock = { now: T0 };
  const caller: EmbedCaller = {
    principalId: randomUUID(),
    projectId: randomUUID(),
    sessionId: randomUUID(),
    recipientId: randomUUID(),
    expiresAt: new Date(T0.getTime() + 1_800_000),
  };
  const recipient = {
    id: caller.recipientId,
    status: options.status ?? 'active',
    mandateId: randomUUID(),
    recipientRef: 'ab'.repeat(32),
  };
  const method = { id: randomUUID(), recipientId: recipient.id, destination: wallet.publicKey() };
  const rows = new Map<string, Row>();
  const checks: StorableCheck[] = [];
  const audits: string[] = [];
  const saved: NewSigningRequest[] = [];
  const logs: string[] = [];
  const state = { verifiedAt: null as Date | null, tokens: options.tokens ?? 10 };
  const chainState = {
    destination: { receivable: true } as Receivability,
    checkError: undefined as Error | undefined,
    prepared: 0,
  };

  const view = (row: Row): WalletChallenge => ({ ...row, projectId: caller.projectId });

  const store: WalletProofStore = {
    target: (tenant, recipientId, methodId) =>
      Promise.resolve(
        tenant.projectId === caller.projectId &&
          recipientId === recipient.id &&
          methodId === method.id
          ? { recipient, method }
          : undefined,
      ),
    takeChallengeToken: () => {
      state.tokens -= 1;
      return Promise.resolve(state.tokens >= 0);
    },
    createChallenge: (_tenant, input) => {
      const row: Row = {
        id: randomUUID(),
        payoutMethodId: input.payoutMethodId,
        message: input.message,
        expiresAt: new Date(clock.now.getTime() + input.lifetimeSeconds * 1000),
        consumedAt: null,
        proofSha256: null,
        provenAt: null,
        acceptedAt: null,
        createdAt: clock.now,
      };
      rows.set(row.id, row);
      return Promise.resolve(view(row));
    },
    consumeChallenge: (_tenant, challengeId, methodId) => {
      const row = rows.get(challengeId);
      if (row?.payoutMethodId !== methodId || row.consumedAt !== null) {
        return Promise.resolve(undefined);
      }
      row.consumedAt = clock.now;
      return Promise.resolve({ message: row.message, live: row.expiresAt > clock.now });
    },
    challenge: (_tenant, challengeId) => {
      const row = rows.get(challengeId);
      return Promise.resolve(row === undefined ? undefined : view(row));
    },
    recordProof: (_tenant, challengeId, proofSha256) => {
      const row = rows.get(challengeId);
      if (row?.consumedAt == null || row.proofSha256 !== null) return Promise.resolve(false);
      row.proofSha256 = proofSha256;
      row.provenAt = clock.now;
      return Promise.resolve(true);
    },
    recordDestination: (_tenant, _methodId, check) => {
      checks.push(check);
      return Promise.resolve();
    },
    accept: (_tenant, input) => {
      checks.push({ receivable: true });
      const first = state.verifiedAt === null;
      if (first) state.verifiedAt = clock.now;
      const row = rows.get(input.challengeId);
      if (row?.provenAt != null && row.acceptedAt === null) row.acceptedAt = clock.now;
      if (first) audits.push(`identity.verification_completed by ${input.actorId}`);
      return Promise.resolve(first);
    },
    mandate: (_tenant, mandateId) =>
      Promise.resolve({
        id: mandateId,
        network: options.mandateNetwork ?? NETWORK,
        contractAddress: CONTRACT,
      }),
    saveSigningRequest: (tenant, request) => {
      saved.push(request);
      const stored: StoredSigningRequest = {
        id: randomUUID(),
        projectId: tenant.projectId,
        mandateId: request.mandateId,
        action: request.action,
        network: request.network,
        signer: request.signer,
        envelope: request.envelope,
        summary: request.summary,
        expiresAt: request.expiresAt,
        mandateName: null,
        agentKeyId: null,
        submittedAt: null,
        submittedTxHash: null,
        createdAt: clock.now,
      };
      return Promise.resolve(stored);
    },
  };

  const chain: WalletProofChain = {
    network: NETWORK,
    parseAccount: (raw) => {
      if (!StrKey.isValidEd25519PublicKey(raw)) throw new Error('not an account');
      return raw;
    },
    verifyWalletProof: (address, message, signatureBase64) =>
      Keypair.fromPublicKey(address).verifyMessage(message, Buffer.from(signatureBase64, 'base64')),
    checkDestination: (account, asset) => {
      expect([account, asset]).toEqual([method.destination, ASSET]);
      if (chainState.checkError !== undefined) return Promise.reject(chainState.checkError);
      return Promise.resolve(chainState.destination);
    },
    prepareMandateAction: (contract, action, o) => {
      chainState.prepared += 1;
      expect(contract).toBe(CONTRACT);
      expect(action).toEqual({
        kind: 'allow_recipients',
        entries: [{ recipientRef: recipient.recipientRef, destination: method.destination }],
      });
      if (options.prepare !== undefined) return options.prepare(o);
      return Promise.resolve({
        network: NETWORK,
        xdr: 'AAAA',
        signer: Keypair.random().publicKey(),
        action: 'allow_recipients',
        summary: 'Allow one recipient',
        expiresAt: new Date(clock.now.getTime() + 600_000).toISOString(),
      });
    },
  };

  const service = createWalletProofService({
    store,
    chain,
    origin: ORIGIN,
    destinationAsset: ASSET,
    log: (line) => logs.push(line),
    now: () => clock.now,
  });

  const signBase64 = (text: string, key = wallet) =>
    Buffer.from(key.signMessage(text)).toString('base64');
  const signHex = (text: string, key = wallet) =>
    Buffer.from(key.signMessage(text)).toString('hex');

  async function challenge() {
    return service.challenge(caller, recipient.id, method.id);
  }

  async function signed(sign: (text: string) => string = signBase64): Promise<WalletProofInput> {
    const issued = await challenge();
    return {
      challengeId: issued.challengeId,
      message: issued.message,
      nonce: issued.nonce,
      signature: sign(issued.message),
    };
  }

  const prove = (proof: WalletProofInput) =>
    service.prove(caller, recipient.id, method.id, proof, 'req-1');

  return {
    store,
    chain,
    wallet,
    clock,
    caller,
    recipient,
    method,
    rows,
    checks,
    audits,
    saved,
    logs,
    state,
    chainState,
    service,
    signBase64,
    signHex,
    challenge,
    signed,
    prove,
  };
}

async function refusal(promise: Promise<unknown>): Promise<[string, string]> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof WalletProofError) return [error.code, error.reason];
    if (error instanceof EmbedError) return ['EMBED', error.code];
    throw error;
  }
  throw new Error('expected a refusal');
}

describe('the challenge', () => {
  it('names the site, the saved wallet and a fresh nonce, for ten minutes', async () => {
    const w = world();
    const issued = await w.challenge();
    const parsed = parseWalletMessage(issued.message);
    expect(parsed).toMatchObject({
      purpose: 'recipient_wallet',
      origin: ORIGIN,
      address: w.method.destination,
      nonce: issued.nonce,
    });
    expect(issued.expiresAt.getTime() - T0.getTime()).toBe(600_000);
    expect(w.rows.get(issued.challengeId)?.message).toBe(issued.message);
    const second = await w.challenge();
    expect(second.nonce).not.toBe(issued.nonce);
  });

  it("is only for the token's own recipient and a method of that recipient", async () => {
    const w = world();
    expect(await refusal(w.service.challenge(w.caller, randomUUID(), w.method.id))).toEqual([
      'EMBED',
      'RECIPIENT_NOT_FOUND',
    ]);
    expect(await refusal(w.service.challenge(w.caller, w.recipient.id, randomUUID()))).toEqual([
      'EMBED',
      'METHOD_NOT_FOUND',
    ]);
    expect(w.rows.size).toBe(0);
  });

  it('is refused for a recipient on hold, and past the rate limit', async () => {
    const held = world({ status: 'suspended' });
    expect(await refusal(held.challenge())).toEqual(['EMBED', 'RECIPIENT_SUSPENDED']);
    const busy = world({ tokens: 1 });
    await busy.challenge();
    expect(await refusal(busy.challenge())).toEqual(['EMBED', 'RATE_LIMITED']);
    expect(busy.rows.size).toBe(1);
  });
});

describe('a valid proof', () => {
  it('marks the method verified once, writes one audit entry, and prepares the allowlist', async () => {
    const w = world();
    const proof = await w.signed();
    const accepted = await w.prove(proof);
    expect(accepted).toEqual({ verificationId: proof.challengeId });
    expect(w.state.verifiedAt).toEqual(T0);
    expect(w.audits).toEqual([`identity.verification_completed by ${w.caller.sessionId}`]);
    expect(w.checks).toEqual([{ receivable: true }]);
    expect(w.saved).toHaveLength(1);
    expect(w.saved[0]).toMatchObject({
      mandateId: w.recipient.mandateId,
      action: 'allow_recipients',
      network: NETWORK,
      envelope: 'AAAA',
    });
    expect(w.rows.get(proof.challengeId)).toMatchObject({
      consumedAt: T0,
      provenAt: T0,
      acceptedAt: T0,
    });
    expect(w.rows.get(proof.challengeId)?.proofSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('does nothing when replayed: the same answer, no second audit entry or request', async () => {
    const w = world();
    const proof = await w.signed();
    const first = await w.prove(proof);
    w.clock.now = new Date(T0.getTime() + 2 * WALLET_PROOF_RESEND_MS);
    const again = await w.prove(proof);
    expect(again).toEqual(first);
    expect(w.audits).toHaveLength(1);
    expect(w.saved).toHaveLength(1);
    expect(w.chainState.prepared).toBe(1);
  });

  it('is the same proof whether the wallet returned it in hex or in base64', async () => {
    const w = world();
    const issued = await w.challenge();
    const base = { challengeId: issued.challengeId, message: issued.message, nonce: issued.nonce };
    await w.prove({ ...base, signature: w.signHex(issued.message) });
    expect(await w.prove({ ...base, signature: w.signBase64(issued.message) })).toEqual({
      verificationId: issued.challengeId,
    });
    expect(w.audits).toHaveLength(1);
  });

  it("takes a signer that names the wallet's own key", async () => {
    const w = world();
    const proof = await w.signed();
    expect(await w.prove({ ...proof, signer: w.wallet.publicKey() })).toEqual({
      verificationId: proof.challengeId,
    });
  });

  it('verifies a second wallet of an already verified method without a second audit entry', async () => {
    const w = world();
    await w.prove(await w.signed());
    const later = await w.signed();
    expect(await w.prove(later)).toEqual({ verificationId: later.challengeId });
    expect(w.audits).toHaveLength(1);
    expect(w.saved).toHaveLength(1);
  });
});

describe('a refused proof', () => {
  it('is refused for another address, and the challenge is spent by the try', async () => {
    const w = world();
    const issued = await w.challenge();
    const base = { challengeId: issued.challengeId, message: issued.message, nonce: issued.nonce };
    const other = Keypair.random();
    expect(
      await refusal(w.prove({ ...base, signature: w.signBase64(issued.message, other) })),
    ).toEqual(['WALLET_PROOF_INVALID', 'SIGNATURE_INVALID']);
    expect(await refusal(w.prove({ ...base, signature: w.signBase64(issued.message) }))).toEqual([
      'WALLET_PROOF_EXPIRED',
      'CHALLENGE_USED',
    ]);
    expect(w.state.verifiedAt).toBeNull();
    expect(w.audits).toEqual([]);
  });

  it('is refused when the signer names another key, or no key at all', async () => {
    const w = world();
    for (const signer of [Keypair.random().publicKey(), 'not a key']) {
      const proof = await w.signed();
      expect(await refusal(w.prove({ ...proof, signer }))).toEqual([
        'WALLET_PROOF_INVALID',
        'ADDRESS_MISMATCH',
      ]);
    }
  });

  it('is refused once the challenge lapsed, by the row or by the text', async () => {
    const lapsed = world();
    const proof = await lapsed.signed();
    lapsed.clock.now = new Date(T0.getTime() + 600_001);
    expect(await refusal(lapsed.prove(proof))).toEqual([
      'WALLET_PROOF_EXPIRED',
      'CHALLENGE_EXPIRED',
    ]);
    expect(lapsed.rows.get(proof.challengeId)?.consumedAt).not.toBeNull();

    // The row still live by its clock, the text past its own expiry.
    const text = world();
    const early = await text.signed();
    const row = text.rows.get(early.challengeId);
    if (row === undefined) throw new Error('no row');
    row.expiresAt = new Date(T0.getTime() + 3_600_000);
    text.clock.now = new Date(T0.getTime() + 20 * 60_000);
    expect(await refusal(text.prove(early))).toEqual(['WALLET_PROOF_EXPIRED', 'CHALLENGE_EXPIRED']);
  });

  it('is refused when the text or the nonce is not what was issued', async () => {
    const w = world();
    const edited = await w.signed();
    const text = `${edited.message} `;
    expect(
      await refusal(w.prove({ ...edited, message: text, signature: w.signBase64(text) })),
    ).toEqual(['WALLET_PROOF_INVALID', 'MESSAGE_MISMATCH']);
    const nonce = await w.signed();
    expect(await refusal(w.prove({ ...nonce, nonce: 'n'.repeat(32) }))).toEqual([
      'WALLET_PROOF_INVALID',
      'MESSAGE_MISMATCH',
    ]);
  });

  it('is refused for a signature that is not one', async () => {
    const w = world();
    const proof = await w.signed();
    expect(await refusal(w.prove({ ...proof, signature: 'not-a-signature' }))).toEqual([
      'WALLET_PROOF_INVALID',
      'SIGNATURE_MALFORMED',
    ]);
  });

  it('is refused for an unknown challenge, or one issued for another method', async () => {
    const w = world();
    const proof = await w.signed();
    expect(await refusal(w.prove({ ...proof, challengeId: randomUUID() }))).toEqual([
      'WALLET_PROOF_INVALID',
      'CHALLENGE_UNKNOWN',
    ]);
    const row = w.rows.get(proof.challengeId);
    if (row === undefined) throw new Error('no row');
    row.payoutMethodId = randomUUID();
    expect(await refusal(w.prove(proof))).toEqual(['WALLET_PROOF_INVALID', 'CHALLENGE_UNKNOWN']);
  });

  it('cannot be swapped for another signature or text after the first one proved the wallet', async () => {
    const w = world();
    w.chainState.destination = { receivable: false, reason: 'NO_TRUSTLINE' };
    const proof = await w.signed();
    await refusal(w.prove(proof));
    expect(await refusal(w.prove({ ...proof, signature: 'not-a-signature' }))).toEqual([
      'WALLET_PROOF_EXPIRED',
      'CHALLENGE_USED',
    ]);
    expect(await refusal(w.prove({ ...proof, message: `${proof.message} ` }))).toEqual([
      'WALLET_PROOF_EXPIRED',
      'CHALLENGE_USED',
    ]);
    expect(await refusal(w.prove({ ...proof, nonce: 'n'.repeat(32) }))).toEqual([
      'WALLET_PROOF_INVALID',
      'MESSAGE_MISMATCH',
    ]);
  });

  it("is refused for anyone but the token's own recipient and method", async () => {
    const w = world();
    const proof = await w.signed();
    expect(
      await refusal(w.service.prove(w.caller, randomUUID(), w.method.id, proof, 'req-1')),
    ).toEqual(['EMBED', 'RECIPIENT_NOT_FOUND']);
    expect(
      await refusal(w.service.prove(w.caller, w.recipient.id, randomUUID(), proof, 'req-1')),
    ).toEqual(['EMBED', 'METHOD_NOT_FOUND']);
    // Neither try spent the challenge.
    expect(w.rows.get(proof.challengeId)?.consumedAt).toBeNull();
  });
});

describe('a wallet that cannot receive yet', () => {
  it('stays unverified with NO_TRUSTLINE, and the same signature verifies once it can', async () => {
    const w = world();
    w.chainState.destination = { receivable: false, reason: 'NO_TRUSTLINE' };
    const proof = await w.signed();
    expect(await refusal(w.prove(proof))).toEqual(['DESTINATION_NOT_RECEIVABLE', 'NO_TRUSTLINE']);
    expect(w.state.verifiedAt).toBeNull();
    expect(w.checks).toEqual([{ receivable: false, reason: 'NO_TRUSTLINE' }]);
    expect(w.audits).toEqual([]);

    w.clock.now = new Date(T0.getTime() + 3_600_000);
    w.chainState.destination = { receivable: true };
    expect(await w.prove(proof)).toEqual({ verificationId: proof.challengeId });
    expect(w.state.verifiedAt).toEqual(w.clock.now);
    expect(w.audits).toHaveLength(1);
    expect(w.saved).toHaveLength(1);
  });

  it('may send the same proof again for a day, and not after', async () => {
    const w = world();
    w.chainState.destination = { receivable: false, reason: 'NO_TRUSTLINE' };
    const proof = await w.signed();
    await refusal(w.prove(proof));
    w.clock.now = new Date(T0.getTime() + WALLET_PROOF_RESEND_MS);
    w.chainState.destination = { receivable: true };
    expect(await refusal(w.prove(proof))).toEqual(['WALLET_PROOF_EXPIRED', 'CHALLENGE_EXPIRED']);
    expect(w.state.verifiedAt).toBeNull();
  });

  it('says when there is no account, and when the wallet asks for a memo, which is not stored', async () => {
    const none = world();
    none.chainState.destination = { receivable: false, reason: 'NO_ACCOUNT' };
    expect(await refusal(none.prove(await none.signed()))).toEqual([
      'DESTINATION_NOT_RECEIVABLE',
      'ACCOUNT_NOT_FOUND',
    ]);
    expect(none.checks).toEqual([{ receivable: false, reason: 'NO_ACCOUNT' }]);

    const memo = world();
    memo.chainState.destination = { receivable: false, reason: 'NEEDS_MEMO' };
    expect(await refusal(memo.prove(await memo.signed()))).toEqual([
      'DESTINATION_NOT_RECEIVABLE',
      'MEMO_UNSUPPORTED',
    ]);
    expect(memo.checks).toEqual([]);
  });

  it('answers a chain that did not answer as unavailable, and the proof can be sent again', async () => {
    for (const code of ['TIMEOUT', 'UNAVAILABLE'] as const) {
      const w = world();
      w.chainState.checkError = new ChainError(code, 'slow');
      const proof = await w.signed();
      expect(await refusal(w.prove(proof))).toEqual(['EMBED', 'CHAIN_UNAVAILABLE']);
      w.chainState.checkError = undefined;
      expect(await w.prove(proof)).toEqual({ verificationId: proof.challengeId });
    }
  });

  it('passes any other chain failure on as it is', async () => {
    const w = world();
    const failure = new ChainError('CONTRACT_REFUSED', 'no');
    w.chainState.checkError = failure;
    await expect(w.prove(await w.signed())).rejects.toBe(failure);
  });
});

describe('the allowlist request', () => {
  let clock: DeadlineClock | undefined;
  afterEach(() => {
    clock?.restore();
    clock = undefined;
  });

  // A prepare that takes `ms` of the clock, as one does when it first waits a
  // ledger for shared contract entries to be renewed. Bounded by its signal
  // the way the real adapter bounds it.
  function slowPrepare(o: CallOptions, on: DeadlineClock, ms: number): Promise<SigningRequest> {
    return withDeadline(
      o,
      'prepare the allowlist',
      () => {
        on.advance(ms);
        return Promise.resolve({
          network: NETWORK,
          xdr: 'AAAA',
          signer: Keypair.random().publicKey(),
          action: 'allow_recipients' as const,
          summary: 'Allow one recipient',
          expiresAt: new Date(T0.getTime() + 600_000).toISOString(),
        });
      },
      (error) => (error instanceof ChainError ? error : new ChainError('UNAVAILABLE', 'failed')),
    );
  }

  it('waits longer than a read may for a prepare that renews shared entries first', async () => {
    const on = deadlineClock();
    clock = on;
    const w = world({ prepare: (o) => slowPrepare(o, on, DEFAULT_CALL_TIMEOUT_MS + 5_000) });
    const proof = await w.signed();
    expect(await w.prove(proof)).toEqual({ verificationId: proof.challengeId });
    expect(w.saved).toHaveLength(1);
    expect(w.saved[0]).toMatchObject({ action: 'allow_recipients', envelope: 'AAAA' });
    expect(w.logs.some((line) => line.startsWith('event=wallet_allowlist_prepared'))).toBe(true);
  });

  it('still gives up on a prepare slower than the prepare deadline, and the proof stands', async () => {
    const on = deadlineClock();
    clock = on;
    const w = world({ prepare: (o) => slowPrepare(o, on, PREPARE_TIMEOUT_MS + 1) });
    const proof = await w.signed();
    expect(await w.prove(proof)).toEqual({ verificationId: proof.challengeId });
    expect(w.saved).toEqual([]);
    expect(w.logs).toContain(
      'event=wallet_allowlist_prepare_failed correlationId=req-1 error=ChainError code=TIMEOUT',
    );
  });

  it('is skipped for a mandate on another network, and the proof stands', async () => {
    const w = world({ mandateNetwork: 'stellar:pubnet' });
    const proof = await w.signed();
    expect(await w.prove(proof)).toEqual({ verificationId: proof.challengeId });
    expect(w.saved).toEqual([]);
    expect(w.logs).toContain('event=wallet_allowlist_skipped correlationId=req-1 reason=network');
  });

  it('logs what refused it by code alone, never by its message', async () => {
    const refusal = Object.assign(new Error(`no row for ${CONTRACT}`), { code: '23505' });
    const odd = Object.assign(new Error('x'), { code: 'not a code: GABC' });
    for (const [thrown, code] of [
      [new ChainError('UNAVAILABLE', 'down'), 'UNAVAILABLE'],
      [refusal, '23505'],
      [odd, 'none'],
      [new TypeError('x'), 'none'],
    ] as const) {
      const w = world({ prepare: () => Promise.reject(thrown) });
      await w.prove(await w.signed());
      const failed = w.logs.filter((line) => line.includes('wallet_allowlist'));
      expect(failed).toEqual([
        `event=wallet_allowlist_prepare_failed correlationId=req-1 error=${thrown.name} code=${code}`,
      ]);
      expect(failed.join('')).not.toContain(CONTRACT);
    }
  });

  it('is logged when it cannot be prepared, and the proof stands', async () => {
    for (const thrown of [new ChainError('UNAVAILABLE', 'down'), new TypeError('x')]) {
      const w = world({ prepare: () => Promise.reject(thrown) });
      const proof = await w.signed();
      expect(await w.prove(proof)).toEqual({ verificationId: proof.challengeId });
      expect(w.saved).toEqual([]);
      expect(w.logs.some((line) => line.startsWith('event=wallet_allowlist_prepare_failed'))).toBe(
        true,
      );
    }
  });
});

describe('logging', () => {
  it('never writes the signature, the signed text, the nonce or the address', async () => {
    const w = world();
    w.chainState.destination = { receivable: false, reason: 'NO_TRUSTLINE' };
    const proof = await w.signed();
    await refusal(w.prove(proof));
    await refusal(w.prove({ ...(await w.signed()), signature: 'not-a-signature' }));
    w.chainState.destination = { receivable: true };
    await w.prove(proof);
    expect(w.logs.length).toBeGreaterThan(2);
    const all = w.logs.join('\n');
    for (const secret of [
      proof.signature,
      proof.message,
      proof.nonce,
      w.method.destination,
      w.wallet.publicKey(),
    ]) {
      expect(all).not.toContain(secret);
    }
    expect(all).toContain('reason=NO_TRUSTLINE');
    expect(all).toContain('reason=SIGNATURE_MALFORMED');
  });

  it('works without a log or a clock of its own', async () => {
    const w = world();
    const quiet = createWalletProofService({
      store: w.store,
      chain: w.chain,
      origin: ORIGIN,
      destinationAsset: ASSET,
    });
    const issued = await quiet.challenge(w.caller, w.recipient.id, w.method.id);
    const proof = {
      challengeId: issued.challengeId,
      message: issued.message,
      nonce: issued.nonce,
      signature: 'not-a-signature',
    };
    expect(
      await refusal(quiet.prove(w.caller, w.recipient.id, w.method.id, proof, 'req-1')),
    ).toEqual(['WALLET_PROOF_INVALID', 'SIGNATURE_MALFORMED']);
  });
});
