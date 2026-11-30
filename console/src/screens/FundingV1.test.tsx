// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The funding panel on a /v1 mandate, against the fake client: held,
// committed and free straight from the server's minor units, the deposit
// address that copies and scans to the same string, adding from the owner
// wallet with nothing shown before the server shows it, taking free funds
// back, the fee cap, the testnet top up and the closed mandate.

import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';

import { AppContext, type AppState } from '../app/context';
import { SessionContext, type Session } from '../app/session';
import { ApiError, type ConsoleApi as Api } from '../lib/api';
import { createFakeAuthApi } from '../lib/fakeAuth';
import { createFakeV1Api, type FakeV1Api } from '../lib/fakeV1';
import { formatToken } from '../lib/money';
import { createMockApi } from '../lib/mock';
import type { Config } from '../lib/schemas';
import { encodeAddress } from '../lib/strkey';
import type { V1Api } from '../lib/v1';
import type { V1Mandate } from '../lib/v1Schemas';
import { MOCK_WALLET, mockWallet, type Wallet } from '../lib/wallet';
import { gridFromPath, readQr } from '../test/qrRead';
import { MandatePage } from './MandatePage';

const ISSUER = encodeAddress('account', new Uint8Array(32).fill(4));
const CONFIG: Config = {
  network: 'testnet',
  networkPassphrase: 'Test SDF Network ; September 2015',
  explorerTxBase: 'https://stellar.expert/explorer/testnet/tx/',
  asset: { code: 'USDC', issuer: ISSUER, decimals: 7 },
  sdpAvailable: false,
};
const WITH_FAUCET: Config = {
  ...CONFIG,
  faucet: { amount: '500000000', target: '500000000', enabled: true, cooldownSeconds: 600 },
};
const OTHER_WALLET = encodeAddress('account', new Uint8Array(32).fill(9));
const UNIT = 10_000_000n;

function must<T>(value: T | undefined | null): T {
  if (value === undefined || value === null) throw new Error('missing test data');
  return value;
}

interface World {
  readonly v1: FakeV1Api;
  readonly session: Session;
  readonly id: string;
}

async function world(): Promise<World> {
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
  const id = must((await v1.mandates()).items[0]).id;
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
  return { v1, session, id };
}

