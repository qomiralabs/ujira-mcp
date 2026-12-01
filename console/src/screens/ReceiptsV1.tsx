// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Every receipt in the open project on /v1. The filters and the open receipt
// live in the URL, so a reload or a shared link shows the same view. The CSV
// comes from the server's export of the same filtered set.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useApp } from '../app/context';
import { replaceSearch, useAllPages, useResource, useSearch } from '../app/hooks';
import { DatesFilter, PickFilter, type FilterOption } from '../components/Filters';
import { Link } from '../components/Link';
import { ReceiptSheet } from '../components/ReceiptSheet';
import { ReceiptTable } from '../components/ReceiptTable';
import { Select } from '../components/controls/Select';
import { Empty, ErrorNotice, Icon, Notice, Skeleton, SoonRow, Spinner } from '../components/ui';
import { errorMessage, errorRequestId } from '../lib/api';
import { saveText } from '../lib/download';
import { mandateName } from '../lib/mandateV1';
import {
  OUTCOME_FILTERS,
  isReceiptFiltered,
  parseReceiptView,
  receiptCount,
  receiptServerQuery,
  receiptViewSearch,
  receiptsCsvName,
  sortReceipts,
  type ReceiptView,
} from '../lib/receiptsV1';
import type { V1Api } from '../lib/v1';
import type { V1Receipt } from '../lib/v1Schemas';

const PAGE_LIMIT = 200;
/** The most rows read for one view; past it the person narrows the filters. */
export const RECEIPT_CAP = 10_000;
const POLL_MS = 15_000;
const POLL_UP_TO = 1_000;
const LIST_LIMIT = 200;
// The recipient route takes at most 100 a page.
const RECIPIENT_LIMIT = 100;

function update(patch: Partial<ReceiptView>): void {
  const now = parseReceiptView(location.search);
  replaceSearch(receiptViewSearch({ ...now, ...patch }, location.search));
}

function clearFilters(): void {
  update({ outcome: '', mandateId: null, recipientId: null, from: null, to: null, open: null });
}

function Filters({
  view,
  mandates,
  recipients,
}: {
  view: ReceiptView;
  mandates: FilterOption[] | null;
  recipients: FilterOption[] | null;
}) {
  return (
    <div className="payout-filters" role="group" aria-label="Filters">
      <div className="pf">
        <Select
          label="Outcome"
          value={view.outcome}
          options={OUTCOME_FILTERS}
          onChange={(outcome) => {
            update({ outcome, open: null });
          }}
        />
      </div>
      <PickFilter
        label="Mandate"
        any="Any mandate"
        list={mandates}
        chosen={view.mandateId}
        onChange={(mandateId) => {
          update({ mandateId, open: null });
        }}
      />
      <PickFilter
        label="Recipient"
        any="Anyone"
        list={recipients}
        chosen={view.recipientId}
        onChange={(recipientId) => {
          update({ recipientId, open: null });
        }}
      />
      <DatesFilter
        from={view.from}
        to={view.to}
        onChange={({ from, to }) => {
          update({ from, to, open: null });
        }}
      />
    </div>
  );
}

