// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// A signing secret is sealed under the key encryption key with the tenant, the
// endpoint and the secret's own ref bound in as associated data, so a sealed
// secret copied onto another endpoint's row, or another project's, does not
// open there. The plain secret exists in memory twice: when it is made, for
// the one answer that shows it, and in the worker for as long as it takes to
// sign a delivery. It is never stored, logged or put in an error.

import { randomUUID } from 'node:crypto';

import type { ProjectContext, SealedWebhookSecret } from '../db/index.js';
import { SealError, type Sealer } from '../keys/sealer.js';
import { generateSigningSecret } from './signing.js';

export function webhookSecretAssociatedData(
  context: ProjectContext,
  endpointId: string,
  secretRef: string,
): string {
  return `ujira/webhook-secret/v1:${context.principalId}:${context.projectId}:${endpointId}:${secretRef}`;
}

export interface NewSigningSecret {
  /** Shown to the person once, then dropped. */
  readonly secret: string;
  readonly sealed: SealedWebhookSecret;
}

/** A fresh secret for the endpoint, under a ref of its own. */
export function newSigningSecret(
  sealer: Sealer,
  context: ProjectContext,
  endpointId: string,
): NewSigningSecret {
  const secret = generateSigningSecret();
  const secretRef = `whsr_${randomUUID()}`;
  const plain = Buffer.from(secret, 'utf8');
  try {
    const box = sealer.seal(plain, webhookSecretAssociatedData(context, endpointId, secretRef));
    return { secret, sealed: { secretRef, ciphertext: box.ciphertext, nonce: box.nonce } };
  } finally {
    plain.fill(0);
  }
}

export class WebhookSecretError extends Error {
  override readonly name = 'WebhookSecretError';
  readonly code = 'SECRET_UNREADABLE';

  constructor(options: { cause?: unknown } = {}) {
    super(
      'the webhook signing secret does not open under this key encryption key',
      options.cause === undefined ? undefined : { cause: options.cause },
    );
  }
}

/** The plain secret. The context, not the row, names the tenant it must have been sealed for. */
export function openSigningSecret(
  sealer: Sealer,
  context: ProjectContext,
  endpointId: string,
  sealed: SealedWebhookSecret,
): string {
  let plain: Buffer;
  try {
    plain = sealer.open(
      { ciphertext: sealed.ciphertext, nonce: sealed.nonce },
      webhookSecretAssociatedData(context, endpointId, sealed.secretRef),
    );
  } catch (error) {
    if (error instanceof SealError) throw new WebhookSecretError({ cause: error });
    throw error;
  }
  try {
    return plain.toString('utf8');
  } finally {
    plain.fill(0);
  }
}
