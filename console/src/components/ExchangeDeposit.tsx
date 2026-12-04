// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Deposits from an exchange. An exchange cannot pay a contract, so the
// project gets one plain Stellar address to withdraw USDC to. Only the
// mandate owner's wallet can sign for it, and each deposit moves into the
// mandate when the owner signs that move; UJIRA pays the network fee. The
// address shows only once the server has checked the account on chain, and
// a deposit shows as moved only once the server says so.

import { useState } from 'react';

import { useApp } from '../app/context';
import { useAction, useResource } from '../app/hooks';
import { formatToken } from '../lib/money';
import { shortAddress } from '../lib/strkey';
import type { V1Api } from '../lib/v1';
import type { ForwardingAccount, ForwardingDeposit, V1Mandate } from '../lib/v1Schemas';
import type { Tone } from '../lib/words';
import { QrCode } from './QrCode';
import { SignPanel, useV1Signing } from './V1Sign';
import { Amount, CopyButton, ErrorNotice, Notice, Skeleton, StatusPill, TxLink } from './ui';

/** While an address is being opened, how often the panel looks again. */
const OPENING_POLL_MS = 15_000;

const DEPOSIT_WORDS: Readonly<Record<string, readonly [string, Tone]>> = {
  ready: ['Ready to move', 'waiting'],
  submitted: ['Moving', 'waiting'],
  forwarded: ['In the mandate', 'paid'],
  failed: ['Not moved', 'blocked'],
  held: ['Held', 'neutral'],
};

const HOLD_WORDS: Readonly<Record<string, string>> = {
  wrong_asset: 'Not USDC. It stays at the address, which only your wallet controls.',
  below_minimum: 'Below the smallest amount moved. It stays at the address for you.',
};

function DepositRow({
  d,
  canMove,
  busy,
  onMove,
}: {
  d: ForwardingDeposit;
  canMove: boolean;
  busy: boolean;
  onMove: (d: ForwardingDeposit) => void;
}) {
  const [word, tone] = DEPOSIT_WORDS[d.status] ?? [d.status, 'neutral'];
  return (
    <li className="deposit-row">
      <div className="deposit-row-main">
        <Amount token={d.amount} />
        <StatusPill tone={tone}>{word}</StatusPill>
      </div>
      <p className="muted small">
        From <span className="mono">{d.from}</span>
        {d.memo === null ? null : (
          <>
            , memo <span className="mono">{d.memo.value}</span>
          </>
        )}
      </p>
      {d.holdReason === null ? null : (
        <p className="small">{HOLD_WORDS[d.holdReason] ?? 'Held at the address.'}</p>
      )}
      {d.forwardTxHash === null ? null : (
        <p className="small">
          <TxLink hash={d.forwardTxHash} label="Moved on Stellar" />
        </p>
      )}
      {d.status === 'ready' && canMove ? (
        <button
          type="button"
          className="btn btn-small"
          disabled={busy}
          onClick={() => {
            onMove(d);
          }}
        >
          Move into mandate
        </button>
      ) : null}
    </li>
  );
}

function Address({ account }: { account: ForwardingAccount }) {
  const address = account.address;
  if (account.status === 'failed') {
    return (
      <Notice tone="blocked" title="This address could not be set up">
        <p className="small">Nothing was sent to it. Contact support to set up a new one.</p>
      </Notice>
    );
  }
  if (address === null) {
    return (
      <p className="muted small" role="status">
        Setting up your address on Stellar. This takes about a minute.
      </p>
    );
  }
  return (
    <div className="deposit">
      <QrCode value={address} label="QR code of the exchange deposit address" />
      <div className="deposit-main">
        <p className="deposit-address mono">{address}</p>
        <div className="actions">
          <CopyButton text={address} label="Copy address" />
        </div>
        <Notice tone="info" title="Only USDC on Stellar">
          <p className="small">
            No memo needed. From {formatToken(account.minimum)} each deposit can move into the
            mandate. Only the wallet {shortAddress(account.owner)} can sign for this address.
          </p>
        </Notice>
      </div>
    </div>
  );
}

export function ExchangeDeposit({
  m,
  v1,
  onChanged,
}: {
  m: V1Mandate;
  v1: V1Api;
  onChanged: () => void;
}) {
  const { wallet, notify } = useApp();
  const signing = useV1Signing(v1);
  const [moving, setMoving] = useState<string | null>(null);
  // Polled only while the address is being opened, so a quiet page stays quiet.
  const [opening, setOpening] = useState(false);
  const account = useResource(
    `forwarding:${m.id}`,
    () => v1.forwardingAccount(),
    opening ? OPENING_POLL_MS : undefined,
  );
  const nowOpening = account.data?.status === 'opening';
  if (nowOpening !== opening) setOpening(nowOpening);
  const deposits = useResource(account.data?.status === 'active' ? `deposits:${m.id}` : null, () =>
    v1.forwardingDeposits({ limit: 10 }),
  );
  const open = useAction(async () => {
    await v1.openForwarding(m.id);
    account.reload();
  });

  const owner = wallet !== null && wallet.address === m.config.principal;
  const here = account.data;
  const elsewhere = here !== undefined && here !== null && here.mandateId !== m.id;

  const move = (d: ForwardingDeposit) => {
    setMoving(d.id);
    signing.start({
      prepare: () => v1.prepareForward(d.id),
      submit: (request, signed) => v1.submitForward(request.id, signed),
      confirm: () => Promise.resolve(true),
      onDone: () => {
        notify(`Moved ${formatToken(d.amount)} into the mandate.`);
        deposits.reload();
        onChanged();
      },
    });
  };

  return (
    <section className="card funding" aria-labelledby="exchange-title">
      <div className="card-head">
        <h2 id="exchange-title" className="card-title">
          From an exchange
        </h2>
      </div>
      {account.error !== null ? (
        <ErrorNotice
          error={account.error}
          onRetry={account.reload}
          requestId={account.errorRequestId}
        />
      ) : here === undefined ? (
        <Skeleton lines={2} label="Loading the exchange deposit address" />
      ) : here === null ? (
        <div className="fund-way">
          <p className="small">
            Exchanges cannot send to a mandate. Get a Stellar address to withdraw USDC to; each
            deposit then moves into this mandate when you sign.
          </p>
          <button
            type="button"
            className="btn"
            disabled={open.busy}
            onClick={() => {
              void open.run();
            }}
          >
            Get an exchange deposit address
          </button>
          {open.error === null ? null : <ErrorNotice error={open.error} />}
        </div>
      ) : elsewhere ? (
        <p className="muted small">
          This project's exchange deposit address moves deposits into another mandate.
        </p>
      ) : (
        <>
          <Address account={here} />
          {here.status !== 'active' ? null : (
            <div className="fund-way">
              <h3 className="sub-title">Recent deposits</h3>
              {deposits.data === undefined ? (
                <Skeleton lines={2} label="Loading deposits" />
              ) : deposits.data.items.length === 0 ? (
                <p className="muted small">Nothing has arrived yet.</p>
              ) : (
                <ul className="deposit-list">
                  {deposits.data.items.map((d) => (
                    <DepositRow
                      key={d.id}
                      d={d}
                      canMove={owner}
                      busy={signing.busy}
                      onMove={move}
                    />
                  ))}
                </ul>
              )}
              {moving === null ? null : (
                <SignPanel signing={signing} done="Moved into the mandate." />
              )}
              {owner ? null : (
                <p className="muted small">
                  Connect the owner wallet ({shortAddress(m.config.principal)}) to move deposits.
                </p>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
