// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Every /v1 signature (create, allow, fund, take back, approve, revoke) goes
// through this one hook. A wallet that signs in its own browser window, as
// Albedo does, must be asked inside the click on the sign button, never after
// an await, or the browser blocks the window. And a blocked window ends in
// words and Try again, never in a spinner.

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppContext, type AppState } from '../app/context';
import { AlbedoWindowError } from '../lib/albedoWindow';
import { createMockApi } from '../lib/mock';
import type { Config } from '../lib/schemas';
import { encodeAddress } from '../lib/strkey';
import type { V1Api } from '../lib/v1';
import type { SigningRequest } from '../lib/v1Schemas';
import { albedoWindowText, type Wallet } from '../lib/wallet';
import { SignPanel, useV1Signing } from './V1Sign';

const OWNER = encodeAddress('account', new Uint8Array(32).fill(3));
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

function request(): SigningRequest {
  return {
    id: 'sr_1',
    network: 'stellar:testnet',
    xdr: 'unsigned-xdr',
    signer: OWNER,
    action: 'fund',
    summary: 'fund 25.00 USDC',
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  };
}

let clicking = false;
const startClick = () => {
  clicking = true;
};
const endClick = () => {
  clicking = false;
};

beforeEach(() => {
  window.addEventListener('click', startClick, true);
  window.addEventListener('click', endClick);
});

afterEach(() => {
  window.removeEventListener('click', startClick, true);
  window.removeEventListener('click', endClick);
});

function albedoLike(sign: Wallet['sign']): Wallet {
  return {
    kind: 'albedo',
    address: OWNER,
    opensWindow: true,
    sign,
    signMessage: () => Promise.reject(new Error('not used')),
  };
}

function Harness({ v1 }: { v1: V1Api }) {
  const signing = useV1Signing(v1);
  return (
    <>
      <button
        type="button"
        onClick={() => {
          signing.start({
            prepare: () => Promise.resolve(request()),
            confirm: () => Promise.resolve(true),
          });
        }}
      >
        Add funds
      </button>
      <SignPanel signing={signing} done="The funds are in." />
    </>
  );
}

function setup(wallet: Wallet) {
  const v1 = {
    submitSigned: () => Promise.resolve({ txHash: 'ab'.repeat(32) }),
  } as unknown as V1Api;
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
  render(
    <AppContext.Provider value={state}>
      <Harness v1={v1} />
    </AppContext.Provider>,
  );
  return userEvent.setup();
}

describe('a /v1 signature with a wallet that opens a window', () => {
  it('asks the wallet inside the click on the sign button, never before', async () => {
    const inClick: boolean[] = [];
    const sign = vi.fn<Wallet['sign']>((xdr) => {
      inClick.push(clicking);
      return Promise.resolve(`signed:${xdr}`);
    });
    const user = setup(albedoLike(sign));
    await user.click(screen.getByRole('button', { name: 'Add funds' }));
    const button = await screen.findByRole('button', { name: 'Sign in Albedo' });
    expect(sign).not.toHaveBeenCalled();
    await user.click(button);
    expect(inClick).toEqual([true]);
    expect(await screen.findByText(/The funds are in\./)).toBeTruthy();
  });

  it('says the window was blocked and offers Try again, never a spinner', async () => {
    const sign = vi.fn<Wallet['sign']>(() =>
      Promise.reject(new AlbedoWindowError('blocked', albedoWindowText('blocked'))),
    );
    const user = setup(albedoLike(sign));
    await user.click(screen.getByRole('button', { name: 'Add funds' }));
    await user.click(await screen.findByRole('button', { name: 'Sign in Albedo' }));
    expect(await screen.findByText(albedoWindowText('blocked'))).toBeTruthy();
    expect(screen.queryByText('Waiting for Albedo')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    // Try again prepares a fresh request, then waits for a click to sign it.
    expect(await screen.findByRole('button', { name: 'Sign in Albedo' })).toBeTruthy();
    expect(sign).toHaveBeenCalledTimes(1);
  });
});
