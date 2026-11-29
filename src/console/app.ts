// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The console API: what a person with their own testnet wallet needs to try
// UJIRA end to end without a terminal. The server builds unsigned
// transactions for the wallet, relays the signed ones it built, and acts as
// the agent on mandates the console created, through the same engine, rails
// and receipts as the demo. The faucet, test recipients and the SDP rail are
// the demo's, added through a ConsoleExtension when the demo runs.
//
// It was built without a login, so every write is either signed by the
// caller's own wallet or bounded by a rate limit, and every body is checked
// against a strict schema before anything else looks at it. With sign in on,
// a mandate's payout requests, recipient names and full addresses are only
// for a session that may act for it (owners.ts); the public demo mandate
// stays open to everyone.

import type { IncomingMessage, ServerResponse } from 'node:http';

import { z } from 'zod';

import {
  ChainError,
  callOptions,
  type MandateAction,
  type SigningRequest,
  type TxSigner,
} from '../chain/adapter.js';
import type { StellarChainAdapter } from '../chain/stellar/adapter.js';
import {
  allowEntriesOf,
  classify,
  parseEnvelope,
  type AllowedTx,
} from '../chain/stellar/allowlist.js';
import { address, bytes32, encodeAllowEntries, i128, nativeOf } from '../chain/stellar/codec.js';
import { TESTNET_PASSPHRASE } from '../chain/stellar/gateway.js';
import type { Account, Transaction } from '../chain/stellar/network.js';
import {
  MAX_ALLOW_ENTRIES,
  SIGN_WINDOW_SECONDS,
  createArgs,
  invokeTx,
} from '../chain/stellar/txbuild.js';
import { accountAddress, defaultRecipientRef, taskId } from '../ids.js';
import { send, type ExtraRoutes, type McpBinding } from '../mcp/http.js';
import { WindowLimiter, type HttpSettings } from '../mcp/public.js';
import { TOOLS, type GuardAnswer, type ToolGuard, type ToolName } from '../mcp/server.js';
import { WALLET_RAIL, legacyRailName, railName } from '../rails/rail.js';
import type { ReceiptStore } from '../receipts/log.js';
import { maskDestination } from '../receipts/views.js';
import type { MandateWarning } from '../worker/keep-alive.js';
import type { ConsoleChain } from './chain.js';
import { ApiError, toApiError } from './errors.js';
import type { ApiRoute, ConsoleExtension } from './extension.js';
import { engineFor, mandateView, payoutsOf, type MandateServices } from './mandates.js';
import type { ConsoleOwners, OwnerAction, OwnerSession } from './owners.js';
import { defaultLabel, type MandateEntry, type RegistryStore } from './registry.js';
import { jsonBody, parse, take } from './request.js';
import type { ConsoleSettings } from './settings.js';
import {
  checkCreateParams,
  describe,
  describeCreate,
  parseBuildRequest,
  type BuildRequest,
} from './txbuild.js';
import { createWeb } from './web.js';

export const EXPLORER_TX = 'https://stellar.expert/explorer/testnet/tx/';

/** The longest a relay waits for the ledger, inside the HTTP deadline. */
const RELAY_TIMEOUT_MS = 100_000;

/** Built transactions kept for their signed copy; older ones are dropped first. */
const MAX_BUILT = 5_000;

/** The adapter's name for what each console action asks the wallet to sign. */
const ACTION_KIND: Readonly<Record<BuildRequest['action'], MandateAction['kind']>> = {
  create_mandate: 'create',
  allow_recipients: 'allow_recipients',
  fund_mandate: 'fund',
  pause: 'pause',
  resume: 'resume',
  revoke: 'revoke',
  // A sweep returns the balance to the owner, which is what a withdraw is.
  sweep: 'withdraw',
  approve: 'approve',
  reject: 'reject',
  withdraw: 'withdraw',
};
const EXPLORER_CONTRACT = 'https://stellar.expert/explorer/testnet/contract/';
const HOUR = 3_600_000;

