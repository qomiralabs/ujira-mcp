// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Once someone is signed in, the dashboard reads /v1 and nothing else: the
// session cookie stays on /v1, so the old /api routes answer a signed in
// browser with an empty list. The sidebar's waiting count comes from the same
// approvals queue the approvals screen shows, read once for both.

import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';

import type { ConsoleApi } from '../lib/api';
import { createFakeAuthApi } from '../lib/fakeAuth';
import { createFakeV1Api } from '../lib/fakeV1';
import { createMockApi } from '../lib/mock';
import type { V1Api } from '../lib/v1';
import { MOCK_WALLET } from '../lib/wallet';
import { App } from './App';
import { go } from './hooks';
import { V1_SCREENS, type V1Screen } from './switch';

const LONG = { timeout: 4000 };
const ACME = { address: MOCK_WALLET, principals: [{ name: 'Acme Ltd', projects: ['Payouts'] }] };
const ALL: ReadonlySet<V1Screen> = new Set(V1_SCREENS);

const PATHS = [
  '/',
  '/mandates',
  '/mandates/new',
  '/payouts',
  '/approvals',
  '/receipts',
  '/recipients',
  '/developers',
  '/local-currency',
  '/team',
  '/activity',
];

/** The /api client, with every call it gets written down by name. */
function watched(base: ConsoleApi): { api: ConsoleApi; calls: string[] } {
  const calls: string[] = [];
  const api = new Proxy(base, {
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]): unknown => {
        calls.push(String(prop));
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { api, calls };
}

/** The /v1 client, counting how often the approvals queue is read. */
function countingApprovals(v1: V1Api): { v1: V1Api; reads: () => number } {
  let n = 0;
  return {
    v1: {
      ...v1,
      approvals: (q) => {
        n += 1;
        return v1.approvals(q);
      },
    },
    reads: () => n,
  };
}

function nav() {
  return within(screen.getByRole('navigation', { name: 'Dashboard' }));
}

function approvalsLink() {
  return nav().getByRole('link', { name: /^Approvals/ });
}

async function visitEveryPage(mandateId: string) {
  for (const path of [...PATHS, `/mandates/${mandateId}`]) {
    act(() => {
      go(path);
    });
    await waitFor(() => {
      expect(location.pathname).toBe(path === '/' ? '/app' : `/app${path}`);
    });
    // Let each page start its reads before moving on.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
  }
}

describe('signed in', () => {
  it('counts waiting payouts from the /v1 queue and never reads /api', async () => {
    const auth = createFakeAuthApi({ delayMs: 0, seed: [ACME] });
    const fake = createFakeV1Api(auth, { delayMs: 0 });
    const { v1, reads } = countingApprovals(fake);
    const { api, calls } = watched(createMockApi({ delayMs: 0 }));
    const user = userEvent.setup();
    render(<App api={api} auth={auth} v1={v1} v1Screens={ALL} mock />);

    await user.click(await screen.findByRole('button', { name: /Continue with Demo wallet/ }));
    await screen.findByRole('heading', { level: 1, name: 'Overview' });
    await waitFor(() => {
      expect(approvalsLink().textContent).toBe('Approvals1 waiting');
    }, LONG);

    // The count is the number the approvals screen shows, from one read.
    await user.click(approvalsLink());
    await screen.findByRole('heading', { level: 1, name: 'Approvals' });
    expect(await screen.findByText('1 payout', { exact: true })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Approvals queue' })).toBeTruthy();
    expect(reads()).toBe(1);

    const mandates = await fake.mandates();
    await visitEveryPage(mandates.items[0]?.id ?? 'missing');
    // Only the boot config, which says whether sign in is on, comes from /api.
    expect(calls.filter((c) => c !== 'config')).toEqual([]);
  });

  it('puts every screen on /v1 when a live server turns sign in on', async () => {
    const auth = createFakeAuthApi({ delayMs: 0, seed: [ACME], signedInAs: MOCK_WALLET });
    const v1 = createFakeV1Api(auth, { delayMs: 0 });
    const base = createMockApi({ delayMs: 0 });
    const { api, calls } = watched({
      ...base,
      config: async () => ({ ...(await base.config()), signIn: true }),
    });
    history.replaceState(null, '', '/app/approvals');
    // A build that names no screen still reads /v1 once sign in is on.
    render(<App api={api} auth={auth} v1={v1} mock={false} />);

    await screen.findByRole('heading', { level: 1, name: 'Approvals' });
    expect(await screen.findByRole('region', { name: 'Approvals queue' }, LONG)).toBeTruthy();
    await waitFor(() => {
      expect(approvalsLink().textContent).toBe('Approvals1 waiting');
    }, LONG);

    const mandates = await v1.mandates();
    await visitEveryPage(mandates.items[0]?.id ?? 'missing');
    expect(calls.filter((c) => c !== 'config')).toEqual([]);
  });

  it('keeps the count on the old portfolio while nobody signs in', async () => {
    const { api, calls } = watched(createMockApi({ delayMs: 0 }));
    const user = userEvent.setup();
    render(<App api={api} mock />);
    await user.click(await screen.findByRole('button', { name: /Connect Demo wallet/ }));
    await waitFor(() => {
      expect(calls).toContain('mandates');
    });
    expect(approvalsLink().textContent).toBe('Approvals');
  });
});
