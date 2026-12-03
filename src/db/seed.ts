// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Development seed data: two principals, three projects, their mandates,
// recipients and payouts in every status a payout can reach, for console
// work and demos on a local database.
//
// Everything is written through the repositories, inside the tenant context
// of the project it belongs to, as the app login, and the receipts as the
// worker login, which alone may issue them. The policies, grants, triggers and
// status machine apply exactly as they do in production, so a seed that drifts
// from the schema fails here rather than leaving rows production could never
// hold.
//
// Running it again changes nothing. Each project carries one revoked API key
// whose prefix is derived from the project's place in the plan; the key is
// written in the same transaction as the project's rows, so finding it means
// the project's rows are complete, and the entry point that finds a key by
// prefix works before any tenant context exists. A run stopped between creating a
// principal and filling its first project leaves an empty principal behind;
// `npm run db:reset` starts clean.

import { createHash, randomBytes, randomUUID } from 'node:crypto';

import type { Kysely } from 'kysely';

import { tokenAmount, type TokenAmount } from '../money/index.js';
import type { PayoutStatus } from '../payouts/status.js';
import type { Database, ProjectContext } from './database.js';
import { agentKeys } from './repositories/agent-keys.js';
import { entryPoints } from './repositories/entry-points.js';
import { mandates } from './repositories/mandates.js';
import { unwiredJobQueue } from './repositories/payout-jobs.js';
import { payoutLegs, payouts, type Payout, type PayoutLeg } from './repositories/payouts.js';
import { receipts } from './repositories/receipts.js';
import { payoutMethods, recipients, type DestinationCheck } from './repositories/recipients.js';
import { apiTokens, projects } from './repositories/tenancy.js';
import type { AccountParser } from './repositories/values.js';
import type { Schema } from './schema.js';

type Tx = Kysely<Schema>;

// Each address is the strkey of a SHA-256 digest of its label, so it is a
// well formed testnet address that no secret key is known for: nothing can
// ever sign for it, and no account exists at it on any network. A test
// derives every one again and compares.
export const DEV_SEED_ACCOUNTS = Object.freeze({
  'acacia-owner': 'GCSUYWVF4M2LPUWSTJ4CITDQZIG2UAO4CU3ZYG7P2WMKXAN7HI5ZLT6R',
  'baobab-owner': 'GD5OYQUAMN7GNJH4KXTENIAO5MDGTQ23HPQWV3UK42KFW773EA2GY4T5',
  'contractors-agent': 'GAGS4NWSS54WBLY42VV3NU7VG44MBFAYQTRE6JZRVEEXKHS37MYXTXVD',
  'bounties-agent': 'GBWDBIYTWSO3LCDSXTYUCTRPQCU7WOJ4HOG2U52N2ENSLGIUGWSHW42W',
  'creators-agent': 'GBVBUO3YJTK4MTB76LXPTJDAQMVFHAB4CGIQXBYRMA2PA4ZDGNAJZ65V',
  ada: 'GDHZTLPGC2KYP63SUVJDONYMEBOXX5M3TO5VPSNL5A7YSMUVSEURETR3',
  kofi: 'GAKSXCXA4FWZHI7DT6TWPNLGN56WCYNM3WXEXRKN2WXJCSWHMZQERF5Z',
  'kofi-savings': 'GCZV6L4SG4UVWJWS4MTDDSO26WLJCGX2NOF76HLEUF55PMJDE672TZY3',
  zainab: 'GA524HSJ7RFXDDJZOLRFID4HBZBON7QRMWMXUZDL6DK2YEIGAA23GIER',
  ngozi: 'GBKBHWLB7NSKMQUN2VHXBQH4XQBTVNT6NXDTAQVGYE3JGWFAMRNMIIWV',
  tunde: 'GA5XW5BUZNAYAMGM4SLS3NATFZXTBNBFU7MKXSNNFGEEYXMSHOBV4WZ7',
  amara: 'GAEPZDS3MFZOK4JEAJOJ26UYMX7PH7WWZSXNCVXMFXOY2PLCML473QHJ',
  wanjiru: 'GDQCRKVCJLA5ORYUWOUZY6VCED3G3OBFQR2SINIJHBTJAFWZIYEIS4MM',
  kwame: 'GA32UN6Z4PWDCNBTHGYEQUPG5E6DNUKNGHVMEMRL7LQ7CO7RZOGUGRQN',
} as const);

