// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// One network that several adapters and keepers share, as several server
// instances share testnet. It keeps each account's sequence number and
// refuses a transaction built on a stale one with txBadSeq, before applying
// it, as Stellar does. A send takes a moment to land, so two senders that
// load the account together really do collide.

import {
  Account,
  Address,
  FeeBumpTransaction,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
  type Transaction,
} from '@stellar/stellar-sdk';

import { TESTNET_PASSPHRASE } from '../src/chain/stellar/gateway.js';
import {
  TxRejectedError,
  type AccountFacts,
  type AccountView,
  type LedgerEntriesRead,
  type StellarNetworkPort,
  type Submitted,
} from '../src/chain/stellar/network.js';
import { instanceKey } from '../src/chain/stellar/ttl.js';

export const FACTORY = 'CB4AYBA5NVQPVPNOWUCSZQK6ZIGOF7KSCS6SF6UV6D2OKPDXLHEPD4V7';
export const USDC_CONTRACT = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
export const ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
export const LEDGERS_PER_DAY = 17_280;
/** What the principal's own create costs, with nothing shared to restore or renew. */
export const OWN_FEE = 2_000_000n;
export const RESTORE_FEE = 64_000_000n;
export const EXTEND_FEE = 70_000_000n;
const RESTORED_LEDGERS = 7 * LEDGERS_PER_DAY;

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

const keyId = (key: xdr.LedgerKey) => key.toXdr('base64');

export const codeKey = (fill: number) =>
  xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.alloc(32, fill) }));

function instanceData(): xdr.LedgerEntryData {
  return xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(),
      contract: Address.fromString(FACTORY).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
      val: xdr.ScVal.scvContractInstance(
        new xdr.ScContractInstance({
          executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.alloc(32, 1)),
          storage: null,
        }),
      ),
    }),
  );
}

export function sorobanDataOf(tx: Transaction): xdr.SorobanTransactionData | null {
  const env = xdr.TransactionEnvelope.fromXdr(tx.toEnvelope().toXdr('base64'), 'base64');
  if (env.type !== 'envelopeTypeTx') return null;
  const ext = env.v1.tx.ext;
  return ext.type === 'sorobanData' ? ext.sorobanData : null;
}

export interface Landed {
  readonly source: string;
  readonly sequence: string;
  readonly op: string;
}

export class SequencedNetwork implements StellarNetworkPort {
  latest = 6_050_611;
  /** The factory's instance, its Wasm and the Wasm every mandate runs. */
  readonly shared = [instanceKey(FACTORY), codeKey(1), codeKey(2)];
  private readonly sequences = new Map<string, bigint>();
  private readonly liveUntil = new Map<string, number>();
  /** Every transaction that landed, in order. */
  landed: Landed[] = [];
  /** Every send refused for a stale sequence number. */
  staleSends: Landed[] = [];
  /** How long a send takes to land. */
  sendMs = 5;
  /** Runs as a send arrives, before its sequence number is checked; a test may send from elsewhere. */
  beforeSubmit: ((tx: Transaction) => void) | undefined;

  constructor(daysLeft: number) {
    for (const key of this.shared)
      this.liveUntil.set(keyId(key), this.latest + daysLeft * LEDGERS_PER_DAY);
  }

  get restores(): Landed[] {
    return this.landed.filter((l) => l.op === 'restoreFootprint');
  }

  get extensions(): Landed[] {
    return this.landed.filter((l) => l.op === 'extendFootprintTtl');
  }

  archive(key: xdr.LedgerKey): void {
    this.liveUntil.set(keyId(key), 0);
  }

  archived(key: xdr.LedgerKey): boolean {
    return (this.liveUntil.get(keyId(key)) ?? 0) < this.latest;
  }

  ledgersLeft(key: xdr.LedgerKey): number {
    return (this.liveUntil.get(keyId(key)) ?? 0) - this.latest;
  }

  /** Another sender, outside the turns, uses the account's next sequence number. */
  useSequence(address: string): void {
    this.sequences.set(address, this.sequenceOf(address) + 1n);
  }

  private sequenceOf(address: string): bigint {
    return this.sequences.get(address) ?? 100n;
  }

