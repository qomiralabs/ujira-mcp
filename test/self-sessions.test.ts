// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Starting a Self session, and Self's settings from the environment.

import { randomBytes, randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { EngineError } from '../src/errors.js';
import { loggedSelfAlerts } from '../src/identity/self/alerts.js';
import {
  loadSelfSettings,
  SELF_SESSION_TTL_SECONDS,
  SELF_VARIABLES,
  selfConfigSchema,
  selfEnvironmentFor,
} from '../src/identity/self/config.js';
import {
  SelfInputError,
  SelfSessionRefusedError,
  SelfUnavailableError,
} from '../src/identity/self/errors.js';
import { createSelfSessions } from '../src/identity/self/sessions.js';
import {
  FakeSelfClient,
  MemorySelfStore,
  RecordingAlerts,
  tenant,
  TEST_NOW,
  TEST_SELF_CONFIG,
} from './self-helpers.js';

const RETURN_URL = 'https://app.example/back';

function sessions(config = TEST_SELF_CONFIG) {
  const store = new MemorySelfStore();
  const client = new FakeSelfClient();
  const alerts = new RecordingAlerts();
  const t = tenant();
  const recipientId = store.addRecipient(t);
  const service = createSelfSessions({ store, client, alerts, config, now: () => TEST_NOW });
  return {
    store,
    client,
    alerts,
    t,
    recipientId,
    start: (id: string = recipientId, url = RETURN_URL) =>
      service.start(t, { recipientId: id, returnUrl: url }, 'trace-start'),
  };
}

describe('starting a Self session', () => {
  it('makes the row first, asks Self for the fixed flow with the row as external id, and keeps the session', async () => {
    const s = sessions();
    const started = await s.start();
    const row = s.store.byRecipient(s.recipientId);
    expect(started).toEqual({
      identityId: row?.id,
      sessionId: 'sess_1',
      url: 'https://self.test/session/sess_1',
      expiresAt: new Date(TEST_NOW.getTime() + SELF_SESSION_TTL_SECONDS * 1000),
      reused: false,
    });
    expect(s.client.requests).toEqual([
      {
        environment: 'test',
        flowId: 'flow_prekyc',
        flowVersion: '1',
        rules: {
          minimumAge: 18,
          ofac: true,
          excludedCountries: [],
          reveals: [],
          security: 'high',
          mode: 'backend',
        },
        externalUuid: row?.id,
        returnUrl: RETURN_URL,
        ttlSeconds: SELF_SESSION_TTL_SECONDS,
      },
    ]);
    expect(row).toMatchObject({ status: 'pending', pendingSession: { sessionId: 'sess_1' } });
  });

  it('hands back an unexpired session instead of paying for a new one', async () => {
    const s = sessions();
    const first = await s.start();
    expect(await s.start()).toEqual({ ...first, reused: true });
    expect(s.client.requests).toHaveLength(1);
  });

  it('starts a new attempt once the old session lapsed, on the same row', async () => {
    const s = sessions();
    const row = s.store.plant(s.t, s.recipientId, {
      status: 'rejected',
      failureReason: 'invalid',
      pendingSession: { sessionId: 'old', url: 'https://self.test/old', expiresAt: TEST_NOW },
    });
    const started = await s.start();
    expect(started).toMatchObject({ identityId: row.id, reused: false });
    expect(s.store.byRecipient(s.recipientId)).toMatchObject({
      status: 'pending',
      failureReason: null,
    });
  });

  it('refuses a recipient that is verified until the verification lapses', async () => {
    const s = sessions();
    s.store.plant(s.t, s.recipientId, {
      status: 'verified',
      assurance: 'document_zk',
      nullifierHmac: 'a'.repeat(64),
      expiresAt: new Date(TEST_NOW.getTime() + 1000),
    });
    await expect(s.start()).rejects.toThrow(new SelfSessionRefusedError('already_verified'));
    expect(s.client.requests).toEqual([]);
  });

  it('starts again for a verification that lapsed', async () => {
    const s = sessions();
    s.store.plant(s.t, s.recipientId, {
      status: 'verified',
      assurance: 'document_zk',
      nullifierHmac: 'a'.repeat(64),
      expiresAt: TEST_NOW,
    });
    expect(await s.start()).toMatchObject({ reused: false });
    expect(s.store.byRecipient(s.recipientId)).toMatchObject({
      status: 'pending',
      assurance: 'none',
      expiresAt: null,
    });
  });

  it('refuses another tenant recipient, an unknown one and a suspended one', async () => {
    const s = sessions();
    const elsewhere = s.store.addRecipient(tenant());
    await expect(s.start(elsewhere)).rejects.toThrow(
      new SelfSessionRefusedError('recipient_not_found'),
    );
    await expect(s.start(randomUUID())).rejects.toThrow(
      new SelfSessionRefusedError('recipient_not_found'),
    );
    const held = s.store.addRecipient(s.t, 'suspended');
    await expect(s.start(held)).rejects.toThrow(new SelfSessionRefusedError('recipient_inactive'));
    expect(s.store.rows.size).toBe(0);
  });

  it('refuses a malformed request by field, and a return page that is not https', async () => {
    const s = sessions();
    await expect(s.start('not-a-uuid', 'http://app.example')).rejects.toThrow(
      new SelfInputError(['recipientId', 'returnUrl']),
    );
  });

  it('out of credits alerts operations and reads as Self unavailable', async () => {
    const s = sessions();
    s.client.failure = 'credits_exhausted';
    await expect(s.start()).rejects.toThrow(SelfUnavailableError);
    expect(s.alerts.credits).toEqual([{ environment: 'test', correlationId: 'trace-start' }]);
  });

  it('gives up on a Self that does not answer within the call timeout', async () => {
    const s = sessions(
      selfConfigSchema.parse({ flowId: 'flow_prekyc', flowVersion: '1', callTimeoutMs: 100 }),
    );
    s.client.failure = 'hang';
    await expect(s.start()).rejects.toThrow(SelfUnavailableError);
  });

  it('lets any other client error up as it is', async () => {
    const s = sessions();
    const boom = new TypeError('client bug');
    s.client.failure = boom;
    await expect(s.start()).rejects.toBe(boom);
  });
});

describe('Self settings', () => {
  const secret = randomBytes(32).toString('base64');
  const key = randomBytes(32).toString('base64');
  const full = {
    [SELF_VARIABLES.flowId]: 'flow_prekyc',
    [SELF_VARIABLES.flowVersion]: '1',
    [SELF_VARIABLES.webhookSecret]: secret,
    [SELF_VARIABLES.nullifierKey]: key,
  };

  it('is off with none of its variables set', () => {
    expect(loadSelfSettings({}, 'testnet')).toEqual({ enabled: false });
    expect(loadSelfSettings({ [SELF_VARIABLES.flowId]: '  ' }, 'testnet')).toEqual({
      enabled: false,
    });
  });

  it('reads a whole configuration, with the defaults', () => {
    const settings = loadSelfSettings(
      { ...full, [SELF_VARIABLES.excludedCountries]: 'ir, kp' },
      'testnet',
    );
    expect(settings).toMatchObject({
      enabled: true,
      config: {
        environment: 'test',
        flowId: 'flow_prekyc',
        flowVersion: '1',
        excludedCountries: ['IR', 'KP'],
        webhookToleranceSeconds: 300,
      },
    });
    if (!settings.enabled) throw new Error('expected Self on');
    expect(settings.webhookSecrets.map((s) => s.toString('base64'))).toEqual([secret]);
    expect(settings.nullifierKey.toString('base64')).toBe(key);
  });

  it('takes two webhook secrets while one is rotated, and no more', () => {
    const other = randomBytes(32).toString('base64');
    const settings = loadSelfSettings(
      { ...full, [SELF_VARIABLES.webhookSecret]: `${secret}, ${other}` },
      'testnet',
    );
    expect(settings.enabled && settings.webhookSecrets).toHaveLength(2);
    expect(() =>
      loadSelfSettings(
        { ...full, [SELF_VARIABLES.webhookSecret]: `${secret},${other},${other}` },
        'testnet',
      ),
    ).toThrow(EngineError);
  });

  it('names what is missing from half a configuration, never a value', () => {
    expect(() => loadSelfSettings({ [SELF_VARIABLES.webhookSecret]: secret }, 'testnet')).toThrow(
      `Self verification also needs ${SELF_VARIABLES.flowId}, ${SELF_VARIABLES.flowVersion}, ${SELF_VARIABLES.nullifierKey}`,
    );
  });

  it('refuses short or malformed keys without repeating them', () => {
    const short = randomBytes(16).toString('base64');
    for (const env of [
      { ...full, [SELF_VARIABLES.webhookSecret]: short },
      { ...full, [SELF_VARIABLES.nullifierKey]: short },
      { ...full, [SELF_VARIABLES.nullifierKey]: 'not base64 at all!' },
    ]) {
      let message = '';
      try {
        loadSelfSettings(env, 'testnet');
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toMatch(/at least 32 random bytes/);
      expect(message).not.toContain(short);
    }
  });

  it('refuses a malformed flow or country by variable name', () => {
    expect(() =>
      loadSelfSettings(
        {
          ...full,
          [SELF_VARIABLES.flowId]: 'has spaces',
          [SELF_VARIABLES.excludedCountries]: 'Iran',
        },
        'testnet',
      ),
    ).toThrow(`${SELF_VARIABLES.flowId}, ${SELF_VARIABLES.excludedCountries} is not valid`);
  });

  it('uses the test environment on testnet and the live one only on pubnet', () => {
    expect(selfEnvironmentFor('testnet')).toBe('test');
    expect(selfEnvironmentFor('pubnet')).toBe('live');
    expect(() =>
      loadSelfSettings({ ...full, [SELF_VARIABLES.environment]: 'live' }, 'testnet'),
    ).toThrow(`${SELF_VARIABLES.environment} must be test on testnet`);
    expect(() => loadSelfSettings(full, 'pubnet')).toThrow(
      `${SELF_VARIABLES.environment} must be live on pubnet`,
    );
    expect(
      loadSelfSettings({ ...full, [SELF_VARIABLES.environment]: 'live' }, 'pubnet'),
    ).toMatchObject({ enabled: true, config: { environment: 'live' } });
  });
});

describe('Self alerts as log lines', () => {
  it('names ids and the environment, nothing about the person', () => {
    const lines: string[] = [];
    const alerts = loggedSelfAlerts((line) => lines.push(line));
    const t = tenant();
    alerts.selfCreditsExhausted({ environment: 'test', correlationId: 'c1' });
    alerts.duplicatePerson({ tenant: t, recipientId: 'r2', existingRecipientId: 'r1' });
    expect(lines).toEqual([
      'event=self_credits_exhausted level=error environment=test correlationId=c1',
      `event=identity_duplicate_person principalId=${t.principalId} projectId=${t.projectId} recipientId=r2 existingRecipientId=r1`,
    ]);
  });
});