export const DEV_SEED_CONTRACTS = Object.freeze({
  'contractors-monthly': 'CBUQQD47C7FCIJKYILZ35O53RV5BFITW2AJH2U3PJ2A5V2H77YZDUNRS',
  'contractors-sprint': 'CDTQRLTZV4PETHIRANU5OG7ILF5ESPIUQMJMJDQXE2STZ3WUUIAHZ2NB',
  'bounties-main': 'CCT63RS76I7X6PS7RYHEVTB2BVAMXK2GO7U52OPWAE5BDTO35JAKX7WE',
  'creators-fund': 'CBZ623SZRQHXMSMT2BLK2OHX4T5GYKUPXCABTTY6OO7UFX4ILSR6FDZQ',
} as const);

type SeedAccount = keyof typeof DEV_SEED_ACCOUNTS;
type SeedContract = keyof typeof DEV_SEED_CONTRACTS;

const NETWORK = 'stellar:testnet';
// One whole USDC at the scale Stellar settles it at, 7.
const USDC = 10_000_000n;

const usdc = (minor: bigint): TokenAmount => tokenAmount(minor, 'USDC', 'stellar');

// Every status a payout can reach today. partly_paid is reserved for split
// payouts and nothing moves into it yet, so no seed payout can hold it.
export type SeedPayoutStatus = Exclude<PayoutStatus, 'partly_paid'>;

interface SeedWallet {
  readonly account: SeedAccount;
  readonly check: DestinationCheck;
  readonly verified: boolean;
}

interface SeedRecipient {
  readonly label: string;
  readonly wallets: readonly SeedWallet[];
}

interface SeedPayout {
  // Unique within the project; the task id, the idempotency key and every
  // hash the payout carries are derived from it.
  readonly task: string;
  readonly recipient: string;
  readonly status: SeedPayoutStatus;
  // One amount per leg, paid to the recipient's wallets in order.
  readonly legs: readonly bigint[];
  // The spec error, for a blocked payout.
  readonly blockedBy?: string;
  readonly metadata?: Readonly<Record<string, string>>;
}

interface SeedMandate {
  readonly name: string;
  readonly contract: SeedContract;
  readonly recipients: readonly SeedRecipient[];
  readonly payouts: readonly SeedPayout[];
}

interface SeedProject {
  // Stable across runs; the project's marker key is derived from it.
  readonly key: string;
  readonly name: string;
  readonly agent: SeedAccount;
  readonly mandates: readonly SeedMandate[];
}

interface SeedPrincipal {
  readonly name: string;
  readonly owner: SeedAccount;
  readonly reportingTimeZone: string;
  // The first is the project the principal is created with.
  readonly projects: readonly [SeedProject, ...SeedProject[]];
}

const receivable = (account: SeedAccount): SeedWallet => ({
  account,
  check: { receivable: true },
  verified: true,
});

