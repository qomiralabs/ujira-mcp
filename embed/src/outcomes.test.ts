// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import { describe, expect, it } from 'vitest';

import { ApiProblem, ApiUnreachable } from './api/client.js';
import { MEMO_UNSUPPORTED } from './api/contract.js';
import { RECEIVABILITY_REASONS } from './api/wallet-proof.js';
import {
  afterChallengeFailed,
  afterLoadFailed,
  afterProofFailed,
  afterSaveFailed,
  receivabilityMessage,
} from './outcomes.js';

const REQUEST = 'b1946ac9-2f0c-4a1e-9d3f-0f5d2a6c7e11';

function refused(status: number, code: string, reason?: string): ApiProblem {
  return new ApiProblem({
    status,
    code,
    requestId: REQUEST,
    ...(reason === undefined ? {} : { reason }),
  });
}

describe('a refused save', () => {
  it('stops the flow when the token is refused, keeping the reference', () => {
    expect(afterSaveFailed(refused(401, 'TOKEN_INVALID'))).toEqual({
      kind: 'expired',
      reference: REQUEST,
    });
  });

  it('says an address that needs a memo is not one a payout can reach', () => {
    expect(afterSaveFailed(refused(422, 'DESTINATION_INVALID', MEMO_UNSUPPORTED))).toEqual({
      kind: 'message',
      key: 'destination.needsMemo',
      reference: REQUEST,
    });
  });

  it('says the address cannot receive for any other refusal of it', () => {
    expect(afterSaveFailed(refused(422, 'DESTINATION_INVALID'))).toEqual({
      kind: 'message',
      key: 'destination.refused',
      reference: REQUEST,
    });
  });

  it('says payouts are on hold when the recipient is', () => {
    expect(afterSaveFailed(refused(403, 'FORBIDDEN'))).toMatchObject({ key: 'widget.closed' });
  });

  it('asks to try again when UJIRA is busy, and without a reference when nothing answered', () => {
    for (const [status, code] of [
      [503, 'CHAIN_UNAVAILABLE'],
      [503, 'DB_UNAVAILABLE'],
      [429, 'RATE_LIMITED'],
      [500, 'INTERNAL'],
    ] as const) {
      expect(afterSaveFailed(refused(status, code)), code).toEqual({
        kind: 'message',
        key: 'widget.saveFailed',
        reference: REQUEST,
      });
    }
    expect(afterSaveFailed(new ApiUnreachable('offline'))).toEqual({
      kind: 'message',
      key: 'widget.saveFailed',
      reference: '',
    });
  });

  it('says how many seconds to wait when UJIRA is taking too many requests', () => {
    const limited = (seconds: number) =>
      new ApiProblem({
        status: 429,
        code: 'RATE_LIMITED',
        requestId: REQUEST,
        retryAfterSeconds: seconds,
      });
    expect(afterSaveFailed(limited(30))).toEqual({
      kind: 'message',
      key: 'widget.rateLimited',
      values: { seconds: '30' },
      reference: REQUEST,
    });
    expect(afterSaveFailed(limited(1))).toEqual({
      kind: 'message',
      key: 'widget.rateLimited.one',
      reference: REQUEST,
    });
    expect(afterChallengeFailed(limited(12))).toMatchObject({
      key: 'widget.rateLimited',
      values: { seconds: '12' },
    });
    expect(afterProofFailed(limited(12))).toMatchObject({
      key: 'widget.rateLimited',
      values: { seconds: '12' },
    });
    expect(afterLoadFailed(limited(5))).toEqual({
      key: 'widget.rateLimited',
      values: { seconds: '5' },
    });
  });

  it('only counts seconds for a rate limit, and only when UJIRA said how long', () => {
    const busy = new ApiProblem({ status: 503, code: 'DB_UNAVAILABLE', retryAfterSeconds: 5 });
    expect(afterSaveFailed(busy)).toMatchObject({ key: 'widget.saveFailed' });
    expect(afterLoadFailed(busy)).toEqual({ key: 'widget.loadFailed' });
    expect(afterLoadFailed(refused(429, 'RATE_LIMITED'))).toEqual({ key: 'widget.loadFailed' });
    expect(afterLoadFailed(new ApiUnreachable('offline'))).toEqual({ key: 'widget.loadFailed' });
  });

  it('reads a problem by shape, from a client built from another copy of this code', () => {
    const foreign = { problem: { status: 401, code: 'TOKEN_INVALID', requestId: 'r-9' } };
    expect(afterSaveFailed(foreign)).toEqual({ kind: 'expired', reference: 'r-9' });
  });
});

describe('a message to sign that could not be had', () => {
  it('says the address is saved when UJIRA refused, with the reference', () => {
    expect(afterChallengeFailed(refused(404, 'NOT_FOUND'))).toEqual({
      kind: 'message',
      key: 'prove.unavailable',
      reference: REQUEST,
    });
  });

  it('says it could not connect when nothing answered', () => {
    expect(afterChallengeFailed(new ApiUnreachable('offline'))).toEqual({
      kind: 'message',
      key: 'widget.loadFailed',
      reference: '',
    });
  });

  it('stops the flow when the token is refused', () => {
    expect(afterChallengeFailed(refused(401, 'TOKEN_INVALID'))).toMatchObject({
      kind: 'expired',
    });
  });
});

describe('a refused proof', () => {
  it('has words for every reason a wallet cannot receive', () => {
    for (const reason of RECEIVABILITY_REASONS) {
      const outcome = afterProofFailed(refused(422, 'DESTINATION_NOT_RECEIVABLE', reason));
      expect(outcome).toEqual({
        kind: 'message',
        key: receivabilityMessage(reason),
        reference: REQUEST,
      });
    }
  });

  it('falls back to plain words for a reason it does not know', () => {
    expect(
      afterProofFailed(refused(422, 'DESTINATION_NOT_RECEIVABLE', 'SOMETHING_NEW')),
    ).toMatchObject({ key: 'destination.refused' });
  });

  it('names a bad, an expired and a foreign signature, by the reasons the server gives', () => {
    for (const reason of [undefined, 'SIGNATURE_INVALID', 'MESSAGE_MISMATCH']) {
      expect(afterProofFailed(refused(422, 'WALLET_PROOF_INVALID', reason))).toMatchObject({
        key: 'prove.invalid',
      });
    }
    expect(afterProofFailed(refused(422, 'WALLET_PROOF_EXPIRED', 'CHALLENGE_USED'))).toMatchObject({
      key: 'prove.expired',
    });
    expect(
      afterProofFailed(refused(422, 'WALLET_PROOF_INVALID', 'ADDRESS_MISMATCH')),
    ).toMatchObject({ key: 'receive.signerNotAuthorized' });
    expect(afterProofFailed(refused(403, 'FORBIDDEN'))).toMatchObject({ key: 'widget.closed' });
    expect(afterProofFailed(refused(401, 'TOKEN_INVALID'))).toMatchObject({ kind: 'expired' });
    expect(afterProofFailed(new Error('boom'))).toEqual({
      kind: 'message',
      key: 'widget.saveFailed',
      reference: '',
    });
  });
});
