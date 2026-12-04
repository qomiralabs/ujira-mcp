// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The team screen on /v1, against the fake clients: inviting someone asks the
// wallet to confirm first and shows the link once; changing a role; the calm
// state for members who cannot manage people; and an invitation link opened
// at sign in.

import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AppContext, type AppState } from '../app/context';
import { SessionContext, SessionGate, type Session } from '../app/session';
import type { Project, SessionInfo } from '../lib/auth';
import { createFakeAuthApi, type FakeAuthApi } from '../lib/fakeAuth';
import { createFakeTeamApi } from '../lib/fakeTeam';
import { createMockApi } from '../lib/mock';
import type { Config } from '../lib/schemas';
import type { TeamApi } from '../lib/team';
import { MOCK_WALLET, mockWallet } from '../lib/wallet';
import { TeamScreen } from './TeamV1';

const CONFIG: Config = {
  network: 'testnet',
  networkPassphrase: 'Test SDF Network ; September 2015',
  explorerTxBase: 'https://stellar.expert/explorer/testnet/tx/',
  asset: { code: 'USDC', issuer: MOCK_WALLET, decimals: 7 },
  sdpAvailable: false,
};

const OTHER = `G${'B'.repeat(55)}`;
const TOKEN = `ujinv_${'a'.repeat(43)}`;

function must<T>(value: T | null | undefined): T {
  if (value === undefined || value === null) throw new Error('missing test data');
  return value;
}

interface World {
  readonly auth: FakeAuthApi;
  readonly team: TeamApi;
  readonly info: SessionInfo;
  readonly projects: readonly Project[];
  readonly main: Project;
}

async function world(): Promise<World> {
  const auth = createFakeAuthApi({
    delayMs: 0,
    seed: [
      { address: MOCK_WALLET, principals: [{ name: 'Acme Ltd', projects: ['Main', 'Grants'] }] },
    ],
    signedInAs: MOCK_WALLET,
  });
  const info = await auth.me();
  const projects = await auth.projects();
  const main = must(projects.find((p) => p.name === 'Main'));
  auth.useProject(main.id);
  return {
    auth,
    team: createFakeTeamApi(auth, { origin: 'https://ujira.co' }),
    info,
    projects,
    main,
  };
}

function state(team: TeamApi | null): AppState {
  return {
    api: createMockApi({ delayMs: 0 }),
    v1: null,
    v1Screens: new Set(),
    team,
    config: CONFIG,
    mock: true,
    wallet: mockWallet(MOCK_WALLET),
    setWallet: () => undefined,
    notify: () => undefined,
  };
}

function sessionFor(w: World, role?: string): Session {
  const principal = must(w.info.principals[0]);
  return {
    member: w.info.member,
    principals: w.info.principals,
    projects: w.projects,
    project: w.main,
    principal: role === undefined ? principal : { ...principal, role },
    selectProject: () => undefined,
    createProject: () => Promise.resolve(),
    signOut: () => Promise.resolve(),
  };
}

function tree(app: AppState, session: Session | null, ui: ReactNode = <TeamScreen />) {
  return (
    <AppContext.Provider value={app}>
      <SessionContext.Provider value={session}>{ui}</SessionContext.Provider>
    </AppContext.Provider>
  );
}

afterEach(() => {
  history.replaceState(null, '', '/');
});