export const DEV_SEED_PLAN: readonly SeedPrincipal[] = Object.freeze([
  {
    name: 'Acacia Labs',
    owner: 'acacia-owner',
    reportingTimeZone: 'Africa/Lagos',
    projects: [
      {
        key: 'contractors',
        name: 'Contractors',
        agent: 'contractors-agent',
        mandates: [
          {
            name: 'Monthly contractors',
            contract: 'contractors-monthly',
            recipients: [
              { label: 'Ada', wallets: [receivable('ada')] },
              { label: 'Kofi', wallets: [receivable('kofi'), receivable('kofi-savings')] },
              {
                // Has not added the USDC trustline yet, so cannot be paid.
                label: 'Zainab',
                wallets: [
                  {
                    account: 'zainab',
                    check: { receivable: false, reason: 'NO_TRUSTLINE' },
                    verified: false,
                  },
                ],
              },
            ],
            payouts: [
              { task: 'nov-01', recipient: 'Ada', status: 'queued', legs: [250n * USDC] },
              { task: 'nov-02', recipient: 'Kofi', status: 'submitting', legs: [180n * USDC] },
              {
                task: 'nov-03',
                recipient: 'Ada',
                status: 'pending_approval',
                legs: [1_200n * USDC],
              },
              { task: 'nov-04', recipient: 'Kofi', status: 'approved', legs: [300n * USDC] },
              { task: 'nov-05', recipient: 'Ada', status: 'settling', legs: [755_000_000n] },
              {
                task: 'oct-01',
                recipient: 'Ada',
                status: 'paid',
                legs: [500n * USDC],
                metadata: { batch: 'october' },
              },
              {
                task: 'oct-02',
                recipient: 'Kofi',
                status: 'paid',
                legs: [300n * USDC, 100n * USDC],
                metadata: { batch: 'october' },
              },
              {
                task: 'oct-03',
                recipient: 'Kofi',
                status: 'needs_attention',
                legs: [90n * USDC],
              },
              {
                task: 'oct-04',
                recipient: 'Ada',
                status: 'blocked',
                legs: [5_000n * USDC],
                blockedBy: 'DAILY_CAP_EXCEEDED',
              },
              { task: 'oct-05', recipient: 'Kofi', status: 'rejected', legs: [2_500n * USDC] },
              { task: 'oct-06', recipient: 'Ada', status: 'cancelled', legs: [1_500n * USDC] },
              { task: 'oct-07', recipient: 'Kofi', status: 'failed', legs: [60n * USDC] },
            ],
          },
          {
            name: 'Design sprint',
            contract: 'contractors-sprint',
            recipients: [{ label: 'Ngozi', wallets: [receivable('ngozi')] }],
            payouts: [
              { task: 'sprint-01', recipient: 'Ngozi', status: 'paid', legs: [800n * USDC] },
            ],
          },
        ],
      },
      {
        key: 'bounties',
        name: 'Bounties',
        agent: 'bounties-agent',
        mandates: [
          {
            name: 'Bug bounties',
            contract: 'bounties-main',
            recipients: [
              { label: 'Tunde', wallets: [receivable('tunde')] },
              { label: 'Amara', wallets: [receivable('amara')] },
            ],
            payouts: [
              { task: 'bug-101', recipient: 'Tunde', status: 'paid', legs: [50n * USDC] },
              {
                task: 'bug-102',
                recipient: 'Amara',
                status: 'pending_approval',
                legs: [1_000n * USDC],
              },
              { task: 'bug-103', recipient: 'Tunde', status: 'queued', legs: [25n * USDC] },
              {
                task: 'bug-104',
                recipient: 'Amara',
                status: 'blocked',
                legs: [40n * USDC],
                blockedBy: 'MANDATE_PAUSED',
              },
            ],
          },
        ],
      },
    ],
  },
  {
    name: 'Baobab Studio',
    owner: 'baobab-owner',
    reportingTimeZone: 'Africa/Nairobi',
    projects: [
      {
        key: 'creators',
        name: 'Creators',
        agent: 'creators-agent',
        mandates: [
          {
            name: 'Creator fund',
            contract: 'creators-fund',
            recipients: [
              { label: 'Wanjiru', wallets: [receivable('wanjiru')] },
              { label: 'Kwame', wallets: [receivable('kwame')] },
            ],
            payouts: [
              { task: 'fund-01', recipient: 'Wanjiru', status: 'paid', legs: [200n * USDC] },
              { task: 'fund-02', recipient: 'Kwame', status: 'approved', legs: [150n * USDC] },
              { task: 'fund-03', recipient: 'Wanjiru', status: 'rejected', legs: [900n * USDC] },
              { task: 'fund-04', recipient: 'Kwame', status: 'failed', legs: [40n * USDC] },
            ],
          },
        ],
      },
    ],
  },
]);

