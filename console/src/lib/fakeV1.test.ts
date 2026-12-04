// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import { describe, expect, it } from 'vitest';

import { ApiError } from './api';
import { createFakeAuthApi, type FakeAuthApi } from './fakeAuth';
import {
  FAKE_ASSET,
  FAKE_NETWORK,
  FAKE_SCALE,
  createFakeV1Api,
  feeCapNamed,
  type FakeV1Api,
} from './fakeV1';
import type { PrepareMandateInput } from './v1';
import type { TokenAmount } from './v1Schemas';

const ALICE = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const BOB = 'GBT7ITQKEX3Z2YWIYLPRQ5W3JLA2TJ3JTABB765ZYNG7VLX5YYUPI3DT';
const CAROL = 'GCAROLAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const UNIT = 10_000_000n;

const usdc = (whole: bigint): TokenAmount => ({
  amount: whole * UNIT,
  asset: FAKE_ASSET,
  network: FAKE_NETWORK,
  scale: FAKE_SCALE,
});

async function signedIn(address: string, auth: FakeAuthApi = createFakeAuthApi({ delayMs: 0 })) {
  const c = await auth.challenge(address);
  await auth.startSession({ challengeId: c.challengeId, address, signature: 'sig' });
  const { project } = await auth.createPrincipal('Acme Ltd');
  auth.useProject(project.id);
  return { auth, project };
}

const RULES: PrepareMandateInput = {
  approvers: [],
  approvalsRequired: 1,
  recipients: [],
  limits: {
    totalBudget: usdc(1_000n),
    perPaymentCap: usdc(100n),
    perRecipientDailyCap: usdc(200n),
    approvalThreshold: usdc(50n),
    payoutTtlSeconds: 86_400,
    expiresAt: '2099-01-01T00:00:00.000Z',
  },
};

/** A funded mandate and a recipient with a wallet, made through the routes themselves. */
async function ready(v1: FakeV1Api) {
  const create = await v1.prepareMandate(RULES);
  const { mandateId } = await v1.submitSigned(create.id, create.xdr);
  const id = mandateId ?? '';
  const fund = await v1.mandateAction(id, { kind: 'fund', amount: 500n * UNIT });
  await v1.submitSigned(fund.id, fund.xdr);
  const { recipient, signingRequest } = await v1.createRecipient({
    mandateId: id,
    label: 'Ada',
    address: BOB,
  });
  // Adding a wallet asks the owner to allow it on the mandate.
  await v1.submitSigned(signingRequest?.id ?? '', signingRequest?.xdr ?? '');
  return { mandateId: id, recipientId: recipient.id };
}

async function setup() {
  const { auth, project } = await signedIn(ALICE);
  const v1 = createFakeV1Api(auth, { delayMs: 0, demo: false });
  return { auth, v1, project, ...(await ready(v1)) };
}

