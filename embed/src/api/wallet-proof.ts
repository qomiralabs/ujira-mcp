// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The wallet proof: UJIRA hands the widget a message, the recipient's wallet
// signs it (SEP-53), and the signature goes back to mark the saved wallet
// verified. It moves no money.
//
// This is the one part of the widget's contract the server does not serve
// yet. Everything before it (the session and saving the wallet) runs against
// the live routes. Until the two routes below are live, a saved wallet stays
// unproven: the challenge call answers 404, and the proof step says it could
// not connect, offers to try again, and shows the reference of the refusal.
// When the server lands them, only this file and the fake's proof section
// should need to change, if the shapes differ from what is written here.

import * as z from 'zod/mini';

import type { Call } from './client.js';
import { Text } from './contract.js';

export const WalletChallenge = z.object({
  challengeId: Text,
  /** The exact text for the wallet to sign. */
  message: Text,
  nonce: Text,
  expiresAt: Text,
});
export type WalletChallenge = z.infer<typeof WalletChallenge>;

export const WalletProofAccepted = z.object({
  verificationId: Text,
  level: z.literal('wallet_signature'),
});
export type WalletProofAccepted = z.infer<typeof WalletProofAccepted>;

export interface WalletProof {
  challengeId: string;
  message: string;
  nonce: string;
  signature: string;
  /** The key that signed, when it is not the account's own. */
  signer?: string;
}

export interface WalletProofClient {
  createWalletChallenge(recipientId: string, methodId: string): Promise<WalletChallenge>;
  submitWalletProof(
    recipientId: string,
    methodId: string,
    proof: WalletProof,
  ): Promise<WalletProofAccepted>;
}

/** Why a wallet cannot receive yet, sent as the reason of DESTINATION_NOT_RECEIVABLE. */
export const RECEIVABILITY_REASONS = [
  'ACCOUNT_NOT_FOUND',
  'DESTINATION_IS_ISSUER',
  'NO_TRUSTLINE',
  'TRUSTLINE_NOT_AUTHORIZED',
  'TRUSTLINE_LIMIT',
] as const;
export type ReceivabilityReason = (typeof RECEIVABILITY_REASONS)[number];

export function isReceivabilityReason(text: string | undefined): text is ReceivabilityReason {
  return (RECEIVABILITY_REASONS as readonly (string | undefined)[]).includes(text);
}

/** The two proof calls for a saved method, over the client's own request function. */
export function walletProofRoutes(
  call: Call,
  methodPath: (id: string, methodId: string) => string,
): WalletProofClient {
  return {
    createWalletChallenge: (id, methodId) =>
      call(WalletChallenge, 'POST', `${methodPath(id, methodId)}/wallet-challenges`),
    // Built field by field, so nothing a caller adds to the proof is sent.
    submitWalletProof: (id, methodId, proof) =>
      call(WalletProofAccepted, 'POST', `${methodPath(id, methodId)}/wallet-proofs`, {
        challengeId: proof.challengeId,
        message: proof.message,
        nonce: proof.nonce,
        signature: proof.signature,
        ...(proof.signer === undefined ? {} : { signer: proof.signer }),
      }),
  };
}
