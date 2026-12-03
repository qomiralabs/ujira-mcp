// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// A recipient proves a saved wallet is theirs by signing a one time message
// with it (SEP-53), through the widget and on the widget's embed token.
// Ported in spirit from the monorepo's identity wallet proof, rebuilt on the
// sign in message format here.
//
// A challenge is spent before its signature is checked: a wrong signature, a
// lapsed challenge or a message that is not the one issued all use it up, and
// the widget asks for a new one. A signature that checks out is remembered by
// its hash, so when the wallet cannot receive yet (no account, no trustline)
// the recipient fixes that and sends the same proof again, without signing
// twice, for a day.
//
// The method is marked verified once, in the transaction that writes the audit
// entry for it. A proof sent again after that changes nothing and answers as
// it did. Then the mandate's allow_recipients request for the new destination
// is prepared for the owner to sign; that is best effort, since the proof
// stands either way and the owner can prepare it again from the dashboard.
//
// Log lines carry the request id and a reason code. Never the signature, the
// signed text, the nonce or the address.

import { createHash } from 'node:crypto';

import type { EmbedCaller } from '../auth/embed-auth.js';
import {
  createWalletMessage,
  parseWalletMessage,
  verifyWalletMessage,
  walletSignatureToBase64,
  WALLET_MESSAGE_TTL_MS,
  WalletMessageError,
} from '../auth/wallet-message.js';
import {
  callOptions,
  ChainError,
  PREPARE_TIMEOUT_MS,
  type ChainAdapter,
} from '../chain/adapter.js';
import type {
  NewSigningRequest,
  NewWalletChallenge,
  ProjectContext,
  RecipientStatus,
  SpentWalletChallenge,
  StorableCheck,
  StoredSigningRequest,
  WalletChallenge,
} from '../db/index.js';
import { EmbedError } from './embed.js';

/** How long a proven signature may be sent again while the wallet is made ready to receive. */
export const WALLET_PROOF_RESEND_MS = 24 * 60 * 60 * 1000;

/**
 * Per saved wallet: a burst of challenges, then one a second. Enough for a
 * person retrying, and a bound on rows for a token copied into a script.
 */
export const WALLET_CHALLENGE_LIMIT = { capacity: 10, refillPerSecond: 1 } as const;

export const WALLET_PROOF_REFUSALS = [
  'WALLET_PROOF_INVALID',
  'WALLET_PROOF_EXPIRED',
  'DESTINATION_NOT_RECEIVABLE',
] as const;
export type WalletProofRefusal = (typeof WALLET_PROOF_REFUSALS)[number];

/** Why a proof was refused, from a closed list, safe to send to the widget and to log. */
export type WalletProofReason =
  | 'CHALLENGE_UNKNOWN'
  | 'CHALLENGE_USED'
  | 'CHALLENGE_EXPIRED'
  | 'MESSAGE_MISMATCH'
  | 'ADDRESS_MISMATCH'
  | 'SIGNATURE_MALFORMED'
  | 'SIGNATURE_INVALID'
  | 'ACCOUNT_NOT_FOUND'
  | 'NO_TRUSTLINE'
  | 'MEMO_UNSUPPORTED';

export class WalletProofError extends Error {
  override readonly name = 'WalletProofError';

  constructor(
    readonly code: WalletProofRefusal,
    readonly reason: WalletProofReason,
    options: { cause?: unknown } = {},
  ) {
    super(`wallet proof refused: ${reason}`, options);
  }
}

/** The recipient and the saved wallet a challenge is for, read under the token's tenant. */
export interface ProofTarget {
  readonly recipient: {
    readonly id: string;
    readonly status: RecipientStatus;
    readonly mandateId: string;
    readonly recipientRef: string;
  };
  readonly method: {
    readonly id: string;
    readonly recipientId: string;
    readonly destination: string;
  };
}

export interface ProofMandate {
  readonly id: string;
  readonly network: string;
  readonly contractAddress: string;
}

