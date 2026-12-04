// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import { randomBytes, randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { EngineError } from '../errors.js';
import { createRecipientLabelProtector, labelAssociatedData } from './recipient-labels.js';
import { createSealer, SealError } from './sealer.js';
import { labelHashKeysFromEnv, requireRecipientLabels } from './settings.js';

const key = (): string => randomBytes(32).toString('base64');

function protector(version = 1, hashKey = randomBytes(32), kek = key()) {
  return createRecipientLabelProtector({
    sealer: createSealer(kek),
    current: { version, key: hashKey },
  });
}

function tenant() {
  return { principalId: randomUUID(), projectId: randomUUID() };
}

function refusal(work: () => unknown): EngineError {
  try {
    work();
  } catch (error) {
    if (error instanceof EngineError) return error;
    throw error;
  }
  throw new Error('expected an EngineError');
}

describe('the recipient label protector', () => {
  it('seals a label so it opens to the same text and holds none of it in the clear', () => {
    const labels = protector();
    const owner = { ...tenant(), recipientId: randomUUID() };
    const sealed = labels.seal(owner, 'Wanjiru Kamau');
    expect(sealed.nonce).toHaveLength(12);
    expect(sealed.ciphertext.toString('utf8')).not.toContain('Wanjiru');
    expect(sealed.ciphertext.toString('latin1')).not.toContain('Wanjiru');
    expect(labels.open(owner, sealed)).toBe('Wanjiru Kamau');
    expect(labels.open(owner, labels.seal(owner, 'Zoë Ọlá 李'))).toBe('Zoë Ọlá 李');
  });

  it('does not open a sealed label on another recipient, project or principal', () => {
    const labels = protector();
    const owner = { ...tenant(), recipientId: randomUUID() };
    const sealed = labels.seal(owner, 'Ada');
    for (const elsewhere of [
      { ...owner, recipientId: randomUUID() },
      { ...owner, projectId: randomUUID() },
      { ...owner, principalId: randomUUID() },
    ]) {
      expect(() => labels.open(elsewhere, sealed)).toThrow(SealError);
    }
  });

  it('binds the sealed label to ids in any case, as the database compares them', () => {
    const owner = { ...tenant(), recipientId: randomUUID() };
    const upper = {
      principalId: owner.principalId.toUpperCase(),
      projectId: owner.projectId.toUpperCase(),
      recipientId: owner.recipientId.toUpperCase(),
    };
    expect(labelAssociatedData(upper)).toBe(labelAssociatedData(owner));
  });

  it('hashes a label the same way in any case, and apart per mandate', () => {
    const labels = protector();
    const scope = { ...tenant(), mandateId: randomUUID() };
    const ada = labels.hash(scope, 'Ada');
    expect(ada.version).toBe(1);
    expect(ada.hash).toHaveLength(32);
    expect(labels.hash(scope, 'aDA').hash).toEqual(ada.hash);
    expect(labels.hash({ ...scope, mandateId: scope.mandateId.toUpperCase() }, 'ada').hash).toEqual(
      ada.hash,
    );
    expect(labels.hash(scope, 'Ada ').hash).not.toEqual(ada.hash);
    expect(labels.hash({ ...scope, mandateId: randomUUID() }, 'Ada').hash).not.toEqual(ada.hash);
  });

  it('gives the same name in two tenants unrelated hashes, so one project cannot find another project labels', () => {
    const hashKey = randomBytes(32);
    const labels = protector(1, hashKey);
    const mandateId = randomUUID();
    const a = { ...tenant(), mandateId };
    const b = { ...tenant(), mandateId };
    // Even with the same mandate id and the same deployment key, the project
    // key differs, so A's hash of a name never equals the hash B stored.
    expect(labels.hash(a, 'Ada').hash).not.toEqual(labels.hash(b, 'Ada').hash);
    const samePrincipal = { ...a, projectId: randomUUID() };
    expect(labels.hash(a, 'Ada').hash).not.toEqual(labels.hash(samePrincipal, 'Ada').hash);
    for (const found of labels.lookupHashes(a, 'Ada')) {
      expect(found.hash).not.toEqual(labels.hash(b, 'Ada').hash);
    }
  });

  it('looks up under the current key first and the previous one while a rotation runs', () => {
    const sealer = createSealer(key());
    const old = { version: 1, key: randomBytes(32) };
    const next = { version: 2, key: randomBytes(32) };
    const before = createRecipientLabelProtector({ sealer, current: old });
    const during = createRecipientLabelProtector({ sealer, current: next, previous: old });
    const scope = { ...tenant(), mandateId: randomUUID() };
    expect(during.currentVersion).toBe(2);
    expect(during.hash(scope, 'Ada').version).toBe(2);
    const found = during.lookupHashes(scope, 'Ada');
    expect(found.map((h) => h.version)).toEqual([2, 1]);
    expect(found[1]).toEqual(before.hash(scope, 'Ada'));
    expect(() =>
      createRecipientLabelProtector({ sealer, current: old, previous: { ...next, version: 1 } }),
    ).toThrow(/version of its own/);
  });
});

