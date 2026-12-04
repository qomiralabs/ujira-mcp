// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The Self flow's typed errors. None carries a provider message or anything
// the recipient sent.

/** The person is already verified as another recipient of the same principal. */
export class IdentityConflictError extends Error {
  override readonly name = 'IdentityConflictError';

  constructor(options?: { cause?: unknown }) {
    super('that person is already verified as another recipient of this principal', options);
  }
}

/** Self's account is out of credits. The recipient did nothing wrong. */
export class SelfCreditsExhaustedError extends Error {
  override readonly name = 'SelfCreditsExhaustedError';

  constructor(options?: { cause?: unknown }) {
    super('the Self account is out of credits', options);
  }
}

/** Self could not be reached, or cannot take a session now. */
export class SelfUnavailableError extends Error {
  override readonly name = 'SelfUnavailableError';

  constructor(options?: { cause?: unknown }) {
    super('Self is not available now', options);
  }
}

export const SELF_SESSION_REFUSALS = [
  'recipient_not_found',
  'recipient_inactive',
  'already_verified',
] as const;
export type SelfSessionRefusal = (typeof SELF_SESSION_REFUSALS)[number];

/** A session that must not start, with why, from a closed list. */
export class SelfSessionRefusedError extends Error {
  override readonly name = 'SelfSessionRefusedError';

  constructor(readonly reason: SelfSessionRefusal) {
    super(`a Self session cannot start: ${reason}`);
  }
}

/** A session request that is not well formed, named by field only. */
export class SelfInputError extends Error {
  override readonly name = 'SelfInputError';

  constructor(readonly fields: readonly string[]) {
    super(`invalid ${fields.join(', ')}`);
  }
}