/** What the proof needs from storage. The database implements it in wallet-proof-store.ts. */
export interface WalletProofStore {
  /** The recipient and its method, or undefined when either is not there or they do not belong together. */
  target(
    tenant: ProjectContext,
    recipientId: string,
    methodId: string,
  ): Promise<ProofTarget | undefined>;
  /** True when the method's challenge bucket gave a token. */
  takeChallengeToken(methodId: string): Promise<boolean>;
  createChallenge(tenant: ProjectContext, input: NewWalletChallenge): Promise<WalletChallenge>;
  consumeChallenge(
    tenant: ProjectContext,
    challengeId: string,
    methodId: string,
  ): Promise<SpentWalletChallenge | undefined>;
  challenge(tenant: ProjectContext, challengeId: string): Promise<WalletChallenge | undefined>;
  recordProof(tenant: ProjectContext, challengeId: string, proofSha256: string): Promise<boolean>;
  /** What the chain said about a destination that cannot receive yet. */
  recordDestination(tenant: ProjectContext, methodId: string, check: StorableCheck): Promise<void>;
  /**
   * In one transaction: records that the destination can receive, marks the
   * method verified if it is not, accepts the proof, and writes the audit
   * entry when this call verified the method. True when it did.
   */
  accept(
    tenant: ProjectContext,
    input: { readonly challengeId: string; readonly methodId: string; readonly actorId: string },
  ): Promise<boolean>;
  mandate(tenant: ProjectContext, mandateId: string): Promise<ProofMandate | undefined>;
  saveSigningRequest(
    tenant: ProjectContext,
    request: NewSigningRequest,
  ): Promise<StoredSigningRequest>;
}

export interface WalletProofInput {
  readonly challengeId: string;
  /** The text the wallet signed, as the widget sends it back. */
  readonly message: string;
  readonly nonce: string;
  /** As the wallet returned it: base64 from Freighter, hex from Albedo. */
  readonly signature: string;
  /** The key that signed, when the wallet says it was not the account's own. */
  readonly signer?: string | undefined;
}

export interface IssuedWalletChallenge {
  readonly challengeId: string;
  readonly message: string;
  readonly nonce: string;
  readonly expiresAt: Date;
}

export interface AcceptedWalletProof {
  /** The challenge whose proof verified the wallet. */
  readonly verificationId: string;
}

export interface WalletProofService {
  challenge(
    caller: EmbedCaller,
    recipientId: string,
    methodId: string,
  ): Promise<IssuedWalletChallenge>;
  prove(
    caller: EmbedCaller,
    recipientId: string,
    methodId: string,
    proof: WalletProofInput,
    correlationId: string,
  ): Promise<AcceptedWalletProof>;
}

export type WalletProofChain = Pick<
  ChainAdapter,
  'network' | 'parseAccount' | 'verifyWalletProof' | 'checkDestination' | 'prepareMandateAction'
>;

export interface WalletProofOptions {
  readonly store: WalletProofStore;
  readonly chain: WalletProofChain;
  /** The app origin the message names, such as https://ujira.co. */
  readonly origin: string;
  /** The asset a wallet must be able to take, as the adapter's destination check takes it. */
  readonly destinationAsset: string;
  /**
   * Bounds the destination check; the adapter's default when absent. Not the
   * allowlist prepare, which may send first and always gets PREPARE_TIMEOUT_MS.
   */
  readonly chainTimeoutMs?: number;
  readonly resendMs?: number;
  readonly log?: (line: string) => void;
  readonly now?: () => Date;
}

function tenantOf(caller: EmbedCaller): ProjectContext {
  return { principalId: caller.principalId, projectId: caller.projectId };
}

function refuse(code: WalletProofRefusal, reason: WalletProofReason, cause?: unknown): never {
  throw new WalletProofError(code, reason, cause === undefined ? {} : { cause });
}

// Over the raw 64 bytes, so the hex Albedo returns and the base64 Freighter
// returns of one signature are the same proof. Null when it is not a signature.
function proofSha256(signature: string): string | null {
  try {
    const base64 = walletSignatureToBase64(signature);
    return createHash('sha256').update(Buffer.from(base64, 'base64')).digest('hex');
  } catch (error) {
    if (error instanceof WalletMessageError) return null;
    throw error;
  }
}

// A chain error's code or a database's SQLSTATE, which say what went wrong
// without a message that could carry an address. Anything else reads as none.
function errorCode(error: unknown): string {
  const raw = (error as { code?: unknown } | null)?.code;
  return typeof raw === 'string' && /^[A-Z0-9_]{1,40}$/.test(raw) ? raw : 'none';
}

const SIGNATURE_REASONS: Readonly<Partial<Record<WalletMessageError['code'], WalletProofReason>>> =
  {
    ADDRESS_INVALID: 'ADDRESS_MISMATCH',
    ADDRESS_MISMATCH: 'ADDRESS_MISMATCH',
    SIGNATURE_MALFORMED: 'SIGNATURE_MALFORMED',
    SIGNATURE_INVALID: 'SIGNATURE_INVALID',
  };

const NOT_RECEIVABLE: Readonly<
  Record<'NO_ACCOUNT' | 'NO_TRUSTLINE' | 'NEEDS_MEMO', WalletProofReason>
> = {
  NO_ACCOUNT: 'ACCOUNT_NOT_FOUND',
  NO_TRUSTLINE: 'NO_TRUSTLINE',
  NEEDS_MEMO: 'MEMO_UNSUPPORTED',
};

