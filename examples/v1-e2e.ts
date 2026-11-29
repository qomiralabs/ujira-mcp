// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Walks the product story end to end on Stellar testnet through /v1 and the
// MCP at /v1/mcp, against a running server with sign in on, a database and
// the worker role:
//
//   1. A throwaway principal wallet signs in with a signed challenge.
//   2. It creates an organisation and a project, and an API key for it.
//   3. It prepares a mandate, signs it, and funds it from its own USDC, which
//      the treasury sent it a moment before.
//   4. The API key adds a throwaway recipient; the principal signs it onto
//      the mandate.
//   5. The API key quotes and creates a payout below the approval threshold,
//      and asks for the same one again with the same Idempotency-Key.
//   6. Over MCP, the key quotes and requests a payout above the threshold,
//      which waits until the principal approves it with its wallet.
//   7. Both are paid by the worker; each gets a receipt, which is read and
//      verified against the chain, over HTTP and over MCP.
//   8. The principal withdraws what is left and revokes the mandate; the
//      wallets send their test USDC back to the treasury; the key is revoked.
//
//   UJIRA_E2E_URL=http://127.0.0.1:8080 UJIRA_TREASURY_SECRET=... npm run v1:e2e
//
// The server must be told UJIRA_PUBLIC_ORIGIN is the same origin as
// UJIRA_E2E_URL. The wallets are generated for this run and never written
// anywhere. The treasury key is read from the environment and only signs the
// top up and nothing else. Only public facts (addresses, ids, transaction
// hashes) are printed, and only those reach the evidence file
// (UJIRA_E2E_EVIDENCE, default evidence/v1-e2e.json), which is checked
// against an allowlist of shapes before it is written.

import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  Asset,
  Horizon,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  type Transaction,
  type xdr,
} from '@stellar/stellar-sdk';

import { TESTNET_FRIENDBOT_URL, TESTNET_HORIZON_URL } from '../src/chain/stellar/network.js';
import { TESTNET_USDC_ISSUER } from '../src/chain/stellar/testnet.js';
import {
  reasonOf,
  evidenceText,
  horizonAmount,
  horizonMinor,
  missingSettings,
  payoutVerdict,
  realClock,
  retryNetwork,
  RUN_SECRET_NAMES,
  sessionCookieFrom,
  USDC_UNIT,
  V1Client,
  waitFor,
  type Json,
} from './v1-e2e-lib.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const base = (process.env['UJIRA_E2E_URL'] ?? 'http://127.0.0.1:8080').replace(/\/+$/, '');
const evidencePath = resolve(
  root,
  process.env['UJIRA_E2E_EVIDENCE'] ?? resolve(root, 'evidence', 'v1-e2e.json'),
);
const NETWORK = 'stellar:testnet';
const USDC = new Asset('USDC', TESTNET_USDC_ISSUER);
const horizon = new Horizon.Server(TESTNET_HORIZON_URL);

// Amounts in minor units. The approval threshold sits between the two payouts.
const SMALL = USDC_UNIT / 2n; // 0.5 USDC, paid without approval
const LARGE = (USDC_UNIT * 3n) / 2n; // 1.5 USDC, waits for the principal
const FUND = SMALL + LARGE + USDC_UNIT / 2n; // 2.5 USDC; 0.5 is withdrawn at the end
const THRESHOLD = USDC_UNIT;

const token = (amount: bigint) => ({
  amount: amount.toString(),
  asset: 'USDC',
  network: NETWORK,
  scale: 7,
});

const log = (line: string) => {
  process.stdout.write(`${line}\n`);
};

function check(ok: boolean, what: string): void {
  if (!ok) throw new Error(`check failed: ${what}`);
  log(`  ok: ${what}`);
}

const transactions: { step: string; hash: string }[] = [];
function recordTx(step: string, hash: unknown): string {
  const value = String(hash);
  transactions.push({ step, hash: value });
  log(`  tx ${step}: ${value}`);
  return value;
}

let currentStep = 'start';
function step(name: string): void {
  currentStep = name;
  log(`\n== ${name}`);
}

async function friendbot(address: string): Promise<void> {
  // Friendbot drops connections now and then, so a network failure is retried too.
  for (let attempt = 1; ; attempt++) {
    let status: number;
    try {
      const res = await retryNetwork(() =>
        fetch(`${TESTNET_FRIENDBOT_URL}/?addr=${encodeURIComponent(address)}`, {
          signal: AbortSignal.timeout(60_000),
        }),
      );
      status = res.status;
    } catch {
      status = 0;
    }
    // 400 is an account friendbot already funded.
    if ((status >= 200 && status < 300) || status === 400) return;
    if (attempt >= 5) throw new Error(`friendbot did not fund a wallet (HTTP ${String(status)})`);
    await realClock.sleep(5_000 * attempt);
  }
}

