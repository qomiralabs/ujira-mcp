// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The secret in an invitation link. It is shown to the inviter once, travels
// in the link's fragment so no server or proxy log ever sees it, and only its
// SHA-256 is stored, so a copy of the database cannot be replayed as anyone's
// invitation. The prefix lets a secret scanner recognise one that leaked.

import { createHash, randomBytes } from 'node:crypto';

export const INVITATION_TOKEN_PREFIX = 'ujinv_';

const TOKEN_BYTES = 32;
const TOKEN_TEXT = /^ujinv_[A-Za-z0-9_-]{43}$/;

/** 32 random bytes, base64url without padding, after the prefix. */
export function newInvitationToken(): string {
  return `${INVITATION_TOKEN_PREFIX}${randomBytes(TOKEN_BYTES).toString('base64url')}`;
}

/**
 * The SHA-256 the invitation is found by, or undefined for anything this
 * server could not have issued. Only the canonical encoding is accepted, so
 * two spellings never name one invitation.
 */
export function invitationTokenHash(token: string): Buffer | undefined {
  if (!TOKEN_TEXT.test(token)) return undefined;
  const body = token.slice(INVITATION_TOKEN_PREFIX.length);
  const bytes = Buffer.from(body, 'base64url');
  if (bytes.length !== TOKEN_BYTES || bytes.toString('base64url') !== body) return undefined;
  return createHash('sha256').update(bytes).digest();
}
