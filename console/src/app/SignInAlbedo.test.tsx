// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Sign in with Albedo. Albedo signs in its own window on albedo.link, and a
// browser opens a window only straight from a click. So once the message is
// ready the screen asks for one more click, and the signature starts inside
// it. A window that is blocked or closed ends in plain words and a way on,
// never a spinner that runs forever.

import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFakeAuthApi } from '../lib/fakeAuth';
import { createMockApi } from '../lib/mock';
import { encodeAddress } from '../lib/strkey';
import { albedoWindowText } from '../lib/wallet';
import { App } from './App';

const ALBEDO_WALLET = encodeAddress('account', new Uint8Array(32).fill(6));
const SIGNATURE = 'ab'.repeat(64);

const albedo = vi.hoisted(() => ({
  publicKey: vi.fn(),
  signMessage: vi.fn(),
  tx: vi.fn(),
}));
vi.mock('@albedo-link/intent', () => ({ default: albedo }));

/** True only while a click is being handled, from the window's first to last listener. */
let clicking = false;
const startClick = () => {
  clicking = true;
};
const endClick = () => {
  clicking = false;
};

/** What window.open hands back for each Albedo window, in order. */
let windows: (Window | null)[] = [];
/** For each signMessage call, whether it ran inside a click. */
let insideClick: boolean[] = [];

function popup(): Window & { closed: boolean } {
  return { closed: false } as unknown as Window & { closed: boolean };
}

beforeEach(() => {
  history.replaceState(null, '', '/app?mock=1');
  window.addEventListener('click', startClick, true);
  window.addEventListener('click', endClick);
  windows = [];
  insideClick = [];
  vi.spyOn(window, 'open').mockImplementation(() => {
    const next = windows.shift();
    return next === undefined ? popup() : next;
  });
  albedo.publicKey.mockImplementation(() => {
    window.open('https://albedo.link/confirm', 'auth.albedo.link');
    return Promise.resolve({ pubkey: ALBEDO_WALLET });
  });
});

afterEach(() => {
  window.removeEventListener('click', startClick, true);
  window.removeEventListener('click', endClick);
  vi.restoreAllMocks();
  albedo.publicKey.mockReset();
  albedo.signMessage.mockReset();
});

/** Albedo's message signature: opens its window at once, answers as told. */
function signsWith(answer: () => Promise<unknown>) {
  albedo.signMessage.mockImplementation(() => {
    insideClick.push(clicking);
    window.open('https://albedo.link/confirm', 'auth.albedo.link');
    return answer();
  });
}

const signs = () => Promise.resolve({ pubkey: ALBEDO_WALLET, signedMessage: SIGNATURE });
const never = () => new Promise<never>(() => undefined);

function setup() {
  const auth = createFakeAuthApi({
    delayMs: 0,
    seed: [{ address: ALBEDO_WALLET, principals: [{ name: 'Acme Ltd', projects: ['Payouts'] }] }],
  });
  const user = userEvent.setup();
  render(<App api={createMockApi({ delayMs: 0 })} auth={auth} mock />);
  return { auth, user };
}

async function continueWithAlbedo(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: /Continue with Albedo/ }));
  return screen.findByRole('button', { name: 'Sign with Albedo' });
}

describe('sign in with Albedo', () => {
  it('waits for a click before it opens the signature window, then signs inside that click', async () => {
    signsWith(signs);
    const { user } = setup();
    const sign = await continueWithAlbedo(user);

    // The message is ready, and nothing has asked Albedo to sign it yet.
    expect(albedo.signMessage).not.toHaveBeenCalled();
    expect(
      screen.getByText('Albedo opens in a new window. Check the message there and sign it.'),
    ).toBeTruthy();
    const steps = within(screen.getByRole('list', { name: 'Sign in steps' }));
    expect(steps.getByText('Sign the message')).toBeTruthy();
    expect(steps.getByText(/\(your turn\)/)).toBeTruthy();
    // The button that was pressed is gone from reach, so focus moves to the next one.
    expect(document.activeElement).toBe(sign);

    await user.click(sign);
    expect(albedo.signMessage).toHaveBeenCalledTimes(1);
    expect(insideClick).toEqual([true]);
    expect(await screen.findByRole('heading', { level: 1, name: 'Overview' })).toBeTruthy();
  });

  it('says the window was blocked, in plain words, and Try again opens it from that click', async () => {
    signsWith(never);
    const { user } = setup();
    const sign = await continueWithAlbedo(user);
    windows = [null];
    await user.click(sign);

    expect(
      await screen.findByText(
        albedoWindowText('blocked', { site: location.host, freighter: true }),
      ),
    ).toBeTruthy();
    const steps = within(screen.getByRole('list', { name: 'Sign in steps' }));
    expect(steps.getByText(/\(stopped\)/)).toBeTruthy();
    expect(screen.queryByText(/Signing in with Albedo/)).toBeNull();
    // Freighter is right there as the other way in.
    expect(screen.getByRole('button', { name: /Continue with Freighter/ })).toHaveProperty(
      'disabled',
      false,
    );

    signsWith(signs);
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(insideClick).toEqual([true, true]);
    // The same address and message: Albedo was not asked to connect again.
    expect(albedo.publicKey).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole('heading', { level: 1, name: 'Overview' })).toBeTruthy();
  });

  it('says the window closed, within a few seconds, when it closes without an answer', async () => {
    signsWith(never);
    const { user } = setup();
    const sign = await continueWithAlbedo(user);
    const albedoWindow = popup();
    windows = [albedoWindow];
    await user.click(sign);
    expect(await screen.findByText('Sign in Albedo')).toBeTruthy();

    albedoWindow.closed = true;
    expect(
      await screen.findByText(
        albedoWindowText('closed', { site: location.host, freighter: true }),
        {},
        { timeout: 4000 },
      ),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(screen.queryByText('Sign in Albedo')).toBeNull();
  });

  it('says the connect window was blocked when the first window never opens', async () => {
    windows = [null];
    albedo.publicKey.mockImplementation(() => {
      window.open('https://albedo.link/confirm', 'auth.albedo.link');
      return never();
    });
    const { user } = setup();
    await user.click(await screen.findByRole('button', { name: /Continue with Albedo/ }));
    expect(
      await screen.findByText(
        albedoWindowText('blocked', { site: location.host, freighter: true }),
      ),
    ).toBeTruthy();
  });

  it('lets the person pick Freighter instead while the Albedo signature waits', async () => {
    signsWith(signs);
    const { user } = setup();
    await continueWithAlbedo(user);
    const freighter = screen.getByRole('button', { name: /Continue with Freighter/ });
    expect(freighter).toHaveProperty('disabled', false);
    // One saffron action at a time: the Albedo signature is it.
    expect(freighter.className).not.toContain('wallet-option-primary');
  });

  it('starts over with a fresh message when the one on screen has run out', async () => {
    signsWith(signs);
    const { user } = setup();
    const sign = await continueWithAlbedo(user);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60_000);
    await user.click(sign);
    expect(albedo.signMessage).not.toHaveBeenCalled();
    vi.mocked(Date.now).mockRestore();
    const again = await screen.findByRole('button', { name: 'Sign with Albedo' });
    await user.click(again);
    await waitFor(() => {
      expect(albedo.signMessage).toHaveBeenCalledTimes(1);
    });
    expect(await screen.findByRole('heading', { level: 1, name: 'Overview' })).toBeTruthy();
  });
});