/** A classic transaction from `source`, paid by it, through Horizon. */
async function classic(source: Keypair, ops: readonly xdr.Operation[]): Promise<string> {
  const account = await retryNetwork(() => horizon.loadAccount(source.publicKey()));
  const builder = new TransactionBuilder(account, {
    fee: '10000',
    networkPassphrase: Networks.TESTNET,
  });
  for (const op of ops) builder.addOperation(op);
  const tx = builder.setTimeout(120).build();
  tx.sign(source);
  try {
    // Sending the same signed envelope again cannot apply it twice: its
    // sequence number is spent by the first that lands.
    const sent = await retryNetwork(() => horizon.submitTransaction(tx));
    return sent.hash;
  } catch (error) {
    // Only the result codes reach the message: they are public and say what
    // went wrong. Nothing here prints the cause.
    const codes = (error as { response?: { data?: { extras?: { result_codes?: unknown } } } })
      .response?.data?.extras?.result_codes;
    throw new Error(
      `Horizon refused the transaction: ${JSON.stringify(codes ?? 'no result codes')}`,
      { cause: error },
    );
  }
}

async function usdcOf(address: string): Promise<bigint> {
  const account = await retryNetwork(() => horizon.loadAccount(address));
  const line = account.balances.find(
    (b) =>
      'asset_code' in b &&
      b.asset_code === 'USDC' &&
      'asset_issuer' in b &&
      b.asset_issuer === TESTNET_USDC_ISSUER,
  );
  return line === undefined ? 0n : horizonMinor(line.balance);
}

/** A fresh wallet with test XLM and a USDC trustline it signed itself. */
async function wallet(name: string): Promise<Keypair> {
  const kp = Keypair.random();
  await friendbot(kp.publicKey());
  recordTx(`${name}_trustline`, await classic(kp, [Operation.changeTrust({ asset: USDC })]));
  return kp;
}

interface McpText {
  readonly json: Json;
  readonly isError: boolean;
}

async function mcpCall(client: Client, name: string, args: Json): Promise<McpText> {
  const result = await client.callTool({ name, arguments: args });
  const first = (result.content as { type: string; text?: string }[])[0];
  return {
    json: JSON.parse(first?.text ?? '{}') as Json,
    isError: result.isError === true,
  };
}