// The moves from queued that end in each status, as the worker makes them.
// A blocked payout is written blocked instead, as the quote refuses it.
const PATHS: Readonly<Record<SeedPayoutStatus, readonly PayoutStatus[]>> = {
  queued: [],
  submitting: ['submitting'],
  pending_approval: ['submitting', 'pending_approval'],
  approved: ['submitting', 'approved'],
  settling: ['submitting', 'approved', 'settling'],
  paid: ['submitting', 'approved', 'settling', 'paid'],
  needs_attention: ['submitting', 'approved', 'settling', 'needs_attention'],
  blocked: [],
  rejected: ['submitting', 'pending_approval', 'rejected'],
  cancelled: ['submitting', 'pending_approval', 'cancelled'],
  failed: ['submitting', 'needs_attention', 'failed'],
};

const FINISHED: ReadonlySet<SeedPayoutStatus> = new Set<SeedPayoutStatus>([
  'paid',
  'blocked',
  'rejected',
  'cancelled',
  'failed',
]);

export class SeedConflictError extends Error {
  override readonly name = 'SeedConflictError';
}

export interface SeedReport {
  // Projects written by this run, and projects an earlier run already wrote.
  readonly projectsCreated: number;
  readonly projectsFound: number;
  // What the seed holds once it has run, whichever run wrote it.
  readonly principals: number;
  readonly projects: number;
  readonly mandates: number;
  readonly recipients: number;
  readonly payouts: number;
}

// 64 lowercase hex digits, the same for the same label on every run.
function seedHex(label: string): string {
  return createHash('sha256').update(`ujira/dev-seed/v1|${label}`).digest('hex');
}

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

// The API key prefix format, `ujk_test_` and 16 base32 characters, from the
// first 80 bits of a digest of the project's key.
export function seedMarkerPrefix(projectKey: string): string {
  const bytes = Buffer.from(seedHex(`marker|${projectKey}`), 'hex').subarray(0, 10);
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32.charAt((value >>> (bits - 5)) & 31);
      bits -= 5;
    }
  }
  return `ujk_test_${out}`;
}

async function writeMarker(tx: Tx, projectKey: string): Promise<void> {
  const token = await apiTokens.create(tx, {
    name: 'Development seed',
    prefix: seedMarkerPrefix(projectKey),
    // The secret is never kept, so the key can never authenticate, and it is
    // revoked besides.
    secretSha256: createHash('sha256').update(randomBytes(32)).digest(),
    scopes: ['payouts:read'],
    expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
  });
  await apiTokens.revoke(tx, token.id);
}

async function walk(
  tx: Tx,
  payout: Payout,
  legs: readonly PayoutLeg[],
  plan: SeedPayout,
  hashOf: (label: string) => string,
): Promise<void> {
  let from: PayoutStatus = payout.status;
  for (const to of PATHS[plan.status]) {
    const requested = from === 'submitting' && (to === 'pending_approval' || to === 'approved');
    const moved = await payouts.transition(tx, payout.id, {
      from,
      to,
      ...(requested ? { requestTxHash: hashOf('request-tx') } : {}),
    });
    if (moved === undefined)
      throw new SeedConflictError(`payout ${plan.task} did not move to ${to}`);
    from = to;
    if (to === 'settling') {
      for (const leg of legs) {
        await payoutLegs.transition(tx, leg.id, {
          from: 'planned',
          to: 'submitted',
          txHash: hashOf(`leg-tx|${String(leg.index)}`),
        });
      }
    }
    if (to === 'paid') {
      for (const leg of legs) {
        await payoutLegs.transition(tx, leg.id, { from: 'submitted', to: 'settled' });
      }
    }
    if (to === 'rejected' || to === 'cancelled' || to === 'failed') {
      for (const leg of legs) {
        await payoutLegs.transition(tx, leg.id, {
          from: 'planned',
          to: to === 'failed' ? 'failed' : 'cancelled',
        });
      }
    }
  }
}

