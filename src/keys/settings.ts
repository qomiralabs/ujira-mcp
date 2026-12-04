// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The key encryption key comes from the environment only. A server that keeps
// agent keys refuses to start without a valid one, rather than starting and
// failing on the first project, and a malformed one refuses to start whether
// or not anything needs it yet, so a bad value is found at deploy time.
//
// No message here repeats the value, not even in part: a key pasted into the
// wrong variable, or cut short, is still most of a key.

import type { RecipientLabelProtector } from '../db/index.js';
import { EngineError } from '../errors.js';
import { createRecipientLabelProtector, type LabelHashKey } from './recipient-labels.js';
import {
  createSealer,
  decodeKey,
  deriveSubkey,
  SealError,
  type Sealer,
  type SubkeyPurpose,
} from './sealer.js';

export const KEY_ENCRYPTION_KEY_VARIABLE = 'UJIRA_KEY_ENCRYPTION_KEY';

type Env = Readonly<Record<string, string | undefined>>;

const FORMAT = 'must be 32 random bytes in base64, such as the output of openssl rand -base64 32';

// The sealer under the configured key, or undefined when none is set.
export function sealerFromEnv(env: Env): Sealer | undefined {
  // Surrounding whitespace only: a host's secret field often keeps the
  // newline a paste brought with it, and base64 never contains one.
  const raw = env[KEY_ENCRYPTION_KEY_VARIABLE]?.trim();
  if (raw === undefined || raw === '') return undefined;
  try {
    return createSealer(raw);
  } catch (error) {
    // SealError carries no part of the key, but it is left off anyway so a
    // later change to it cannot start leaking through here.
    if (error instanceof SealError) {
      throw new EngineError('config_invalid', `${KEY_ENCRYPTION_KEY_VARIABLE} ${FORMAT}`);
    }
    throw error;
  }
}

// For a role that keeps agent keys or personal data. `why` names the setting
// that needs it, so the person reading the refusal knows what turned it on.
export function requireSealer(env: Env, why: string): Sealer {
  const sealer = sealerFromEnv(env);
  if (sealer === undefined) {
    throw new EngineError(
      'config_invalid',
      `${why} needs ${KEY_ENCRYPTION_KEY_VARIABLE}, which ${FORMAT}`,
    );
  }
  return sealer;
}

// A key derived from the configured key encryption key, for a role that
// already requires one. `why` is as for requireSealer.
export function requireSubkey(env: Env, purpose: SubkeyPurpose, why: string): Buffer {
  requireSealer(env, why);
  // requireSealer has just proven the value is there and well formed.
  return deriveSubkey(env[KEY_ENCRYPTION_KEY_VARIABLE]?.trim() ?? '', purpose);
}

// The key recipient labels are hashed under for lookup, and the one before it
// while a rotation runs. Each is `<version>:<32 bytes of base64>`, the version
// being what every row hashed under it records.
export const LABEL_HASH_KEY_VARIABLE = 'UJIRA_LABEL_HASH_KEY';
export const PREVIOUS_LABEL_HASH_KEY_VARIABLE = 'UJIRA_LABEL_HASH_KEY_PREVIOUS';

const LABEL_HASH_FORMAT =
  'must be a version from 1 to 1000000, a colon and 32 random bytes in base64, such as the output of printf \'1:%s\' "$(openssl rand -base64 32)"';

const MAX_LABEL_HASH_VERSION = 1_000_000;

function labelHashKeyFrom(env: Env, name: string): LabelHashKey | undefined {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === '') return undefined;
  const refused = () => new EngineError('config_invalid', `${name} ${LABEL_HASH_FORMAT}`);
  const colon = raw.indexOf(':');
  const version = raw.slice(0, colon);
  if (colon < 1 || !/^[1-9][0-9]{0,6}$/.test(version)) throw refused();
  const number = Number.parseInt(version, 10);
  if (number > MAX_LABEL_HASH_VERSION) throw refused();
  try {
    return { version: number, key: decodeKey(raw.slice(colon + 1)) };
  } catch (error) {
    if (error instanceof SealError) throw refused();
    throw error;
  }
}

function sameKey(a: Buffer, base64: string | undefined): boolean {
  if (base64 === undefined || base64 === '') return false;
  try {
    return a.equals(decodeKey(base64));
  } catch {
    return false;
  }
}

// The configured hash keys, or undefined when none is set. A malformed key, a
// previous key without a current one, two keys on one version, or a hash key
// that is the key encryption key refuses to start, without repeating a value.
export function labelHashKeysFromEnv(
  env: Env,
): { readonly current: LabelHashKey; readonly previous?: LabelHashKey } | undefined {
  const current = labelHashKeyFrom(env, LABEL_HASH_KEY_VARIABLE);
  const previous = labelHashKeyFrom(env, PREVIOUS_LABEL_HASH_KEY_VARIABLE);
  if (current === undefined) {
    if (previous !== undefined) {
      throw new EngineError(
        'config_invalid',
        `${PREVIOUS_LABEL_HASH_KEY_VARIABLE} is set without ${LABEL_HASH_KEY_VARIABLE}`,
      );
    }
    return undefined;
  }
  if (previous !== undefined) {
    if (previous.version === current.version || previous.key.equals(current.key)) {
      throw new EngineError(
        'config_invalid',
        `${PREVIOUS_LABEL_HASH_KEY_VARIABLE} must be another key, on another version, than ${LABEL_HASH_KEY_VARIABLE}`,
      );
    }
  }
  const kek = env[KEY_ENCRYPTION_KEY_VARIABLE]?.trim();
  for (const [name, key] of [
    [LABEL_HASH_KEY_VARIABLE, current],
    [PREVIOUS_LABEL_HASH_KEY_VARIABLE, previous],
  ] as const) {
    if (key !== undefined && sameKey(key.key, kek)) {
      throw new EngineError(
        'config_invalid',
        `${name} must be a key of its own, never ${KEY_ENCRYPTION_KEY_VARIABLE}`,
      );
    }
  }
  return previous === undefined ? { current } : { current, previous };
}

// For a role that reads or writes recipients: labels are sealed under the key
// encryption key and hashed under the label hash key, so it needs both. `why`
// is as for requireSealer.
export function requireRecipientLabels(env: Env, why: string): RecipientLabelProtector {
  const sealer = requireSealer(env, why);
  const keys = labelHashKeysFromEnv(env);
  if (keys === undefined) {
    throw new EngineError(
      'config_invalid',
      `${why} needs ${LABEL_HASH_KEY_VARIABLE}, which ${LABEL_HASH_FORMAT}`,
    );
  }
  return createRecipientLabelProtector({ sealer, ...keys });
}
