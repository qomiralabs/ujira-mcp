// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The two retention prunes as the worker role schedules them, on a real
// database and a real queue: a tick of each, run by the worker login, removes
// the lapsed wallet challenges and embed sessions of every tenant, keeps
// every row a tenant can still use or must keep as a record, beats its
// heartbeat, and logs a count with no ids in it.

import { createHash, randomBytes, randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest';

import { Heartbeats } from '../worker/heartbeat.js';
import { startWorker } from '../worker/index.js';
import {
  EMBED_SESSION_PRUNE_SCHEDULE,
  WALLET_CHALLENGE_PRUNE_SCHEDULE,
  embedSessionPruneTask,
  walletChallengePruneTask,
} from '../worker/retention-prunes.js';
import type { Database, ProjectContext } from './database.js';
import { embedSessions, embedTokens } from './repositories/embed-sessions.js';
import { mandates } from './repositories/mandates.js';
import { payoutMethods, recipients } from './repositories/recipients.js';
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
}

const sha256 = (bytes: Buffer): Buffer => createHash('sha256').update(bytes).digest();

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
  const { recipientId, methodId } = await db.tenant(context).transaction(async (tx) => {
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
      },
      testAccounts,
    );
    return { recipientId: recipient.id, methodId: method.id };
  });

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
  };
}

async function present(table: 'wallet_challenges' | 'embed_sessions', ids: readonly string[]) {
  const { rows } = await admin.query<{ id: string }>(
    `select id::text from ujira.${table} where id = any($1::uuid[]) order by id`,
    [ids],
  );
  return rows.map((row) => row.id);
}

const sorted = (ids: readonly string[]) => [...ids].sort();

let projects: readonly Holdings[];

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
});

afterAll(async () => {
  await db.close();
  await admin.end();
  await database.drop();
});

describe('the scheduled retention prunes', () => {
  it('a tick of each, run by the worker role, removes only lapsed rows of every tenant', async () => {
    const lines: string[] = [];
    const log = (line: string) => {
      lines.push(line);
    };
    const heartbeats = new Heartbeats();
    // Small batches, so a tick takes several and the loop is exercised.
    const tuning = { batchSize: 2 };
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
        scheduledFor: (workerDb) => [
          walletChallengePruneTask(workerDb, log, heartbeats, tuning),
          embedSessionPruneTask(workerDb, log, heartbeats, tuning),
        ],
        heartbeats,
      },
    );
    try {
      expect(lines).toContain(
        'ready, tasks wallet_challenges.prune,embed_sessions.prune, concurrency 4',
      );
      expect(heartbeats.state('wallet_challenge_prune')).toMatchObject({
        status: 'ok',
        lastAt: null,
      });
      // A tick as the cron would add it, now rather than at minute 17 or 47.
      for (const schedule of [WALLET_CHALLENGE_PRUNE_SCHEDULE, EMBED_SESSION_PRUNE_SCHEDULE]) {
        await admin.query(
          `select graphile_worker.add_job($1, '{}'::json, queue_name => $2, max_attempts => 1)`,
          [schedule.task, schedule.queue],
        );
      }
      await vi.waitFor(() => {
        expect(lines.filter((line) => /_prune_run /.test(line))).toHaveLength(2);
      }, WAIT);
      // Read before the stop, which forgets them on purpose.
      expect(heartbeats.state('wallet_challenge_prune').lastAt).not.toBeNull();
      expect(heartbeats.state('embed_session_prune').lastAt).not.toBeNull();
    } finally {
      await worker.stop();
    }

    // Two lapsed challenges and two ended sessions in each of three projects.
    const runs = lines.filter((line) => /_prune_run /.test(line)).sort();
    expect(runs).toEqual([
      expect.stringMatching(/^event=embed_session_prune_run removed=6 complete=true ms=\d+$/),
      expect.stringMatching(/^event=wallet_challenge_prune_run removed=6 complete=true ms=\d+$/),
    ]);
    for (const line of runs) expect(line).not.toMatch(UUID);
    expect(lines.filter((line) => line.includes('_failed'))).toEqual([]);

    const lapsed = projects.flatMap((p) => p.lapsedChallenges);
    const kept = projects.flatMap((p) => [p.acceptedChallenge, p.recentChallenge, p.liveChallenge]);
    expect(await present('wallet_challenges', lapsed)).toEqual([]);
    expect(await present('wallet_challenges', kept)).toEqual(sorted(kept));

    const ended = projects.flatMap((p) => p.endedSessions);
    const keptSessions = projects.flatMap((p) => [...p.recentSessions, p.liveSession.id]);
    expect(await present('embed_sessions', ended)).toEqual([]);
    expect(await present('embed_sessions', keptSessions)).toEqual(sorted(keptSessions));
  });

  it('leaves each tenant what it still uses: its live link, its live challenge and its proof', async () => {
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
      });
    }
  });

  it('a later tick finds nothing more to remove, and says so', async () => {
    const lines: string[] = [];
    const heartbeats = new Heartbeats();
    const tasks = [
      walletChallengePruneTask(db, (line) => lines.push(line), heartbeats),
      embedSessionPruneTask(db, (line) => lines.push(line), heartbeats),
    ];
    for (const task of tasks) {
      if (task.heartbeat !== undefined) {
        heartbeats.expect(task.heartbeat.name, task.heartbeat.maxAgeMs);
      }
      await task.run(new AbortController().signal);
    }
    expect(lines).toEqual([
      expect.stringMatching(/^event=wallet_challenge_prune_run removed=0 complete=true /),
      expect.stringMatching(/^event=embed_session_prune_run removed=0 complete=true /),
    ]);
    expect(heartbeats.state('wallet_challenge_prune').lastAt).not.toBeNull();
    expect(heartbeats.state('embed_session_prune').lastAt).not.toBeNull();
  });
});