// Receipts are the worker's to write, as the receipt job writes them, so they
// come in a transaction of their own after the project's. Issuing is
// idempotent, so this runs on every seed: it completes a project whose
// receipts an interrupted run never wrote, and otherwise finds each one there.
async function issueReceipts(db: Database, context: ProjectContext, project: SeedProject) {
  await db.withTenant('worker', { ...context, scope: 'project' }, async (tx) => {
    for (const plan of project.mandates) {
      const mandate = await mandates.findByContract(tx, NETWORK, DEV_SEED_CONTRACTS[plan.contract]);
      if (mandate === undefined) {
        throw new SeedConflictError(`the seed mandate ${plan.contract} is not in its project`);
      }
      for (const payout of plan.payouts) {
        if (!FINISHED.has(payout.status)) continue;
        const row = await payouts.findByTask(tx, mandate.id, payout.task);
        if (row === undefined) {
          throw new SeedConflictError(`the seed payout ${payout.task} is not on its mandate`);
        }
        const legTx = seedHex(`${project.key}|${payout.task}|leg-tx|0`);
        const ref = payout.status === 'paid' ? `ujira:tx:v1:${NETWORK}:${legTx}:0` : null;
        await receipts.issue(tx, row.id, ref);
      }
    }
  });
}

async function fillProject(
  tx: Tx,
  principal: SeedPrincipal,
  project: SeedProject,
  accounts: AccountParser,
): Promise<void> {
  const key = await agentKeys.create(
    tx,
    {
      network: NETWORK,
      publicKey: DEV_SEED_ACCOUNTS[project.agent],
      // A placeholder of the sealed size. It opens under no key, so a worker
      // pointed at this database fails to sign rather than signing anything.
      secretCiphertext: Buffer.alloc(48),
      secretNonce: Buffer.alloc(12),
    },
    accounts,
  );
  // Marked funded so no worker asks a faucet to create an account for it.
  await agentKeys.recordFunding(tx, key.id, { kind: 'funded' });

  for (const plan of project.mandates) {
    const mandate = await mandates.create(
      tx,
      {
        name: plan.name,
        network: NETWORK,
        contractAddress: DEV_SEED_CONTRACTS[plan.contract],
        asset: 'USDC',
        scale: 7,
        agent: { keyId: key.id },
        principalWallet: DEV_SEED_ACCOUNTS[principal.owner],
        createdTxHash: seedHex(`${project.key}|${plan.contract}|created`),
      },
      accounts,
    );

    const people = new Map<string, { id: string; methods: string[] }>();
    for (const person of plan.recipients) {
      const recipient = await recipients.create(tx, {
        mandateId: mandate.id,
        label: person.label,
        recipientRef: seedHex(`${project.key}|${plan.contract}|recipient|${person.label}`),
      });
      const methods: string[] = [];
      for (const wallet of person.wallets) {
        const method = await payoutMethods.addWallet(
          tx,
          {
            recipientId: recipient.id,
            destination: DEV_SEED_ACCOUNTS[wallet.account],
            destinationCheck: wallet.check,
            verified: wallet.verified,
            addedBy: 'owner',
          },
          accounts,
        );
        methods.push(method.id);
      }
      people.set(person.label, { id: recipient.id, methods });
    }

    for (const payout of plan.payouts) {
      const person = people.get(payout.recipient);
      if (person === undefined) {
        throw new SeedConflictError(`payout ${payout.task} names no recipient on its mandate`);
      }
      const hashOf = (label: string): string => seedHex(`${project.key}|${payout.task}|${label}`);
      const legs = payout.legs.map((amount, index) => {
        const methodId = person.methods[index];
        if (methodId === undefined) {
          throw new SeedConflictError(`payout ${payout.task} has more legs than wallets`);
        }
        return { payoutMethodId: methodId, amount: usdc(amount) };
      });
      const created = await payouts.create(
        tx,
        {
          idempotencyKey: `seed-${project.key}-${payout.task}`,
          requestHash: hashOf('request'),
          mandateId: mandate.id,
          recipientId: person.id,
          taskId: payout.task,
          onchainPayoutId: hashOf('onchain'),
          amount: usdc(payout.legs.reduce((total, amount) => total + amount, 0n)),
          legs,
          ...(payout.metadata === undefined ? {} : { metadata: payout.metadata }),
          ...(payout.blockedBy === undefined ? {} : { blockedBy: payout.blockedBy }),
        },
        // Seed payouts are records only: no job is queued, so nothing is sent
        // on chain for them.
        unwiredJobQueue,
      );
      await walk(tx, created.payout, created.legs, payout, hashOf);
    }
  }
  await writeMarker(tx, project.key);
}

