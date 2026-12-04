// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// What the recipient repository needs to keep labels out of the database in
// the clear: a way to seal and open one, and a keyed hash to find and compare
// them by. The keys live outside the database module, so the database is handed
// an implementation when it is opened and every transaction it gives out
// carries it. A repository method finds it on the transaction it is given, so
// no caller above the database ever handles a sealed label or a hash.

// Whose label it is. Bound into the sealed value, so a ciphertext copied to
// another recipient, project or principal does not open there.
export interface LabelOwner {
  readonly principalId: string;
  readonly projectId: string;
  readonly recipientId: string;
}

// Where a label must be unique, and so what its hash depends on.
export interface LabelScope {
  readonly principalId: string;
  readonly projectId: string;
  readonly mandateId: string;
}

export interface SealedLabel {
  // The ciphertext with the 16 byte tag after it.
  readonly ciphertext: Buffer;
  readonly nonce: Buffer;
}

export interface LabelHash {
  // Which hash key made it, so rows can be rehashed one by one in a rotation.
  readonly version: number;
  // 32 bytes.
  readonly hash: Buffer;
}

export interface RecipientLabelProtector {
  // The version of the hash key new rows are hashed under.
  readonly currentVersion: number;
  seal(owner: LabelOwner, label: string): SealedLabel;
  // Throws when the value was not sealed for this owner under this key.
  open(owner: LabelOwner, sealed: SealedLabel): string;
  // The hash a new row is stored under: the current key's. Case does not
  // change it, as case never made two labels different.
  hash(scope: LabelScope, label: string): LabelHash;
  // Every hash a stored row of this label may carry: the current key's first,
  // then those of any earlier key still loaded while a rotation runs.
  lookupHashes(scope: LabelScope, label: string): readonly LabelHash[];
}

export class RecipientLabelKeysMissingError extends Error {
  override readonly name = 'RecipientLabelKeysMissingError';

  constructor() {
    super(
      'this database was opened without the recipient label keys, so it cannot read or write a recipient label',
    );
  }
}

const bound = new WeakMap<object, RecipientLabelProtector>();

// Called by the database module for each transaction it opens.
export function bindRecipientLabels(tx: object, labels: RecipientLabelProtector): void {
  bound.set(tx, labels);
}

export function recipientLabelsOf(tx: object): RecipientLabelProtector {
  const labels = bound.get(tx);
  if (labels === undefined) throw new RecipientLabelKeysMissingError();
  return labels;
}

// The rules the plain column's check enforced, now that the database sees only
// ciphertext: trimmed, 1 to 100 characters, no control character.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

export function isStorableLabel(label: string): boolean {
  // Characters as Postgres counts them: a surrogate pair is one.
  const length = label.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '_').length;
  return length >= 1 && length <= 100 && label === label.trim() && !CONTROL.test(label);
}
