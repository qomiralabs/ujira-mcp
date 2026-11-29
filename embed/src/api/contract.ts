// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// What the widget reads from UJIRA's onboarding routes, checked before
// anything uses it. Built with the small validator build so the widget stays
// inside its budget. The wallet proof's shapes are in wallet-proof.ts.
//
// Objects are read leniently: a field the API adds later is dropped rather
// than refused, so a widget already on someone's page keeps working. The
// list of methods is read as plain names for the same reason: a method this
// widget does not offer is ignored, not an error.

import * as z from 'zod/mini';

/** The API's name for the one method this widget offers. */
export const WALLET_METHOD = 'stellar_wallet';

export const Text = z.string().check(z.minLength(1), z.maxLength(4_096));

/** What the widget needs to know before the first question. */
export const OnboardingSession = z.object({
  recipientId: Text,
  /** The network a wallet destination is on, such as stellar:testnet. */
  network: Text,
  /** The methods this recipient may be paid by. Empty while payouts to them are on hold. */
  methods: z.array(z.string().check(z.maxLength(64))).check(z.maxLength(10)),
  /** Addresses a payout would burn, such as the USDC issuer. Public data. */
  neverPayable: z.array(Text).check(z.maxLength(100)),
});
export type OnboardingSession = z.infer<typeof OnboardingSession>;

/** A saved wallet. It is saved unproven; the wallet proof comes next. */
export const SavedMethod = z.object({
  id: Text,
  method: z.literal(WALLET_METHOD),
  status: z.enum(['active', 'disabled']),
});
export type SavedMethod = z.infer<typeof SavedMethod>;

/**
 * The error envelope every UJIRA route answers with. `code` is what the
 * widget branches on; `reason` narrows a few codes; `requestId` is the
 * reference a person can quote when they ask for help.
 */
export const ErrorEnvelope = z.object({
  error: z.object({
    code: z.string().check(z.maxLength(64)),
    message: z.optional(z.string().check(z.maxLength(1_000))),
    reason: z.optional(z.string().check(z.maxLength(64))),
    requestId: z.optional(z.string().check(z.maxLength(128))),
  }),
});

/** The longest Retry-After the widget counts down from; past it, a plain "try again". */
export const MAX_RETRY_AFTER_SECONDS = 3_600;

/**
 * A refusal as the widget reads it: the HTTP status, the envelope's fields,
 * and how many seconds Retry-After said to wait, when it said.
 */
export const Problem = z.object({
  status: z.number(),
  code: z.string().check(z.maxLength(64)),
  reason: z.optional(z.string().check(z.maxLength(64))),
  requestId: z.optional(z.string().check(z.maxLength(128))),
  retryAfterSeconds: z.optional(z.int().check(z.minimum(1), z.maximum(MAX_RETRY_AFTER_SECONDS))),
});
export type Problem = z.infer<typeof Problem>;

/**
 * The reason sent with DESTINATION_INVALID when the address needs a memo. A
 * wallet payout never carries one, so money sent there would arrive without
 * saying whose it is.
 */
export const MEMO_UNSUPPORTED = 'MEMO_UNSUPPORTED';
