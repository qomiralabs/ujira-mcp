// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Screens move from /api to /v1 one at a time. The build names the ones that
// have moved in VITE_V1_SCREENS, a comma list such as "payouts,receipts", or
// "all". Every other screen stays on /api, so ujira.co keeps working while
// the server grows its /v1 routes. A moved screen also needs a signed in
// session, because /v1 answers nothing without one. Once a live server turns
// sign in on, every screen reads /v1 whatever the build says: the session
// cookie never goes to /api, so /api answers a signed in browser with nothing.

import type { V1Api } from '../lib/v1';
import { useApp } from './context';
import { useSession } from './session';

export const V1_SCREENS = [
  'overview',
  'mandates',
  'payouts',
  'approvals',
  'receipts',
  'recipients',
  'developers',
] as const;

export type V1Screen = (typeof V1_SCREENS)[number];

function isScreen(name: string): name is V1Screen {
  return (V1_SCREENS as readonly string[]).includes(name);
}

/** The screens a build moves to /v1. Names it does not know are left on /api. */
export function parseV1Screens(raw: string | undefined): ReadonlySet<V1Screen> {
  const names = (raw ?? '')
    .split(',')
    .map((n) => n.trim().toLowerCase())
    .filter((n) => n !== '');
  if (names.includes('all')) return new Set(V1_SCREENS);
  return new Set(names.filter(isScreen));
}

/**
 * The screens for this page load. In mock mode, where every client is a fake,
 * `?v1=mandates` adds screens too, so the browser flows can walk both paths
 * in one build. A live build only ever reads the build flag.
 */
export function v1ScreensFor(
  raw: string | undefined,
  mock: boolean,
  search: string = location.search,
): ReadonlySet<V1Screen> {
  const extra = mock ? (new URLSearchParams(search).get('v1') ?? '') : '';
  return parseV1Screens([raw ?? '', extra].join(','));
}

/** Every screen, as a live server with sign in on reads them. */
export const ALL_V1_SCREENS: ReadonlySet<V1Screen> = new Set(V1_SCREENS);

/** The screens on /v1: every one on a live server with sign in on, else the build's choice. */
export function screensWithSignIn(
  chosen: ReadonlySet<V1Screen>,
  mock: boolean,
  signIn: boolean,
): ReadonlySet<V1Screen> {
  return !mock && signIn ? ALL_V1_SCREENS : chosen;
}

/** The /v1 client when this screen has moved and someone is signed in; null means use /api. */
export function useV1(screen: V1Screen): V1Api | null {
  const { v1, v1Screens } = useApp();
  const session = useSession();
  return v1 !== null && session !== null && v1Screens.has(screen) ? v1 : null;
}

/** True while some screen still reads /api, so the old per-wallet load is still needed. */
export function useAnyScreenOnApi(): boolean {
  const { v1, v1Screens } = useApp();
  const session = useSession();
  return v1 === null || session === null || V1_SCREENS.some((s) => !v1Screens.has(s));
}
