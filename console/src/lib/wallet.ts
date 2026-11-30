// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The two wallets a reviewer can bring: Freighter (browser extension) and
// Albedo (a web signer, nothing to install). Both only ever see transactions
// the server built and the person approves; the console never holds a key.
// Each wallet library is loaded on first use so the first screen stays light.

import { AlbedoWindowError, watchAlbedo, type AlbedoWindowProblem } from './albedoWindow';
import { encodeAddress } from './strkey';

export type WalletKind = 'freighter' | 'albedo' | 'mock';

export interface Wallet {
  readonly kind: WalletKind;
  readonly address: string;
  /**
   * True when every signature opens a new browser window, as Albedo's do. A
   * browser allows that only straight from a click, so `sign` and
   * `signMessage` must then be called inside a click handler, before any await.
   */
  readonly opensWindow: boolean;
  /** Returns the signed envelope; throws WalletError when the person declines. */
  sign: (
    xdr: string,
    options: { networkPassphrase: string; description?: string },
  ) => Promise<string>;
  /**
   * Signs a plain text message, such as the sign in challenge, exactly as
   * given, and returns the SEP-53 signature as the wallet encodes it (base64
   * or hex; the server reads both). Nothing is sent on chain.
   */
  signMessage: (message: string) => Promise<string>;
}

/** Base64 of raw bytes. */
export function bytesToBase64(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

/** Freighter 6 returns base64; an older extension returns the raw bytes. */
export function freighterSignature(signed: unknown): string | null {
  if (typeof signed === 'string') return signed === '' ? null : signed;
  if (signed instanceof Uint8Array) return signed.length === 0 ? null : bytesToBase64(signed);
  return null;
}

/**
 * The SEP-53 signature in an Albedo answer: `signedMessage`, 64 bytes in hex.
 * Albedo's types do not declare it, so it is read with a check. Its
 * `message_signature` is an older scheme the server refuses, so it is never used.
 */
export function albedoSignature(res: unknown): string | null {
  if (typeof res !== 'object' || res === null || !('signedMessage' in res)) return null;
  const signed = res.signedMessage;
  return typeof signed === 'string' && /^[0-9a-fA-F]{128}$/.test(signed) ? signed : null;
}

export class WalletError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WalletError';
  }
}

export const WALLET_NAMES: Record<WalletKind, string> = {
  freighter: 'Freighter',
  albedo: 'Albedo',
  mock: 'Demo wallet',
};

const DECLINED = 'You closed the wallet without signing. Nothing was sent.';

function declined(message: string | undefined): boolean {
  return message !== undefined && /declin|reject|cancel|denied|clos/i.test(message);
}

function freighterMessage(error: unknown): string | undefined {
  if (error === undefined || error === null) return undefined;
  if (typeof error === 'string') return error;
  if (typeof error === 'object' && 'message' in error && typeof error.message === 'string') {
    return error.message;
  }
  return 'Freighter returned an error.';
}

type FreighterApi = typeof import('@stellar/freighter-api');
type AlbedoApi = (typeof import('@albedo-link/intent'))['default'];

function freighterWallet(api: FreighterApi, address: string): Wallet {
  return {
    kind: 'freighter',
    address,
    opensWindow: false,
    async sign(xdr, { networkPassphrase }) {
      const res = await api.signTransaction(xdr, { networkPassphrase, address });
      const message = freighterMessage(res.error);
      if (message !== undefined) throw new WalletError(declined(message) ? DECLINED : message);
      if (res.signedTxXdr === '') throw new WalletError(DECLINED);
      return res.signedTxXdr;
    },
    // No network passphrase: the message names none, and a wallet on another
    // network would otherwise hang on a "not possible" screen.
    async signMessage(message) {
      const res = await api.signMessage(message, { address });
      const error = freighterMessage(res.error);
      if (error !== undefined) throw new WalletError(declined(error) ? DECLINED : error);
      if (res.signerAddress !== address) {
        throw new WalletError('Freighter signed with another account. Switch back and try again.');
      }
      const signature = freighterSignature(res.signedMessage);
      if (signature === null) throw new WalletError(DECLINED);
      return signature;
    },
  };
}

export async function connectFreighter(expectedPassphrase: string): Promise<Wallet> {
  const api = await import('@stellar/freighter-api');
  const connected = await api.isConnected();
  if (!connected.isConnected) {
    throw new WalletError(
      'Freighter is not installed in this browser. Install it from freighter.app, or use Albedo, which needs no install.',
    );
  }
  const access = await api.requestAccess();
  const accessError = freighterMessage(access.error);
  if (accessError !== undefined || access.address === '') {
    throw new WalletError(
      declined(accessError) || accessError === undefined
        ? 'Freighter did not share an address. Open Freighter, unlock it and try again.'
        : accessError,
    );
  }
  const network = await api.getNetworkDetails();
  if (network.networkPassphrase !== expectedPassphrase) {
    throw new WalletError(
      'Freighter is on a different network. Open Freighter, switch the network to Testnet, then connect again.',
    );
  }
  return freighterWallet(api, access.address);
}

/**
 * What to do when Albedo's window was blocked or closed. At sign in the
 * person can still pick Freighter; once signed in, the mandate's own wallet
 * has to sign, so Freighter is not offered there.
 */
export function albedoWindowText(
  problem: AlbedoWindowProblem,
  { site = location.host, freighter = false }: { site?: string; freighter?: boolean } = {},
): string {
  if (problem === 'blocked') {
    return `Your browser blocked the Albedo window. Allow pop-ups for ${site}, then try again${
      freighter ? ', or continue with Freighter' : ''
    }.`;
  }
  return `The Albedo window closed before it finished. ${
    freighter ? 'Try again, or continue with Freighter.' : 'Nothing was sent. Try again.'
  } If it keeps closing, allow pop-ups for ${site}.`;
}

