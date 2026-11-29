// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The wallet proof on Postgres. Everything runs in the embed token's own
// tenant transaction, except the challenge rate limit, whose bucket is keyed
// by a digest and belongs to no tenant.

import { createHash } from 'node:crypto';

import {
  audit,
  mandates,
  payoutMethods,
  rateLimits,
  recipients,
  signingRequests,
  walletChallenges,
  type AccountParser,
  type Database,
} from '../db/index.js';
import { WALLET_CHALLENGE_LIMIT, type WalletProofStore } from './wallet-proof.js';

/** A bucket key names a digest of the method, so no id reaches the table. */
export function challengeBucketKey(methodId: string): string {
  return `wallet_challenge:${createHash('sha256').update(methodId).digest('hex')}`;
}

export function databaseWalletProofStore(db: Database, accounts: AccountParser): WalletProofStore {
  return {
    target: (tenant, recipientId, methodId) =>
      db.tenant(tenant).transaction(async (tx) => {
        const recipient = await recipients.get(tx, recipientId);
        const method = await payoutMethods.get(tx, methodId);
        if (recipient === undefined || method?.recipientId !== recipient.id) return undefined;
        return {
          recipient: {
            id: recipient.id,
            status: recipient.status,
            mandateId: recipient.mandateId,
            recipientRef: recipient.recipientRef,
          },
          method: {
            id: method.id,
            recipientId: method.recipientId,
            destination: method.destination,
          },
        };
      }),

    takeChallengeToken: async (methodId) => {
      const bucket = { key: challengeBucketKey(methodId), ...WALLET_CHALLENGE_LIMIT };
      const taken = await db.unscoped((tx) => rateLimits.take(tx, [bucket]));
      return taken.length === 1 && taken.every((t) => t.allowed);
    },

    createChallenge: (tenant, input) =>
      db.tenant(tenant).transaction((tx) => walletChallenges.create(tx, input)),

    consumeChallenge: (tenant, challengeId, methodId) =>
      db.tenant(tenant).transaction((tx) => walletChallenges.consume(tx, challengeId, methodId)),

    challenge: (tenant, challengeId) =>
      db.tenant(tenant).transaction((tx) => walletChallenges.get(tx, challengeId)),

    recordProof: (tenant, challengeId, proofSha256) =>
      db
        .tenant(tenant)
        .transaction((tx) => walletChallenges.recordProof(tx, challengeId, proofSha256)),

    recordDestination: async (tenant, methodId, check) => {
      await db.tenant(tenant).transaction((tx) => payoutMethods.recordCheck(tx, methodId, check));
    },

    accept: (tenant, input) =>
      db.tenant(tenant).transaction(async (tx) => {
        await payoutMethods.recordCheck(tx, input.methodId, { receivable: true });
        const verified = await payoutMethods.markVerified(tx, input.methodId);
        await walletChallenges.accept(tx, input.challengeId);
        if (verified) {
          // The token that carried the proof is the actor; who the person is
          // never goes in the log.
          await audit.record(tx, {
            action: 'identity.verification_completed',
            actor: { kind: 'token', id: input.actorId },
            metadata: { target_type: 'payout_method', target_id: input.methodId },
          });
        }
        return verified;
      }),

    mandate: (tenant, mandateId) =>
      db.tenant(tenant).transaction(async (tx) => {
        const found = await mandates.get(tx, mandateId);
        return found === undefined
          ? undefined
          : { id: found.id, network: found.network, contractAddress: found.contractAddress };
      }),

    saveSigningRequest: (tenant, request) =>
      db.tenant(tenant).transaction((tx) => signingRequests.create(tx, request, accounts)),
  };
}
