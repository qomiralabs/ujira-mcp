// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The retention prunes as the worker role schedules them, on a real database
// and a real queue: a tick of each, run by the worker login, removes the
// expired rows of its table across every tenant, keeps every row a tenant or
// a caller can still use or must keep as a record, beats its heartbeat, and
// logs a count with no ids in it.

import { createHash, randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest';

import { Heartbeats, PRUNE_HEARTBEATS } from '../worker/heartbeat.js';
import { startWorker } from '../worker/index.js';
import { PRUNES, retentionPruneTasks } from '../worker/retention-prunes.js';
import type { Database, ProjectContext } from './database.js';
import { embedSessions, embedTokens } from './repositories/embed-sessions.js';
import { idempotencyKeys } from './repositories/idempotency.js';
import { mandates } from './repositories/mandates.js';
import { rateLimits } from './repositories/rate-limits.js';
import { payoutMethods, recipients } from './repositories/recipients.js';
import { authChallenges, sessions } from './repositories/sessions.js';
import { signingRequests } from './repositories/signing-requests.js';
import { walletChallenges } from './repositories/wallet-challenges.js';
import { testAccount, testAccounts, testContract, testHex32 } from './testing/accounts.js';
import { insertProject, insertTenant } from './testing/admin-tenants.js';
import { databaseAsServiceRoles } from './testing/databases.js';
import { createTestDatabase, roleUrl, type TestDatabase } from './testing/harness.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

const WAIT = { timeout: 30_000, interval: 100 };
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

let database: TestDatabase;
let admin: pg.Client;
let db: Database;

/** What one project holds, by what the prunes should do with it. */
interface Holdings {
  readonly context: ProjectContext;
  readonly methodId: string;
  /** Lapsed more than two days ago without proving anything. */
  readonly lapsedChallenges: readonly string[];
  /** Proved and accepted: the record of a verified destination. */
  readonly acceptedChallenge: string;
  /** Lapsed a day ago, so its proof may still be sent again. */
  readonly recentChallenge: string;
  readonly liveChallenge: string;
  /** Ended, by expiry or revocation, more than a week ago. */
  readonly endedSessions: readonly string[];
  /** Ended inside the week a question about the link may still come. */
  readonly recentSessions: readonly string[];
  readonly liveSession: { readonly id: string; readonly token: Buffer };
  /** An idempotency key whose answer has lapsed, and one still running. */
  readonly expiredKey: string;
  readonly liveKey: string;
}

/** The rows of the tables that belong to no tenant. */
interface Untenanted {
  readonly lapsedAuthChallenge: string;
  readonly liveAuthChallenge: { readonly id: string; readonly wallet: string };
  readonly endedSignIn: Buffer;
  readonly recentlyEndedSignIn: Buffer;
  readonly liveSignIn: Buffer;
  readonly oldEvent: string;
  readonly recentEvent: string;
  readonly idleBucket: string;
  readonly recentBucket: string;
}

const sha256 = (bytes: Buffer): Buffer => createHash('sha256').update(bytes).digest();
const REQUEST = Buffer.alloc(32, 7);

async function challenge(context: ProjectContext, methodId: string): Promise<string> {
  const made = await db.tenant(context).transaction(async (tx) =>
    walletChallenges.create(tx, {
      payoutMethodId: methodId,
      message: 'sign me',
      lifetimeSeconds: 600,
    }),
  );
  return made.id;
}

async function session(context: ProjectContext, recipientId: string, token: Buffer) {
  const made = await db
    .tenant(context)
    .transaction(async (tx) =>
      embedSessions.create(tx, { recipientId, tokenSha256: token, lifetimeSeconds: 1800 }),
    );
  return made.id;
}

/** Moves a challenge's life back so it lapsed `ago` before now. */
async function challengeLapsed(ids: readonly string[], ago: string): Promise<void> {
  await admin.query(
    `update ujira.wallet_challenges
        set created_at = now() - $2::interval - interval '5 minutes',
            expires_at = now() - $2::interval
      where id = any($1::uuid[])`,
    [ids, ago],
  );
}

async function holdings(context: ProjectContext): Promise<Holdings> {
  const { recipientId, methodId, unsignedRequestId } = await db
    .tenant(context)
    .transaction(async (tx) => {
      const mandate = await mandates.create(
        tx,
        {
          name: 'Payroll',
          network: 'stellar:testnet',
          contractAddress: testContract(),
          asset: 'USDC',
          scale: 7,
          agent: { address: testAccount() },
          principalWallet: testAccount(),
        },
        testAccounts,
      );
      const recipient = await recipients.create(tx, {
        mandateId: mandate.id,
        label: `Ada ${randomUUID().slice(0, 8)}`,
        recipientRef: testHex32(),
      });
      const method = await payoutMethods.addWallet(
        tx,
        {
          recipientId: recipient.id,
          destination: testAccount(),
          destinationCheck: { receivable: true },
          verified: false,
          addedBy: 'owner',
        },
        testAccounts,
      );
      // One request nobody signed, lapsed past its thirty days below.
      const unsigned = await signingRequests.create(
        tx,
        {
          mandateId: mandate.id,
          action: 'allow_recipients',
          network: 'stellar:testnet',
          signer: testAccount(),
          envelope: 'AAAAAgAAAAB=',
          summary: 'Allow a wallet',
          expiresAt: new Date(Date.now() + 600_000),
        },
        testAccounts,
      );
      return { recipientId: recipient.id, methodId: method.id, unsignedRequestId: unsigned.id };
    });
  await admin.query(
    `update ujira.signing_requests set expires_at = now() - interval '31 days' where id = $1`,
    [unsignedRequestId],
  );

  const neverUsed = await challenge(context, methodId);
  const spentUnproven = await challenge(context, methodId);
  const accepted = await challenge(context, methodId);
  const recent = await challenge(context, methodId);
  const live = await challenge(context, methodId);
  await db.tenant(context).transaction(async (tx) => {
    await walletChallenges.consume(tx, spentUnproven, methodId);
    await walletChallenges.consume(tx, accepted, methodId);
    await walletChallenges.recordProof(tx, accepted, testHex32());
    await walletChallenges.accept(tx, accepted);
  });
  await challengeLapsed([neverUsed, spentUnproven, accepted], '3 days');
  await challengeLapsed([recent], '1 day');

  const token = () => sha256(randomBytes(32));
  const expiredLongAgo = await session(context, recipientId, token());
  const revokedLongAgo = await session(context, recipientId, token());
  const expiredRecently = await session(context, recipientId, token());
  const revokedRecently = await session(context, recipientId, token());
  const liveToken = randomBytes(32);
  const liveSession = await session(context, recipientId, sha256(liveToken));
  await admin.query(
    `update ujira.embed_sessions
        set created_at = now() - interval '9 days', expires_at = now() - interval '8 days'
      where id = $1`,
    [expiredLongAgo],
  );
  // Revoked eight days ago, though it would only have lapsed two days ago.
  await admin.query(
    `update ujira.embed_sessions
        set created_at = now() - interval '9 days',
            expires_at = now() - interval '2 days',
            revoked_at = now() - interval '8 days'
      where id = $1`,
    [revokedLongAgo],
  );
  await admin.query(
    `update ujira.embed_sessions
        set created_at = now() - interval '3 days', expires_at = now() - interval '2 days'
      where id = $1`,
    [expiredRecently],
  );
  await admin.query(
    `update ujira.embed_sessions
        set created_at = now() - interval '2 days',
            expires_at = now() + interval '1 day',
            revoked_at = now() - interval '1 day'
      where id = $1`,
    [revokedRecently],
  );

  const expiredKey = `expired-${randomUUID()}`;
  const liveKey = `live-${randomUUID()}`;
  for (const key of [expiredKey, liveKey]) {
    await db
      .tenant(context)
      .transaction(async (tx) =>
        idempotencyKeys.reserve(tx, { key, requestSha256: REQUEST, leaseSeconds: 600 }),
      );
  }
  await admin.query(
    `update ujira.idempotency_keys set expires_at = now() - interval '1 second'
      where idempotency_key = $1`,
    [expiredKey],
  );

  return {
    context,
    methodId,
    lapsedChallenges: [neverUsed, spentUnproven],
    acceptedChallenge: accepted,
    recentChallenge: recent,
    liveChallenge: live,
    endedSessions: [expiredLongAgo, revokedLongAgo],
    recentSessions: [expiredRecently, revokedRecently],
    liveSession: { id: liveSession, token: sha256(liveToken) },
    expiredKey,
    liveKey,
  };
}

const wallet = (): string => `G${randomUUID().replace(/-/g, '').toUpperCase()}`;

async function signIn(): Promise<Buffer> {
  const secret = sha256(randomBytes(32));
  await db.unscoped(async (tx) =>
    sessions.create(tx, {
      tokenSha256: secret,
      walletAddress: wallet(),
      idleSeconds: 30 * 24 * 60 * 60,
      absoluteSeconds: 90 * 24 * 60 * 60,
    }),
  );
  return secret;
}

async function untenanted(): Promise<Untenanted> {
  const lapsedWallet = wallet();
  const lapsed = await db.unscoped(async (tx) =>
    authChallenges.create(tx, { walletAddress: lapsedWallet, message: 'old', ttlSeconds: 60 }),
  );
  await admin.query(
    `update ujira.auth_challenges
        set created_at = now() - interval '2 minutes', expires_at = now() - interval '1 minute'
      where id = $1`,
    [lapsed.challengeId],
  );
  const liveWallet = wallet();
  const live = await db.unscoped(async (tx) =>
    authChallenges.create(tx, { walletAddress: liveWallet, message: 'new', ttlSeconds: 600 }),
  );

  const ended = await signIn();
  await admin.query(
    `update ujira.sessions
        set created_at = now() - interval '100 days',
            idle_expires_at = now() - interval '40 days',
            absolute_expires_at = now() - interval '31 days'
      where token_sha256 = $1`,
    [ended],
  );
  // Idle for ten days: over, but inside the 30 days a question may still come.
  const recentlyEnded = await signIn();
  await admin.query(
    `update ujira.sessions
        set created_at = now() - interval '40 days',
            idle_expires_at = now() - interval '10 days',
            absolute_expires_at = now() + interval '50 days'
      where token_sha256 = $1`,
    [recentlyEnded],
  );
  const liveSignIn = await signIn();

  const oldEvent = 'ujk_test_pruneold';
  const recentEvent = 'ujk_test_prunerecent';
  await admin.query(
    `insert into ops.security_events (kind, token_prefix, occurred_at)
     values ('token_invalid', $1, now() - interval '91 days'),
            ('token_invalid', $2, now() - interval '89 days')`,
    [oldEvent, recentEvent],
  );

  const idleBucket = `prune_test:${randomBytes(32).toString('hex')}`;
  const recentBucket = `prune_test:${randomBytes(32).toString('hex')}`;
  await db.unscoped(async (tx) =>
    rateLimits.take(tx, [
      { key: idleBucket, capacity: 5, refillPerSecond: 1 },
      { key: recentBucket, capacity: 5, refillPerSecond: 1 },
    ]),
  );
  await admin.query(
    `update ujira.rate_limit_buckets
        set refilled_at = now() - case when bucket_key = $1 then interval '3 days' else interval '1 day' end
      where bucket_key = any(array[$1, $2])`,
    [idleBucket, recentBucket],
  );

  return {
    lapsedAuthChallenge: lapsed.challengeId,
    liveAuthChallenge: { id: live.challengeId, wallet: liveWallet },
    endedSignIn: ended,
    recentlyEndedSignIn: recentlyEnded,
    liveSignIn,
    oldEvent,
    recentEvent,
    idleBucket,
    recentBucket,
  };
}

async function present(table: string, column: string, values: readonly unknown[]) {
  const { rows } = await admin.query<{ value: unknown }>(
    `select ${column} as value from ${table} where ${column} = any($1) order by 1`,
    [values],
  );
  return rows.map((row) => row.value);
}

const sorted = (ids: readonly string[]) => [...ids].sort();

let projects: readonly Holdings[];
let shared: Untenanted;

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url);
  admin = new pg.Client({ connectionString: database.url });
  await admin.connect();
  db = databaseAsServiceRoles(roleUrls, database, 4);
  const alpha = await insertTenant(admin, 'Prune alpha');
  const alphaTwo = {
    principalId: alpha.principalId,
    projectId: await insertProject(admin, alpha.principalId, 'Prune alpha two'),
  };
  const bravo = await insertTenant(admin, 'Prune bravo');
  projects = [await holdings(alpha), await holdings(alphaTwo), await holdings(bravo)];
  shared = await untenanted();
});

