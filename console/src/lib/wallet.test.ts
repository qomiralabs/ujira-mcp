// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import { afterEach, describe, expect, it, vi } from 'vitest';

import { AlbedoWindowError } from './albedoWindow';
import { encodeAddress } from './strkey';
import {
  MOCK_WALLET,
  albedoSignature,
  albedoWindowText,
  bytesToBase64,
  connectAlbedo,
  freighterSignature,
  mockWallet,
} from './wallet';

const HEX = 'ab'.repeat(64);
const ALBEDO_WALLET = encodeAddress('account', new Uint8Array(32).fill(5));

// Albedo's library as it behaves in a browser: each call opens albedo.link
// in a new window at once, then answers once the person has acted there.
const albedo = vi.hoisted(() => ({
  publicKey: vi.fn(),
  signMessage: vi.fn(),
  tx: vi.fn(),
}));
vi.mock('@albedo-link/intent', () => ({ default: albedo }));

function opensThenAnswers(answer: () => Promise<unknown>) {
  return () => {
    window.open('https://albedo.link/confirm', 'auth.albedo.link');
    return answer();
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  albedo.publicKey.mockReset();
  albedo.signMessage.mockReset();
  albedo.tx.mockReset();
});

describe('message signatures', () => {
  it('turns bytes into base64', () => {
    expect(bytesToBase64(new Uint8Array([0, 1, 2, 253, 254, 255]))).toBe('AAEC/f7/');
  });

  it('reads both Freighter answer shapes and treats an empty one as declined', () => {
    expect(freighterSignature('c2ln')).toBe('c2ln');
    expect(freighterSignature(new Uint8Array([1, 2, 3]))).toBe('AQID');
    expect(freighterSignature('')).toBeNull();
    expect(freighterSignature(null)).toBeNull();
    expect(freighterSignature(new Uint8Array())).toBeNull();
  });

  it('takes the SEP-53 signedMessage from Albedo, as hex, and never message_signature', () => {
    expect(albedoSignature({ signedMessage: HEX, message_signature: 'cd'.repeat(64) })).toBe(HEX);
    expect(albedoSignature({ message_signature: 'cd'.repeat(64) })).toBeNull();
    expect(albedoSignature({ signedMessage: 'ab' })).toBeNull();
    expect(albedoSignature({ signedMessage: 'zz'.repeat(64) })).toBeNull();
    expect(albedoSignature(null)).toBeNull();
  });

  it('gives the demo wallet a signature, never the message itself', async () => {
    const sig = await mockWallet(MOCK_WALLET).signMessage('secret words');
    expect(sig).not.toBe('');
    expect(atob(sig)).not.toContain('secret');
  });
});

describe('Albedo', () => {
  const popup = { closed: false } as unknown as Window;

  async function connected() {
    vi.spyOn(window, 'open').mockReturnValue(popup);
    albedo.publicKey.mockImplementation(
      opensThenAnswers(() => Promise.resolve({ pubkey: ALBEDO_WALLET })),
    );
    return connectAlbedo();
  }

  it('says it opens a window for each signature, and the demo wallet does not', async () => {
    const wallet = await connected();
    expect(wallet.address).toBe(ALBEDO_WALLET);
    expect(wallet.opensWindow).toBe(true);
    expect(mockWallet(MOCK_WALLET).opensWindow).toBe(false);
  });

  it('opens the message window at once, inside the call, and reads signedMessage', async () => {
    const wallet = await connected();
    albedo.signMessage.mockImplementation(
      opensThenAnswers(() => Promise.resolve({ pubkey: ALBEDO_WALLET, signedMessage: HEX })),
    );
    const signing = wallet.signMessage('UJIRA sign in');
    // Called before the first await: a click that calls signMessage still counts.
    expect(albedo.signMessage).toHaveBeenCalledWith({
      message: 'UJIRA sign in',
      pubkey: ALBEDO_WALLET,
    });
    await expect(signing).resolves.toBe(HEX);
  });

  it('opens the transaction window at once, inside the call', async () => {
    const wallet = await connected();
    albedo.tx.mockImplementation(
      opensThenAnswers(() => Promise.resolve({ signed_envelope_xdr: 'signed-xdr' })),
    );
    const signing = wallet.sign('unsigned-xdr', {
      networkPassphrase: 'Test SDF Network ; September 2015',
      description: 'fund',
    });
    expect(albedo.tx).toHaveBeenCalledWith({
      xdr: 'unsigned-xdr',
      pubkey: ALBEDO_WALLET,
      network: 'testnet',
      submit: false,
      description: 'fund',
    });
    await expect(signing).resolves.toBe('signed-xdr');
  });

  it('says the window was blocked, in words, when the browser refuses it', async () => {
    const wallet = await connected();
    vi.spyOn(window, 'open').mockReturnValue(null);
    albedo.signMessage.mockImplementation(opensThenAnswers(() => new Promise(() => undefined)));
    const error = await wallet.signMessage('UJIRA sign in').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AlbedoWindowError);
    expect(error).toMatchObject({
      problem: 'blocked',
      message: albedoWindowText('blocked'),
    });
  });

  it('says so when the transaction window is blocked too', async () => {
    const wallet = await connected();
    vi.spyOn(window, 'open').mockReturnValue(null);
    albedo.tx.mockImplementation(opensThenAnswers(() => new Promise(() => undefined)));
    await expect(
      wallet.sign('unsigned-xdr', { networkPassphrase: 'Test SDF Network ; September 2015' }),
    ).rejects.toMatchObject({ problem: 'blocked' });
  });

  it('says the connect window was blocked when the first window never opens', async () => {
    vi.spyOn(window, 'open').mockReturnValue(null);
    albedo.publicKey.mockImplementation(opensThenAnswers(() => new Promise(() => undefined)));
    await expect(connectAlbedo()).rejects.toMatchObject({ problem: 'blocked' });
  });

  it('still reads a refusal inside the window as declined', async () => {
    const wallet = await connected();
    albedo.signMessage.mockImplementation(
      opensThenAnswers(() =>
        Promise.reject(
          Object.assign(new Error('Action request was rejected by the user.'), { code: -4 }),
        ),
      ),
    );
    await expect(wallet.signMessage('UJIRA sign in')).rejects.toThrow(
      'You closed the wallet without signing. Nothing was sent.',
    );
  });
});

describe('the words for a blocked or closed Albedo window', () => {
  it('names the site, says try again, and offers Freighter only at sign in', () => {
    expect(albedoWindowText('blocked', { site: 'ujira.co' })).toBe(
      'Your browser blocked the Albedo window. Allow pop-ups for ujira.co, then try again.',
    );
    expect(albedoWindowText('blocked', { site: 'ujira.co', freighter: true })).toBe(
      'Your browser blocked the Albedo window. Allow pop-ups for ujira.co, then try again, or continue with Freighter.',
    );
    expect(albedoWindowText('closed', { site: 'ujira.co' })).toBe(
      'The Albedo window closed before it finished. Nothing was sent. Try again. If it keeps closing, allow pop-ups for ujira.co.',
    );
    expect(albedoWindowText('closed', { site: 'ujira.co', freighter: true })).toBe(
      'The Albedo window closed before it finished. Try again, or continue with Freighter. If it keeps closing, allow pop-ups for ujira.co.',
    );
  });

  it('names the site the page is on when none is given', () => {
    expect(albedoWindowText('blocked')).toContain(`Allow pop-ups for ${location.host},`);
  });
});
