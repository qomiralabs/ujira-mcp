// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Step up: a fresh signature from the signed in wallet before a change that
// decides who may act, such as inviting someone or changing a role. A session
// cookie can be lifted from a browser; the wallet's key cannot, so asking for
// the key again within a few minutes keeps a stolen session from handing out
// access.
//
// The flow is sign in's: a one time challenge for the session's own wallet,
// spent before its signature is checked, so a wrong signature uses it up. The
// message names its purpose, so a sign in signature cannot stand in for a
// step up and the other way round. A good signature stamps the session; a
// sensitive route then asks whether the stamp is recent, by the database
// clock.
//
// Log lines carry the request id, the member id and a reason code. Never the
// token, its hash, the signature, the signed text or the wallet address.

import { createHash } from 'node:crypto';

import type { RateLimitBucket, SecurityEventKind } from '../db/index.js';
import type { ActiveSession } from './sign-in.js';
import {
  createWalletMessage,
  verifyWalletMessage,
  WALLET_MESSAGE_TTL_MS,
  WalletMessageError,
  type WalletProofVerifier,
} from './wallet-message.js';

/** How long a step up lets sensitive changes through. */
export const STEP_UP_WINDOW_SECONDS = 5 * 60;

const CHALLENGE_TTL_SECONDS = WALLET_MESSAGE_TTL_MS / 1000;

/** As sign in: a burst per person, and a slower one per client address. */
export const STEP_UP_LIMITS = {
  challengePerMember: { capacity: 5, refillPerSecond: 1 },
  challengePerClient: { capacity: 20, refillPerSecond: 1 },
  confirmPerMember: { capacity: 5, refillPerSecond: 1 },
} as const;

/** What step up needs from storage. The database implements it in postgres-store.ts. */
export interface StepUpStore {
  /** True when every bucket gave a token; none is taken otherwise. */
  takeTokens(buckets: readonly RateLimitBucket[]): Promise<boolean>;
  createChallenge(input: {
    readonly walletAddress: string;
    readonly message: string;
    readonly ttlSeconds: number;
  }): Promise<{ readonly challengeId: string; readonly expiresAt: Date }>;
  /** Spends the challenge; the signed text, or undefined if unknown, spent, lapsed or another wallet's. */
  consumeChallenge(challengeId: string, walletAddress: string): Promise<string | undefined>;
  /** Stamps a live session; false when it is not live. */
  markSteppedUp(tokenSha256: Buffer): Promise<boolean>;
  /** Whether the live session was stamped within the last so many seconds. */
  steppedUpWithin(tokenSha256: Buffer, seconds: number): Promise<boolean>;
  recordSecurityEvent(kind: SecurityEventKind): Promise<void>;
}

export type StepUpErrorCode = 'RATE_LIMITED' | 'STEP_UP_FAILED' | 'STEP_UP_REQUIRED';

/** A refusal the API answers with a fixed message; the reason is never shown to the caller. */
export class StepUpError extends Error {
  readonly code: StepUpErrorCode;

  constructor(code: StepUpErrorCode, message: string) {
    super(message);
    this.name = 'StepUpError';
    this.code = code;
  }
}

export interface StepUpOptions {
  readonly store: StepUpStore;
  readonly verifier: WalletProofVerifier;
  /** The app origin every challenge names, such as https://ujira.co. */
  readonly origin: string;
  readonly log?: (line: string) => void;
  readonly now?: () => Date;
  /** STEP_UP_WINDOW_SECONDS when left out. */
  readonly windowSeconds?: number;
}

export interface StepUpChallenge {
  readonly challengeId: string;
  readonly message: string;
  readonly expiresAt: string;
}

function bucket(
  kind: string,
  subject: string,
  limit: { readonly capacity: number; readonly refillPerSecond: number },
): RateLimitBucket {
  const digest = createHash('sha256').update(`${kind}\n${subject}`).digest('hex');
  return { key: `${kind}:${digest}`, ...limit };
}