describe('the fake /v1 API', () => {
  it('needs a session, and says so to the session listeners', async () => {
    const auth = createFakeAuthApi({ delayMs: 0 });
    const v1 = createFakeV1Api(auth, { delayMs: 0 });
    let lost = 0;
    auth.onSessionLost(() => {
      lost += 1;
    });
    await expect(v1.payouts()).rejects.toMatchObject({ code: 'SESSION_INVALID', status: 401 });
    expect(lost).toBe(1);
  });

  it('answers SESSION_INVALID once the session lapses', async () => {
    const { auth, v1 } = await setup();
    auth.expire();
    await expect(v1.mandates()).rejects.toMatchObject({ code: 'SESSION_INVALID' });
  });

  it('keeps each project to itself', async () => {
    const { auth, v1, mandateId, project } = await setup();
    const other = await auth.createProject(project.principalId, 'Other');
    auth.useProject(other.id);
    expect((await v1.mandates()).items).toHaveLength(0);
    await expect(v1.mandate(mandateId)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    auth.useProject(project.id);
    expect((await v1.mandate(mandateId)).id).toBe(mandateId);
  });

  it("refuses another member's project as if it did not exist", async () => {
    const shared = createFakeAuthApi({ delayMs: 0 });
    const { project } = await signedIn(ALICE, shared);
    const v1 = createFakeV1Api(shared, { delayMs: 0 });
    await signedIn(BOB, shared);
    shared.useProject(project.id);
    await expect(v1.mandates()).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
  });

  it('starts each project with demo data when asked', async () => {
    const { auth } = await signedIn(ALICE);
    const v1 = createFakeV1Api(auth, { delayMs: 0 });
    const [m] = (await v1.mandates()).items;
    expect(m?.config.principal).toBe(ALICE);
    const statuses = (await v1.payouts()).items.map((p) => p.status).sort();
    expect(statuses).toEqual(['blocked', 'paid', 'pending_approval']);
    expect((await v1.approvals()).items).toHaveLength(1);
  });

  it('pays under the threshold, holds at it for approval, and blocks over the cap', async () => {
    const { v1, mandateId, recipientId } = await setup();
    const pay = (taskId: string, whole: bigint) =>
      v1.createPayout({ mandateId, recipientId, amount: usdc(whole), taskId }, `key-${taskId}`);
    const paid = await pay('t-1', 10n);
    expect(paid).toMatchObject({ status: 'paid', blockedBy: null });
    expect(paid.legs[0]?.txHash).toMatch(/^[0-9a-f]{64}$/);
    expect(paid.receiptId).not.toBeNull();

    const held = await pay('t-2', 50n);
    expect(held).toMatchObject({ status: 'pending_approval', receiptId: null });

    const blocked = await pay('t-3', 101n);
    expect(blocked).toMatchObject({
      status: 'blocked',
      blockedBy: 'PAYMENT_CAP_EXCEEDED',
      onChainPayoutId: null,
    });
    // A refusal is a record with a receipt, not an error.
    expect(blocked.receiptId).not.toBeNull();

    const m = await v1.mandate(mandateId);
    expect(m.state.balance.amount).toBe(490n * UNIT);
    expect(m.state.committed.amount).toBe(50n * UNIT);
    expect(m.state.free.amount).toBe(440n * UNIT);
    expect(m.state.spent.amount).toBe(10n * UNIT);
  });

  it('replays the same key and body, and refuses the same key with another body', async () => {
    const { v1, mandateId, recipientId } = await setup();
    const body = { mandateId, recipientId, amount: usdc(5n), taskId: 't-1' };
    const first = await v1.createPayout(body, 'run-1');
    const again = await v1.createPayout(body, 'run-1');
    expect(again.id).toBe(first.id);
    expect((await v1.payouts()).items).toHaveLength(1);
    await expect(v1.createPayout({ ...body, amount: usdc(6n) }, 'run-1')).rejects.toMatchObject({
      code: 'IDEMPOTENCY_KEY_REUSED',
      status: 422,
    });
    await expect(v1.createPayout(body, 'run-2')).rejects.toMatchObject({
      code: 'TASK_ID_REUSED',
      status: 409,
    });
    await expect(v1.createPayout(body, '')).rejects.toMatchObject({
      code: 'IDEMPOTENCY_KEY_INVALID',
    });
  });

  it('takes only the key characters the server takes', async () => {
    const { v1, mandateId, recipientId } = await setup();
    const body = { mandateId, recipientId, amount: usdc(5n), taskId: 't-2' };
    for (const key of ['run/1', 'run 1', 'run#1', 'k'.repeat(256)]) {
      await expect(v1.createPayout(body, key)).rejects.toMatchObject({
        code: 'IDEMPOTENCY_KEY_INVALID',
        status: 400,
      });
    }
    const ok = await v1.createPayout(body, `${'k'.repeat(250)}_.:-9`);
    expect(ok.taskId).toBe('t-2');
  });

  it('refuses an amount in another asset or of zero', async () => {
    const { v1, mandateId, recipientId } = await setup();
    await expect(
      v1.createPayout(
        { mandateId, recipientId, amount: { ...usdc(1n), asset: 'EURC' }, taskId: 'a' },
        'a',
      ),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(
      v1.createPayout({ mandateId, recipientId, amount: usdc(0n), taskId: 'b' }, 'b'),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('blocks a recipient with no wallet with the rule that refused it', async () => {
    const { v1, mandateId } = await setup();
    const { recipient, signingRequest } = await v1.createRecipient({ label: 'Kofi', mandateId });
    expect(signingRequest).toBeNull();
    const p = await v1.createPayout(
      { mandateId, recipientId: recipient.id, amount: usdc(1n), taskId: 'k' },
      'k',
    );
    expect(p).toMatchObject({ status: 'blocked', blockedBy: 'RECIPIENT_HAS_NO_METHOD' });
  });

  it('approves and rejects through a signed mandate action, then issues the receipt', async () => {
    const { v1, mandateId, recipientId } = await setup();
    const a = await v1.createPayout(
      { mandateId, recipientId, amount: usdc(60n), taskId: 'a' },
      'a',
    );
    const b = await v1.createPayout(
      { mandateId, recipientId, amount: usdc(70n), taskId: 'b' },
      'b',
    );
    expect((await v1.approvals()).items.map((p) => p.id).sort()).toEqual([a.id, b.id].sort());

    const approve = await v1.mandateAction(mandateId, { kind: 'approve', payoutId: a.id });
    expect(approve).toMatchObject({ action: 'approve', signer: ALICE });
    // Nothing changes until the signed transaction comes back.
    expect((await v1.payout(a.id)).status).toBe('pending_approval');
    await v1.submitSigned(approve.id, approve.xdr);
    const reject = await v1.mandateAction(mandateId, { kind: 'reject', payoutId: b.id });
    await v1.submitSigned(reject.id, reject.xdr);

    expect((await v1.payout(a.id)).status).toBe('paid');
    expect((await v1.payout(b.id)).status).toBe('rejected');
    expect((await v1.approvals()).items).toHaveLength(0);
    expect((await v1.mandate(mandateId)).state.committed.amount).toBe(0n);
    const outcomes = (await v1.receipts()).items.map((r) => r.outcome).sort();
    expect(outcomes).toEqual(['paid', 'rejected']);
  });

  it("answers in the server's payout shapes: leg words, a timeline, and budget left", async () => {
    const { v1, mandateId, recipientId } = await setup();
    const pay = (taskId: string, whole: bigint) =>
      v1.createPayout({ mandateId, recipientId, amount: usdc(whole), taskId }, taskId);
    const paid = await pay('paid', 10n);
    const held = await pay('held', 60n);
    const blocked = await pay('blocked', 101n);
    expect([paid, held, blocked].map((p) => p.legs[0]?.status)).toEqual([
      'settled',
      'planned',
      'cancelled',
    ]);
    // Only one payout's own page has its timeline; a list never does.
    expect(paid.timeline).toBeUndefined();
    expect((await v1.payouts()).items.every((p) => p.timeline === undefined)).toBe(true);
    const one = await v1.payout(paid.id);
    expect(one.timeline?.map((e) => e.event)).toEqual([
      'created',
      'requested',
      'leg_settled',
      'paid',
    ]);
    expect(one.timeline?.[1]?.at).toBeNull();
    expect((await v1.payout(held.id)).timeline?.map((e) => e.event)).toEqual([
      'created',
      'requested',
      'pending_approval',
    ]);
    const [waiting] = (await v1.approvals()).items;
    // 1,000 budget, 10 spent, 60 set aside for this payout.
    expect(waiting?.budgetLeft?.amount).toBe(930n * UNIT);
    expect(one.budgetLeft).toBeUndefined();
  });

  it('names the owner as the approver, and lists what waits oldest first', async () => {
    let clock = Date.parse('2026-11-27T09:00:00.000Z');
    const { auth } = await signedIn(ALICE);
    const v1 = createFakeV1Api(auth, { delayMs: 0, demo: false, now: () => clock });
    const { mandateId, recipientId } = await ready(v1);
    expect((await v1.mandate(mandateId)).config.approvers).toEqual([ALICE]);
    const ids: string[] = [];
    for (const task of ['first', 'second', 'third']) {
      clock += 60_000;
      const p = await v1.createPayout(
        { mandateId, recipientId, amount: usdc(60n), taskId: task },
        task,
      );
      ids.push(p.id);
    }
    expect((await v1.approvals()).items.map((p) => p.id)).toEqual(ids);
  });

  it('takes a decision only from an approver, and signs it as that approver', async () => {
    const { v1, mandateId, recipientId } = await setup();
    const create = await v1.prepareMandate({ ...RULES, approvers: [BOB] });
    const other = (await v1.submitSigned(create.id, create.xdr)).mandateId ?? '';
    const fund = await v1.mandateAction(other, { kind: 'fund', amount: 500n * UNIT });
    await v1.submitSigned(fund.id, fund.xdr);
    const held = await v1.createPayout(
      { mandateId: other, recipientId, amount: usdc(60n), taskId: 'held' },
      'held',
    );
    await expect(
      v1.mandateAction(other, { kind: 'approve', payoutId: held.id }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      v1.mandateAction(other, { kind: 'reject', payoutId: held.id }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(v1.signingRequests()).toBe(0);
    expect((await v1.payout(held.id)).status).toBe('pending_approval');

    const mine = await v1.createPayout(
      { mandateId, recipientId, amount: usdc(60n), taskId: 'mine' },
      'mine',
    );
    const approve = await v1.mandateAction(mandateId, { kind: 'approve', payoutId: mine.id });
    expect(approve.signer).toBe(ALICE);
  });

  it('relays a signing request once, and replays its answer to a retry', async () => {
    const { v1, mandateId } = await setup();
    const pause = await v1.mandateAction(mandateId, { kind: 'pause' });
    expect(v1.signingRequests()).toBe(1);
    const first = await v1.submitSigned(pause.id, pause.xdr);
    // An action answers with the mandate it was for, as the server does.
    expect(first.mandateId).toBe(mandateId);
    expect((await v1.mandate(mandateId)).status).toBe('paused');
    expect(v1.signingRequests()).toBe(0);
    // The console keys a submit by its request, so the retry gets the first answer.
    expect(await v1.submitSigned(pause.id, pause.xdr)).toEqual(first);
    await expect(v1.submitSigned(pause.id, `${pause.xdr}x`)).rejects.toMatchObject({
      code: 'IDEMPOTENCY_KEY_REUSED',
      status: 422,
    });
  });

  it('answers a used request with SIGNING_REQUEST_USED once no answer was kept', async () => {
    const { v1, mandateId } = await setup();
    const pause = await v1.mandateAction(mandateId, { kind: 'pause' });
    v1.loseNextAnswer();
    await expect(v1.submitSigned(pause.id, pause.xdr)).rejects.toMatchObject({
      code: 'CHAIN_UNAVAILABLE',
      status: 503,
    });
    // The chain took it, though the answer was lost on the way.
    expect((await v1.mandate(mandateId)).state.paused).toBe(true);
    await expect(v1.submitSigned(pause.id, pause.xdr)).rejects.toMatchObject({
      code: 'SIGNING_REQUEST_USED',
      status: 409,
    });
  });

  it('refuses a submit past a fee cap as the server does, until the cap is freed', async () => {
    const clock = Date.parse('2026-11-27T18:00:00.000Z');
    const { auth } = await signedIn(ALICE);
    const v1 = createFakeV1Api(auth, { delayMs: 0, demo: false, now: () => clock });
    const { mandateId } = await ready(v1);
    const pause = await v1.mandateAction(mandateId, { kind: 'pause' });

    v1.capFees('FEE_SPONSOR_MEMBER_CAP');
    await expect(v1.submitSigned(pause.id, pause.xdr)).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      status: 429,
      reason: 'FEE_SPONSOR_MEMBER_CAP',
      // Six hours to midnight UTC.
      retryAfterSeconds: 21_600,
      message: "Your wallet's free network fees are used up until midnight UTC.",
    });
    expect((await v1.mandate(mandateId)).state.paused).toBe(false);

    // A 429 is never kept, so the same signature goes through once the cap is free.
    v1.capFees(null);
    await v1.submitSigned(pause.id, pause.xdr);
    expect((await v1.mandate(mandateId)).state.paused).toBe(true);
  });

  it('reads the fee cap a mock mode address names, and starts with it used up', async () => {
    expect(feeCapNamed('principal')).toBe('FEE_SPONSOR_PRINCIPAL_CAP');
    expect(feeCapNamed('member')).toBe('FEE_SPONSOR_MEMBER_CAP');
    expect(feeCapNamed('global')).toBe('FEE_SPONSOR_GLOBAL_CAP');
    for (const name of [null, '', 'PRINCIPAL', 'constructor', '__proto__']) {
      expect(feeCapNamed(name)).toBeNull();
    }
    const { auth } = await signedIn(ALICE);
    const v1 = createFakeV1Api(auth, {
      delayMs: 0,
      demo: false,
      feeCap: 'FEE_SPONSOR_GLOBAL_CAP',
    });
    // Even the first signed submit, the one that creates the mandate, is refused.
    await expect(ready(v1)).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      reason: 'FEE_SPONSOR_GLOBAL_CAP',
      message: 'Free network fees are used up for everyone until midnight UTC.',
    });
  });

  it('refuses a submit the way the server does, and keeps the refusal for a retry', async () => {
    let clock = Date.parse('2026-11-27T09:00:00.000Z');
    const { auth } = await signedIn(ALICE);
    const v1 = createFakeV1Api(auth, { delayMs: 0, demo: false, now: () => clock });
    const { mandateId } = await ready(v1);

    await expect(v1.submitSigned(crypto.randomUUID(), 'AAAA')).rejects.toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
    });
    await expect(v1.submitSigned(crypto.randomUUID(), '')).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
      status: 400,
    });

    const changed = await v1.mandateAction(mandateId, { kind: 'pause' });
    const mismatch = await v1.submitSigned(changed.id, 'AAAAother').catch((e: unknown) => e);
    expect(mismatch).toMatchObject({ code: 'SIGNING_REQUEST_MISMATCH', status: 422 });
    // A final refusal is kept, so the same retry gets the same refusal back.
    expect(await v1.submitSigned(changed.id, 'AAAAother').catch((e: unknown) => e)).toBe(mismatch);
    expect((await v1.mandate(mandateId)).state.paused).toBe(false);

    const late = await v1.mandateAction(mandateId, { kind: 'pause' });
    clock += 10 * 60 * 1000;
    await expect(v1.submitSigned(late.id, late.xdr)).rejects.toMatchObject({
      code: 'SIGNING_REQUEST_EXPIRED',
      status: 410,
    });
    expect((await v1.mandate(mandateId)).state.paused).toBe(false);
  });

  it('refuses a transaction signed by a wallet the request does not name', async () => {
    const { auth } = await signedIn(ALICE);
    // A second member of the same project, signed in with another wallet.
    let wallet = ALICE;
    const member: FakeAuthApi = { ...auth, tenant: () => ({ ...auth.tenant(), address: wallet }) };
    const v1 = createFakeV1Api(member, { delayMs: 0, demo: false });
    const create = await v1.prepareMandate(RULES);
    expect(create.signer).toBe(ALICE);
    wallet = BOB;
    await expect(v1.submitSigned(create.id, create.xdr)).rejects.toMatchObject({
      code: 'SIGNATURE_INVALID',
      status: 422,
    });
    expect((await v1.mandates()).items).toHaveLength(0);
  });

  it('takes mandate writes only from a session; an API key can still read', async () => {
    const { v1, mandateId } = await setup();
    v1.useApiKey(true);
    const forbidden = { code: 'FORBIDDEN', status: 403 };
    await expect(v1.prepareMandate(RULES)).rejects.toMatchObject(forbidden);
    await expect(v1.mandateAction(mandateId, { kind: 'pause' })).rejects.toMatchObject(forbidden);
    await expect(v1.importMandate(`C${'A'.repeat(55)}`)).rejects.toMatchObject(forbidden);
    await expect(v1.submitSigned(crypto.randomUUID(), 'AAAA')).rejects.toMatchObject(forbidden);
    expect((await v1.mandate(mandateId)).id).toBe(mandateId);
    expect((await v1.mandates()).items).toHaveLength(1);
    v1.useApiKey(false);
    expect((await v1.mandateAction(mandateId, { kind: 'pause' })).action).toBe('pause');
  });

  it('takes no recipients at prepare, and only the allowlist mode', async () => {
    const { v1, recipientId } = await setup();
    await expect(v1.prepareMandate({ ...RULES, name: '  ' })).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
    });
    // A recipient belongs to one mandate, so even one of this project is refused.
    await expect(
      v1.prepareMandate({ ...RULES, name: 'Grants', recipients: [recipientId] }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST', status: 400 });
    for (const mode of ['attested', 'both'] as const) {
      await expect(v1.prepareMandate({ ...RULES, recipientMode: mode })).rejects.toMatchObject({
        code: 'RECIPIENT_MODE_UNSUPPORTED',
        status: 422,
      });
    }
    // An empty list, or none, is fine.
    const without: PrepareMandateInput = {
      approvers: [],
      approvalsRequired: 1,
      limits: RULES.limits,
    };
    expect((await v1.prepareMandate(without)).action).toBe('create');
    const create = await v1.prepareMandate({ ...RULES, name: ' Grants ', recipients: [] });
    const { mandateId } = await v1.submitSigned(create.id, create.xdr);
    expect((await v1.mandate(mandateId ?? '')).name).toBe('Grants');
  });

  it('names the owner as the one approver when none is given, and checks the count', async () => {
    const { v1 } = await setup();
    const create = await v1.prepareMandate({ ...RULES, approvers: [] });
    const { mandateId } = await v1.submitSigned(create.id, create.xdr);
    const m = await v1.mandate(mandateId ?? '');
    expect(m.config.approvers).toEqual([ALICE]);
    expect(m.config.approvalsRequired).toBe(1);
    for (const bad of [
      { approvers: [], approvalsRequired: 2 },
      { approvers: [BOB, BOB], approvalsRequired: 1 },
      { approvers: [BOB], approvalsRequired: 0 },
    ]) {
      await expect(v1.prepareMandate({ ...RULES, ...bad })).rejects.toMatchObject({
        code: 'INVALID_REQUEST',
      });
    }
  });

  it('imports only a mandate this wallet owns, for this agent, in no other project', async () => {
    const mine = `C${'M'.repeat(55)}`;
    const foreign = `C${'F'.repeat(55)}`;
    const otherKey = `C${'K'.repeat(55)}`;
    const { auth, project } = await signedIn(ALICE);
    const v1 = createFakeV1Api(auth, {
      delayMs: 0,
      demo: false,
      importable: [mine],
      otherAgent: [otherKey],
    });
    await expect(v1.importMandate(foreign)).rejects.toMatchObject({
      code: 'MANDATE_PRINCIPAL_MISMATCH',
      status: 403,
    });
    await expect(v1.importMandate(otherKey)).rejects.toMatchObject({
      code: 'MANDATE_AGENT_MISMATCH',
      status: 422,
    });
    const first = await v1.importMandate(mine);
    // Attaching it again in the same project returns it.
    expect((await v1.importMandate(mine)).id).toBe(first.id);
    const other = await auth.createProject(project.principalId, 'Other');
    auth.useProject(other.id);
    await expect(v1.importMandate(mine)).rejects.toMatchObject({
      code: 'MANDATE_TAKEN',
      status: 409,
    });
  });

  it('refuses a withdrawal of more than is free', async () => {
    const { v1, mandateId } = await setup();
    await expect(
      v1.mandateAction(mandateId, { kind: 'withdraw', amount: 501n * UNIT }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('pages with an opaque cursor, and filters by status', async () => {
    const { v1, mandateId, recipientId } = await setup();
    for (let i = 0; i < 5; i += 1) {
      await v1.createPayout(
        { mandateId, recipientId, amount: usdc(1n), taskId: `t-${String(i)}` },
        `k-${String(i)}`,
      );
    }
    await v1.createPayout({ mandateId, recipientId, amount: usdc(99n), taskId: 'big' }, 'big');
    const first = await v1.payouts({ limit: 4 });
    expect(first.items).toHaveLength(4);
    expect(first.nextCursor).not.toBeNull();
    const second = await v1.payouts({ limit: 4, cursor: first.nextCursor ?? '' });
    expect(second.items).toHaveLength(2);
    expect(second.nextCursor).toBeNull();
    const ids = new Set([...first.items, ...second.items].map((p) => p.id));
    expect(ids.size).toBe(6);
    expect((await v1.payouts({ status: 'pending_approval' })).items).toHaveLength(1);
    await expect(v1.payouts({ cursor: 'forged' })).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
    });
    await expect(v1.payouts({ limit: 0 })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('exports receipts as CSV, with a formula looking label made safe', async () => {
    const { v1, mandateId } = await setup();
    const { recipient } = await v1.createRecipient({
      mandateId,
      label: '=SUM(A1)',
      address: CAROL,
    });
    await v1.createPayout(
      { mandateId, recipientId: recipient.id, amount: usdc(2n), taskId: 'csv' },
      'csv',
    );
    const csv = await v1.receiptsCsv();
    const [header, row] = csv.trim().split('\n');
    expect(header).toBe(
      'receipt_id,payout_id,task_id,recipient,amount,asset,outcome,blocked_by,tx_hash,issued_at',
    );
    expect(row).toContain(",'=SUM(A1),2.00,USDC,paid,");
  });

  it('filters receipts by outcome and issue day, newest issued first, the CSV alike', async () => {
    let at = Date.parse('2026-11-20T10:00:00.000Z');
    const auth = createFakeAuthApi({ delayMs: 0 });
    await signedIn(ALICE, auth);
    const v1 = createFakeV1Api(auth, { delayMs: 0, demo: false, now: () => at });
    const { mandateId, recipientId } = await ready(v1);
    const pay = (taskId: string, whole: bigint) =>
      v1.createPayout({ mandateId, recipientId, amount: usdc(whole), taskId }, taskId);
    await pay('old', 1n);
    at = Date.parse('2026-11-22T10:00:00.000Z');
    await pay('new', 2n);
    // A minute on, so the two receipts of this day do not tie: a tie falls
    // back to the payout id, which is random.
    at = Date.parse('2026-11-22T10:01:00.000Z');
    await pay('refused', 500n);

    expect((await v1.receipts()).items.map((r) => r.taskId)).toEqual(['refused', 'new', 'old']);
    const blocked = await v1.receipts({ status: 'blocked' });
    expect(blocked.items.map((r) => r.taskId)).toEqual(['refused']);
    const day = await v1.receipts({
      status: 'paid',
      createdFrom: '2026-11-22T00:00:00.000Z',
      createdTo: '2026-11-23T00:00:00.000Z',
    });
    expect(day.items.map((r) => r.taskId)).toEqual(['new']);
    const csv = await v1.receiptsCsv({ status: 'paid', createdTo: '2026-11-21T00:00:00.000Z' });
    const lines = csv.trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain(',old,');
  });

  it('verifies a paid receipt and names the field a refused one lacks', async () => {
    const { v1, mandateId, recipientId } = await setup();
    const paid = await v1.createPayout(
      { mandateId, recipientId, amount: usdc(1n), taskId: 'p' },
      'p',
    );
    const blocked = await v1.createPayout(
      { mandateId, recipientId, amount: usdc(500n), taskId: 'x' },
      'x',
    );
    expect(await v1.verifyReceipt(paid.receiptId ?? '')).toMatchObject({ matched: true });
    expect(await v1.verifyReceipt(blocked.receiptId ?? '')).toMatchObject({
      matched: false,
      field: 'txHash',
    });
  });

  it('shows a new API key secret once, in the server format, and lists it without', async () => {
    const { v1, project } = await setup();
    const { apiKey, secret } = await v1.createApiKey({
      name: ' Runner ',
      scopes: ['payouts:write', 'payouts:read'],
    });
    expect(secret).toMatch(/^ujk_test_[a-z2-7]{16}_[a-z2-7]{59}$/);
    expect(apiKey.prefix).toMatch(/^ujk_test_[a-z2-7]{16}$/);
    expect(secret.startsWith(`${apiKey.prefix}_`)).toBe(true);
    expect(apiKey).toMatchObject({
      name: 'Runner',
      projectId: project.id,
      scopes: ['payouts:write', 'payouts:read'],
      revokedAt: null,
      lastUsedAt: null,
    });
    const listed = (await v1.apiKeys()).items;
    expect(JSON.stringify(listed)).not.toContain(secret.slice(apiKey.prefix.length));
    const revoked = await v1.revokeApiKey(apiKey.id);
    expect(revoked.revokedAt).not.toBeNull();
    expect((await v1.apiKeys()).items[0]?.revokedAt).toBe(revoked.revokedAt);
    // Revoking again returns the key as it is.
    expect((await v1.revokeApiKey(apiKey.id)).revokedAt).toBe(revoked.revokedAt);
  });

  it('expires a key after 365 days unless told otherwise, from 1 to 730', async () => {
    const at = Date.parse('2026-11-27T00:00:00.000Z');
    const { auth } = await signedIn(ALICE);
    const v1 = createFakeV1Api(auth, { delayMs: 0, demo: false, now: () => at });
    const day = 86_400_000;
    const plain = await v1.createApiKey({ name: 'a', scopes: ['payouts:read'] });
    expect(Date.parse(plain.apiKey.expiresAt)).toBe(at + 365 * day);
    const short = await v1.createApiKey({ name: 'b', scopes: ['payouts:read'], expiresInDays: 1 });
    expect(Date.parse(short.apiKey.expiresAt)).toBe(at + day);
    for (const expiresInDays of [0, 731, 1.5]) {
      await expect(
        v1.createApiKey({ name: 'c', scopes: ['payouts:read'], expiresInDays }),
      ).rejects.toMatchObject({ code: 'INVALID_REQUEST', status: 400 });
    }
  });

  it('refuses a key body the server would refuse', async () => {
    const { v1 } = await setup();
    const bad = [
      { name: 'x', scopes: ['admin:all'] },
      { name: 'x', scopes: [] },
      { name: 'x', scopes: ['payouts:read', 'payouts:read'] },
      { name: '   ', scopes: ['payouts:read'] },
      { name: 'x'.repeat(101), scopes: ['payouts:read'] },
      { name: 'tab\there', scopes: ['payouts:read'] },
    ];
    for (const input of bad) {
      await expect(v1.createApiKey(input)).rejects.toMatchObject({
        code: 'INVALID_REQUEST',
        status: 400,
      });
    }
    await expect(v1.revokeApiKey('not-a-uuid')).rejects.toMatchObject({ status: 400 });
    await expect(v1.revokeApiKey(crypto.randomUUID())).rejects.toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
    });
    await expect(v1.apiKeys({ limit: 101 })).rejects.toMatchObject({ status: 400 });
  });

  it('holds 20 active keys at most; a revoked one frees a place', async () => {
    const { v1 } = await setup();
    const made = [];
    for (let i = 0; i < 20; i += 1) {
      made.push(await v1.createApiKey({ name: `k${String(i)}`, scopes: ['payouts:read'] }));
    }
    await expect(v1.createApiKey({ name: 'one more', scopes: ['payouts:read'] })).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof ApiError && e.code === 'API_KEY_LIMIT_REACHED' && e.status === 409,
    );
    await v1.revokeApiKey(made[0]?.apiKey.id ?? '');
    await expect(
      v1.createApiKey({ name: 'one more', scopes: ['payouts:read'] }),
    ).resolves.toBeDefined();
    const all = await v1.apiKeys({ limit: 100 });
    expect(all.items).toHaveLength(21);
  });

  it('keeps keys inside their project', async () => {
    const { auth, v1 } = await setup();
    const { apiKey } = await v1.createApiKey({ name: 'Main key', scopes: ['payouts:read'] });
    const { project: other } = await auth.createPrincipal('Other Ltd');
    auth.useProject(other.id);
    expect((await v1.apiKeys()).items).toEqual([]);
    await expect(v1.revokeApiKey(apiKey.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('refuses every key route to a role that is not owner or admin', async () => {
    const { auth } = await setup();
    const tenant = auth.tenant();
    for (const role of ['viewer', 'developer']) {
      const member: FakeAuthApi = { ...auth, tenant: () => ({ ...tenant, role }) };
      const v1 = createFakeV1Api(member, { delayMs: 0, demo: false });
      const forbidden = (e: unknown) =>
        e instanceof ApiError &&
        e.code === 'FORBIDDEN' &&
        e.status === 403 &&
        e.requestId !== undefined;
      await expect(v1.apiKeys()).rejects.toSatisfy(forbidden);
      await expect(v1.createApiKey({ name: 'k', scopes: ['payouts:read'] })).rejects.toSatisfy(
        forbidden,
      );
      await expect(v1.revokeApiKey(crypto.randomUUID())).rejects.toSatisfy(forbidden);
    }
  });

  it('counts the overview from the payouts themselves', async () => {
    const { v1, mandateId, recipientId } = await setup();
    await v1.createPayout({ mandateId, recipientId, amount: usdc(3n), taskId: 'a' }, 'a');
    await v1.createPayout({ mandateId, recipientId, amount: usdc(4n), taskId: 'b' }, 'b');
    await v1.createPayout({ mandateId, recipientId, amount: usdc(80n), taskId: 'c' }, 'c');
    const o = await v1.overview();
    expect(o.paid[0]?.amount).toBe(7n * UNIT);
    expect(o.byStatus).toEqual({ paid: 2, pending_approval: 1 });
    expect(o.blockedByRule).toEqual({});
    expect(o.approvalsWaiting).toBe(1);
  });

  it('counts blocked payouts by the rule that stopped them', async () => {
    const { v1, mandateId, recipientId } = await setup();
    await v1.createPayout({ mandateId, recipientId, amount: usdc(150n), taskId: 'x' }, 'x');
    await v1.createPayout({ mandateId, recipientId, amount: usdc(160n), taskId: 'y' }, 'y');
    const o = await v1.overview();
    expect(o.byStatus['blocked']).toBe(2);
    expect(o.blockedByRule).toEqual({ PAYMENT_CAP_EXCEEDED: 2 });
  });

  it('counts the last 7 days by default, today included, with the end left out', async () => {
    const { auth } = await signedIn(ALICE);
    let at = Date.parse('2026-11-27T15:00:00.000Z');
    const v1 = createFakeV1Api(auth, { delayMs: 0, demo: false, now: () => at });
    const { mandateId, recipientId } = await ready(v1);
    await v1.createPayout({ mandateId, recipientId, amount: usdc(3n), taskId: 'a' }, 'a');
    const o = await v1.overview();
    expect(o.period).toEqual({
      from: '2026-11-21T00:00:00.000Z',
      to: '2026-11-28T00:00:00.000Z',
      timeZone: 'UTC',
    });
    expect(o.byStatus).toEqual({ paid: 1 });
    // A payout made at the very end of a period belongs to the next one.
    at = Date.parse('2026-11-28T00:00:00.000Z');
    await v1.createPayout({ mandateId, recipientId, amount: usdc(4n), taskId: 'b' }, 'b');
    const before = await v1.overview({ to: '2026-11-28T00:00:00.000Z' });
    expect(before.byStatus).toEqual({ paid: 1 });
    await expect(
      v1.overview({ from: '2026-11-28T00:00:00.000Z', to: '2026-11-28T00:00:00.000Z' }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it("gives each mandate's balance, or null where the chain did not answer", async () => {
    const { v1, mandateId } = await setup();
    const o = await v1.overview();
    expect(o.moreMandates).toBe(false);
    expect(o.mandates).toHaveLength(1);
    expect(o.mandates[0]).toMatchObject({
      id: mandateId,
      name: '',
      state: { balance: usdc(500n), committed: usdc(0n), free: usdc(500n) },
    });
    expect(o.paid).toEqual([usdc(0n)]);
    v1.setUnread(mandateId, true);
    expect((await v1.overview()).mandates[0]?.state).toBeNull();
  });

  it('answers an empty project with no tokens and no mandates', async () => {
    const { auth } = await signedIn(ALICE);
    const v1 = createFakeV1Api(auth, { delayMs: 0, demo: false });
    const o = await v1.overview();
    expect(o).toMatchObject({ paid: [], byStatus: {}, mandates: [], moreMandates: false });
  });

  describe('recipients, as the server answers them', () => {
    it('needs a mandate, and keeps each label once per mandate in any case', async () => {
      const { v1, mandateId } = await setup();
      await expect(v1.createRecipient({ mandateId, label: 'ADA' })).rejects.toMatchObject({
        code: 'RECIPIENT_LABEL_TAKEN',
        status: 409,
      });
      await expect(
        v1.createRecipient({ mandateId: crypto.randomUUID(), label: 'Ada' }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      const other = await v1.prepareMandate(RULES);
      const { mandateId: second } = await v1.submitSigned(other.id, other.xdr);
      const { recipient } = await v1.createRecipient({ mandateId: second ?? '', label: 'Ada' });
      expect(recipient.mandateId).toBe(second);
      expect((await v1.recipients({ mandateId })).items.map((r) => r.label)).toEqual(['Ada']);
      expect((await v1.recipients()).items).toHaveLength(2);
    });

    it('masks the address and asks to allow it only when there is one', async () => {
      const { v1, mandateId } = await setup();
      const withWallet = await v1.createRecipient({ mandateId, label: 'Kofi', address: CAROL });
      expect(withWallet.recipient).toMatchObject({
        address: 'GCAR...AAAA',
        status: 'active',
        payable: true,
      });
      expect(withWallet.signingRequest?.action).toBe('allow_recipients');
      const without = await v1.createRecipient({ mandateId, label: 'Musa' });
      expect(without.recipient).toMatchObject({
        address: null,
        status: 'needs_wallet',
        payable: false,
      });
      expect(without.signingRequest).toBeNull();
    });

    it('says why a wallet cannot receive, and looks again when one recipient is read', async () => {
      const { v1, mandateId } = await setup();
      v1.setDestination(CAROL, 'no_trustline');
      const { recipient } = await v1.createRecipient({ mandateId, label: 'Kofi', address: CAROL });
      expect(recipient).toMatchObject({ status: 'no_trustline', payable: false });
      const blocked = await v1.createPayout(
        { mandateId, recipientId: recipient.id, amount: usdc(1n), taskId: 'nt' },
        'nt',
      );
      expect(blocked).toMatchObject({ status: 'blocked', blockedBy: 'DESTINATION_NOT_RECEIVABLE' });
      v1.setDestination(CAROL, 'receivable');
      // A list shows what was stored; reading the one recipient checks again.
      const listed = (await v1.recipients({ mandateId })).items.find((r) => r.id === recipient.id);
      expect(listed?.status).toBe('no_trustline');
      expect(await v1.recipient(recipient.id)).toMatchObject({ status: 'active', payable: true });
    });

    it('refuses a wallet that needs a memo, and says when the chain is down', async () => {
      const { v1, mandateId } = await setup();
      v1.setDestination(CAROL, 'needs_memo');
      await expect(
        v1.createRecipient({ mandateId, label: 'Kofi', address: CAROL }),
      ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
      v1.setDestination(CAROL, 'down');
      await expect(
        v1.createRecipient({ mandateId, label: 'Kofi', address: CAROL }),
      ).rejects.toMatchObject({ code: 'CHAIN_UNAVAILABLE', status: 503 });
      expect((await v1.recipients({ mandateId })).items).toHaveLength(1);
    });

    it('returns an email only for one recipient, never in a list', async () => {
      const { v1, mandateId } = await setup();
      const { recipient } = await v1.createRecipient({
        mandateId,
        label: 'Kofi',
        email: 'kofi@example.com',
      });
      expect(recipient.email).toBeUndefined();
      expect(JSON.stringify(await v1.recipients())).not.toContain('kofi@example.com');
      expect((await v1.recipient(recipient.id)).email).toBe('kofi@example.com');
      await expect(
        v1.createRecipient({ mandateId, label: 'Ama', email: 'not an email' }),
      ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    });

    it('takes at most 100 recipients a page, like the server', async () => {
      const { v1 } = await setup();
      await expect(v1.recipients({ limit: 101 })).rejects.toMatchObject({
        code: 'INVALID_REQUEST',
      });
      expect((await v1.recipients({ limit: 100 })).items).toHaveLength(1);
    });

    it('calls a suspended recipient suspended, and not payable', async () => {
      const { v1, recipientId } = await setup();
      v1.suspendRecipient(recipientId);
      expect(await v1.recipient(recipientId)).toMatchObject({
        status: 'suspended',
        payable: false,
      });
    });

    it('starts the demo with one recipient of each kind a person meets first', async () => {
      const { auth } = await signedIn(ALICE);
      const v1 = createFakeV1Api(auth, { delayMs: 0 });
      const byLabel = Object.fromEntries(
        (await v1.recipients()).items.map((r) => [r.label, r.status]),
      );
      expect(byLabel).toEqual({
        Ada: 'active',
        Kofi: 'active',
        Musa: 'no_trustline',
        Zainab: 'needs_wallet',
      });
    });
  });

  describe('invite links', () => {
    it('hands the token over once and lists the link without it', async () => {
      const { v1, recipientId } = await setup();
      const made = await v1.createEmbedSession({ recipientId, expiresInSeconds: 3600 });
      expect(made.token).toMatch(/^ujes_test_[0-9a-f]{48}$/);
      expect(made.session).toMatchObject({ recipientId, revokedAt: null });
      expect(Date.parse(made.session.expiresAt) - Date.parse(made.session.createdAt)).toBe(
        3_600_000,
      );
      const listed = await v1.embedSessions({ recipientId });
      expect(listed.items.map((s) => s.id)).toEqual([made.session.id]);
      expect(JSON.stringify(listed)).not.toContain(made.token);
    });

    it('revokes a link once, and keeps it revoked', async () => {
      const { v1, recipientId } = await setup();
      const { session } = await v1.createEmbedSession({ recipientId, expiresInSeconds: 3600 });
      await v1.revokeEmbedSession(session.id);
      const at = (await v1.embedSessions({ recipientId })).items[0]?.revokedAt;
      expect(at).not.toBeNull();
      await v1.revokeEmbedSession(session.id);
      expect((await v1.embedSessions({ recipientId })).items[0]?.revokedAt).toBe(at);
      await expect(v1.revokeEmbedSession(crypto.randomUUID())).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    });

    it('keeps a lifetime between 5 minutes and 7 days, in whole seconds', async () => {
      const { v1, recipientId } = await setup();
      for (const s of [60, 8 * 24 * 3600, 3600.5]) {
        await expect(
          v1.createEmbedSession({ recipientId, expiresInSeconds: s }),
        ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
      }
    });

    it('makes links only for a recipient of this project that is not on hold', async () => {
      const { auth, v1, project, recipientId } = await setup();
      v1.suspendRecipient(recipientId);
      await expect(
        v1.createEmbedSession({ recipientId, expiresInSeconds: 3600 }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      const other = await auth.createProject(project.principalId, 'Other');
      auth.useProject(other.id);
      await expect(v1.embedSessions({ recipientId })).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    });
  });

  it('imports only a contract the chain names this member on', async () => {
    const contract = 'CB4AYBA5NVQPVPNOWUCSZQK6ZIGOF7KSCS6SF6UV6D2OKPDXLHEPD4V7';
    const { auth } = await signedIn(ALICE);
    const v1 = createFakeV1Api(auth, { delayMs: 0, demo: false, importable: [contract] });
    await expect(v1.importMandate('nope')).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(
      v1.importMandate('CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'),
    ).rejects.toMatchObject({ code: 'MANDATE_PRINCIPAL_MISMATCH', status: 403 });
    const m = await v1.importMandate(contract);
    expect(m.contractId).toBe(contract);
    expect((await v1.importMandate(contract)).id).toBe(m.id);
  });
});

describe('the fake account sponsorship', () => {
  it('opens a wallet with no account once, and refuses everything else as the server does', async () => {
    const { auth } = await signedIn(ALICE);
    const v1 = createFakeV1Api(auth, {
      delayMs: 0,
      demo: false,
      destinations: { [ALICE]: 'no_account' },
    });
    expect(await v1.accountSponsorship()).toMatchObject({ exists: false, sponsorship: null });
    const stale = await v1.prepareAccountOpening();
    const req = await v1.prepareAccountOpening();
    expect(req).toMatchObject({ action: 'open_account', signer: ALICE });
    // Prepared again, the first is gone.
    await expect(v1.submitAccountOpening(stale.id, stale.xdr)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(v1.submitAccountOpening(req.id, `${req.xdr}x`)).rejects.toMatchObject({
      code: 'SIGNING_REQUEST_MISMATCH',
    });
    v1.capFees('FEE_SPONSOR_GLOBAL_CAP');
    await expect(v1.submitAccountOpening(req.id, req.xdr)).rejects.toMatchObject({
      code: 'RATE_LIMITED',
    });
    v1.capFees(null);
    const { txHash } = await v1.submitAccountOpening(req.id, req.xdr);
    expect(await v1.accountSponsorship()).toMatchObject({
      exists: true,
      sponsorship: { status: 'created', txHash },
    });
    await expect(v1.submitAccountOpening(req.id, req.xdr)).rejects.toMatchObject({
      code: 'SIGNING_REQUEST_USED',
    });
    await expect(v1.prepareAccountOpening()).rejects.toMatchObject({
      code: 'ACCOUNT_SPONSORSHIP_REFUSED',
      reason: 'ALREADY_SPONSORED',
    });
  });

  it('refuses a wallet that already has an account, an expired opening and an API key', async () => {
    const { auth } = await signedIn(ALICE);
    let at = Date.parse('2026-12-04T10:00:00Z');
    const v1 = createFakeV1Api(auth, { delayMs: 0, demo: false, now: () => at });
    await expect(v1.prepareAccountOpening()).rejects.toMatchObject({
      code: 'ACCOUNT_SPONSORSHIP_REFUSED',
      reason: 'ACCOUNT_EXISTS',
    });
    v1.setDestination(ALICE, 'no_account');
    const req = await v1.prepareAccountOpening();
    at += 11 * 60_000;
    await expect(v1.submitAccountOpening(req.id, req.xdr)).rejects.toMatchObject({
      code: 'SIGNING_REQUEST_EXPIRED',
    });
    v1.useApiKey(true);
    await expect(v1.accountSponsorship()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