function tree(
  ui: ReactNode,
  {
    v1,
    session,
    wallet = mockWallet(MOCK_WALLET),
    config = CONFIG,
    api = createMockApi({ delayMs: 0 }),
  }: { v1: V1Api; session: Session; wallet?: Wallet | null; config?: Config; api?: Api },
) {
  const state: AppState = {
    api,
    v1,
    v1Screens: new Set(['mandates']),
    config,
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

/** Holds every submit until the test lets it through, as a slow ledger would. */
function gated(v1: FakeV1Api) {
  let open: () => void = () => undefined;
  const gate = new Promise<void>((r) => {
    open = r;
  });
  const api: V1Api = {
    ...v1,
    submitSigned: async (id, xdr) => {
      await gate;
      return v1.submitSigned(id, xdr);
    },
  };
  return {
    api,
    release: () => {
      open();
    },
  };
}

async function panel(): Promise<HTMLElement> {
  return must(
    (await screen.findByRole('heading', { name: 'Funds' })).closest<HTMLElement>('section'),
  );
}

function held(section: HTMLElement, term: string): string {
  const dt = within(section)
    .getAllByRole('term')
    .find((t) => t.textContent === term);
  return must(dt?.parentElement?.querySelector('dd')?.textContent);
}

describe('the funding panel on /v1', () => {
  it('shows held, committed and free as the server sends them', async () => {
    const w = await world();
    const m = await w.v1.mandate(w.id);
    render(tree(<MandatePage id={w.id} />, { v1: w.v1, session: w.session }));
    const section = await panel();
    expect(held(section, 'Held')).toBe(formatToken(m.state.balance));
    expect(held(section, 'Committed')).toBe(formatToken(m.state.committed));
    expect(held(section, 'Free')).toBe(formatToken(m.state.free));
    expect(m.state.committed.amount).toBeGreaterThan(0n);
  });

  it('copies the deposit address exactly, and the QR code scans to the same string', async () => {
    const w = await world();
    const m = await w.v1.mandate(w.id);
    const user = userEvent.setup();
    render(tree(<MandatePage id={w.id} />, { v1: w.v1, session: w.session }));
    const section = await panel();

    expect(within(section).getByText(m.depositAddress)).toBeTruthy();
    await user.click(within(section).getByRole('button', { name: 'Copy address' }));
    expect(await navigator.clipboard.readText()).toBe(m.depositAddress);

    const qr = within(section).getByRole('img', { name: 'QR code of the deposit address' });
    const side = Number.parseInt(must(must(qr.getAttribute('viewBox')).split(' ')[2]), 10);
    const d = must(qr.querySelector('path')?.getAttribute('d'));
    expect(readQr(gridFromPath(d, side)).text).toBe(m.depositAddress);
  });

  it('names the exact asset, network and issuer, and warns off the rest', async () => {
    const w = await world();
    render(tree(<MandatePage id={w.id} />, { v1: w.v1, session: w.session }));
    const section = await panel();
    const note = within(section).getByText('Only USDC on Stellar testnet').parentElement;
    expect(note?.textContent).toContain('Other assets or networks are lost.');
    expect(note?.textContent).toContain(`Issuer ${ISSUER.slice(0, 6)}`);
    expect(within(section).getByText('Bank and local currency')).toBeTruthy();
    expect(within(section).getByText('Soon')).toBeTruthy();
  });

  it('adds from the owner wallet and shows the new balance only once the server does', async () => {
    const w = await world();
    const before = await w.v1.mandate(w.id);
    const { api, release } = gated(w.v1);
    const user = userEvent.setup();
    render(tree(<MandatePage id={w.id} />, { v1: api, session: w.session }));
    const section = await panel();

    await user.type(within(section).getByLabelText('Amount to add'), '25');
    await user.click(within(section).getByRole('button', { name: 'Add funds' }));
    expect(await within(section).findByText(/Your wallet will show: fund/)).toBeTruthy();
    await user.click(within(section).getByRole('button', { name: 'Sign in Demo wallet' }));
    expect(await within(section).findByText('Waiting for Stellar to confirm')).toBeTruthy();
    // Nothing optimistic: held is still what the chain said.
    expect(held(section, 'Held')).toBe(formatToken(before.state.balance));

    await act(async () => {
      release();
      await Promise.resolve();
    });
    expect(await within(section).findByText('Added 25.00 USDC to the mandate.')).toBeTruthy();
    const after = { ...before.state.balance, amount: before.state.balance.amount + 25n * UNIT };
    await waitFor(() => {
      expect(held(section, 'Held')).toBe(formatToken(after));
    });
    expect((await w.v1.mandate(w.id)).state.balance.amount).toBe(after.amount);
  });

  it('refuses an amount it cannot read, and asks for no signature', async () => {
    const w = await world();
    const user = userEvent.setup();
    render(tree(<MandatePage id={w.id} />, { v1: w.v1, session: w.session }));
    const section = await panel();
    const field = within(section).getByLabelText('Amount to add');

    await user.click(within(section).getByRole('button', { name: 'Add funds' }));
    expect(within(section).getByText('Enter an amount.')).toBeTruthy();
    await user.type(field, '0');
    await user.click(within(section).getByRole('button', { name: 'Add funds' }));
    expect(within(section).getByText('Enter more than zero.')).toBeTruthy();
    await user.clear(field);
    await user.type(field, '1.123456789');
    await user.click(within(section).getByRole('button', { name: 'Add funds' }));
    expect(within(section).getByText('Use at most 7 decimal places.')).toBeTruthy();
    expect(w.v1.signingRequests()).toBe(0);
  });

  it('takes free funds back, never more than is free', async () => {
    const w = await world();
    const before = await w.v1.mandate(w.id);
    const free = before.state.free;
    const user = userEvent.setup();
    render(tree(<MandatePage id={w.id} />, { v1: w.v1, session: w.session }));
    const section = await panel();
    const field = within(section).getByLabelText('Take back');
    expect(within(section).getByText(`${formatToken(free)} free`)).toBeTruthy();

    await user.type(field, (free.amount / UNIT + 1n).toString());
    await user.click(within(section).getByRole('button', { name: 'Return to wallet' }));
    expect(
      within(section).getByText(`The most you can take back now is ${formatToken(free)}.`),
    ).toBeTruthy();
    expect(w.v1.signingRequests()).toBe(0);

    await user.clear(field);
    await user.type(field, '10');
    await user.click(within(section).getByRole('button', { name: 'Return to wallet' }));
    await user.click(await within(section).findByRole('button', { name: 'Sign in Demo wallet' }));
    expect(await within(section).findByText('10.00 USDC is back in your wallet.')).toBeTruthy();
    expect((await w.v1.mandate(w.id)).state.balance.amount).toBe(
      before.state.balance.amount - 10n * UNIT,
    );
  });

  it.each([
    [
      'FEE_SPONSOR_PRINCIPAL_CAP',
      "Your organisation's free network fees are used up until midnight UTC.",
    ],
    ['FEE_SPONSOR_MEMBER_CAP', "Your wallet's free network fees are used up until midnight UTC."],
    ['FEE_SPONSOR_GLOBAL_CAP', 'Free network fees are used up for everyone until midnight UTC.'],
  ] as const)('words the %s fee cap and points to the deposit address', async (reason, words) => {
    const w = await world();
    w.v1.capFees(reason);
    const user = userEvent.setup();
    render(tree(<MandatePage id={w.id} />, { v1: w.v1, session: w.session }));
    const section = await panel();
    await user.type(within(section).getByLabelText('Amount to add'), '5');
    await user.click(within(section).getByRole('button', { name: 'Add funds' }));
    await user.click(await within(section).findByRole('button', { name: 'Sign in Demo wallet' }));
    const alert = await within(section).findByRole('alert');
    expect(alert.textContent).toContain(words);
    expect(alert.textContent).toMatch(/Reference fake-\d+/);
    expect(
      within(section).getByText(
        'You can still send USDC to the address below from any wallet, which pays its own network fee.',
      ),
    ).toBeTruthy();
  });

  it('keeps a plain rate limit to its own sentence, without the deposit hint', async () => {
    const w = await world();
    const api: V1Api = {
      ...w.v1,
      submitSigned: () =>
        Promise.reject(
          new ApiError(
            'RATE_LIMITED',
            'Too many tries. Try again in about 2 minutes.',
            429,
            120,
            'req-busy',
          ),
        ),
    };
    const user = userEvent.setup();
    render(tree(<MandatePage id={w.id} />, { v1: api, session: w.session }));
    const section = await panel();
    await user.type(within(section).getByLabelText('Amount to add'), '5');
    await user.click(within(section).getByRole('button', { name: 'Add funds' }));
    await user.click(await within(section).findByRole('button', { name: 'Sign in Demo wallet' }));
    const alert = await within(section).findByRole('alert');
    expect(alert.textContent).toContain('Too many tries. Try again in about 2 minutes.');
    expect(within(section).queryByText(/You can still send USDC/)).toBeNull();
  });

  it('lets anyone see the address, but only the owner wallet add or take back', async () => {
    const w = await world();
    render(
      tree(<MandatePage id={w.id} />, {
        v1: w.v1,
        session: w.session,
        wallet: mockWallet(OTHER_WALLET),
      }),
    );
    const section = await panel();
    expect(within(section).getByText(/adds from here/)).toBeTruthy();
    expect(within(section).queryByRole('button', { name: 'Add funds' })).toBeNull();
    expect(within(section).queryByLabelText('Take back')).toBeNull();
    expect(
      within(section).getByRole('img', { name: 'QR code of the deposit address' }),
    ).toBeTruthy();
  });

  it('offers the testnet top up to the owner when the server has a faucet', async () => {
    const w = await world();
    const api: Api = {
      ...createMockApi({ delayMs: 0 }),
      onboardUsdc: () => Promise.resolve({ hash: 'ab'.repeat(32), amount: '500000000' }),
    };
    const user = userEvent.setup();
    const view = render(tree(<MandatePage id={w.id} />, { v1: w.v1, session: w.session }));
    expect(within(await panel()).queryByRole('button', { name: /test USDC/ })).toBeNull();

    view.rerender(
      tree(<MandatePage id={w.id} />, { v1: w.v1, session: w.session, config: WITH_FAUCET, api }),
    );
    const section = await panel();
    await user.click(within(section).getByRole('button', { name: 'Top up to 50 test USDC' }));
    expect(await within(section).findByText(/Sent 50\.00 test USDC to your wallet/)).toBeTruthy();
  });

  it('takes no more funds once the mandate is closed', async () => {
    const w = await world();
    const m = await w.v1.mandate(w.id);
    const closed: V1Mandate = { ...m, state: { ...m.state, revoked: true } };
    const api: V1Api = { ...w.v1, mandate: () => Promise.resolve(closed) };
    render(tree(<MandatePage id={w.id} />, { v1: api, session: w.session }));
    const section = await panel();
    expect(
      within(section).getByText('This mandate is closed, so it takes no more funds.'),
    ).toBeTruthy();
    expect(within(section).queryByRole('img', { name: /QR code/ })).toBeNull();
    expect(within(section).queryByRole('button', { name: 'Add funds' })).toBeNull();
    // What no payout has claimed can still go home.
    expect(within(section).getByLabelText('Take back')).toBeTruthy();
  });
});