  account(): Promise<AccountView> {
    return Promise.resolve({ exists: true, xlm: '10000.0000000', usdc: null });
  }

  accountFacts(): Promise<AccountFacts> {
    return Promise.resolve({ exists: true, trustlines: [], memoRequired: false });
  }

  loadAccount(address: string): Promise<Account> {
    return Promise.resolve(new Account(address, this.sequenceOf(address).toString()));
  }

  friendbot(): Promise<void> {
    return Promise.resolve();
  }

  latestLedger(): Promise<number> {
    return Promise.resolve(this.latest);
  }

  ledgerEntries(keys: readonly xdr.LedgerKey[]): Promise<LedgerEntriesRead> {
    const entries = keys.flatMap((key) => {
      const until = this.liveUntil.get(keyId(key));
      return until === undefined ? [] : [{ key, val: instanceData(), liveUntilLedgerSeq: until }];
    });
    return Promise.resolve({ latestLedger: this.latest, entries });
  }

  /**
   * A create reads the shared entries, and restores an archived one itself,
   * priced into its resource fee, as the network does since automatic restore.
   */
  prepare(tx: Transaction): Promise<Transaction> {
    const op = tx.operations[0];
    let data: xdr.SorobanTransactionData;
    if (op?.type === 'extendFootprintTtl' || op?.type === 'restoreFootprint') {
      const asked = sorobanDataOf(tx);
      if (asked === null) throw new Error('a footprint operation names its entries');
      const fee = op.type === 'restoreFootprint' ? RESTORE_FEE : EXTEND_FEE;
      data = new SorobanDataBuilder(asked).setResourceFee(fee).build();
    } else {
      const archived = this.shared.filter((k) => this.archived(k));
      const live = this.shared.filter((k) => !this.archived(k));
      const built = new SorobanDataBuilder()
        .setReadOnly(live)
        .setReadWrite([instanceKey(USDC_CONTRACT), ...archived])
        .setResourceFee(OWN_FEE + (archived.length > 0 ? RESTORE_FEE : 0n))
        .build();
      data =
        archived.length === 0
          ? built
          : new xdr.SorobanTransactionData({
              ext: xdr.SorobanTransactionDataExt.resourceExt(
                new xdr.SorobanResourcesExtV0({
                  archivedSorobanEntries: archived.map((_, i) => i + 1),
                }),
              ),
              resources: built.resources,
              resourceFee: built.resourceFee,
            });
    }
    return Promise.resolve(
      TransactionBuilder.cloneFrom(tx, {
        fee: '10000',
        sorobanData: data,
        networkPassphrase: TESTNET_PASSPHRASE,
      }).build(),
    );
  }

  async submit(tx: Transaction | FeeBumpTransaction): Promise<Submitted> {
    if (tx instanceof FeeBumpTransaction) throw new Error('only plain transactions are sent here');
    const op = tx.operations[0]?.type ?? 'none';
    const record = { source: tx.source, sequence: tx.sequence, op };
    this.beforeSubmit?.(tx);
    // The network checks the sequence number when it takes the transaction in.
    if (BigInt(tx.sequence) !== this.sequenceOf(tx.source) + 1n) {
      this.staleSends.push(record);
      throw new TxRejectedError('txBadSeq');
    }
    this.sequences.set(tx.source, BigInt(tx.sequence));
    await sleep(this.sendMs);
    const data = sorobanDataOf(tx);
    const keys = new SorobanDataBuilder(data ?? undefined);
    if (op === 'restoreFootprint') {
      for (const key of keys.getReadWrite()) {
        if (this.archived(key)) this.liveUntil.set(keyId(key), this.latest + RESTORED_LEDGERS);
      }
    } else if (op === 'extendFootprintTtl') {
      const extendTo = (tx.operations[0] as { extendTo: number }).extendTo;
      for (const key of keys.getReadOnly()) this.liveUntil.set(keyId(key), this.latest + extendTo);
    }
    this.landed.push(record);
    return {
      hash: Buffer.from(tx.hash()).toString('hex'),
      status: 'SUCCESS',
      feeCharged: 100n + (data?.resourceFee ?? 0n),
    };
  }
}
