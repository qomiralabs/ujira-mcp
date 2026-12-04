// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// A wallet that has never been used on Stellar has no account yet, and
// cannot sign a mandate into being. UJIRA opens it, pays the XLM reserve the
// network locks for it and its USDC trustline, and is never a signer on it,
// so a new owner never has to buy XLM first. The owner signs once; the
// screen moves on only when the server shows the account.

import { useEffect, useRef, useState } from 'react';

import { errorMessage, errorRequestId } from '../lib/api';
import { formatToken } from '../lib/money';
import type { V1Api } from '../lib/v1';
import type { AccountSponsorshipView } from '../lib/v1Schemas';
import { SignPanel, readUntil, useV1Signing } from './V1Sign';
import { ErrorNotice, Icon, Notice, Spinner } from './ui';

type Check =
  | { readonly kind: 'checking' }
  | { readonly kind: 'needed'; readonly view: AccountSponsorshipView }
  | { readonly kind: 'error'; readonly error: string; readonly requestId: string | null };

function reserveWords(view: AccountSponsorshipView): string {
  return formatToken({
    amount: BigInt(view.reserveStroops),
    asset: 'XLM',
    network: 'stellar',
    scale: 7,
  });
}

/** Opens the signed in wallet's account when it has none, then calls `onReady`. */
export function OpenAccount({ v1, onReady }: { v1: V1Api; onReady: () => void }) {
  const signing = useV1Signing(v1);
  const [check, setCheck] = useState<Check>({ kind: 'checking' });
  const [attempt, setAttempt] = useState(0);
  // The latest callback, so the check runs once per attempt and not per render.
  const ready = useRef(onReady);
  useEffect(() => {
    ready.current = onReady;
  }, [onReady]);

  useEffect(() => {
    let live = true;
    v1.accountSponsorship().then(
      (view) => {
        if (!live) return;
        if (view.exists) ready.current();
        else setCheck({ kind: 'needed', view });
      },
      (e: unknown) => {
        if (live) setCheck({ kind: 'error', error: errorMessage(e), requestId: errorRequestId(e) });
      },
    );
    return () => {
      live = false;
    };
  }, [v1, attempt]);

  if (check.kind === 'checking') {
    return (
      <section className="card">
        <p className="muted small" role="status">
          <Spinner /> Checking your wallet on Stellar
        </p>
      </section>
    );
  }
  if (check.kind === 'error') {
    return (
      <section className="card">
        <ErrorNotice
          error={check.error}
          requestId={check.requestId}
          onRetry={() => {
            setCheck({ kind: 'checking' });
            setAttempt((n) => n + 1);
          }}
        />
      </section>
    );
  }
  const { view } = check;
  const reserve = reserveWords(view);
  const start = () => {
    signing.start({
      prepare: () => v1.prepareAccountOpening(),
      submit: (id, xdr) => v1.submitAccountOpening(id, xdr),
      confirm: () =>
        readUntil(
          () => v1.accountSponsorship(),
          (s) => s.exists,
        ),
      onDone: () => {
        ready.current();
      },
    });
  };
  return (
    <section className="card signing" aria-labelledby="open-account-title">
      <h2 id="open-account-title" className="card-title">
        Open your Stellar account
      </h2>
      <p>
        Your wallet is new to Stellar. UJIRA opens its account with a USDC line and pays the{' '}
        {reserve} reserve, so you never need XLM.
      </p>
      <p className="assure">
        <Icon name="lock" size={16} />
        You own the account. UJIRA never holds a key to it, and nothing leaves your wallet.
      </p>
      {view.sponsorAvailable ? (
        signing.phase.kind === 'idle' ? (
          <div className="actions">
            <button type="button" className="btn btn-primary" onClick={start}>
              Open my account
            </button>
          </div>
        ) : (
          <SignPanel signing={signing} done="Your account is open." />
        )
      ) : (
        <Notice tone="blocked" title="UJIRA cannot open accounts here">
          <p>Add a little XLM to your wallet to open its account, then try again.</p>
        </Notice>
      )}
    </section>
  );
}
