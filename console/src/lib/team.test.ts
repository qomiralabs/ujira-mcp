// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The team client: what it sends for each change, the invitation secret read
// out of a link, and which roles a person may hand out.

import { describe, expect, it } from 'vitest';

import { ApiError } from './api';
import {
  canManageTeam,
  createHttpTeamApi,
  inviteTokenFromHash,
  needsStepUp,
  reaches,
  ROLE_CHOICES,
  seesEveryProject,
} from './team';
import { createV1Transport } from './v1';

const TOKEN = `ujinv_${'a'.repeat(43)}`;

interface Sent {
  readonly url: string;
  readonly method: string;
  readonly body: unknown;
}

function recorder(answer: unknown, status = 200) {
  const sent: Sent[] = [];
  const t = createV1Transport((url, init) => {
    sent.push({
      url,
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    return Promise.resolve(
      new Response(JSON.stringify(answer), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
    );
  });
  return { team: createHttpTeamApi(t), sent };
}

const MEMBER = {
  id: 'm1',
  address: 'GABC',
  role: 'viewer',
  status: 'active',
  projectIds: ['p1'],
  joinedAt: '2026-12-01T00:00:00.000Z',
};

describe('the team client', () => {
  it('changes a role with PATCH and only sends projects when given', async () => {
    const { team, sent } = recorder({ member: MEMBER });
    expect(await team.changeRole('m1', { role: 'viewer', projectIds: ['p1'] })).toMatchObject({
      id: 'm1',
    });
    await team.changeRole('m1', { role: 'admin' });
    expect(sent).toEqual([
      { url: '/v1/members/m1', method: 'PATCH', body: { role: 'viewer', projectIds: ['p1'] } },
      { url: '/v1/members/m1', method: 'PATCH', body: { role: 'admin' } },
    ]);
  });

  it('accepts a link and confirms with the wallet', async () => {
    const joined = recorder({ principal: { id: 'p', name: 'Acme', role: 'viewer' } });
    expect(await joined.team.accept(TOKEN)).toEqual({ id: 'p', name: 'Acme', role: 'viewer' });
    expect(joined.sent[0]).toEqual({
      url: '/v1/invitations/accept',
      method: 'POST',
      body: { token: TOKEN },
    });
    const stepped = recorder({ steppedUpUntil: '2026-12-01T00:05:00.000Z' });
    await stepped.team.stepUp('c1', 'sig');
    expect(stepped.sent[0]).toEqual({
      url: '/v1/auth/step-up',
      method: 'POST',
      body: { challengeId: 'c1', signature: 'sig' },
    });
  });

  it('turns a request for a wallet confirmation into an error a screen can spot', async () => {
    const { team } = recorder(
      { error: { code: 'STEP_UP_REQUIRED', message: 'Confirm', requestId: 'r1' } },
      403,
    );
    const error: unknown = await team.remove('m1').catch((e: unknown) => e);
    expect(needsStepUp(error)).toBe(true);
    expect(needsStepUp(new ApiError('FORBIDDEN', 'no', 403))).toBe(false);
  });
});

describe('invitation links', () => {
  it('read the secret from the fragment and nothing else', () => {
    expect(inviteTokenFromHash(`#invite=${TOKEN}`)).toBe(TOKEN);
    expect(inviteTokenFromHash(`invite=${TOKEN}`)).toBe(TOKEN);
    expect(inviteTokenFromHash('#invite=ujinv_short')).toBeNull();
    expect(inviteTokenFromHash(`#other=${TOKEN}`)).toBeNull();
    expect(inviteTokenFromHash('')).toBeNull();
  });
});

describe('roles', () => {
  it('let nobody hand out a role above their own', () => {
    expect(reaches('owner', 'owner')).toBe(true);
    expect(reaches('admin', 'owner')).toBe(false);
    expect(reaches('admin', 'admin')).toBe(true);
    expect(reaches('developer', 'viewer')).toBe(true);
    expect(reaches('superuser', 'viewer')).toBe(false);
    expect(reaches('owner', 'superuser')).toBe(false);
    expect(canManageTeam('admin')).toBe(true);
    expect(canManageTeam('developer')).toBe(false);
    expect(seesEveryProject('owner')).toBe(true);
    expect(seesEveryProject('viewer')).toBe(false);
  });

  it('say what each role may do', () => {
    expect(ROLE_CHOICES.map((r) => r.value)).toEqual(['owner', 'admin', 'developer', 'viewer']);
    for (const r of ROLE_CHOICES) expect(r.hint.length).toBeGreaterThan(0);
  });
});