export class StepUp {
  private readonly log: (line: string) => void;
  private readonly now: () => Date;
  readonly windowSeconds: number;

  constructor(private readonly o: StepUpOptions) {
    this.log = o.log ?? (() => undefined);
    this.now = o.now ?? (() => new Date());
    this.windowSeconds = o.windowSeconds ?? STEP_UP_WINDOW_SECONDS;
  }

  private async limit(buckets: readonly RateLimitBucket[]): Promise<void> {
    if (!(await this.o.store.takeTokens(buckets))) {
      throw new StepUpError('RATE_LIMITED', 'Too many step up attempts');
    }
  }

  /** A one time message for the session's own wallet to sign. */
  async challenge(session: ActiveSession, client: string): Promise<StepUpChallenge> {
    await this.limit([
      bucket('stepup_member', session.memberId, STEP_UP_LIMITS.challengePerMember),
      bucket('stepup_client', client, STEP_UP_LIMITS.challengePerClient),
    ]);
    const { message, text } = createWalletMessage({
      purpose: 'step_up',
      origin: this.o.origin,
      address: session.walletAddress,
      now: this.now(),
    });
    const created = await this.o.store.createChallenge({
      walletAddress: session.walletAddress,
      message: text,
      ttlSeconds: CHALLENGE_TTL_SECONDS,
    });
    const expiresAt = Math.min(created.expiresAt.getTime(), Date.parse(message.expiresAt));
    return {
      challengeId: created.challengeId,
      message: text,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  /**
   * Checks the signed challenge and stamps the session. Every refusal is
   * STEP_UP_FAILED, whatever the reason, so a caller learns nothing from it.
   * Returns when the step up lapses.
   */
  async confirm(
    session: ActiveSession,
    input: { readonly challengeId: string; readonly signature: string },
    requestId: string,
  ): Promise<{ readonly validUntil: Date }> {
    await this.limit([
      bucket('stepup_confirm_member', session.memberId, STEP_UP_LIMITS.confirmPerMember),
    ]);
    const signed = await this.o.store.consumeChallenge(input.challengeId, session.walletAddress);
    if (signed === undefined) {
      this.log(`event=step_up_refused requestId=${requestId} reason=CHALLENGE_UNUSABLE`);
      throw new StepUpError('STEP_UP_FAILED', 'The step up did not hold');
    }
    try {
      await verifyWalletMessage(
        {
          message: signed,
          address: session.walletAddress,
          signature: input.signature,
          expected: { purpose: 'step_up', origin: this.o.origin },
          now: this.now(),
        },
        // Spent atomically just above, which is the single use guarantee.
        { verifier: this.o.verifier, nonces: { consume: () => Promise.resolve(true) } },
      );
    } catch (error) {
      if (!(error instanceof WalletMessageError)) throw error;
      // Someone holding the session but not the key: worth a record.
      await this.o.store.recordSecurityEvent('mfa_failed');
      this.log(
        `event=security_event kind=step_up_failed requestId=${requestId} member=${session.memberId} reason=${error.code}`,
      );
      throw new StepUpError('STEP_UP_FAILED', 'The step up did not hold');
    }
    if (!(await this.o.store.markSteppedUp(session.tokenSha256))) {
      throw new StepUpError('STEP_UP_FAILED', 'The step up did not hold');
    }
    this.log(`event=stepped_up requestId=${requestId} member=${session.memberId}`);
    return { validUntil: new Date(this.now().getTime() + this.windowSeconds * 1000) };
  }

  /** Refuses with STEP_UP_REQUIRED unless the session stepped up within the window. */
  async require(session: ActiveSession): Promise<void> {
    if (!(await this.o.store.steppedUpWithin(session.tokenSha256, this.windowSeconds))) {
      throw new StepUpError('STEP_UP_REQUIRED', 'Confirm this change with your wallet first');
    }
  }
}
