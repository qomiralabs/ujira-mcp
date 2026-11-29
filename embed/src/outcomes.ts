// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// What the widget does when UJIRA refuses an answer: which step the person
// lands on, the words they read there, and the reference UJIRA gave the
// refusal, which they can quote when they ask for help. Pure, so every
// refusal the API can give is tested without a browser.
//
// The codes are the live API's: DESTINATION_INVALID, with the reason
// MEMO_UNSUPPORTED when the address needs a memo; FORBIDDEN while payouts to
// the recipient are on hold; and the busy answers (CHAIN_UNAVAILABLE,
// DB_UNAVAILABLE, RATE_LIMITED), which are worth another try. RATE_LIMITED
// with a Retry-After says how many seconds to wait, wherever it comes.

import { isExpiry, problemOf, referenceOf } from './api/client.js';
import { MEMO_UNSUPPORTED } from './api/contract.js';
import {
  isReceivabilityReason,
  SIGNER_MISMATCH,
  type ReceivabilityReason,
} from './api/wallet-proof.js';
import type { MessageKey } from './i18n/catalogue.js';

/** The embed token is no longer good, so nothing more can be saved. */
export interface Expired {
  kind: 'expired';
  reference: string;
}

/** Words to show, with the values for their placeholders when they have any. */
export interface Message {
  key: MessageKey;
  values?: Readonly<Record<string, string>>;
}

export interface Shown extends Message {
  kind: 'message';
  /** UJIRA's reference for the refusal, or empty when the request never got an answer. */
  reference: string;
}

function expired(error: unknown): Expired {
  return { kind: 'expired', reference: referenceOf(error) };
}

function shown(message: MessageKey | Message, error: unknown): Shown {
  const words = typeof message === 'string' ? { key: message } : message;
  return { kind: 'message', ...words, reference: referenceOf(error) };
}

/** How long to wait, when UJIRA refused for too many requests and said. */
function waitMessage(error: unknown): Message | undefined {
  const problem = problemOf(error);
  const seconds = problem?.retryAfterSeconds;
  if (problem?.code !== 'RATE_LIMITED' || seconds === undefined) return undefined;
  if (seconds === 1) return { key: 'widget.rateLimited.one' };
  return { key: 'widget.rateLimited', values: { seconds: String(seconds) } };
}

/** The session could not be had, so the widget offers to try again. */
export function afterLoadFailed(error: unknown): Message {
  return waitMessage(error) ?? { key: 'widget.loadFailed' };
}

/** A refused save keeps the person on the address step, with the reason. */
export function afterSaveFailed(error: unknown): Expired | Shown {
  if (isExpiry(error)) return expired(error);
  const wait = waitMessage(error);
  if (wait !== undefined) return shown(wait, error);
  const problem = problemOf(error);
  switch (problem?.code) {
    case 'DESTINATION_INVALID':
      return shown(
        problem.reason === MEMO_UNSUPPORTED ? 'destination.needsMemo' : 'destination.refused',
        error,
      );
    case 'FORBIDDEN':
      return shown('widget.closed', error);
    default:
      return shown('widget.saveFailed', error);
  }
}

/** The message to sign could not be had. The address is saved either way. */
export function afterChallengeFailed(error: unknown): Expired | Shown {
  if (isExpiry(error)) return expired(error);
  const wait = waitMessage(error);
  if (wait !== undefined) return shown(wait, error);
  return shown(problemOf(error) === undefined ? 'widget.loadFailed' : 'prove.unavailable', error);
}

const NOT_RECEIVABLE: Readonly<Record<ReceivabilityReason, MessageKey>> = {
  ACCOUNT_NOT_FOUND: 'receive.accountNotFound',
  NO_TRUSTLINE: 'receive.noTrustline',
  // The wallet started asking for a memo after it was saved; a payout sends none.
  MEMO_UNSUPPORTED: 'destination.needsMemo',
};

export function receivabilityMessage(reason: ReceivabilityReason): MessageKey {
  return NOT_RECEIVABLE[reason];
}

/** Where a refused wallet proof leaves the person: on the same step, told why. */
export function afterProofFailed(error: unknown): Expired | Shown {
  if (isExpiry(error)) return expired(error);
  const wait = waitMessage(error);
  if (wait !== undefined) return shown(wait, error);
  const problem = problemOf(error);
  switch (problem?.code) {
    case 'DESTINATION_NOT_RECEIVABLE': {
      const reason = problem.reason;
      return shown(
        isReceivabilityReason(reason) ? NOT_RECEIVABLE[reason] : 'destination.refused',
        error,
      );
    }
    case 'WALLET_PROOF_INVALID':
      return shown(
        problem.reason === SIGNER_MISMATCH ? 'receive.signerNotAuthorized' : 'prove.invalid',
        error,
      );
    case 'WALLET_PROOF_EXPIRED':
      return shown('prove.expired', error);
    case 'FORBIDDEN':
      return shown('widget.closed', error);
    default:
      return shown('widget.saveFailed', error);
  }
}
