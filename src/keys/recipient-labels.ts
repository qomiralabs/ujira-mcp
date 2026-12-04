// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// How a recipient label is kept: sealed under the key encryption key like a
// recipient email, and hashed for lookup under a separate hash key, so the
// database holds nothing that reads as a name.
//
// The hash is HMAC-SHA256 under a key derived for each project from the hash
// key, over the mandate id and the label in lower case. The same name in two
// projects therefore hashes to two unrelated values, so the hashes say nothing
// about which tenants pay the same person, and one project's key cannot be
// used to find another project's labels. Lower case because a label was always
// unique per mandate ignoring case.
//
// The hash key is never the key encryption key: someone who learns one learns
// nothing about the other, and either can be rotated alone. Each hash key has a
// version, stored on every row it hashed. While a rotation runs, the previous
// key is loaded too: lookups try both, and new rows take the current one.

import { createHmac, hkdfSync } from 'node:crypto';

import type { LabelHash, LabelOwner, LabelScope, RecipientLabelProtector } from '../db/index.js';
import type { Sealer } from './sealer.js';

export interface LabelHashKey {
  readonly version: number;
  // 32 bytes.
  readonly key: Buffer;
}

export interface RecipientLabelKeys {
  readonly sealer: Sealer;
  readonly current: LabelHashKey;
  readonly previous?: LabelHashKey | undefined;
}

const PROJECT_KEY_BYTES = 32;

// Ids arrive from the database in lower case and from callers in any case;
// the database compares uuids without regard to case, so the hash must too.
const id = (value: string): string => value.toLowerCase();

// Bound into every sealed label, so a ciphertext copied to another recipient,
// project or principal does not open there.
export function labelAssociatedData(owner: LabelOwner): string {
  return `ujira/recipient-label/v1:${id(owner.principalId)}:${id(owner.projectId)}:${id(owner.recipientId)}`;
}

function projectKey(hashKey: Buffer, scope: LabelScope): Buffer {
  return Buffer.from(
    hkdfSync(
      'sha256',
      hashKey,
      Buffer.alloc(0),
      `ujira:recipient-label-hash:v1:${id(scope.principalId)}:${id(scope.projectId)}`,
      PROJECT_KEY_BYTES,
    ),
  );
}

function hashUnder(key: LabelHashKey, scope: LabelScope, label: string): LabelHash {
  // A uuid has a fixed length and no colon, so the two parts cannot run into
  // each other whatever the label holds.
  const hash = createHmac('sha256', projectKey(key.key, scope))
    .update(`${id(scope.mandateId)}:${label.toLowerCase()}`, 'utf8')
    .digest();
  return { version: key.version, hash };
}

export function createRecipientLabelProtector(keys: RecipientLabelKeys): RecipientLabelProtector {
  const { sealer, current, previous } = keys;
  if (previous !== undefined && previous.version === current.version) {
    throw new Error('the previous label hash key must have a version of its own');
  }
  return {
    currentVersion: current.version,
    seal: (owner, label) => sealer.seal(Buffer.from(label, 'utf8'), labelAssociatedData(owner)),
    open: (owner, sealed) => sealer.open(sealed, labelAssociatedData(owner)).toString('utf8'),
    hash: (scope, label) => hashUnder(current, scope, label),
    lookupHashes: (scope, label) => [
      hashUnder(current, scope, label),
      ...(previous === undefined ? [] : [hashUnder(previous, scope, label)]),
    ],
  };
}