async function main(): Promise<number> {
  const missing = missingSettings(process.env, RUN_SECRET_NAMES);
  if (missing.length > 0) {
    process.stderr.write(`v1-e2e: set ${missing.join(', ')} (names only are shown)\n`);
    return 2;
  }
  // Read once and kept in this closure only; never printed or written.
  const treasury = Keypair.fromSecret(String(process.env['UJIRA_TREASURY_SECRET']).trim());
  const api = new V1Client(base);
  const run = `r${Date.now().toString(36)}`;
  const evidence: Json = {
    network: 'testnet',
    run,
    startedAt: new Date().toISOString(),
    treasury: treasury.publicKey(),
  };
  const payouts: Json[] = [];
  const cleanups: { name: string; work: () => Promise<void> }[] = [];
  let principal: Keypair | undefined;
  let recipient: Keypair | undefined;
  let result = 'failed';

  try {
    step('server');
    await waitFor({
      what: 'the server to answer /healthz',
      read: async () => {
        try {
          const res = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(5_000) });
          return res.status;
        } catch {
          return 0;
        }
      },
      judge: (status) => (status === 200 ? 'done' : 'wait'),
      describe: (status) => `HTTP ${String(status)}`,
      timeoutMs: 120_000,
      intervalMs: 2_000,
    });
    log(`  server ${base} is up`);

    step('wallets');
    principal = await wallet('principal');
    recipient = await wallet('recipient');
    const me = principal.publicKey();
    evidence['principal'] = me;
    evidence['recipient'] = recipient.publicKey();
    log(`  principal ${me}, recipient ${recipient.publicKey()} (both throwaway)`);
    recordTx(
      'treasury_top_up',
      await classic(treasury, [
        Operation.payment({ destination: me, asset: USDC, amount: horizonAmount(FUND) }),
      ]),
    );
    check((await usdcOf(me)) === FUND, `the principal holds ${horizonAmount(FUND)} USDC`);
    const returnFunds = async (kp: Keypair, name: string) => {
      const held = await usdcOf(kp.publicKey());
      if (held === 0n) return;
      recordTx(
        `${name}_return_to_treasury`,
        await classic(kp, [
          Operation.payment({
            destination: treasury.publicKey(),
            asset: USDC,
            amount: horizonAmount(held),
          }),
        ]),
      );
    };
    const owner = principal;
    const payee = recipient;
    cleanups.push({ name: 'recipient_return', work: () => returnFunds(payee, 'recipient') });
    cleanups.push({ name: 'principal_return', work: () => returnFunds(owner, 'principal') });

    step('sign in');
    const challenge = await api.call('POST', '/v1/auth/challenge', { body: { address: me } });
    const signature = Buffer.from(principal.signMessage(String(challenge['message']))).toString(
      'base64',
    );
    const started = await api.raw('POST', '/v1/auth/session', {
      body: { challengeId: challenge['challengeId'], address: me, signature },
    });
    check(started.status === 200, 'the signed challenge starts a session');
    const cookie = sessionCookieFrom(started.cookies);
    if (cookie === undefined) throw new Error('check failed: no session cookie was set');
    const member = started.json['member'] as { address?: string } | undefined;
    check(member?.address === me, 'the session is the principal wallet');
    cleanups.unshift({
      name: 'sign_out',
      work: async () => {
        await api.call('DELETE', '/v1/auth/session', { session: { cookie } });
      },
    });

    step('organisation and project');
    const made = await api.call('POST', '/v1/principals', {
      session: { cookie },
      body: { name: `Nightly ${run}` },
    });
    const principalId = String((made['principal'] as Json)['id']);
    const project = await api.call('POST', '/v1/projects', {
      session: { cookie },
      body: { principalId, name: 'Nightly e2e' },
    });
    const projectId = String((project['project'] as Json)['id']);
    evidence['principalId'] = principalId;
    evidence['projectId'] = projectId;
    check(projectId !== '', `project ${projectId} created`);
    const session = { cookie, project: projectId };

    step('api key');
    const created = await api.call('POST', '/v1/api-keys', {
      session,
      body: {
        name: 'Nightly e2e',
        scopes: [
          'payouts:read',
          'payouts:write',
          'recipients:read',
          'recipients:write',
          'mandates:read',
        ],
        expiresInDays: 1,
      },
    });
    const key = String(created['secret']);
    const apiKeyId = String((created['apiKey'] as Json)['id']);
    evidence['apiKeyId'] = apiKeyId;
    check(key.startsWith('ujk_test_'), 'a test environment key is issued once');
    cleanups.unshift({
      name: 'revoke_key',
      work: async () => {
        await api.call('DELETE', `/v1/api-keys/${apiKeyId}`, { session });
      },
    });

    // Signs what the server prepared with the principal's wallet and sends it back.
    const signAndSubmit = async (name: string, request: Json): Promise<Json> => {
      check(request['signer'] === me, `${name} is for the principal wallet to sign`);
      const tx = TransactionBuilder.fromXdr(
        String(request['xdr']),
        Networks.TESTNET,
      ) as Transaction;
      tx.sign(owner);
      const sent = await api.call('POST', '/v1/signing/submit', {
        session,
        idempotencyKey: `submit:${String(request['id'])}`,
        body: { signingRequestId: request['id'], xdr: tx.toXdr() },
      });
      recordTx(name, sent['txHash']);
      return sent;
    };

    step('mandate');
    const prepared = await api.call('POST', '/v1/mandates/prepare', {
      session,
      body: {
        name: `Nightly ${run}`,
        limits: {
          totalBudget: token(FUND),
          perPaymentCap: token(USDC_UNIT * 2n),
          perRecipientDailyCap: token(FUND),
          approvalThreshold: token(THRESHOLD),
          payoutTtlSeconds: 3_600,
          expiresAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
        },
      },
    });
    const createdMandate = await signAndSubmit(
      'create_mandate',
      prepared['signingRequest'] as Json,
    );
    const mandateId = String(createdMandate['mandateId']);
    const fund = await api.call('POST', `/v1/mandates/${mandateId}/actions`, {
      session,
      body: { kind: 'fund', amount: FUND.toString() },
    });
    await signAndSubmit('fund_mandate', fund['signingRequest'] as Json);
    const funded = (await api.call('GET', `/v1/mandates/${mandateId}`, { key }))['mandate'] as Json;
    const contractId = String(funded['contractId']);
    evidence['mandate'] = { id: mandateId, contractId };
    check(
      ((funded['state'] as Json)['balance'] as Json)['amount'] === FUND.toString(),
      `mandate ${contractId} holds ${horizonAmount(FUND)} USDC, read with the API key`,
    );

    step('recipient');
    const added = await api.call('POST', '/v1/recipients', {
      key,
      body: { mandateId, label: 'Nightly recipient', address: payee.publicKey() },
    });
    const recipientId = String((added['recipient'] as Json)['id']);
    evidence['recipientId'] = recipientId;
    await signAndSubmit('allow_recipient', added['signingRequest'] as Json);
    const detail = (await api.call('GET', `/v1/recipients/${recipientId}`, { key }))[
      'recipient'
    ] as Json;
    check(
      detail['payable'] === true && detail['status'] === 'active',
      'the recipient is active and payable',
    );

    const payoutBody = (amount: bigint, taskId: string) => ({
      mandateId,
      recipientId,
      amount: token(amount),
      taskId,
    });
    const smallTask = `nightly-${run}-small`;
    const largeTask = `nightly-${run}-large`;

    step('payout below the threshold, over HTTP');
    const smallQuote = (
      await api.call('POST', '/v1/payouts/quote', {
        key,
        body: payoutBody(SMALL, smallTask),
      })
    )['quote'] as Json;
    check(smallQuote['decision'] === 'allowed', 'the quote for 0.5 USDC is allowed');
    const idempotencyKey = randomUUID();
    const small = (
      await api.call('POST', '/v1/payouts', {
        key,
        idempotencyKey,
        body: payoutBody(SMALL, smallTask),
      })
    )['payout'] as Json;
    const smallId = String(small['id']);
    const again = (
      await api.call('POST', '/v1/payouts', {
        key,
        idempotencyKey,
        body: payoutBody(SMALL, smallTask),
      })
    )['payout'] as Json;
    check(again['id'] === smallId, 'the same Idempotency-Key answers the same payout');

    step('payout above the threshold, over MCP');
    const client = new Client({ name: 'ujira-v1-e2e', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/v1/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${key}` } },
      }) as Transport,
    );
    let largeId: string;
    try {
      const tools = (await client.listTools()).tools.map((t) => t.name).sort();
      check(
        tools.join(',') === 'list_receipts,payout_status,quote_payout,request_payout',
        'the MCP serves its four tools to the key',
      );
      const largeQuote = await mcpCall(client, 'quote_payout', payoutBody(LARGE, largeTask));
      check(
        !largeQuote.isError &&
          (largeQuote.json['quote'] as Json | undefined)?.['decision'] === 'approval_required',
        'quote_payout for 1.5 USDC says approval_required',
      );
      const requested = await mcpCall(client, 'request_payout', payoutBody(LARGE, largeTask));
      check(!requested.isError, 'request_payout accepts the payout');
      largeId = String((requested.json['payout'] as Json)['id']);
    } finally {
      await client.close();
    }

    const readPayout = async (id: string) =>
      (await api.call('GET', `/v1/payouts/${id}`, { key }))['payout'] as Json;
    const until = (id: string, target: string, timeoutMs: number) =>
      waitFor({
        what: `payout ${id} to be ${target}`,
        read: () => readPayout(id),
        judge: (p) => payoutVerdict(String(p['status']), target),
        describe: (p) =>
          typeof p['blockedBy'] === 'string'
            ? `${String(p['status'])} ${p['blockedBy']}`
            : String(p['status']),
        timeoutMs,
        intervalMs: 5_000,
      });

    step('the small payout is paid');
    const smallPaid = await until(smallId, 'paid', 600_000);
    check(smallPaid['status'] === 'paid', 'the 0.5 USDC payout is paid without approval');

    step('the large payout waits, and the principal approves it');
    await until(largeId, 'pending_approval', 600_000);
    const queue = await api.call('GET', '/v1/approvals', { session });
    check(
      (queue['items'] as Json[]).some((p) => p['id'] === largeId),
      'the approvals queue lists the 1.5 USDC payout',
    );
    const approve = await api.call('POST', `/v1/mandates/${mandateId}/actions`, {
      session,
      body: { kind: 'approve', payoutId: largeId },
    });
    await signAndSubmit('approve', approve['signingRequest'] as Json);
    const largePaid = await until(largeId, 'paid', 900_000);
    check(largePaid['status'] === 'paid', 'the 1.5 USDC payout is paid after approval');

    step('receipts');
    for (const [name, id] of [
      ['small', smallId],
      ['large', largeId],
    ] as const) {
      const final = await waitFor({
        what: `a receipt for payout ${id}`,
        read: () => readPayout(id),
        judge: (p) => (p['receiptId'] === null ? 'wait' : 'done'),
        describe: () => 'no receipt yet',
        timeoutMs: 300_000,
        intervalMs: 5_000,
      });
      const legs = final['legs'] as Json[];
      const legTx = legs[0]?.['txHash'];
      if (typeof final['requestTxHash'] === 'string') {
        recordTx(`payout_${name}_request`, final['requestTxHash']);
      }
      recordTx(`payout_${name}_paid`, legTx);
      const receiptId = String(final['receiptId']);
      const receipt = (await api.call('GET', `/v1/receipts/${receiptId}`, { key }))[
        'receipt'
      ] as Json;
      check(
        receipt['outcome'] === 'paid' && receipt['txHash'] === legTx,
        `the ${name} receipt says paid and names the payment transaction`,
      );
      const verified = await api.call('GET', `/v1/receipts/${receiptId}/verify`, { key });
      check(
        verified['matched'] === true && verified['field'] === null,
        `the ${name} receipt verifies against the chain`,
      );
      payouts.push({
        name,
        id,
        taskId: String(final['taskId']),
        amount: String((final['amount'] as Json)['amount']),
        status: String(final['status']),
        receiptId,
        documentSha256: String(receipt['documentSha256']),
        verified: true,
        txHash: String(legTx),
      });
    }
    const listed = await api.call('GET', `/v1/receipts?mandateId=${mandateId}`, { key });
    check((listed['items'] as Json[]).length === 2, 'the receipt list holds both payouts');

    const reader = new Client({ name: 'ujira-v1-e2e', version: '1.0.0' });
    await reader.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/v1/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${key}` } },
      }) as Transport,
    );
    try {
      const status = await mcpCall(reader, 'payout_status', { mandateId, taskId: largeTask });
      check(
        (status.json['payout'] as Json | null)?.['status'] === 'paid' &&
          status.json['receipt'] !== null,
        'payout_status over MCP says paid, with its receipt',
      );
      const receipts = await mcpCall(reader, 'list_receipts', { limit: 10 });
      check(
        (receipts.json['items'] as Json[] | undefined)?.length === 2,
        'list_receipts over MCP lists both receipts',
      );
    } finally {
      await reader.close();
    }

    step('close the mandate');
    const spent = (await api.call('GET', `/v1/mandates/${mandateId}`, { key }))['mandate'] as Json;
    const left = BigInt(String(((spent['state'] as Json)['balance'] as Json)['amount']));
    check(left === FUND - SMALL - LARGE, `the mandate has ${horizonAmount(left)} USDC left`);
    const withdraw = await api.call('POST', `/v1/mandates/${mandateId}/actions`, {
      session,
      body: { kind: 'withdraw', amount: left.toString() },
    });
    await signAndSubmit('withdraw', withdraw['signingRequest'] as Json);
    const revoke = await api.call('POST', `/v1/mandates/${mandateId}/actions`, {
      session,
      body: { kind: 'revoke' },
    });
    await signAndSubmit('revoke', revoke['signingRequest'] as Json);
    const closed = (await api.call('GET', `/v1/mandates/${mandateId}`, { key }))['mandate'] as Json;
    check((closed['state'] as Json)['revoked'] === true, 'the mandate is revoked');
    check(
      (await usdcOf(payee.publicKey())) === SMALL + LARGE,
      'the recipient wallet received 2 USDC',
    );
    result = 'passed';
  } catch (error) {
    // An ApiFailure says its code, status and path; nothing else is shown.
    process.stderr.write(`v1-e2e: failed at "${currentStep}": ${reasonOf(error)}\n`);
  } finally {
    // Each runs even when one before it fails, so test USDC goes back to the treasury.
    for (const cleanup of cleanups) {
      try {
        await cleanup.work();
      } catch (error) {
        process.stderr.write(`v1-e2e: cleanup ${cleanup.name} failed: ${reasonOf(error)}\n`);
      }
    }
  }

  evidence['result'] = result;
  if (result !== 'passed') evidence['failedStep'] = currentStep.replace(/[^a-z0-9]+/g, '_');
  evidence['finishedAt'] = new Date().toISOString();
  evidence['payouts'] = payouts;
  evidence['transactions'] = transactions;
  mkdirSync(dirname(evidencePath), { recursive: true });
  writeFileSync(evidencePath, evidenceText(evidence));
  log(`\nevidence written to ${evidencePath}`);
  log(`result: ${result}; transactions:`);
  for (const t of transactions) {
    log(`  ${t.step}: https://stellar.expert/explorer/testnet/tx/${t.hash}`);
  }
  return result === 'passed' ? 0 : 1;
}

main().then(
  (code) => {
    process.exit(code);
  },
  (error: unknown) => {
    process.stderr.write(`v1-e2e: ${reasonOf(error)}\n`);
    process.exit(1);
  },
);
