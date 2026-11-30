// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The funding panel on a /v1 mandate: what it holds, two ways to add USDC
// (sign from the owner wallet, or send to the deposit address from anywhere)
// and taking free funds back. Amounts are what the server read from the
// chain; after a signature the panel waits until the server shows the money
// moved before it says so.

import { useState } from 'react';

import { useApp } from '../app/context';
import { amountInput, networkName, showsFunded, showsTakenBack } from '../lib/funding';
import { statusOf } from '../lib/mandateV1';
import { formatToken } from '../lib/money';
import { shortAddress } from '../lib/strkey';
import { isFeeSponsorCap, type MandateActionInput, type V1Api } from '../lib/v1';
import type { V1Mandate } from '../lib/v1Schemas';
import { QrCode } from './QrCode';
import { TopUpPanel } from './TopUp';
import { SignPanel, readUntil, useV1Signing } from './V1Sign';
import { Amount, CopyButton, Field, Icon, Notice, SoonTag } from './ui';

type Moving = 'fund' | 'back';

export function FundingPanel({
  m,
  v1,
  onChanged,
}: {
  m: V1Mandate;
  v1: V1Api;
  onChanged: () => void;
}) {
  const { config, wallet, notify } = useApp();
  const signing = useV1Signing(v1);
  const [moving, setMoving] = useState<Moving | null>(null);
  const [done, setDone] = useState('Done.');
  const [fund, setFund] = useState('');
  const [fundError, setFundError] = useState<string | undefined>(undefined);
  const [back, setBack] = useState('');
  const [backError, setBackError] = useState<string | undefined>(undefined);

  const status = statusOf(m);
  const closed = status === 'revoked' || status === 'expired';
  const owner = wallet !== null && wallet.address === m.config.principal;
  const { balance, committed, free } = m.state;
  const asset = balance.asset;
  const where = networkName(m.network);
  const issuer = config.asset.code === asset ? config.asset.issuer : null;
  const faucet = config.network === 'testnet' && config.faucet !== undefined;
  const busy = signing.busy;

  const run = (
    kind: Moving,
    action: MandateActionInput & { amount: bigint },
    doneText: string,
    shows: (before: V1Mandate, after: V1Mandate, amount: bigint) => boolean,
    after: () => void,
  ) => {
    const before = m;
    setMoving(kind);
    setDone(doneText);
    signing.start({
      prepare: () => v1.mandateAction(m.id, action),
      confirm: () =>
        readUntil(
          () => v1.mandate(m.id),
          (x) => shows(before, x, action.amount),
        ),
      onDone: () => {
        notify(doneText);
        after();
        onChanged();
      },
    });
  };

  const sign = (kind: Moving) =>
    moving === kind ? (
      <>
        <SignPanel signing={signing} done={done} />
        {signing.phase.kind === 'error' &&
        signing.phase.code === 'RATE_LIMITED' &&
        isFeeSponsorCap(signing.phase.reason) ? (
          <p className="small">
            You can still send {asset} to the address below from any wallet, which pays its own
            network fee.
          </p>
        ) : null}
      </>
    ) : null;

  return (
    <section className="card funding" aria-labelledby="funding-title">
      <div className="card-head">
        <h2 id="funding-title" className="card-title">
          Funds
        </h2>
        <span className="assure">
          <Icon name="lock" size={15} />
          Only the owner takes it back
        </span>
      </div>
      <dl className="balance-split">
        <div>
          <dt>Held</dt>
          <dd>
            <Amount token={balance} />
          </dd>
        </div>
        <div>
          <dt>Committed</dt>
          <dd>
            <Amount token={committed} />
          </dd>
        </div>
        <div>
          <dt>Free</dt>
          <dd>
            <Amount token={free} />
          </dd>
        </div>
      </dl>

      {closed ? (
        <p className="small fund-way">This mandate is closed, so it takes no more funds.</p>
      ) : (
        <>
          <div className="fund-way">
            <h3 className="sub-title">From your wallet</h3>
            {owner ? (
              <form
                className="inline-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  const a = amountInput(fund, balance.scale);
                  if ('error' in a) {
                    setFundError(a.error);
                    return;
                  }
                  setFundError(undefined);
                  run(
                    'fund',
                    { kind: 'fund', amount: a.minor },
                    `Added ${formatToken({ ...balance, amount: a.minor })} to the mandate.`,
                    showsFunded,
                    () => {
                      setFund('');
                    },
                  );
                }}
              >
                <Field
                  label="Amount to add"
                  suffix={asset}
                  inputMode="decimal"
                  value={fund}
                  onChange={setFund}
                  error={fundError}
                />
                <button type="submit" className="btn" disabled={busy}>
                  Add funds
                </button>
              </form>
            ) : (
              <p className="muted small">
                {wallet === null
                  ? `Connect the owner wallet (${shortAddress(m.config.principal)}) to add from it.`
                  : `Only the owner wallet (${shortAddress(m.config.principal)}) adds from here.`}
              </p>
            )}
            {sign('fund')}
            {owner && faucet ? <TopUpPanel wallet={wallet} intro="Short of test USDC?" /> : null}
          </div>

          <div className="fund-way">
            <h3 className="sub-title">Or send to the mandate</h3>
            <div className="deposit">
              <QrCode value={m.depositAddress} label="QR code of the deposit address" />
              <div className="deposit-main">
                <p className="deposit-address mono">{m.depositAddress}</p>
                <div className="actions">
                  <CopyButton text={m.depositAddress} label="Copy address" />
                </div>
                <Notice tone="info" title={`Only ${asset} on ${where}`}>
                  <p className="small">
                    Other assets or networks are lost. Send from a wallet that can pay a contract
                    address.
                  </p>
                  {issuer === null ? null : (
                    <p className="notice-ref">
                      Issuer <span className="mono">{shortAddress(issuer, 6)}</span>
                    </p>
                  )}
                </Notice>
                <p className="muted small">It shows in Held once Stellar confirms it.</p>
              </div>
            </div>
          </div>
        </>
      )}

      {owner && free.amount > 0n ? (
        <div className="fund-way">
          <form
            className="inline-form"
            onSubmit={(e) => {
              e.preventDefault();
              const a = amountInput(back, free.scale, free);
              if ('error' in a) {
                setBackError(a.error);
                return;
              }
              setBackError(undefined);
              run(
                'back',
                { kind: 'withdraw', amount: a.minor },
                `${formatToken({ ...free, amount: a.minor })} is back in your wallet.`,
                showsTakenBack,
                () => {
                  setBack('');
                },
              );
            }}
          >
            <Field
              label="Take back"
              suffix={free.asset}
              inputMode="decimal"
              value={back}
              onChange={setBack}
              error={backError}
              help={`${formatToken(free)} free`}
            />
            <button type="submit" className="btn" disabled={busy}>
              Return to wallet
            </button>
          </form>
          {sign('back')}
        </div>
      ) : null}

      <p className="soon-inline">
        Bank and local currency <SoonTag />
      </p>
    </section>
  );
}