/** Every receipt in the open project, filtered as the URL says. */
export function ReceiptsV1({
  v1,
  projectId,
  save = saveText,
}: {
  v1: V1Api;
  projectId: string;
  /** Where the CSV goes; the browser's download unless a test listens. */
  save?: (name: string, text: string) => void;
}) {
  const { notify } = useApp();
  const search = useSearch();
  const view = useMemo(() => parseReceiptView(search), [search]);
  const query = useMemo(() => receiptServerQuery(view), [view]);
  const queryKey = JSON.stringify(query);

  const list = useAllPages(
    `v1:receipts:${projectId}:${queryKey}`,
    (cursor) => v1.receipts({ ...query, cursor, limit: PAGE_LIMIT }),
    { cap: RECEIPT_CAP, pollMs: POLL_MS, pollUpTo: POLL_UP_TO },
  );
  const mandates = useResource(`v1:receipt-mandates:${projectId}`, () =>
    v1.mandates({ limit: LIST_LIMIT }),
  );
  const recipients = useResource(`v1:receipt-recipients:${projectId}`, () =>
    v1.recipients({ limit: RECIPIENT_LIMIT }),
  );

  const names = useMemo(() => {
    const byId = new Map<string, string>();
    for (const m of mandates.data?.items ?? []) byId.set(m.id, mandateName(m));
    return byId;
  }, [mandates.data]);
  const mandateLabel = useCallback(
    (r: V1Receipt) =>
      names.get(r.mandate.id) ?? mandateName({ name: null, contractId: r.mandate.contractId }),
    [names],
  );

  const items = list.items;
  const rows = useMemo(() => sortReceipts(items ?? []), [items]);

  const onOpen = useCallback((id: string) => {
    update({ open: id });
  }, []);
  const onClose = useCallback(() => {
    const id = parseReceiptView(location.search).open;
    update({ open: null });
    // Back to the row that opened it, when it is still drawn.
    setTimeout(() => {
      const opener = id === null ? null : document.querySelector(`[data-receipt="${id}"]`);
      if (opener instanceof HTMLElement) opener.focus();
    }, 0);
  }, []);

  // The export reads the server's CSV of this view; nothing is saved until it arrives.
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<{
    message: string;
    requestId: string | null;
  } | null>(null);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const exportCsv = () => {
    if (exporting) return;
    setExporting(true);
    setExportError(null);
    v1.receiptsCsv(query).then(
      (text) => {
        if (!live.current) return;
        setExporting(false);
        save(receiptsCsvName(), text);
        notify('Receipts saved as CSV.');
      },
      (e: unknown) => {
        if (!live.current) return;
        setExporting(false);
        setExportError({ message: errorMessage(e), requestId: errorRequestId(e) });
      },
    );
  };

  const filtered = isReceiptFiltered(view);
  const ready = list.complete && rows.length > 0;

  return (
    <div className="stack">
      {list.error !== null && items !== undefined ? (
        list.complete ? (
          <Notice tone="waiting">
            <p>Could not refresh: {list.error} Showing the last known state.</p>
          </Notice>
        ) : (
          <ErrorNotice
            error={`Could not load every receipt. ${list.error}`}
            onRetry={list.reload}
            requestId={list.errorRequestId}
          />
        )
      ) : null}
      {exportError === null ? null : (
        <ErrorNotice
          error={`Could not export. ${exportError.message}`}
          onRetry={exportCsv}
          requestId={exportError.requestId}
        />
      )}
      <section className="card card-flush" aria-labelledby="receipts-title">
        <div className="card-head">
          <h2 id="receipts-title" className="card-title">
            Receipts
            {items === undefined ? null : (
              <span className="title-count" aria-live="polite">
                {list.complete
                  ? receiptCount(rows.length)
                  : `${rows.length.toLocaleString('en-US')} so far`}
              </span>
            )}
          </h2>
          <div className="actions">
            {filtered ? (
              <button type="button" className="btn btn-ghost btn-small" onClick={clearFilters}>
                Clear filters
              </button>
            ) : null}
            <button
              type="button"
              className="btn btn-small"
              disabled={!ready || exporting}
              onClick={exportCsv}
            >
              {exporting ? <Spinner /> : <Icon name="download" size={16} />}
              {exporting ? 'Exporting' : 'Export CSV'}
            </button>
          </div>
        </div>
        <Filters
          view={view}
          mandates={mandates.data?.items.map((m) => ({ id: m.id, label: mandateName(m) })) ?? null}
          recipients={recipients.data?.items.map((r) => ({ id: r.id, label: r.label })) ?? null}
        />
        {list.truncated ? (
          <Notice tone="info">
            <p>
              Showing the newest {RECEIPT_CAP.toLocaleString('en-US')}. Narrow the filters to see
              the rest.
            </p>
          </Notice>
        ) : null}
        {list.loading ? (
          <Skeleton lines={4} label="Loading receipts" />
        ) : items === undefined ? (
          <ErrorNotice
            error={list.error ?? 'Not loaded.'}
            onRetry={list.reload}
            requestId={list.errorRequestId}
          />
        ) : rows.length === 0 ? (
          filtered ? (
            <Empty
              text="No receipts match these filters."
              action={
                <button type="button" className="btn btn-small" onClick={clearFilters}>
                  Clear filters
                </button>
              }
            />
          ) : (
            <Empty
              text="No receipts yet. One is issued when a payout ends."
              action={
                <Link to="/payouts" className="btn btn-small">
                  See payouts
                </Link>
              }
            />
          )
        ) : (
          <ReceiptTable
            rows={rows}
            openId={view.open}
            onOpen={onOpen}
            mandateLabel={mandateLabel}
          />
        )}
      </section>
      <SoonRow
        title="Receipts you can hand on"
        items={['Signed receipts', 'PDF', 'A page per receipt']}
      />
      {view.open === null ? null : (
        <ReceiptSheet
          key={view.open}
          v1={v1}
          projectId={projectId}
          id={view.open}
          mandateLabel={mandateLabel}
          onClose={onClose}
        />
      )}
    </div>
  );
}