async function findMarker(db: Database, projectKey: string): Promise<ProjectContext | undefined> {
  const found = await db.unscoped((tx) =>
    entryPoints.authenticateToken(tx, seedMarkerPrefix(projectKey)),
  );
  return found === undefined
    ? undefined
    : { principalId: found.principalId, projectId: found.projectId };
}

function totals(): Omit<SeedReport, 'projectsCreated' | 'projectsFound'> {
  const allProjects = DEV_SEED_PLAN.flatMap((principal) => principal.projects);
  const allMandates = allProjects.flatMap((project) => project.mandates);
  return {
    principals: DEV_SEED_PLAN.length,
    projects: allProjects.length,
    mandates: allMandates.length,
    recipients: allMandates.reduce((count, mandate) => count + mandate.recipients.length, 0),
    payouts: allMandates.reduce((count, mandate) => count + mandate.payouts.length, 0),
  };
}

// The repositories take the chain adapter's account parser, so every address
// is checked the way the product checks one.
export async function seedDevelopment(db: Database, accounts: AccountParser): Promise<SeedReport> {
  let projectsCreated = 0;
  let projectsFound = 0;
  for (const principal of DEV_SEED_PLAN) {
    const [first, ...rest] = principal.projects;
    let context = await findMarker(db, first.key);
    if (context === undefined) {
      const created = await db.unscoped((tx) =>
        entryPoints.createPrincipal(tx, {
          name: principal.name,
          projectName: first.name,
          ownerWallet: accounts.parseAccount(DEV_SEED_ACCOUNTS[principal.owner]),
          reportingTimeZone: principal.reportingTimeZone,
        }),
      );
      context = { principalId: created.principalId, projectId: created.projectId };
      await db.tenant(context).transaction((tx) => fillProject(tx, principal, first, accounts));
      projectsCreated += 1;
    } else {
      projectsFound += 1;
    }
    await issueReceipts(db, context, first);
    const { principalId } = context;

    for (const project of rest) {
      let found = await findMarker(db, project.key);
      if (found === undefined) {
        // The transaction names the new project's id, so it can write the
        // project and read it back under its own context.
        found = { principalId, projectId: randomUUID() };
        const { projectId } = found;
        await db.tenant(found).transaction(async (tx) => {
          await projects.create(tx, { id: projectId, name: project.name });
          await fillProject(tx, principal, project, accounts);
        });
        projectsCreated += 1;
      } else if (found.principalId !== principalId) {
        throw new SeedConflictError(
          `the seed project ${project.key} belongs to another principal than its plan says`,
        );
      } else {
        projectsFound += 1;
      }
      await issueReceipts(db, found, project);
    }
  }
  return { projectsCreated, projectsFound, ...totals() };
}
