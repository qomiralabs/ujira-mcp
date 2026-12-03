// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The /v1 routes exactly as the web role composes them, on a test database
// logged in as the app and the Stellar adapter on the fake RPC: a person signs
// in with a wallet, adds a recipient with the session, makes an API key, and a
// platform adds another recipient with that key. Another principal's key sees
// none of it.

import { randomBytes, randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { createV1App } from '../src/api/app.js';
import { StellarChainAdapter } from '../src/chain/stellar/adapter.js';
import { StellarAgentAccounts } from '../src/chain/stellar/agent-accounts.js';
import { TESTNET_USDC_ISSUER } from '../src/chain/stellar/testnet.js';
import {
  agentKeys,
  audit,
  entryPoints,
  mandates,
  payoutMethods,
  type Database,
  type ProjectContext,
} from '../src/db/index.js';
import {
  createTestDatabase,
  databaseAsServiceRoles,
  testContract,
  type TestDatabase,
} from '../src/db/testing/index.js';
import type { AgentKeyService } from '../src/keys/agent-keys.js';
import { createSealer } from '../src/keys/sealer.js';
import { RECIPIENT_DESTINATION_ASSET, v1Routes } from '../src/server/v1-routes.js';
import { codeOf, requestFor, type Request } from './api-key-helpers.js';
import { FakeNetwork } from './fake-network.js';
import { ASSET, FakeMandateRpc, MANDATE, principal } from './fake-rpc.js';
import { clientFor, ORIGIN, signInWith, wallet, type Call } from './sign-in-helpers.js';

const adminUrl = inject('dbAdminUrl');
const roleUrls = inject('dbRoleUrls');

const FACTORY = 'CB4AYBA5NVQPVPNOWUCSZQK6ZIGOF7KSCS6SF6UV6D2OKPDXLHEPD4V7';
const TESTNET = 'stellar:testnet';

let database: TestDatabase;
let db: Database;
let network: FakeNetwork;
let adapter: StellarChainAdapter;
let request: Request;
let call: Call;
let keyService: AgentKeyService;
// Every friendbot call the composed routes make.
let friendbotCalls = 0;
const lines: string[] = [];
const kek = randomBytes(32).toString('base64');

beforeAll(async () => {
  database = await createTestDatabase(adminUrl, import.meta.url);
  db = databaseAsServiceRoles(roleUrls, database);
  network = new FakeNetwork();
  adapter = new StellarChainAdapter({
    gateway: new FakeMandateRpc(),
    chain: network,
    factory: FACTORY,
    asset: { code: 'USDC', issuer: TESTNET_USDC_ISSUER, contract: ASSET },
  });
  const composed = v1Routes({
    db,
    adapter,
    origin: ORIGIN,
    network: 'testnet',
    log: (line) => lines.push(line),
    sealer: createSealer(kek),
    addressKey: randomBytes(32),
    // Friendbot always obliges here, and counts; funding failures are the
    // key module's tests.
    agentAccounts: new StellarAgentAccounts({
      network: TESTNET,
      chain: {
        friendbot: () => {
          friendbotCalls += 1;
          return Promise.resolve();
        },
        accountFacts: () => Promise.resolve({ exists: true, trustlines: [], memoRequired: false }),
      },
    }),
  });
  keyService = composed.agentKeys;
  const { app } = createV1App({ routes: composed.routes, log: (line) => lines.push(line) });
  request = requestFor(app);
  call = clientFor(app);
});

afterAll(async () => {
  await db.close();
  await database.drop();
});

interface Owner extends ProjectContext {
  readonly cookie: string;
  readonly mandateId: string;
}

/** A wallet the fake network says can take testnet USDC. */
function receivable(): string {
  const address = wallet().publicKey();
  network.facts.set(address, {
    exists: true,
    trustlines: [RECIPIENT_DESTINATION_ASSET],
    memoRequired: false,
  });
  return address;
}

/**
 * A principal whose owner is signed in, with a mandate. A contract belongs to
 * one mandate, so each owner takes a contract of its own by default, one the
 * chain never sees. The fake RPC serves only MANDATE, so the one test in this
 * database whose mandate goes on chain names it.
 */
async function owner(contractAddress: string = testContract()): Promise<Owner> {
  const kp = wallet();
  const made = await db.unscoped((tx) =>
    entryPoints.createPrincipal(tx, {
      name: 'Acme',
      projectName: 'Main',
      ownerWallet: kp.publicKey(),
    }),
  );
  const context = { principalId: made.principalId, projectId: made.projectId };
  const mandateId = await db.tenant(context).transaction(async (tx) => {
    const key = await agentKeys.create(
      tx,
      {
        network: TESTNET,
        publicKey: wallet().publicKey(),
        secretCiphertext: Buffer.alloc(48, 1),
        secretNonce: Buffer.alloc(12, 2),
      },
      adapter,
    );
    const mandate = await mandates.create(
      tx,
      {
        name: 'Payroll',
        network: TESTNET,
        contractAddress,
        asset: 'USDC',
        scale: 7,
        agent: { keyId: key.id },
        principalWallet: principal.publicKey,
      },
      adapter,
    );
    return mandate.id;
  });
  const { token } = await signInWith(call, kp, { client: `client-${randomUUID()}` });
  if (token === undefined) throw new Error('sign in failed');
  return { ...context, cookie: token, mandateId };
}

async function keyFor(o: Owner, scopes: readonly string[]): Promise<string> {
  const created = await request('POST', '/v1/api-keys', {
    cookie: o.cookie,
    project: o.projectId,
    body: { name: 'Platform', scopes },
  });
  expect(created.status).toBe(201);
  return String(created.json?.['secret']);
}

describe('recipients as the web role serves them', () => {
  it('uses the testnet USDC asset the adapter pays', () => {
    expect(RECIPIENT_DESTINATION_ASSET).toBe(`USDC:${TESTNET_USDC_ISSUER}`);
  });

  it('creates a recipient with a session, then another with an API key', async () => {
    const alice = await owner(MANDATE);
    const bySession = await request('POST', '/v1/recipients', {
      cookie: alice.cookie,
      project: alice.projectId,
      body: { mandateId: alice.mandateId, label: 'Ada', address: receivable() },
    });
    expect(bySession.status).toBe(201);
    expect(bySession.json?.['recipient']).toMatchObject({ status: 'active', payable: true });
    expect(bySession.json?.['signingRequest']).toMatchObject({
      action: 'allow_recipients',
      signer: principal.publicKey,
    });

    const key = await keyFor(alice, ['recipients:read', 'recipients:write']);
    const byKey = await request('POST', '/v1/recipients', {
      key,
      body: {
        mandateId: alice.mandateId,
        label: 'Grace',
        address: receivable(),
        email: 'grace@example.com',
      },
    });
    expect(byKey.status).toBe(201);
    const id = (byKey.json?.['recipient'] as { id: string }).id;

    // The email was sealed under the key encryption key and opens again.
    const detail = await request('GET', `/v1/recipients/${id}`, { key });
    expect(detail.json?.['recipient']).toMatchObject({
      label: 'Grace',
      email: 'grace@example.com',
    });
    const listed = await request('GET', '/v1/recipients', { key });
    expect((listed.json?.['items'] as { label: string }[]).map((r) => r.label).sort()).toEqual([
      'Ada',
      'Grace',
    ]);
  });

  it('answers FORBIDDEN to a key that may only read, and NOT_FOUND across principals', async () => {
    // Nothing here reaches the chain: the refused request stops at its scope,
    // and a recipient without an address needs no allowlist call.
    const alice = await owner();
    const bob = await owner();
    const reader = await keyFor(alice, ['recipients:read']);
    const refused = await request('POST', '/v1/recipients', {
      key: reader,
      body: { mandateId: alice.mandateId, label: 'Nope', address: receivable() },
    });
    expect(refused.status).toBe(403);
    expect(codeOf(refused)).toBe('FORBIDDEN');

    const made = await request('POST', '/v1/recipients', {
      cookie: alice.cookie,
      project: alice.projectId,
      body: { mandateId: alice.mandateId, label: 'Linus' },
    });
    expect(made.status).toBe(201);
    const id = (made.json?.['recipient'] as { id: string }).id;
    const bobsKey = await keyFor(bob, ['recipients:read', 'recipients:write']);
    const across = await request('GET', `/v1/recipients/${id}`, { key: bobsKey });
    expect(across.status).toBe(404);
    // Bob's key cannot add to Alice's mandate either.
    const onAlices = await request('POST', '/v1/recipients', {
      key: bobsKey,
      body: { mandateId: alice.mandateId, label: 'Mallory' },
    });
    expect(onAlices.status).toBe(404);
  });

  it('makes no agent key and calls no friendbot when a principal or a project is made', async () => {
    const kp = wallet();
    const { token } = await signInWith(call, kp, { client: `client-${randomUUID()}` });
    if (token === undefined) throw new Error('sign in failed');
    const before = friendbotCalls;
    const made = await request('POST', '/v1/principals', {
      cookie: token,
      body: { name: 'Keyed' },
    });
    expect(made.status).toBe(201);
    const project = made.json?.['project'] as { id: string; principalId: string };
    const context = { principalId: project.principalId, projectId: project.id };
    const second = await request('POST', '/v1/projects', {
      cookie: token,
      body: { principalId: context.principalId, name: 'Second' },
    });
    expect(second.status).toBe(201);
    const next = {
      principalId: context.principalId,
      projectId: (second.json?.['project'] as { id: string }).id,
    };
    expect(friendbotCalls).toBe(before);
    expect(await keyService.active(context)).toBeUndefined();
    expect(await keyService.active(next)).toBeUndefined();

    // The first use makes and funds it, one per project, as a mandate prepare does.
    const key = await keyService.provision(context, 'first-prepare');
    expect(key.network).toBe(TESTNET);
    expect(key.funding.status).toBe('funded');
    expect(friendbotCalls).toBe(before + 1);
    expect((await keyService.activeSigner(context)).publicKey).toBe(key.publicKey);
    const other = await keyService.provision(next, 'first-prepare');
    expect(other.publicKey).not.toBe(key.publicKey);
    await expect(keyService.signer(context, other.id)).rejects.toMatchObject({
      code: 'KEY_NOT_FOUND',
    });
  });

  it('refuses a fourth principal for one wallet and an eleventh project, by default', async () => {
    const kp = wallet();
    const { token } = await signInWith(call, kp, { client: `client-${randomUUID()}` });
    if (token === undefined) throw new Error('sign in failed');
    const ids: string[] = [];
    for (const name of ['One', 'Two', 'Three']) {
      const made = await request('POST', '/v1/principals', { cookie: token, body: { name } });
      expect(made.status).toBe(201);
      ids.push((made.json?.['principal'] as { id: string }).id);
    }
    const fourth = await request('POST', '/v1/principals', {
      cookie: token,
      body: { name: 'Four' },
    });
    expect(fourth.status).toBe(409);
    expect(codeOf(fourth)).toBe('PRINCIPAL_LIMIT_REACHED');
    const principalId = ids[0] ?? randomUUID();
    for (let n = 2; n <= 10; n += 1) {
      const added = await request('POST', '/v1/projects', {
        cookie: token,
        body: { principalId, name: `Project ${String(n)}` },
      });
      expect(added.status).toBe(201);
    }
    const eleventh = await request('POST', '/v1/projects', {
      cookie: token,
      body: { principalId, name: 'Eleven' },
    });
    expect(eleventh.status).toBe(409);
    expect(codeOf(eleventh)).toBe('PROJECT_LIMIT_REACHED');
  });

  it('serves the mandate routes and the signed submit only when it knows the UJIRA executor', () => {
    const paths = (executor?: string) =>
      v1Routes({
        db,
        adapter,
        origin: ORIGIN,
        network: 'testnet',
        ...(executor === undefined ? {} : { executor }),
        log: () => undefined,
        sealer: createSealer(kek),
        addressKey: randomBytes(32),
        agentAccounts: new StellarAgentAccounts({
          network: TESTNET,
          chain: {
            friendbot: () => Promise.resolve(),
            accountFacts: () =>
              Promise.resolve({ exists: true, trustlines: [], memoRequired: false }),
          },
        }),
      }).routes.map((r) => `${r.method} ${r.path}`);
    const mandateRoutes = [
      'post /v1/mandates/prepare',
      'post /v1/mandates/import',
      'get /v1/mandates',
      'get /v1/mandates/{id}',
      'post /v1/mandates/{id}/actions',
      'post /v1/signing/submit',
    ];
    expect(paths(wallet().publicKey())).toEqual(expect.arrayContaining(mandateRoutes));
    expect(paths().filter((p) => mandateRoutes.includes(p))).toEqual([]);
  });

  it('hands the widget a token for one recipient that works only there, only until revoked', async () => {
    const alice = await owner();
    const key = await keyFor(alice, ['recipients:read', 'recipients:write']);
    const made = await request('POST', '/v1/recipients', {
      key,
      body: { mandateId: alice.mandateId, label: `Invitee ${randomUUID().slice(0, 6)}` },
    });
    const recipientId = (made.json?.['recipient'] as { id: string }).id;
    const other = await request('POST', '/v1/recipients', {
      key,
      body: { mandateId: alice.mandateId, label: `Other ${randomUUID().slice(0, 6)}` },
    });
    const otherId = (other.json?.['recipient'] as { id: string }).id;

    const session = await request('POST', '/v1/embed/sessions', { key, body: { recipientId } });
    expect(session.status).toBe(201);
    const token = String(session.json?.['token']);
    const sessionId = (session.json?.['session'] as { id: string }).id;
    expect(token).toMatch(/^ujes_test_/);

    // The hosted invite page reads its recipient without an Origin header.
    const widget = { key: token, origin: null, headers: { 'sec-fetch-site': 'same-origin' } };
    const onboarding = await request('GET', '/v1/embed/onboarding', widget);
    expect(onboarding.status).toBe(200);
    expect(onboarding.json).toMatchObject({
      recipientId,
      network: TESTNET,
      methods: ['stellar_wallet'],
      neverPayable: [TESTNET_USDC_ISSUER],
    });

    const address = receivable();
    const body = { method: 'stellar_wallet', destination: { network: TESTNET, address } };
    const saved = await request('POST', `/v1/embed/recipients/${recipientId}/methods`, {
      key: token,
      origin: ORIGIN,
      body,
    });
    expect(saved.status).toBe(201);
    const again = await request('POST', `/v1/embed/recipients/${recipientId}/methods`, {
      key: token,
      origin: ORIGIN,
      body,
    });
    expect(again.json?.['id']).toBe(saved.json?.['id']);
    // Saved through the token and not proven: shown, and not paid.
    const detail = await request('GET', `/v1/recipients/${recipientId}`, { key });
    expect(detail.json?.['recipient']).toMatchObject({ status: 'unverified', payable: false });
    const quoted = await request('POST', '/v1/payouts/quote', {
      key: await keyFor(alice, ['payouts:read']),
      body: {
        mandateId: alice.mandateId,
        recipientId,
        amount: { amount: '1000000', asset: 'USDC', network: TESTNET, scale: 7 },
      },
    });
    expect(quoted.json?.['quote']).toMatchObject({
      decision: 'blocked',
      blockedBy: 'RECIPIENT_HAS_NO_METHOD',
    });

    // A token can save a few wallets for its recipient, and no more.
    for (let saves = 1; saves < 5; saves += 1) {
      const more = await request('POST', `/v1/embed/recipients/${recipientId}/methods`, {
        key: token,
        origin: ORIGIN,
        body: {
          method: 'stellar_wallet',
          destination: { network: TESTNET, address: receivable() },
        },
      });
      expect(more.status).toBe(201);
    }
    const sixth = await request('POST', `/v1/embed/recipients/${recipientId}/methods`, {
      key: token,
      origin: ORIGIN,
      body: { method: 'stellar_wallet', destination: { network: TESTNET, address: receivable() } },
    });
    expect([sixth.status, codeOf(sixth)]).toEqual([409, 'PAYOUT_METHOD_LIMIT_REACHED']);
    // A retry of one already saved still answers with it.
    const retried = await request('POST', `/v1/embed/recipients/${recipientId}/methods`, {
      key: token,
      origin: ORIGIN,
      body,
    });
    expect(retried.json?.['id']).toBe(saved.json?.['id']);

    // Not another recipient, not from a page the project did not allow, not as a key.
    const elsewhere = await request('POST', `/v1/embed/recipients/${otherId}/methods`, {
      key: token,
      origin: ORIGIN,
      body: { method: 'stellar_wallet', destination: { network: TESTNET, address: receivable() } },
    });
    expect(elsewhere.status).toBe(404);
    const foreignPage = await request('GET', '/v1/embed/onboarding', {
      key: token,
      origin: 'https://evil.example.com',
    });
    expect(codeOf(foreignPage)).toBe('ORIGIN_NOT_ALLOWED');
    const asKey = await request('GET', `/v1/recipients/${recipientId}`, { key: token });
    expect(asKey.status).toBe(401);

    // A page the project lists works once it is listed.
    const shop = 'https://shop.example.com';
    expect(
      (await request('GET', '/v1/embed/onboarding', { key: token, origin: shop })).status,
    ).toBe(403);
    const listed = await request('PUT', '/v1/embed/origins', { key, body: { origins: [shop] } });
    expect(listed.json).toEqual({ origins: [shop] });
    const fromShop = await request('GET', '/v1/embed/onboarding', { key: token, origin: shop });
    expect(fromShop.status).toBe(200);

    const page = await request('GET', `/v1/embed/sessions?recipientId=${recipientId}`, { key });
    expect(page.json?.['items']).toEqual([
      expect.objectContaining({ id: sessionId, recipientId, revokedAt: null }),
    ]);
    expect(JSON.stringify(page.json)).not.toContain(token);

    const revoked = await request('DELETE', `/v1/embed/sessions/${sessionId}`, { key });
    expect(revoked.status).toBe(200);
    expect((await request('DELETE', `/v1/embed/sessions/${sessionId}`, { key })).status).toBe(200);
    const lapsed = await request('GET', '/v1/embed/onboarding', widget);
    expect([lapsed.status, codeOf(lapsed)]).toEqual([401, 'TOKEN_INVALID']);
  });

  it("keeps one principal's embed sessions from another's key", async () => {
    const alice = await owner();
    const bob = await owner();
    const aliceKey = await keyFor(alice, ['recipients:read', 'recipients:write']);
    const bobKey = await keyFor(bob, ['recipients:read', 'recipients:write']);
    const made = await request('POST', '/v1/recipients', {
      key: aliceKey,
      body: { mandateId: alice.mandateId, label: `Private ${randomUUID().slice(0, 6)}` },
    });
    const recipientId = (made.json?.['recipient'] as { id: string }).id;
    const session = await request('POST', '/v1/embed/sessions', {
      key: aliceKey,
      body: { recipientId },
    });
    const sessionId = (session.json?.['session'] as { id: string }).id;
    const byBob = await request('POST', '/v1/embed/sessions', {
      key: bobKey,
      body: { recipientId },
    });
    expect(byBob.status).toBe(404);
    expect(
      (await request('DELETE', `/v1/embed/sessions/${sessionId}`, { key: bobKey })).status,
    ).toBe(404);
    const bobsList = await request('GET', `/v1/embed/sessions?recipientId=${recipientId}`, {
      key: bobKey,
    });
    expect(bobsList.json?.['items']).toEqual([]);
  });

  it("proves the widget's wallet once, waits on a trustline, and keeps it to the token's recipient", async () => {
    const alice = await owner();
    const key = await keyFor(alice, ['recipients:read', 'recipients:write']);
    const made = await request('POST', '/v1/recipients', {
      key,
      body: { mandateId: alice.mandateId, label: `Prover ${randomUUID().slice(0, 6)}` },
    });
    const recipientId = (made.json?.['recipient'] as { id: string }).id;
    const session = await request('POST', '/v1/embed/sessions', { key, body: { recipientId } });
    const token = String(session.json?.['token']);
    const kp = wallet();
    const address = kp.publicKey();
    const canReceive = (yes: boolean) => {
      network.facts.set(address, {
        exists: true,
        trustlines: yes ? [RECIPIENT_DESTINATION_ASSET] : [],
        memoRequired: false,
      });
    };
    canReceive(true);
    const saved = await request('POST', `/v1/embed/recipients/${recipientId}/methods`, {
      key: token,
      origin: ORIGIN,
      body: { method: 'stellar_wallet', destination: { network: TESTNET, address } },
    });
    expect(saved.status).toBe(201);
    const methodId = String(saved.json?.['id']);
    const base = `/v1/embed/recipients/${recipientId}/methods/${methodId}`;
    const verifiedAt = async () =>
      (await db.tenant(alice).transaction((tx) => payoutMethods.get(tx, methodId)))?.verifiedAt;
    const challenge = async () => {
      const issued = await request('POST', `${base}/wallet-challenges`, {
        key: token,
        origin: ORIGIN,
      });
      expect(issued.status).toBe(201);
      return issued.json as { challengeId: string; message: string; nonce: string };
    };
    const sign = (message: string, signer = kp) =>
      Buffer.from(signer.signMessage(message)).toString('base64');
    // What the widget sends back: the challenge's own fields and the
    // signature, nothing else, as the body is strict.
    const proofOf = (
      issued: { challengeId: string; message: string; nonce: string },
      signature: string,
    ) => ({
      challengeId: issued.challengeId,
      message: issued.message,
      nonce: issued.nonce,
      signature,
    });

    // Signed by another wallet: refused with a reason, and the challenge is spent.
    const wrong = await challenge();
    const forged = proofOf(wrong, sign(wrong.message, wallet()));
    const refused = await request('POST', `${base}/wallet-proofs`, {
      key: token,
      origin: ORIGIN,
      body: forged,
    });
    expect([refused.status, codeOf(refused)]).toEqual([422, 'WALLET_PROOF_INVALID']);
    expect((refused.json?.['error'] as { reason?: string }).reason).toBe('SIGNATURE_INVALID');
    const spent = await request('POST', `${base}/wallet-proofs`, {
      key: token,
      origin: ORIGIN,
      body: proofOf(wrong, sign(wrong.message)),
    });
    expect(codeOf(spent)).toBe('WALLET_PROOF_EXPIRED');

    // A good signature for a wallet without the trustline waits, unverified.
    canReceive(false);
    const issued = await challenge();
    const proof = proofOf(issued, sign(issued.message));
    const waiting = await request('POST', `${base}/wallet-proofs`, {
      key: token,
      origin: ORIGIN,
      body: proof,
    });
    expect([waiting.status, codeOf(waiting)]).toEqual([422, 'DESTINATION_NOT_RECEIVABLE']);
    expect((waiting.json?.['error'] as { reason?: string }).reason).toBe('NO_TRUSTLINE');
    expect(await verifiedAt()).toBeNull();

    // Once the trustline is there, the very same proof verifies, once.
    canReceive(true);
    const accepted = await request('POST', `${base}/wallet-proofs`, {
      key: token,
      origin: ORIGIN,
      body: proof,
    });
    expect(accepted.status).toBe(201);
    expect(accepted.json).toEqual({
      verificationId: issued.challengeId,
      level: 'wallet_signature',
    });
    const first = await verifiedAt();
    expect(first).toBeInstanceOf(Date);
    const replay = await request('POST', `${base}/wallet-proofs`, {
      key: token,
      origin: ORIGIN,
      body: proof,
    });
    expect(replay.json).toEqual(accepted.json);
    expect(await verifiedAt()).toEqual(first);
    const entries = await db.tenant(alice).transaction((tx) => audit.list(tx, { limit: 100 }));
    expect(
      entries.items.filter(
        (e) =>
          e.action === 'identity.verification_completed' &&
          (e.metadata as { target_id?: string }).target_id === methodId,
      ),
    ).toHaveLength(1);
    // This owner's mandate is one the chain never sees, so its allowlist
    // request cannot be prepared. That is best effort: it is logged, by code
    // alone, and the proof stands.
    expect(lines.filter((line) => line.includes('wallet_allowlist'))).toEqual([
      expect.stringMatching(
        /^event=wallet_allowlist_prepare_failed correlationId=\S+ error=ChainError code=INVALID_ADDRESS$/,
      ),
    ]);
    for (const line of lines) {
      expect(line).not.toContain(proof.signature);
      expect(line).not.toContain(proof.nonce);
      expect(line).not.toContain(address);
    }

    // Another principal's token reaches none of it.
    const bob = await owner(testContract());
    const bobKey = await keyFor(bob, ['recipients:read', 'recipients:write']);
    const bobs = await request('POST', '/v1/recipients', {
      key: bobKey,
      body: { mandateId: bob.mandateId, label: `Bob's ${randomUUID().slice(0, 6)}` },
    });
    const bobRecipient = (bobs.json?.['recipient'] as { id: string }).id;
    const bobSession = await request('POST', '/v1/embed/sessions', {
      key: bobKey,
      body: { recipientId: bobRecipient },
    });
    const bobToken = String(bobSession.json?.['token']);
    const across = await request('POST', `${base}/wallet-challenges`, {
      key: bobToken,
      origin: ORIGIN,
    });
    expect([across.status, codeOf(across)]).toEqual([404, 'NOT_FOUND']);
    const ownRecipientOtherMethod = await request(
      'POST',
      `/v1/embed/recipients/${bobRecipient}/methods/${methodId}/wallet-proofs`,
      { key: bobToken, origin: ORIGIN, body: proof },
    );
    expect([ownRecipientOtherMethod.status, codeOf(ownRecipientOtherMethod)]).toEqual([
      404,
      'NOT_FOUND',
    ]);
  });

  it('never logs the key encryption key, an API key or an email', () => {
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).not.toContain(kek);
      expect(line).not.toMatch(/ujk_/);
      expect(line).not.toMatch(/ujes_/);
      expect(line).not.toContain('grace@example.com');
    }
  });
});