export function createWalletProofService(o: WalletProofOptions): WalletProofService {
  const log = o.log ?? (() => undefined);
  const now = o.now ?? (() => new Date());
  const resendMs = o.resendMs ?? WALLET_PROOF_RESEND_MS;
  const origin = new URL(o.origin).origin;
  const call = (correlationId: string) => callOptions(correlationId, o.chainTimeoutMs);

  // The recipient the token was made for, and only that one, and a method of
  // that recipient. Anything else reads as not there.
  async function target(
    caller: EmbedCaller,
    recipientId: string,
    methodId: string,
  ): Promise<ProofTarget> {
    if (recipientId !== caller.recipientId) {
      throw new EmbedError('RECIPIENT_NOT_FOUND', 'no such recipient for this token');
    }
    const found = await o.store.target(tenantOf(caller), recipientId, methodId);
    if (found === undefined) {
      throw new EmbedError('METHOD_NOT_FOUND', 'no such payout method for this recipient');
    }
    if (found.recipient.status === 'suspended') {
      throw new EmbedError('RECIPIENT_SUSPENDED', 'payouts to this recipient are on hold');
    }
    return found;
  }

  // The proof must carry back exactly the text that was issued, and the nonce in it.
  function sameText(issued: string, proof: WalletProofInput): void {
    if (proof.message !== issued) refuse('WALLET_PROOF_INVALID', 'MESSAGE_MISMATCH');
    if (parseWalletMessage(issued).nonce !== proof.nonce) {
      refuse('WALLET_PROOF_INVALID', 'MESSAGE_MISMATCH');
    }
  }

  async function checkSignature(
    issued: string,
    destination: string,
    proof: WalletProofInput,
  ): Promise<void> {
    if (proof.signer !== undefined) {
      // Only the account's own key is checked here. A wallet that signed with
      // another key signed for another address.
      let signer: string;
      try {
        signer = o.chain.parseAccount(proof.signer);
      } catch (error) {
        refuse('WALLET_PROOF_INVALID', 'ADDRESS_MISMATCH', error);
      }
      if (signer !== destination) refuse('WALLET_PROOF_INVALID', 'ADDRESS_MISMATCH');
    }
    try {
      await verifyWalletMessage(
        {
          message: issued,
          address: destination,
          signature: proof.signature,
          expected: { purpose: 'recipient_wallet', origin },
          now: now(),
        },
        // The challenge row was spent atomically before this, which is the
        // single use guarantee; the nonce inside it needs no second store.
        { verifier: o.chain, nonces: { consume: () => Promise.resolve(true) } },
      );
    } catch (error) {
      if (!(error instanceof WalletMessageError)) throw error;
      if (error.code === 'MESSAGE_EXPIRED') refuse('WALLET_PROOF_EXPIRED', 'CHALLENGE_EXPIRED');
      refuse('WALLET_PROOF_INVALID', SIGNATURE_REASONS[error.code] ?? 'MESSAGE_MISMATCH', error);
    }
  }

  async function destinationCheck(destination: string, correlationId: string) {
    try {
      return await o.chain.checkDestination(destination, o.destinationAsset, call(correlationId));
    } catch (error) {
      if (
        error instanceof ChainError &&
        (error.code === 'TIMEOUT' || error.code === 'UNAVAILABLE')
      ) {
        throw new EmbedError('CHAIN_UNAVAILABLE', 'the chain did not answer in time', {
          cause: error,
        });
      }
      throw error;
    }
  }

  // Prepares what the owner signs to put the proven wallet on the mandate's
  // allowlist. The proof is already recorded, so a failure here is logged and
  // not passed on to the recipient, who has nothing to do about it.
  async function prepareAllowlist(
    tenant: ProjectContext,
    found: ProofTarget,
    correlationId: string,
  ): Promise<void> {
    try {
      const mandate = await o.store.mandate(tenant, found.recipient.mandateId);
      if (mandate === undefined || mandate.network !== o.chain.network) {
        log(`event=wallet_allowlist_skipped correlationId=${correlationId} reason=network`);
        return;
      }
      const request = await o.chain.prepareMandateAction(
        mandate.contractAddress,
        {
          kind: 'allow_recipients',
          entries: [
            { recipientRef: found.recipient.recipientRef, destination: found.method.destination },
          ],
        },
        callOptions(correlationId, PREPARE_TIMEOUT_MS),
      );
      const stored = await o.store.saveSigningRequest(tenant, {
        mandateId: mandate.id,
        action: request.action,
        network: request.network,
        signer: request.signer,
        envelope: request.xdr,
        summary: request.summary,
        expiresAt: new Date(request.expiresAt),
      });
      log(
        `event=wallet_allowlist_prepared correlationId=${correlationId} signingRequest=${stored.id}`,
      );
    } catch (error) {
      const name = error instanceof Error ? error.name : 'unknown';
      log(
        `event=wallet_allowlist_prepare_failed correlationId=${correlationId} error=${name} code=${errorCode(error)}`,
      );
    }
  }

  // The signature is good; what is left is whether the wallet can be paid.
  async function settle(
    caller: EmbedCaller,
    found: ProofTarget,
    challengeId: string,
    correlationId: string,
  ): Promise<AcceptedWalletProof> {
    const tenant = tenantOf(caller);
    const answer = await destinationCheck(found.method.destination, correlationId);
    if (!answer.receivable) {
      if (answer.reason !== 'NEEDS_MEMO') {
        await o.store.recordDestination(tenant, found.method.id, {
          receivable: false,
          reason: answer.reason,
        });
      }
      const reason = NOT_RECEIVABLE[answer.reason];
      log(`event=wallet_proof_waiting correlationId=${correlationId} reason=${reason}`);
      refuse('DESTINATION_NOT_RECEIVABLE', reason);
    }
    const verified = await o.store.accept(tenant, {
      challengeId,
      methodId: found.method.id,
      actorId: caller.sessionId,
    });
    log(`event=wallet_verified correlationId=${correlationId} first=${String(verified)}`);
    if (verified) await prepareAllowlist(tenant, found, correlationId);
    return { verificationId: challengeId };
  }

  // The challenge was spent already: by this same proof, which may be sent
  // again, or by an earlier attempt, which may not.
  async function again(
    caller: EmbedCaller,
    found: ProofTarget,
    proof: WalletProofInput,
    correlationId: string,
  ): Promise<AcceptedWalletProof> {
    const challenge = await o.store.challenge(tenantOf(caller), proof.challengeId);
    if (challenge?.payoutMethodId !== found.method.id) {
      refuse('WALLET_PROOF_INVALID', 'CHALLENGE_UNKNOWN');
    }
    const hash = proofSha256(proof.signature);
    if (
      challenge.proofSha256 === null ||
      challenge.provenAt === null ||
      hash !== challenge.proofSha256 ||
      proof.message !== challenge.message
    ) {
      refuse('WALLET_PROOF_EXPIRED', 'CHALLENGE_USED');
    }
    sameText(challenge.message, proof);
    // Already the proof that verified this wallet: answered as before, and
    // nothing is written twice.
    if (challenge.acceptedAt !== null) return { verificationId: challenge.id };
    if (now().getTime() >= challenge.provenAt.getTime() + resendMs) {
      refuse('WALLET_PROOF_EXPIRED', 'CHALLENGE_EXPIRED');
    }
    return settle(caller, found, challenge.id, correlationId);
  }

  return {
    async challenge(caller, recipientId, methodId) {
      const found = await target(caller, recipientId, methodId);
      if (!(await o.store.takeChallengeToken(found.method.id))) {
        throw new EmbedError('RATE_LIMITED', 'too many challenges for this wallet');
      }
      const issuedAt = now();
      const { message, text } = createWalletMessage({
        purpose: 'recipient_wallet',
        origin,
        address: found.method.destination,
        now: issuedAt,
      });
      const row = await o.store.createChallenge(tenantOf(caller), {
        payoutMethodId: found.method.id,
        message: text,
        lifetimeSeconds: WALLET_MESSAGE_TTL_MS / 1000,
      });
      // The database clock decides when the row lapses and the text names its
      // own expiry; the earlier of the two is the one the person can rely on.
      const expiresAt = Math.min(row.expiresAt.getTime(), Date.parse(message.expiresAt));
      return {
        challengeId: row.id,
        message: text,
        nonce: message.nonce,
        expiresAt: new Date(expiresAt),
      };
    },

    async prove(caller, recipientId, methodId, proof, correlationId) {
      const found = await target(caller, recipientId, methodId);
      const tenant = tenantOf(caller);
      const spent = await o.store.consumeChallenge(tenant, proof.challengeId, found.method.id);
      if (spent === undefined) return again(caller, found, proof, correlationId);
      try {
        if (!spent.live) refuse('WALLET_PROOF_EXPIRED', 'CHALLENGE_EXPIRED');
        sameText(spent.message, proof);
        await checkSignature(spent.message, found.method.destination, proof);
      } catch (error) {
        if (error instanceof WalletProofError) {
          log(`event=wallet_proof_refused correlationId=${correlationId} reason=${error.reason}`);
        }
        throw error;
      }
      const hash = proofSha256(proof.signature);
      /* v8 ignore next -- checkSignature refuses any signature that does not hash. */
      if (hash === null) refuse('WALLET_PROOF_INVALID', 'SIGNATURE_MALFORMED');
      await o.store.recordProof(tenant, proof.challengeId, hash);
      return settle(caller, found, proof.challengeId, correlationId);
    },
  };
}