describe('the team screen on /v1', () => {
  it('asks the wallet to confirm, then shows the invite link once', async () => {
    const w = await world();
    const user = userEvent.setup();
    render(tree(state(w.team), sessionFor(w)));
    const people = await screen.findByRole('region', { name: 'People in Acme Ltd' });
    expect(await within(people).findByText('You')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Invite someone' }));
    const dialog = await screen.findByRole('dialog', { name: 'Invite someone' });
    await user.type(within(dialog).getByLabelText('Their wallet address'), OTHER);
    await user.click(within(dialog).getByRole('button', { name: 'Create invite link' }));

    const confirm = await screen.findByRole('dialog', { name: 'Confirm with your wallet' });
    await user.click(await within(confirm).findByRole('button', { name: 'Sign with wallet' }));

    const reveal = await screen.findByRole('dialog', { name: 'Send them this link' });
    const link = within(reveal).getByLabelText('Invite link');
    expect((link as HTMLInputElement).value).toMatch(
      /^https:\/\/ujira\.co\/app\/team#invite=ujinv_[A-Za-z0-9_-]{43}$/,
    );
    await user.click(within(reveal).getByRole('button', { name: 'Done' }));
    const invites = await screen.findByRole('region', { name: 'Open invitations' });
    await waitFor(() => {
      expect(within(invites).getByText('Invited')).toBeTruthy();
    });
  });

  it('refuses a malformed address before asking the server', async () => {
    const w = await world();
    const user = userEvent.setup();
    const invite = vi.spyOn(w.team, 'invite');
    render(tree(state(w.team), sessionFor(w)));
    await user.click(await screen.findByRole('button', { name: 'Invite someone' }));
    const dialog = await screen.findByRole('dialog', { name: 'Invite someone' });
    await user.type(within(dialog).getByLabelText('Their wallet address'), 'not an address');
    await user.click(within(dialog).getByRole('button', { name: 'Create invite link' }));
    expect(
      await within(dialog).findByText('Enter the Stellar address they will sign in with.'),
    ).toBeTruthy();
    expect(invite).not.toHaveBeenCalled();
  });

  it('tells a member below admin who manages people, and loads nothing', async () => {
    const w = await world();
    const list = vi.spyOn(w.team, 'list');
    render(tree(state(w.team), sessionFor(w, 'developer')));
    expect(
      await screen.findByText(/Only owners and admins manage people\. Your role here: Developer\./),
    ).toBeTruthy();
    expect(list).not.toHaveBeenCalled();
  });

  it('keeps showing the plan when there is no team client', async () => {
    const w = await world();
    render(tree(state(null), sessionFor(w)));
    expect(await screen.findByRole('region', { name: 'Team and keys' })).toBeTruthy();
  });
});

describe('an invitation link at sign in', () => {
  it('offers to join first, joins, and takes the secret out of the address bar', async () => {
    const auth = createFakeAuthApi({
      delayMs: 0,
      seed: [{ address: MOCK_WALLET, principals: [{ name: 'Acme Ltd', projects: ['Main'] }] }],
      signedInAs: MOCK_WALLET,
    });
    const accepted: string[] = [];
    const team: TeamApi = {
      ...createFakeTeamApi(auth, { origin: 'https://ujira.co' }),
      accept: (token) => {
        accepted.push(token);
        return Promise.resolve({ id: 'p', name: 'Globex', role: 'viewer' });
      },
    };
    history.replaceState(null, '', `/app/team#invite=${TOKEN}`);
    const user = userEvent.setup();
    render(
      tree(
        state(team),
        null,
        <SessionGate auth={auth} team={team}>
          <p>Dashboard</p>
        </SessionGate>,
      ),
    );
    expect(await screen.findByRole('heading', { name: 'Join a team' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Join' }));
    expect(await screen.findByText('Dashboard')).toBeTruthy();
    expect(accepted).toEqual([TOKEN]);
    expect(location.hash).toBe('');
  });

  it('lets the person go on without joining', async () => {
    const auth = createFakeAuthApi({
      delayMs: 0,
      seed: [{ address: MOCK_WALLET, principals: [{ name: 'Acme Ltd', projects: ['Main'] }] }],
      signedInAs: MOCK_WALLET,
    });
    const team = createFakeTeamApi(auth, { origin: 'https://ujira.co' });
    history.replaceState(null, '', `/app/team#invite=${TOKEN}`);
    const user = userEvent.setup();
    render(
      tree(
        state(team),
        null,
        <SessionGate auth={auth} team={team}>
          <p>Dashboard</p>
        </SessionGate>,
      ),
    );
    await user.click(await screen.findByRole('button', { name: 'Not now' }));
    expect(await screen.findByText('Dashboard')).toBeTruthy();
    expect(location.hash).toBe('');
  });
});