export interface ConsoleOptions {
  readonly settings: ConsoleSettings;
  readonly http: HttpSettings;
  readonly agent: TxSigner;
  readonly executor: TxSigner;
  /** Mandate reads and the engine's chain calls go through this, never a gateway. */
  readonly adapter: StellarChainAdapter;
  readonly receipts: ReceiptStore;
  readonly registry: RegistryStore;
  readonly chain: ConsoleChain;
  /** The demo's routes, rails and config, when the demo runs. */
  readonly extension?: ConsoleExtension;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
  /** What the keep alive runs found wrong with a mandate's ledger entries. */
  readonly warnings?: (contract: string) => readonly MandateWarning[];
  /**
   * Recognises a mandate owner's session once sign in is on. Left out with
   * sign in on, nobody is an owner, so nothing is paid or shown in full.
   */
  readonly owners?: ConsoleOwners;
  /** The public demo mandate, open to everyone whether sign in is on or not. */
  readonly publicDemo?: string;
}

/** Whether a request may act for a mandate as its owner, asked one mandate at a time. */
type MayAct = (entry: MandateEntry, action: OwnerAction) => Promise<boolean>;

const NOT_OWNER_PAYOUT = 'Only the owner of this mandate, signed in, can request payouts on it';

const submitBody = z.object({ xdr: z.string().min(1).max(60_000) }).strict();
const recipientField = z.string().min(1).max(256);
const quoteBody = z
  .object({
    recipient: recipientField,
    amount: z.string().min(1).max(40),
    // The dashboard sends the rails' old names; railName reads both.
    rail: railName.default(WALLET_RAIL),
    taskId: taskId.optional(),
  })
  .strict();
const requestBody = quoteBody.extend({ taskId });

