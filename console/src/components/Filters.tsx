// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The filters the payouts and receipts lists share: a mandate or a recipient
// found by typing, and a range of days.

import { Combobox } from './controls/Combobox';
import { DateRangePicker, type DayRange } from './controls/DatePicker';
import type { Choice } from './controls/Select';

export interface FilterOption {
  readonly id: string;
  readonly label: string;
}

/** The choices for one filter, the "any" choice first. */
export function filterChoices(
  any: string,
  list: readonly FilterOption[] | null,
  chosen: string | null,
): Choice[] {
  const options = list ?? [];
  // A shared link can name one this list does not have; it stays chosen and visible.
  const all =
    chosen !== null && !options.some((o) => o.id === chosen)
      ? [...options, { id: chosen, label: chosen.slice(0, 8) }]
      : options;
  return [{ value: '', label: any }, ...all.map((o) => ({ value: o.id, label: o.label }))];
}

/** One mandate or one recipient, or any. */
export function PickFilter({
  label,
  any,
  list,
  chosen,
  onChange,
}: {
  label: string;
  any: string;
  list: readonly FilterOption[] | null;
  chosen: string | null;
  onChange: (id: string | null) => void;
}) {
  return (
    <div className="pf">
      <Combobox
        label={label}
        value={chosen ?? ''}
        options={filterChoices(any, list, chosen)}
        disabled={list === null && chosen === null}
        onChange={(v) => {
          onChange(v === '' ? null : v);
        }}
      />
    </div>
  );
}

/** The days a list covers, either end left open if wanted. */
export function DatesFilter({
  from,
  to,
  onChange,
}: {
  from: string | null;
  to: string | null;
  onChange: (range: DayRange) => void;
}) {
  return (
    <div className="pf pf-dates">
      <DateRangePicker label="Dates" value={{ from, to }} onChange={onChange} />
    </div>
  );
}