describe('payout reads as the web role serves them', () => {
  it('serves the list and the detail to a session and a key holding payouts:read', async () => {
    const alice = await owner();
    const bySession = await request('GET', '/v1/payouts', {
      cookie: alice.cookie,
      project: alice.projectId,
    });
    expect(bySession.status).toBe(200);
    expect(bySession.json).toEqual({ items: [], nextCursor: null });

    const reader = await keyFor(alice, ['payouts:read']);
    const byKey = await request('GET', '/v1/payouts?status=queued,paid', { key: reader });
    expect(byKey.status).toBe(200);
    const missing = await request('GET', `/v1/payouts/${randomUUID()}`, { key: reader });
    expect(missing.status).toBe(404);

    const other = await keyFor(alice, ['recipients:read']);
    const refused = await request('GET', '/v1/payouts', { key: other });
    expect(refused.status).toBe(403);
    expect(codeOf(refused)).toBe('FORBIDDEN');
  });

  it('serves the approvals queue to a session only', async () => {
    const alice = await owner();
    const bySession = await request('GET', '/v1/approvals', {
      cookie: alice.cookie,
      project: alice.projectId,
    });
    expect(bySession.status).toBe(200);
    expect(bySession.json).toEqual({ items: [], nextCursor: null });
    const key = await keyFor(alice, ['payouts:read']);
    const byKey = await request('GET', '/v1/approvals', { key });
    expect(byKey.status).toBe(403);
    expect(codeOf(byKey)).toBe('FORBIDDEN');
  });
});