afterAll(async () => {
  await db.close();
  await admin.end();
  await database.drop();
});

describe('the scheduled retention prunes', () => {
  it('a tick of each, run by the worker role, removes only expired rows', async () => {
    const lines: string[] = [];
    const log = (line: string) => {
      lines.push(line);
    };
    const heartbeats = new Heartbeats();
    const worker = await startWorker(
      {
        UJIRA_DB_APP_URL: roleUrl(roleUrls, 'ujira_app', database.name),
        UJIRA_DB_WORKER_URL: roleUrl(roleUrls, 'ujira_worker', database.name),
        UJIRA_DB_READER_URL: roleUrl(roleUrls, 'ujira_reader', database.name),
        UJIRA_DB_MIGRATOR_URL: database.url,
        UJIRA_DB_TLS: 'off',
        UJIRA_DB_POOL_SIZE: '2',
      },
      log,
      {
        // Small batches, so a tick of the tables with several rows to go takes
        // several, and the loop is exercised.
        scheduledFor: (workerDb) =>
          retentionPruneTasks(workerDb, log, heartbeats, { batchSize: 2 }),
        heartbeats,
      },
    );
    const runs = () => lines.filter((line) => /_prune_run(_failed)? /.test(line));
    try {
      expect(lines).toContain(
        `ready, tasks ${PRUNES.map((p) => p.schedule.task).join(',')}, concurrency 4`,
      );
      for (const name of PRUNE_HEARTBEATS) {
        expect(heartbeats.state(name), name).toMatchObject({ status: 'ok', lastAt: null });
      }
      // A tick as the cron would add it, now rather than at its minute.
      for (const { schedule } of PRUNES) {
        await admin.query(
          `select graphile_worker.add_job($1, '{}'::json, queue_name => $2, max_attempts => 1)`,
          [schedule.task, schedule.queue],
        );
      }
      await vi.waitFor(() => {
        expect(runs()).toHaveLength(PRUNES.length);
      }, WAIT);
      // Read before the stop, which forgets them on purpose.
      for (const name of PRUNE_HEARTBEATS) {
        expect(heartbeats.state(name).lastAt, name).not.toBeNull();
      }
    } finally {
      await worker.stop();
    }

    const removed: Record<string, number> = {};
    for (const line of runs()) {
      const match = /^event=(\w+)_prune_run removed=(\d+) complete=true ms=\d+$/.exec(line);
      expect(match, line).not.toBeNull();
      expect(line).not.toMatch(UUID);
      removed[match?.[1] ?? line] = Number.parseInt(match?.[2] ?? '', 10);
    }
    // Two lapsed challenges, two ended embed sessions, one unsigned signing
    // request and one lapsed key in
    // each of three projects, and one of each shared row.
    expect(removed).toEqual({
      auth_challenge: 1,
      wallet_challenge: 6,
      session: 1,
      rate_limit_bucket: 1,
      security_event: 1,
      embed_session: 6,
      signing_request: 3,
      idempotency_key: 3,
    });

    const lapsed = projects.flatMap((p) => p.lapsedChallenges);
    const kept = projects.flatMap((p) => [p.acceptedChallenge, p.recentChallenge, p.liveChallenge]);
    expect(await present('ujira.wallet_challenges', 'id::text', lapsed)).toEqual([]);
    expect(await present('ujira.wallet_challenges', 'id::text', kept)).toEqual(sorted(kept));

    const ended = projects.flatMap((p) => p.endedSessions);
    const keptSessions = projects.flatMap((p) => [...p.recentSessions, p.liveSession.id]);
    expect(await present('ujira.embed_sessions', 'id::text', ended)).toEqual([]);
    expect(await present('ujira.embed_sessions', 'id::text', keptSessions)).toEqual(
      sorted(keptSessions),
    );

    const expiredKeys = projects.map((p) => p.expiredKey);
    const liveKeys = projects.map((p) => p.liveKey);
    expect(await present('ujira.idempotency_keys', 'idempotency_key', expiredKeys)).toEqual([]);
    expect(await present('ujira.idempotency_keys', 'idempotency_key', liveKeys)).toEqual(
      sorted(liveKeys),
    );

    expect(
      await present('ujira.auth_challenges', 'id::text', [
        shared.lapsedAuthChallenge,
        shared.liveAuthChallenge.id,
      ]),
    ).toEqual([shared.liveAuthChallenge.id]);
    expect(
      await present('ujira.sessions', 'token_sha256', [
        shared.endedSignIn,
        shared.recentlyEndedSignIn,
        shared.liveSignIn,
      ]),
    ).toHaveLength(2);
    expect(await present('ujira.sessions', 'token_sha256', [shared.endedSignIn])).toEqual([]);
    expect(
      await present('ops.security_events', 'token_prefix', [shared.oldEvent, shared.recentEvent]),
    ).toEqual([shared.recentEvent]);
    expect(
      await present('ujira.rate_limit_buckets', 'bucket_key', [
        shared.idleBucket,
        shared.recentBucket,
      ]),
    ).toEqual([shared.recentBucket]);
  });

  it('leaves each tenant what it still uses: its live link, challenge, proof and request', async () => {
    for (const p of projects) {
      const resolved = await db.unscoped(async (tx) =>
        embedTokens.resolve(tx, p.liveSession.token),
      );
      expect(resolved).toMatchObject({
        sessionId: p.liveSession.id,
        principalId: p.context.principalId,
        projectId: p.context.projectId,
      });
      await db.tenant(p.context).transaction(async (tx) => {
        const proof = await walletChallenges.get(tx, p.acceptedChallenge);
        expect(proof?.acceptedAt).toBeInstanceOf(Date);
        expect(await walletChallenges.consume(tx, p.liveChallenge, p.methodId)).toMatchObject({
          live: true,
        });
        // The request still running holds its key; a retry is told to wait.
        expect(
          await idempotencyKeys.reserve(tx, {
            key: p.liveKey,
            requestSha256: REQUEST,
            leaseSeconds: 600,
          }),
        ).toEqual({ kind: 'in_progress' });
      });
    }
  });

  it('leaves a caller what it still uses: its live sign in and challenge', async () => {
    const resolved = await db.unscoped(async (tx) => sessions.resolve(tx, shared.liveSignIn, null));
    expect(resolved).toBeDefined();
    expect(
      await db.unscoped(async (tx) =>
        authChallenges.consume(tx, shared.liveAuthChallenge.id, shared.liveAuthChallenge.wallet),
      ),
    ).toBe('new');
  });

  it('each prune refuses a batch out of range, and the app may call none of them', async () => {
    const codeOf = async (work: Promise<unknown>): Promise<string | undefined> => {
      try {
        await work;
        return undefined;
      } catch (error) {
        return (error as { code?: string }).code;
      }
    };
    for (const p of PRUNES) {
      for (const batch of [0, 10_001]) {
        expect(
          await codeOf(db.unscoped(async (tx) => p.deleteBatch(tx, batch), 'worker')),
          `${p.schedule.task} ${String(batch)}`,
        ).toBe('22023');
      }
      expect(await codeOf(db.unscoped(async (tx) => p.deleteBatch(tx, 1))), p.schedule.task).toBe(
        '42501',
      );
    }
  });

  it('a later tick finds nothing more to remove, and says so', async () => {
    const lines: string[] = [];
    const heartbeats = new Heartbeats();
    for (const task of retentionPruneTasks(db, (line) => lines.push(line), heartbeats)) {
      if (task.heartbeat !== undefined) {
        heartbeats.expect(task.heartbeat.name, task.heartbeat.maxAgeMs);
      }
      await task.run(new AbortController().signal);
    }
    expect(lines.map((line) => line.replace(/ ms=\d+$/, ''))).toEqual(
      PRUNES.map((p) => `event=${p.event} removed=0 complete=true`),
    );
    for (const name of PRUNE_HEARTBEATS) {
      expect(heartbeats.state(name).lastAt, name).not.toBeNull();
    }
  });
});