describe('the label hash key setting', () => {
  const versioned = (version: string) => `${version}:${key()}`;

  it('reads a versioned key, with the newline a paste leaves behind', () => {
    const keys = labelHashKeysFromEnv({ UJIRA_LABEL_HASH_KEY: `${versioned('3')}\n` });
    expect(keys?.current.version).toBe(3);
    expect(keys?.current.key).toHaveLength(32);
    expect(keys?.previous).toBeUndefined();
  });

  it('is absent when unset or blank', () => {
    expect(labelHashKeysFromEnv({})).toBeUndefined();
    expect(labelHashKeysFromEnv({ UJIRA_LABEL_HASH_KEY: ' ' })).toBeUndefined();
  });

  it.each([
    ['no version', key()],
    ['version 0', versioned('0')],
    ['a version past the most', versioned('1000001')],
    ['a word for a version', versioned('one')],
    ['31 bytes', `1:${randomBytes(31).toString('base64')}`],
    ['hex', `1:${randomBytes(32).toString('hex')}`],
  ])(
    'refuses %s, naming the variable and the way to make one, without repeating it',
    (_, value) => {
      const error = refusal(() => labelHashKeysFromEnv({ UJIRA_LABEL_HASH_KEY: value }));
      expect(error.code).toBe('config_invalid');
      expect(error.message).toContain('UJIRA_LABEL_HASH_KEY');
      expect(error.message).toContain('openssl rand -base64 32');
      const secret = value.slice(value.indexOf(':') + 1, value.indexOf(':') + 9);
      expect(error.message).not.toContain(secret);
      expect(JSON.stringify(error)).not.toContain(secret);
    },
  );

  it('refuses the key encryption key as a hash key, current or previous', () => {
    const kek = key();
    expect(
      refusal(() =>
        labelHashKeysFromEnv({ UJIRA_KEY_ENCRYPTION_KEY: kek, UJIRA_LABEL_HASH_KEY: `1:${kek}` }),
      ).message,
    ).toBe('UJIRA_LABEL_HASH_KEY must be a key of its own, never UJIRA_KEY_ENCRYPTION_KEY');
    expect(
      refusal(() =>
        labelHashKeysFromEnv({
          UJIRA_KEY_ENCRYPTION_KEY: kek,
          UJIRA_LABEL_HASH_KEY: versioned('2'),
          UJIRA_LABEL_HASH_KEY_PREVIOUS: `1:${kek}`,
        }),
      ).message,
    ).toBe(
      'UJIRA_LABEL_HASH_KEY_PREVIOUS must be a key of its own, never UJIRA_KEY_ENCRYPTION_KEY',
    );
  });

  it('takes a previous key only beside a current one, on another version', () => {
    const keys = labelHashKeysFromEnv({
      UJIRA_LABEL_HASH_KEY: versioned('2'),
      UJIRA_LABEL_HASH_KEY_PREVIOUS: versioned('1'),
    });
    expect(keys?.previous?.version).toBe(1);
    expect(
      refusal(() => labelHashKeysFromEnv({ UJIRA_LABEL_HASH_KEY_PREVIOUS: versioned('1') }))
        .message,
    ).toBe('UJIRA_LABEL_HASH_KEY_PREVIOUS is set without UJIRA_LABEL_HASH_KEY');
    expect(
      refusal(() =>
        labelHashKeysFromEnv({
          UJIRA_LABEL_HASH_KEY: versioned('2'),
          UJIRA_LABEL_HASH_KEY_PREVIOUS: versioned('2'),
        }),
      ).message,
    ).toContain('another version');
    const same = key();
    expect(
      refusal(() =>
        labelHashKeysFromEnv({
          UJIRA_LABEL_HASH_KEY: `2:${same}`,
          UJIRA_LABEL_HASH_KEY_PREVIOUS: `1:${same}`,
        }),
      ).message,
    ).toContain('another key');
  });

  it('is required, with the key encryption key, wherever recipients are read or written', () => {
    expect(refusal(() => requireRecipientLabels({}, 'UJIRA_SIGN_IN=on')).message).toContain(
      'UJIRA_SIGN_IN=on needs UJIRA_KEY_ENCRYPTION_KEY',
    );
    const withoutHash = refusal(() =>
      requireRecipientLabels({ UJIRA_KEY_ENCRYPTION_KEY: key() }, 'UJIRA_SIGN_IN=on'),
    );
    expect(withoutHash.code).toBe('config_invalid');
    expect(withoutHash.message).toContain('UJIRA_SIGN_IN=on needs UJIRA_LABEL_HASH_KEY');
    expect(withoutHash.message).toContain("printf '1:%s'");
    const labels = requireRecipientLabels(
      { UJIRA_KEY_ENCRYPTION_KEY: key(), UJIRA_LABEL_HASH_KEY: versioned('1') },
      'x',
    );
    const owner = { ...tenant(), recipientId: randomUUID() };
    expect(labels.open(owner, labels.seal(owner, 'Ada'))).toBe('Ada');
  });
});
