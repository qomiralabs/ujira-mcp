// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The exchange deposit panel against the fake client: asking for the address,
// showing it only once it is open, listing what arrived, holding what is not
// USDC, and moving a ready deposit into the mandate with the owner's
// signature, once.

import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';

import { AppContext, type AppState } from '../app/context';
import { SessionContext, type Session } from '../app/session';
import { createFakeAuthApi } from '../lib/fakeAuth';
import { createFakeV1Api, type FakeV1Api } from '../lib/fakeV1';
import { createMockApi } from '../lib/mock';
import type { Config } from '../lib/schemas';
import { encodeAddress } from '../lib/strkey';
import type { V1Mandate } from '../lib/v1Schemas';
import { MOCK_WALLET, mockWallet, type Wallet } from '../lib/wallet';
import { ExchangeDeposit } from './ExchangeDeposit';

const CONFIG: Config = {
  network: 'testnet',
  networkPassphrase: 'Test SDF Network ; September 2015',
  explorerTxBase: 'https://stellar.expert/explorer/testnet/tx/',
  asset: {
    code: 'USDC',
    issuer: encodeAddress('account', new Uint8Array(32).fill(4)),
    decimals: 7,
  },
  sdpAvailable: false,
};
const OTHER_WALLET = encodeAddress('account', new Uint8Array(32).fill(9));
const UNIT = 10_000_000n;

function must<T>(value: T | undefined | null): T {
  if (value === undefined || value === null) throw new Error('missing test data');
  return value;
}

async function world(): Promise<{ v1: FakeV1Api; session: Session; m: V1Mandate }> {
  const auth = createFakeAuthApi({
    delayMs: 0,
    seed: [{ address: MOCK_WALLET, principals: [{ name: 'Acme Ltd', projects: ['Main'] }] }],
    signedInAs: MOCK_WALLET,
  });
  const info = await auth.me();
  const projects = await auth.projects();
  const main = must(projects[0]);
  auth.useProject(main.id);
  const v1 = createFakeV1Api(auth, { delayMs: 0, demo: true });
  const m = must((await v1.mandates()).items[0]);
  const session: Session = {
    member: info.member,
    principals: info.principals,
    projects,
    project: main,
    principal: must(info.principals[0]),
    selectProject: () => undefined,
    createProject: () => Promise.resolve(),
    signOut: () => Promise.resolve(),
  };
  return { v1, session, m };
}

function tree(ui: ReactNode, v1: FakeV1Api, session: Session, wallet: Wallet | null) {
  const state: AppState = {
    api: createMockApi({ delayMs: 0 }),
    v1,
    v1Screens: new Set(['mandates']),
    config: CONFIG,
    mock: true,
    wallet,
    setWallet: () => undefined,
    notify: () => undefined,
  };
  return (
    <AppContext.Provider value={state}>
      <SessionContext.Provider value={session}>{ui}</SessionContext.Provider>
    </AppContext.Provider>
  );
}

async function panel(): Promise<HTMLElement> {
  return must(
    (await screen.findByRole('heading', { name: 'From an exchange' })).closest<HTMLElement>(
      'section',
    ),
  );
}

describe('the exchange deposit panel', () => {
  it('asks for an address and shows it only once it is open', async () => {
    const w = await world();
    const user = userEvent.setup();
    const view = render(
      tree(
        <ExchangeDeposit m={w.m} v1={w.v1} onChanged={() => undefined} />,
        w.v1,
        w.session,
        mockWallet(MOCK_WALLET),
      ),
    );
    const section = await panel();
    await user.click(
      await within(section).findByRole('button', { name: 'Get an exchange deposit address' }),
    );
    expect(await within(section).findByText(/Setting up your address/)).toBeTruthy();
    // The next read finds it open, as after the worker's next pass.
    view.unmount();
    render(
      tree(
        <ExchangeDeposit m={w.m} v1={w.v1} onChanged={() => undefined} />,
        w.v1,
        w.session,
        mockWallet(MOCK_WALLET),
      ),
    );
    const open = await panel();
    const address = must((await w.v1.forwardingAccount())?.address);
    expect(await within(open).findByText(address)).toBeTruthy();
    expect(
      within(open).getByRole('img', { name: 'QR code of the exchange deposit address' }),
    ).toBeTruthy();
    expect(await within(open).findByText('Nothing has arrived yet.')).toBeTruthy();
  });

  it('moves a ready deposit into the mandate once, and holds what is not USDC', async () => {
    const w = await world();
    await w.v1.openForwarding(w.m.id);
    await w.v1.forwardingAccount();
    w.v1.depositArrives(5n * UNIT, 'native');
    w.v1.depositArrives(25n * UNIT);
    const before = (await w.v1.mandate(w.m.id)).state.balance.amount;
    const user = userEvent.setup();
    render(
      tree(
        <ExchangeDeposit m={w.m} v1={w.v1} onChanged={() => undefined} />,
        w.v1,
        w.session,
        mockWallet(MOCK_WALLET),
      ),
    );
    const section = await panel();
    expect(await within(section).findByText(/Not USDC/)).toBeTruthy();
    const buttons = await within(section).findAllByRole('button', { name: 'Move into mandate' });
    expect(buttons).toHaveLength(1);
    await user.click(must(buttons[0]));
    await user.click(await within(section).findByRole('button', { name: /^Sign in/ }));
    expect(await within(section).findByText('In the mandate')).toBeTruthy();
    await waitFor(async () => {
      expect((await w.v1.mandate(w.m.id)).state.balance.amount).toBe(before + 25n * UNIT);
    });
    expect(within(section).queryAllByRole('button', { name: 'Move into mandate' })).toHaveLength(0);
  });

  it('offers the move only to the owner wallet', async () => {
    const w = await world();
    await w.v1.openForwarding(w.m.id);
    await w.v1.forwardingAccount();
    w.v1.depositArrives(25n * UNIT);
    render(
      tree(
        <ExchangeDeposit m={w.m} v1={w.v1} onChanged={() => undefined} />,
        w.v1,
        w.session,
        mockWallet(OTHER_WALLET),
      ),
    );
    const section = await panel();
    expect(await within(section).findByText('Ready to move')).toBeTruthy();
    expect(within(section).queryByRole('button', { name: 'Move into mandate' })).toBeNull();
    expect(within(section).getByText(/Connect the owner wallet/)).toBeTruthy();
  });
});
