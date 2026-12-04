// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Self Pre-KYC settings. There is one flow per Self environment, and its
// rules are fixed here rather than configured: an adult, OFAC screened,
// nothing revealed to UJIRA, high security, results to our backend. Only the
// excluded countries are set by whoever runs compliance.
//
// Self is off until its account exists: with none of its variables set, the
// webhook answers as if there were no such route and the dashboard says Self
// is coming. Half a configuration refuses to start, so a missing secret is
// found at deploy time, not by the first recipient.
//
// The nullifier key is its own secret rather than one derived from the key
// encryption key: the HMACs it makes live for a year, and rotating the key
// encryption key must not make a person verified last month look new.
//
// No message here repeats a value, since a secret pasted into the wrong
// variable is still a secret.

import { z } from 'zod';

import { EngineError } from '../../errors.js';

export const SELF_ENVIRONMENTS = ['test', 'live'] as const;
export type SelfEnvironment = (typeof SELF_ENVIRONMENTS)[number];

/** How long a verified Self result counts, from the time Self completed it. */
export const SELF_VERIFICATION_VALIDITY_MS = 365 * 24 * 60 * 60 * 1000;
export const SELF_SESSION_TTL_SECONDS = 1_800;

export const SELF_VARIABLES = {
  environment: 'UJIRA_SELF_ENVIRONMENT',
  flowId: 'UJIRA_SELF_FLOW_ID',
  flowVersion: 'UJIRA_SELF_FLOW_VERSION',
  excludedCountries: 'UJIRA_SELF_EXCLUDED_COUNTRIES',
  webhookSecret: 'UJIRA_SELF_WEBHOOK_SECRET',
  nullifierKey: 'UJIRA_SELF_NULLIFIER_KEY',
} as const;

export const selfConfigSchema = z.strictObject({
  environment: z.enum(SELF_ENVIRONMENTS).default('test'),
  flowId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  flowVersion: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
  excludedCountries: z
    .array(z.string().regex(/^[A-Z]{2}$/))
    .max(250)
    .default([]),
  /** How far a webhook's signed time may be from ours before it is refused as a replay. */
  webhookToleranceSeconds: z.int().min(30).max(900).default(300),
  callTimeoutMs: z.int().min(100).max(60_000).default(5_000),
});

export type SelfConfig = z.output<typeof selfConfigSchema>;

/** What the session asks Self to check. Fixed: these are the compliance rules. */
export interface SelfFlowRules {
  readonly minimumAge: 18;
  readonly ofac: true;
  readonly excludedCountries: readonly string[];
  readonly reveals: readonly [];
  readonly security: 'high';
  readonly mode: 'backend';
}

export function selfFlowRules(config: SelfConfig): SelfFlowRules {
  return {
    minimumAge: 18,
    ofac: true,
    excludedCountries: [...config.excludedCountries],
    reveals: [],
    security: 'high',
    mode: 'backend',
  };
}

/** The Self environment a network may use: test on testnet, live only on pubnet. */
export function selfEnvironmentFor(network: 'testnet' | 'pubnet'): SelfEnvironment {
  return network === 'pubnet' ? 'live' : 'test';
}

export type SelfSettings =
  | { readonly enabled: false }
  | {
      readonly enabled: true;
      readonly config: SelfConfig;
      /** Every secret a delivery may be signed with; two while one is rotated. */
      readonly webhookSecrets: readonly Buffer[];
      readonly nullifierKey: Buffer;
    };

type Env = Readonly<Record<string, string | undefined>>;

const KEY_FORMAT = 'must be at least 32 random bytes in base64';
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

function present(env: Env, name: string): string | undefined {
  const value = env[name]?.trim();
  return value === undefined || value === '' ? undefined : value;
}

function keyBytes(raw: string, variable: string, format: string): Buffer {
  const bytes = BASE64.test(raw) ? Buffer.from(raw, 'base64') : Buffer.alloc(0);
  if (bytes.length < 32) throw new EngineError('config_invalid', `${variable} ${format}`);
  return bytes;
}

function webhookSecrets(raw: string): Buffer[] {
  const format = `${KEY_FORMAT}, one secret or two separated by a comma`;
  const parts = raw.split(',').map((part) => part.trim());
  if (parts.length > 2) {
    throw new EngineError('config_invalid', `${SELF_VARIABLES.webhookSecret} ${format}`);
  }
  return parts.map((part) => keyBytes(part, SELF_VARIABLES.webhookSecret, format));
}

const FIELD_VARIABLES: Readonly<Record<string, string>> = {
  environment: SELF_VARIABLES.environment,
  flowId: SELF_VARIABLES.flowId,
  flowVersion: SELF_VARIABLES.flowVersion,
  excludedCountries: SELF_VARIABLES.excludedCountries,
};

/**
 * Self's settings from the environment, off when none of its variables is
 * set. The environment must be the one the network may use, so a live Self
 * flow is never driven from testnet and a test one never vouches on pubnet.
 */
export function loadSelfSettings(env: Env, network: 'testnet' | 'pubnet'): SelfSettings {
  if (Object.values(SELF_VARIABLES).every((name) => present(env, name) === undefined)) {
    return { enabled: false };
  }
  const flowId = present(env, SELF_VARIABLES.flowId);
  const flowVersion = present(env, SELF_VARIABLES.flowVersion);
  const secret = present(env, SELF_VARIABLES.webhookSecret);
  const nullifierKey = present(env, SELF_VARIABLES.nullifierKey);
  const required: readonly [string, string | undefined][] = [
    [SELF_VARIABLES.flowId, flowId],
    [SELF_VARIABLES.flowVersion, flowVersion],
    [SELF_VARIABLES.webhookSecret, secret],
    [SELF_VARIABLES.nullifierKey, nullifierKey],
  ];
  const missing = required.filter(([, value]) => value === undefined).map(([name]) => name);
  if (missing.length > 0 || secret === undefined || nullifierKey === undefined) {
    throw new EngineError('config_invalid', `Self verification also needs ${missing.join(', ')}`);
  }
  const countries = present(env, SELF_VARIABLES.excludedCountries);
  const parsed = selfConfigSchema.safeParse({
    environment: present(env, SELF_VARIABLES.environment),
    flowId,
    flowVersion,
    excludedCountries:
      countries === undefined ? [] : countries.split(',').map((code) => code.trim().toUpperCase()),
  });
  if (!parsed.success) {
    const variables = [
      ...new Set(parsed.error.issues.map((issue) => FIELD_VARIABLES[String(issue.path[0])])),
    ];
    throw new EngineError('config_invalid', `${variables.join(', ')} is not valid`);
  }
  const allowed = selfEnvironmentFor(network);
  if (parsed.data.environment !== allowed) {
    throw new EngineError(
      'config_invalid',
      `${SELF_VARIABLES.environment} must be ${allowed} on ${network}`,
    );
  }
  return {
    enabled: true,
    config: parsed.data,
    webhookSecrets: webhookSecrets(secret),
    nullifierKey: keyBytes(nullifierKey, SELF_VARIABLES.nullifierKey, KEY_FORMAT),
  };
}