function albedoFailure(error: unknown): Error {
  // Its own words already say what to do; "closed" is not a decline.
  if (error instanceof AlbedoWindowError) return error;
  const message =
    typeof error === 'object' &&
    error !== null &&
    'message' in error &&
    typeof error.message === 'string'
      ? error.message
      : undefined;
  if (message === undefined || declined(message)) return new WalletError(DECLINED);
  return new WalletError(`Albedo: ${message}`);
}

/** Albedo's window, watched, with the words the console shows when it is blocked or closed. */
function inAlbedoWindow<T>(call: () => Promise<T>): Promise<T> {
  return watchAlbedo(call, { words: (problem) => albedoWindowText(problem) });
}

// Every call below reaches Albedo before its first await, so a click handler
// that calls sign or signMessage opens Albedo's window inside that click.
function albedoWallet(albedo: AlbedoApi, address: string): Wallet {
  return {
    kind: 'albedo',
    address,
    opensWindow: true,
    async sign(xdr, { description }) {
      try {
        const res = await inAlbedoWindow(() =>
          albedo.tx({
            xdr,
            pubkey: address,
            network: 'testnet',
            submit: false,
            ...(description === undefined ? {} : { description }),
          }),
        );
        return res.signed_envelope_xdr;
      } catch (error) {
        throw albedoFailure(error);
      }
    },
    async signMessage(message) {
      let res: Awaited<ReturnType<AlbedoApi['signMessage']>>;
      try {
        res = await inAlbedoWindow(() => albedo.signMessage({ message, pubkey: address }));
      } catch (error) {
        throw albedoFailure(error);
      }
      if (res.pubkey !== address) {
        throw new WalletError(
          'Albedo signed with another account. Pick the same one and try again.',
        );
      }
      const signature = albedoSignature(res);
      if (signature === null) {
        throw new WalletError('Albedo did not return a signature we can use. Try Freighter.');
      }
      return signature;
    },
  };
}

let albedoLoaded: AlbedoApi | null = null;

async function loadAlbedo(): Promise<AlbedoApi> {
  if (albedoLoaded === null) albedoLoaded = (await import('@albedo-link/intent')).default;
  return albedoLoaded;
}

/**
 * Asks Albedo which account to use. Once its library has loaded, the window
 * opens before anything is awaited, so a second try from a click is never
 * blocked even when the first one was.
 */
export async function connectAlbedo(): Promise<Wallet> {
  const albedo = albedoLoaded ?? (await loadAlbedo());
  let pubkey: string;
  try {
    pubkey = (await inAlbedoWindow(() => albedo.publicKey({}))).pubkey;
  } catch (error) {
    throw albedoFailure(error);
  }
  return albedoWallet(albedo, pubkey);
}

/** The demo wallet's address in mock mode, fixed so it stays the same across reloads. */
export const MOCK_WALLET = encodeAddress('account', new Uint8Array(32).fill(7));

/** True when the page was opened with ?mock=1 or built with VITE_MOCK=1. */
export function mockRequested(search: string = location.search): boolean {
  return new URLSearchParams(search).get('mock') === '1' || import.meta.env.VITE_MOCK === '1';
}

/** For the mock mode only: signs nothing and hands the envelope straight back. */
export function mockWallet(address: string): Wallet {
  return {
    kind: 'mock',
    address,
    opensWindow: false,
    sign: (xdr) => Promise.resolve(xdr),
    // Not a real signature: the fake sign in API only checks one is there.
    signMessage: (message) =>
      Promise.resolve(bytesToBase64(new TextEncoder().encode(`mock:${message.length}`))),
  };
}

const STORE_KEY = 'ujira.console.wallet';

export interface RememberedWallet {
  readonly kind: WalletKind;
  readonly address: string;
}

export function rememberWallet(w: RememberedWallet | null): void {
  try {
    if (w === null) localStorage.removeItem(STORE_KEY);
    else localStorage.setItem(STORE_KEY, JSON.stringify({ kind: w.kind, address: w.address }));
  } catch {
    // Storage can be off in private windows; the person simply connects again.
  }
}

export function rememberedWallet(): RememberedWallet | null {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw === null) return null;
    const value: unknown = JSON.parse(raw);
    if (
      typeof value === 'object' &&
      value !== null &&
      'kind' in value &&
      'address' in value &&
      (value.kind === 'freighter' || value.kind === 'albedo' || value.kind === 'mock') &&
      typeof value.address === 'string'
    ) {
      return { kind: value.kind, address: value.address };
    }
  } catch {
    // A damaged entry is the same as none.
  }
  return null;
}

/**
 * A wallet restored from a previous visit. Freighter reconnects silently when
 * the site is still allowed; Albedo needs no session, it asks on each signature.
 */
export async function restoreWallet(
  saved: RememberedWallet,
  expectedPassphrase: string,
): Promise<Wallet | null> {
  if (saved.kind === 'mock') return mockWallet(saved.address);
  if (saved.kind === 'albedo') return albedoWallet(await loadAlbedo(), saved.address);
  const api = await import('@stellar/freighter-api');
  const allowed = await api.isAllowed();
  if (!allowed.isAllowed) return null;
  const current = await api.getAddress();
  if (current.address !== saved.address) return null;
  const network = await api.getNetworkDetails();
  if (network.networkPassphrase !== expectedPassphrase) return null;
  return freighterWallet(api, saved.address);
}

/** Connects the wallet a person picked. */
export async function connectWallet(kind: WalletKind, expectedPassphrase: string): Promise<Wallet> {
  if (kind === 'mock') return mockWallet(MOCK_WALLET);
  if (kind === 'freighter') return connectFreighter(expectedPassphrase);
  return connectAlbedo();
}
