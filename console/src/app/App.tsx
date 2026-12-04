// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';

import { Shell } from '../components/Shell';
import { ErrorNotice, Skeleton } from '../components/ui';
import type { ConsoleApi } from '../lib/api';
import type { AuthApi } from '../lib/auth';
import type { TeamApi } from '../lib/team';
import type { V1Api } from '../lib/v1';
import { rememberWallet, rememberedWallet, restoreWallet, type Wallet } from '../lib/wallet';
import { ActivityPage, LocalCurrencyPage, NotFoundPage } from '../screens/Coming';
import { CreateMandate } from '../screens/CreateMandate';
import { DevelopersPage } from '../screens/Developers';
import { MandatePage } from '../screens/MandatePage';
import { Overview } from '../screens/Overview';
import { ApprovalsPage, MandatesPage, PayoutsPage, ReceiptsPage } from '../screens/Pages';
import { RecipientsPage } from '../screens/Recipients';
import { TeamScreen } from '../screens/TeamV1';
import { ApprovalsQueueContext, useApprovalsQueue } from './approvalsQueue';
import { AppContext, useApp, type AppState } from './context';
import { useResource, useRoute } from './hooks';
import { PORTFOLIO_POLL_MS, PortfolioContext, loadPortfolio } from './portfolio';
import type { Route } from './routes';
import { SessionGate, useSession } from './session';
import { screensWithSignIn, useAnyScreenOnApi, useV1, type V1Screen } from './switch';

const NO_SCREENS: ReadonlySet<V1Screen> = new Set();

const TITLES: Record<Exclude<Route['name'], 'mandate'>, string> = {
  overview: 'Overview',
  mandates: 'Mandates',
  new: 'Create a mandate',
  approvals: 'Approvals',
  payouts: 'Payouts',
  receipts: 'Receipts',
  recipients: 'Recipients',
  developers: 'Developers',
  'local-currency': 'Local currency',
  team: 'Team and keys',
  activity: 'Wallet activity',
  'not-found': 'Page not found',
};

function titleOf(route: Route): string {
  // The mandate page shows its full ID, with a copy button, under the title.
  return route.name === 'mandate' ? 'Mandate' : TITLES[route.name];
}

function Page({ route }: { route: Route }) {
  switch (route.name) {
    case 'overview':
      return <Overview />;
    case 'mandates':
      return <MandatesPage />;
    case 'new':
      return <CreateMandate />;
    case 'mandate':
      return <MandatePage key={route.id} id={route.id} />;
    case 'approvals':
      return <ApprovalsPage />;
    case 'payouts':
      return <PayoutsPage />;
    case 'receipts':
      return <ReceiptsPage />;
    case 'recipients':
      return <RecipientsPage />;
    case 'developers':
      return <DevelopersPage />;
    case 'local-currency':
      return <LocalCurrencyPage />;
    case 'team':
      return <TeamScreen />;
    case 'activity':
      return <ActivityPage />;
    case 'not-found':
      return <NotFoundPage />;
  }
}

/**
 * What every page shares, loaded once. The wallet's /api portfolio loads only
 * while some screen still reads /api; signed in with every screen on /v1,
 * nothing here touches /api. The approvals queue is the /v1 one once the
 * approvals screen has moved, so the sidebar counts what that screen lists.
 */
function DashboardData({ api, children }: { api: ConsoleApi; children: ReactNode }) {
  const { wallet } = useApp();
  const session = useSession();
  const onApi = useAnyScreenOnApi();
  const approvalsV1 = useV1('approvals');
  const address = onApi ? (wallet?.address ?? null) : null;
  const portfolio = useResource(
    address === null ? null : `portfolio:${address}`,
    () => loadPortfolio(api, address ?? ''),
    PORTFOLIO_POLL_MS,
  );
  const queue = useApprovalsQueue(approvalsV1, session?.project.id ?? null);
  return (
    <PortfolioContext.Provider value={address === null ? null : portfolio}>
      <ApprovalsQueueContext.Provider value={approvalsV1 === null ? null : queue}>
        {children}
      </ApprovalsQueueContext.Provider>
    </PortfolioContext.Provider>
  );
}

function Toast({ message }: { message: string | null }) {
  return (
    <div className={`toast${message === null ? '' : ' toast-on'}`} role="status" aria-live="polite">
      {message}
    </div>
  );
}

/**
 * The console. With `auth`, every page sits behind wallet sign in: always in
 * mock mode, and on a live server once its config says sign in is on.
 */
export function App({
  api,
  auth,
  v1 = null,
  v1Screens = NO_SCREENS,
  team = null,
  mock,
}: {
  api: ConsoleApi;
  auth?: AuthApi;
  /** The /v1 client the screens named in `v1Screens` use once signed in; every screen on a live server with sign in on. */
  v1?: V1Api | null;
  v1Screens?: ReadonlySet<V1Screen>;
  /** People, invitations and wallet confirmation on /v1; null shows the team plan instead. */
  team?: TeamApi | null;
  mock: boolean;
}) {
  const config = useResource('config', () => api.config());
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [toast, setToast] = useState<{ message: string; n: number } | null>(null);
  const route = useRoute();
  const passphrase = config.data?.networkPassphrase;
  const signIn = config.data?.signIn === true;
  const screens = useMemo(
    () => screensWithSignIn(v1Screens, mock, signIn),
    [v1Screens, mock, signIn],
  );

  useEffect(() => {
    if (passphrase === undefined) return;
    const saved = rememberedWallet();
    if (saved === null) return;
    if (saved.kind === 'mock' && !mock) return;
    let live = true;
    restoreWallet(saved, passphrase).then(
      (w) => {
        if (!live) return;
        if (w === null) rememberWallet(null);
        else setWallet((current) => current ?? w);
      },
      () => {
        if (live) rememberWallet(null);
      },
    );
    return () => {
      live = false;
    };
  }, [passphrase, mock]);

  const notify = useCallback((message: string) => {
    setToast((t) => ({ message, n: (t?.n ?? 0) + 1 }));
  }, []);

  useEffect(() => {
    if (toast === null) return;
    const id = setTimeout(() => {
      setToast(null);
    }, 4500);
    return () => {
      clearTimeout(id);
    };
  }, [toast]);

  const state = useMemo<AppState | null>(
    () =>
      config.data === undefined
        ? null
        : {
            api,
            v1,
            v1Screens: screens,
            team,
            config: config.data,
            mock,
            wallet,
            setWallet,
            notify,
          },
    [api, v1, screens, team, config.data, mock, wallet, notify],
  );

  if (state === null) {
    return (
      <main className="main boot">
        {config.error === null ? (
          <Skeleton lines={4} label="Loading the UJIRA dashboard" />
        ) : (
          <ErrorNotice
            error={config.error}
            onRetry={config.reload}
            requestId={config.errorRequestId}
          />
        )}
      </main>
    );
  }

  // Shared by every page, so moving between them shows data at once.
  const dashboard = (
    <DashboardData api={api}>
      <Shell page={route.name} title={titleOf(route)}>
        <Page route={route} />
      </Shell>
    </DashboardData>
  );
  const gated = auth !== undefined && (mock || state.config.signIn === true);

  return (
    <AppContext.Provider value={state}>
      {gated ? (
        <SessionGate auth={auth} {...(team === null ? {} : { team })}>
          {dashboard}
        </SessionGate>
      ) : (
        dashboard
      )}
      <Toast message={toast?.message ?? null} />
    </AppContext.Provider>
  );
}