/** A contract's return value as one string, for display. */
function returnText(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'bigint' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return JSON.stringify(value, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
}

/**
 * The dashboard knows rails by their old names, so answers to it carry
 * those: a quote or a receipt, or a list of receipts.
 */
function withLegacyRails(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value;
  const out: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  if (typeof out['rail'] === 'string') out['rail'] = legacyRailName(out['rail']);
  const receipts = out['receipts'];
  if (Array.isArray(receipts)) out['receipts'] = receipts.map(withLegacyRails);
  return out;
}

export function createConsole(o: ConsoleOptions): ExtraRoutes {
  const { settings, registry, chain, extension } = o;
  const now = o.now ?? Date.now;
  const log = o.log ?? (() => undefined);
  const lim = settings.limits;
  const limiters = {
    api: new WindowLimiter(lim.apiCallsPerMinute, 60_000, now),
    payouts: new WindowLimiter(lim.mandatePayoutsPerHour, HOUR, now),
    toolCalls: new WindowLimiter(o.http.limits.toolCallsPerMinute, 60_000, now),
  };
  const isPublicDemo = (id: string) => o.publicDemo !== undefined && id === o.publicDemo;
  const services: MandateServices = {
    adapter: o.adapter,
    receipts: o.receipts,
    agent: o.agent,
    executor: o.executor,
    now: () => new Date(now()),
    log,
  };
  // The demo's rails and shared destinations pay through accounts UJIRA
  // holds, which is fine for the shared demo mandate's test money and never
  // for a principal's own mandate: there they would move its funds through
  // UJIRA's hands.
  const demoServices: MandateServices =
    extension === undefined ? services : { ...services, extension };
  const servicesFor = (entry: MandateEntry) => (isPublicDemo(entry.id) ? demoServices : services);
  const sharedFor = (entry: MandateEntry): readonly string[] =>
    isPublicDemo(entry.id) ? (extension?.sharedDestinations ?? []) : [];

  /**
   * What the request may do as a mandate's owner. With sign in off there is
   * no session to tell anyone apart by, so everyone acts as the owner, as the
   * console always worked. The session is looked up once, on first need.
   */
  function ownerOf(req: IncomingMessage): MayAct {
    if (settings.signIn !== true) return () => Promise.resolve(true);
    let session: Promise<OwnerSession | undefined> | undefined;
    return async (entry, action) => {
      if (isPublicDemo(entry.id)) return true;
      session ??= o.owners?.sessionOf(req) ?? Promise.resolve(undefined);
      const found = await session;
      return found === undefined ? false : await found.mayAct(entry, action);
    };
  }

  /** The entry as someone who is not its owner may use it: no names to resolve. */
  const unnamed = (entry: MandateEntry): MandateEntry => ({ ...entry, recipients: [] });
  const pages = createWeb({
    siteDir: settings.siteDir,
    appDir: settings.consoleDir,
    embedDir: settings.embedDir,
    ...(settings.canonicalHost === undefined ? {} : { canonicalHost: settings.canonicalHost }),
  });
  /** Labels typed for an allow_recipients transaction that has not landed yet. */
  const pendingLabels = new Map<string, Map<string, string>>();
  /**
   * What this server built, by transaction hash, so a signed copy is checked
   * against exactly what was built. The hash covers everything but the
   * signatures, so the wallet's copy has the same one.
   */
  const built = new Map<string, SigningRequest>();

  function remember(req: BuildRequest, xdr: string, hash: string, summary: string): void {
    const at = now();
    for (const [key, r] of built) {
      if (Date.parse(r.expiresAt) <= at || built.size >= MAX_BUILT) built.delete(key);
      else break;
    }
    built.set(hash, {
      network: o.adapter.network,
      xdr,
      signer: req.source,
      action: ACTION_KIND[req.action],
      summary,
      expiresAt: new Date(at + SIGN_WINDOW_SECONDS * 1000).toISOString(),
    });
  }
  const allowCtx = {
    factory: settings.factory,
    usdc: settings.usdc,
    agent: o.agent.publicKey,
    executor: o.executor.publicKey,
    isRegistered: (id: string) => registry.mandate(id) !== undefined,
  };

  function origin(req: IncomingMessage): string {
    if (settings.publicOrigin !== undefined) return settings.publicOrigin;
    const host = req.headers.host ?? '';
    const safeHost = /^[A-Za-z0-9.-]+(:\d{1,5})?$/.test(host) ? host : 'localhost';
    const forwarded = String(req.headers['x-forwarded-proto'] ?? '')
      .split(',')[0]
      ?.trim();
    const proto =
      o.http.clientIp.trustProxy && (forwarded === 'https' || forwarded === 'http')
        ? forwarded
        : 'http';
    return `${proto}://${safeHost}`;
  }

  function mandateOr404(id: string): MandateEntry {
    const entry = registry.mandate(id);
    if (entry === undefined) {
      throw new ApiError(404, 'mandate_not_found', 'This server did not create that mandate');
    }
    return entry;
  }

  // Routes.

  function config() {
    return {
      network: 'testnet',
      networkPassphrase: TESTNET_PASSPHRASE,
      rpcUrl: settings.publicRpcUrl,
      horizonUrl: settings.horizonUrl,
      explorerTxBase: EXPLORER_TX,
      factory: settings.factory,
      asset: {
        code: settings.usdc.code,
        issuer: settings.usdc.issuer,
        contract: settings.usdc.contract,
        decimals: 7,
      },
      agent: o.agent.publicKey,
      executor: o.executor.publicKey,
      sdpAvailable: false,
      // The dashboard offers the faucet unless told it is off.
      faucet: { amount: '0', enabled: false },
      ...extension?.config(),
      // Last, so nothing can tell the dashboard to ask for a sign in the
      // server is not serving.
      signIn: settings.signIn === true,
    };
  }

  async function account(addr: string) {
    const valid = parse(accountAddress, addr);
    const view = await chain.account(valid, settings.usdc);
    return {
      address: valid,
      exists: view.exists,
      xlm: view.xlm,
      usdc: view.usdc === null ? null : view.usdc.toString(),
    };
  }

  /** The allowlist entries to send, after dropping pairs already on chain. */
  async function allowEntries(req: Extract<BuildRequest, { action: 'allow_recipients' }>) {
    const entry = mandateOr404(req.params.mandate);
    if (req.source !== entry.principal) {
      throw new ApiError(
        403,
        'not_owner',
        'Only the wallet that owns this mandate can add recipients',
      );
    }
    const list = req.params.recipients;
    const labels = new Set<string>();
    const addresses = new Set<string>();
    for (const r of list) {
      if (labels.has(r.label) || addresses.has(r.address)) {
        throw new ApiError(
          400,
          'duplicate_recipient',
          'Each recipient and each name may appear once',
        );
      }
      labels.add(r.label);
      addresses.add(r.address);
      const taken = entry.recipients.find((e) => e.label === r.label && e.address !== r.address);
      if (taken !== undefined) {
        throw new ApiError(
          409,
          'label_taken',
          `The name ${r.label} is already used for another wallet`,
        );
      }
    }
    const shared = sharedFor(entry);
    const destinations = (addr: string) => [addr, ...shared];
    const wanted = list.flatMap((r) =>
      destinations(r.address).map((destination) => ({
        recipientRef: defaultRecipientRef(r.address),
        destination,
        label: r.label,
        address: r.address,
      })),
    );
    const client = o.adapter.mandate(entry.id);
    const allowed = await Promise.all(
      wanted.map((w) => client.isAllowed(w.recipientRef, w.destination)),
    );
    const missing = wanted.filter((_, i) => allowed[i] !== true);
    const done = list.filter((r) => !missing.some((m) => m.address === r.address));
    // Already on chain: the new name applies now, with nothing to sign.
    if (done.length > 0) {
      await registry.upsertRecipients(
        entry.id,
        done.map((r) => ({
          label: r.label,
          address: r.address,
          recipientRef: defaultRecipientRef(r.address),
        })),
      );
    }
    if (missing.length === 0) {
      throw new ApiError(
        409,
        'already_allowed',
        'Every one of these recipients is already allowed',
      );
    }
    if (missing.length > MAX_ALLOW_ENTRIES) {
      throw new ApiError(
        400,
        'too_many_recipients',
        `Add at most ${Math.floor(MAX_ALLOW_ENTRIES / (1 + shared.length))} recipients at a time`,
      );
    }
    const pending = pendingLabels.get(entry.id) ?? new Map<string, string>();
    for (const m of missing) pending.set(m.address, m.label);
    if (pendingLabels.size > 10_000) pendingLabels.clear();
    pendingLabels.set(entry.id, pending);
    return missing;
  }

  async function build(raw: unknown) {
    const req = parseBuildRequest(raw);
    if (req.action === 'create_mandate') {
      const ctx = {
        principal: req.source,
        agent: o.agent.publicKey,
        executor: o.executor.publicKey,
        asset: settings.usdc.contract,
        now: Math.floor(now() / 1000),
      };
      checkCreateParams(req.params, ctx);
      const tx = invokeTx(
        await chain.loadAccount(req.source),
        settings.factory,
        'create',
        createArgs(req.params, ctx),
      );
      const prepared = await chain.prepare(tx);
      const description = describeCreate(req.params, o.agent.publicKey);
      const xdr = prepared.toXdr();
      remember(req, xdr, Buffer.from(prepared.hash()).toString('hex'), description);
      return { xdr, description };
    }
    const mandate = req.params.mandate;
    mandateOr404(mandate);
    let tx: (account: Account) => Transaction;
    const source = address(req.source);
    switch (req.action) {
      case 'allow_recipients': {
        const entries = await allowEntries(req);
        tx = (a) => invokeTx(a, mandate, 'allow_recipients', [encodeAllowEntries(entries)]);
        break;
      }
      case 'fund_mandate':
        tx = (a) =>
          invokeTx(a, settings.usdc.contract, 'transfer', [
            source,
            address(mandate),
            i128(req.params.amount),
          ]);
        break;
      case 'pause':
      case 'sweep':
        tx = (a) => invokeTx(a, mandate, req.action, [source]);
        break;
      case 'resume':
      case 'revoke':
        tx = (a) => invokeTx(a, mandate, req.action, []);
        break;
      case 'approve':
      case 'reject': {
        const id = bytes32(req.params.payoutId);
        tx = (a) => invokeTx(a, mandate, req.action, [source, id]);
        break;
      }
      case 'withdraw':
        tx = (a) => invokeTx(a, mandate, 'withdraw', [i128(req.params.amount)]);
        break;
    }
    const prepared = await chain.prepare(tx(await chain.loadAccount(req.source)));
    const description = describe(req);
    const xdr = prepared.toXdr();
    remember(req, xdr, Buffer.from(prepared.hash()).toString('hex'), description);
    return { xdr, description };
  }

  async function afterSuccess(kind: AllowedTx, value: string | undefined, hash: string) {
    if (kind.kind === 'create') {
      if (value === undefined) return undefined;
      await registry.addMandate({
        id: value,
        principal: kind.principal,
        createdAt: new Date(now()).toISOString(),
        createTx: hash,
      });
      log('console mandate created');
      return value;
    }
    if (kind.kind === 'mandate' && kind.method === 'allow_recipients') {
      const entry = registry.mandate(kind.mandate);
      if (entry === undefined) return undefined;
      const pending = pendingLabels.get(kind.mandate);
      const people = allowEntriesOf(kind.args).filter(
        (e) => e.ref === defaultRecipientRef(e.destination),
      );
      await registry.upsertRecipients(
        kind.mandate,
        people.map((e) => ({
          label: pending?.get(e.destination) ?? defaultLabel(entry.recipients, e.destination),
          address: e.destination,
          recipientRef: e.ref,
        })),
      );
      for (const e of people) pending?.delete(e.destination);
    }
    return undefined;
  }

  async function submit(raw: unknown) {
    const { xdr: envelope } = parse(submitBody, raw);
    const tx = parseEnvelope(envelope);
    const kind = classify(tx, allowCtx);
    if (tx.signatures.length === 0) {
      throw new ApiError(
        400,
        'unsigned',
        'The transaction has no signature; sign it in your wallet',
      );
    }
    if (kind.kind === 'trustline') {
      // The demo builds trustlines for wallets it onboards; they never touch a mandate.
      const sent = await chain.submit(tx);
      const value: unknown =
        sent.returnValue === undefined ? undefined : nativeOf(sent.returnValue);
      return {
        hash: sent.hash,
        status: sent.status,
        returnValue: returnText(value),
        ...(sent.reason === undefined ? {} : { reason: sent.reason }),
      };
    }
    const hash = Buffer.from(tx.hash()).toString('hex');
    const expected = built.get(hash);
    if (expected === undefined) {
      throw new ChainError(
        'SIGNING_REQUEST_MISMATCH',
        'This server did not build that transaction, or it ran out of time; build it again',
        { reason: 'tx_not_allowed' },
      );
    }
    let sent: { txHash: string; contract?: string };
    try {
      sent = await o.adapter.submitSigned(envelope, expected, callOptions(hash, RELAY_TIMEOUT_MS));
    } catch (error) {
      // A transaction the chain took and failed is an answer, not an error,
      // as the dashboard has always read it.
      if (
        error instanceof ChainError &&
        (error.code === 'CONTRACT_REFUSED' || error.code === 'TX_FAILED') &&
        error.txHash !== undefined
      ) {
        built.delete(hash);
        return {
          hash: error.txHash,
          status: 'FAILED',
          returnValue: null,
          ...(error.reason === undefined ? {} : { reason: error.reason }),
        };
      }
      throw error;
    }
    built.delete(hash);
    const mandate = await afterSuccess(kind, sent.contract, sent.txHash);
    return {
      hash: sent.txHash,
      status: 'SUCCESS',
      returnValue: sent.contract ?? null,
      ...(mandate === undefined ? {} : { mandate }),
    };
  }

  async function mandates(url: URL, req: IncomingMessage) {
    const principal = parse(accountAddress, url.searchParams.get('principal') ?? '');
    const list = registry.mandatesOf(principal);
    const may = ownerOf(req);
    // Contract ids are public on chain, but which ones a wallet owns here is
    // for that wallet, so with sign in on the list is the caller's own.
    const mine = await Promise.all(list.map((m) => may(m, 'read')));
    return {
      mandates: list
        .filter((_, i) => mine[i] === true)
        .map((m) => ({ id: m.id, createdAt: m.createdAt, createTx: m.createTx })),
    };
  }

  async function mandate(id: string, req: IncomingMessage) {
    const entry = mandateOr404(id);
    const owner = await ownerOf(req)(entry, 'read');
    const view = await mandateView(entry, o.adapter);
    return {
      ...view,
      // The names are the owner's own words; the addresses are on chain, but
      // a list of them is who this principal pays.
      ...(owner
        ? {}
        : { recipients: entry.recipients.map((r) => ({ address: maskDestination(r.address) })) }),
      mcpUrl: `${origin(req)}/m/${id}/mcp`,
      sdpAvailable: isPublicDemo(id) && config().sdpAvailable,
      explorerContractUrl: `${EXPLORER_CONTRACT}${id}`,
      warnings: o.warnings?.(id) ?? [],
    };
  }

  async function payouts(id: string, req: IncomingMessage) {
    const entry = mandateOr404(id);
    const owner = await ownerOf(req)(entry, 'read');
    const list = await payoutsOf(entry, services);
    return {
      payouts: owner
        ? list
        : list.map((p) => ({
            ...p,
            recipient: maskDestination(p.recipient),
            recipientLabel: null,
          })),
    };
  }

  async function tool(
    name: ToolName,
    entry: MandateEntry,
    args: Record<string, unknown>,
    named: boolean,
  ) {
    const t = TOOLS.find((x) => x.name === name);
    if (t === undefined) throw new ApiError(500, 'internal_error', 'Missing tool');
    const engine = engineFor(named ? entry : unnamed(entry), servicesFor(entry));
    return withLegacyRails(await t.run(engine, args));
  }

  async function agent(id: string, which: 'quote' | 'request', raw: unknown, req: IncomingMessage) {
    const entry = mandateOr404(id);
    const may = ownerOf(req);
    if (which === 'quote') {
      const b = parse(quoteBody, raw);
      return tool(
        'quote_payout',
        entry,
        {
          recipient: b.recipient,
          amount: b.amount,
          rail: b.rail,
          ...(b.taskId === undefined ? {} : { task_id: b.taskId }),
        },
        await may(entry, 'read'),
      );
    }
    // Before the body is checked and the rate limit counted, so someone who
    // may not pay learns nothing from the answer and cannot use up the
    // owner's hourly payouts.
    if (!(await may(entry, 'write'))) throw new ApiError(403, 'not_owner', NOT_OWNER_PAYOUT);
    const b = parse(requestBody, raw);
    take(limiters.payouts, id, 'payout requests on this mandate');
    return tool(
      'request_payout',
      entry,
      { recipient: b.recipient, amount: b.amount, rail: b.rail, task_id: b.taskId },
      true,
    );
  }

  type Handler = Exclude<ApiRoute, 'wrong_method' | undefined>;
  const body = (req: IncomingMessage) => jsonBody(req, o.http.maxBodyBytes);

  function routeOf(method: string, path: string): ApiRoute {
    const one = (m: string, h: Handler) => (method === m ? h : 'wrong_method');
    const fixed: Record<string, () => Handler | 'wrong_method'> = {
      '/api/config': () => one('GET', () => Promise.resolve(config())),
      '/api/tx/build': () => one('POST', async (req) => build(await body(req))),
      '/api/tx/submit': () => one('POST', async (req) => submit(await body(req))),
      '/api/mandates': () => one('GET', (req, _client, url) => mandates(url, req)),
    };
    const exact = fixed[path];
    if (exact !== undefined) return exact();
    const acct = /^\/api\/accounts\/([^/]+)$/.exec(path)?.[1];
    if (acct !== undefined) return one('GET', () => account(acct));
    const m = /^\/api\/mandates\/(C[A-Z2-7]{55})(\/[a-z/]+)?$/.exec(path);
    if (m?.[1] === undefined) return extension?.route(method, path);
    const id = m[1];
    switch (m[2]) {
      case undefined:
        return one('GET', (req) => mandate(id, req));
      case '/payouts':
        return one('GET', (req) => payouts(id, req));
      case '/receipts':
        // Receipts are public by design, and every MCP client is told so.
        return one('GET', async () => tool('list_receipts', mandateOr404(id), {}, false));
      case '/agent/quote':
        return one('POST', async (req) => agent(id, 'quote', await body(req), req));
      case '/agent/request':
        return one('POST', async (req) => agent(id, 'request', await body(req), req));
      default:
        return undefined;
    }
  }

  async function api(req: IncomingMessage, res: ServerResponse, path: string, client: string) {
    const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
    try {
      take(limiters.api, client, 'requests from your address');
      const handler = routeOf(req.method ?? 'GET', path);
      if (handler === undefined) throw new ApiError(404, 'not_found', 'There is no such API route');
      if (handler === 'wrong_method') {
        throw new ApiError(405, 'method_not_allowed', 'That method is not allowed on this route');
      }
      const url = new URL(req.url ?? '/', 'http://localhost');
      send(res, 200, await handler(req, client, url), headers);
    } catch (error) {
      const e = toApiError(error);
      if (e.status >= 500) log(`api error ${e.code}`);
      const retry = e.retryAfterSeconds;
      send(
        res,
        e.status,
        {
          error: {
            code: e.code,
            message: e.message,
            ...(retry === undefined ? {} : { retryAfterSeconds: retry }),
          },
        },
        retry === undefined ? headers : { ...headers, 'retry-after': String(retry) },
      );
    }
  }

  const refuse = (message: string): GuardAnswer => ({ answer: message, isError: true });

  function guardFor(id: string, mayPay: boolean): ToolGuard {
    return (name) => {
      if (!limiters.toolCalls.take('all').ok) {
        return refuse(
          'rate_limited: this server is answering too many calls right now; try again in a minute',
        );
      }
      // Before the mandate's payout limit, so a caller who may not pay cannot use it up.
      if (name === 'request_payout' && !mayPay) {
        return refuse(
          'forbidden: only the owner of this mandate, signed in to UJIRA, can request payouts on it. Nothing was sent.',
        );
      }
      if (name === 'request_payout' && !limiters.payouts.take(id).ok) {
        return refuse(
          `rate_limited: this mandate takes at most ${lim.mandatePayoutsPerHour} payout requests an hour; try again later`,
        );
      }
      return undefined;
    };
  }

  function namesFor(entry: MandateEntry, named: boolean): string {
    const count = entry.recipients.length;
    if (count === 0) return 'This mandate has no named recipients yet.';
    if (!named) {
      return `This mandate has ${count === 1 ? '1 recipient' : `${String(count)} recipients`}; only its owner sees their names and addresses.`;
    }
    return `Recipients on this mandate, by name: ${entry.recipients
      .map((r) => `${r.label} (${r.address})`)
      .join(', ')}. Pass the name or the address as recipient.`;
  }

  function notesFor(entry: MandateEntry, named: boolean, mayPay: boolean) {
    const names = namesFor(entry, named);
    const pays = mayPay ? '' : ' Only its owner, signed in to UJIRA, can request payouts here.';
    const shared = `This is mandate ${entry.id} on Stellar testnet; its owner set the rules on chain and approves larger payouts in their own wallet. Test money only.`;
    return {
      notes: {
        quote_payout: names,
        request_payout: `${shared}${pays} ${names}`,
      } as Partial<Record<ToolName, string>>,
      instructions: `UJIRA mandate. ${shared}${pays} ${names} Task IDs and receipts on this mandate are visible to anyone with its URL, so never put personal data in them.`,
    };
  }

  return {
    async mandateMcp(id: string, _client: string, req: IncomingMessage) {
      const entry = registry.mandate(id);
      if (entry === undefined) return undefined;
      const may = ownerOf(req);
      const named = await may(entry, 'read');
      const mayPay = await may(entry, 'write');
      const binding: McpBinding = {
        engine: engineFor(named ? entry : unnamed(entry), servicesFor(entry)),
        options: { guard: guardFor(id, mayPay), ...notesFor(entry, named, mayPay) },
      };
      return binding;
    },
    async handle(req, res, path, client) {
      if (path === '/api' || path.startsWith('/api/')) {
        await api(req, res, path, client);
        return true;
      }
      return pages(req, res, path);
    },
  };
}
