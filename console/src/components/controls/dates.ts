// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Calendar days as YYYY-MM-DD strings, the form the URL and the filters keep.
// The arithmetic runs in UTC, so a clock change never skips or repeats a day.
// A week starts on Monday.

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

function toDate(day: string): Date {
  const m = DAY.exec(day);
  if (m === null) throw new Error(`Not a day: ${day}`);
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
}

function fromDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** True for a real calendar day written as YYYY-MM-DD. */
export function isDay(text: string): boolean {
  return DAY.test(text) && fromDate(toDate(text)) === text;
}

/** Today on the person's own clock. */
export function today(now: Date = new Date()): string {
  const y = String(now.getFullYear()).padStart(4, '0');
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function addDays(day: string, n: number): string {
  const d = toDate(day);
  d.setUTCDate(d.getUTCDate() + n);
  return fromDate(d);
}

/** The same day n months on, or the last day of that month when it is shorter. */
export function addMonths(day: string, n: number): string {
  const d = toDate(day);
  const want = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + n);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(want, lastDay));
  return fromDate(d);
}

/** Monday is 0, Sunday 6. */
function weekday(day: string): number {
  return (toDate(day).getUTCDay() + 6) % 7;
}

export function startOfWeek(day: string): string {
  return addDays(day, -weekday(day));
}

export function endOfWeek(day: string): string {
  return addDays(day, 6 - weekday(day));
}

export function startOfMonth(day: string): string {
  return `${day.slice(0, 8)}01`;
}

export function sameMonth(a: string, b: string): boolean {
  return a.slice(0, 7) === b.slice(0, 7);
}

/** Six weeks of days, Monday first, covering the month `day` is in. */
export function monthGrid(day: string): string[][] {
  const first = startOfWeek(startOfMonth(day));
  return Array.from({ length: 6 }, (_, w) =>
    Array.from({ length: 7 }, (_, d) => addDays(first, w * 7 + d)),
  );
}

export const WEEKDAYS = [
  ['Mo', 'Monday'],
  ['Tu', 'Tuesday'],
  ['We', 'Wednesday'],
  ['Th', 'Thursday'],
  ['Fr', 'Friday'],
  ['Sa', 'Saturday'],
  ['Su', 'Sunday'],
] as const;

// Written out here rather than left to Intl, so every browser says the same.
const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

function parts(day: string): { d: number; m: number; y: string } {
  return { d: Number(day.slice(8)), m: Number(day.slice(5, 7)) - 1, y: day.slice(0, 4) };
}

/** Monday 1 December 2026 */
export function longDay(day: string): string {
  const { d, m, y } = parts(day);
  return `${WEEKDAYS[weekday(day)]?.[1] ?? ''} ${String(d)} ${MONTHS[m] ?? ''} ${y}`;
}

/** 1 Dec */
function dayMonth(day: string): string {
  const { d, m } = parts(day);
  return `${String(d)} ${(MONTHS[m] ?? '').slice(0, 3)}`;
}

/** 1 Dec 2026 */
export function shortDay(day: string): string {
  return `${dayMonth(day)} ${day.slice(0, 4)}`;
}

/** December 2026 */
export function monthName(day: string): string {
  const { m, y } = parts(day);
  return `${MONTHS[m] ?? ''} ${y}`;
}

/** A range in as few words as it takes: "1 to 5 Dec 2026", "From 1 Dec 2026". */
export function rangeText(from: string | null, to: string | null, empty = 'Any time'): string {
  if (from === null && to === null) return empty;
  if (to === null) return `From ${shortDay(from ?? '')}`;
  if (from === null) return `Until ${shortDay(to)}`;
  if (from === to) return shortDay(from);
  const year = from.slice(0, 4) === to.slice(0, 4);
  if (year && sameMonth(from, to)) return `${String(Number(from.slice(8)))} to ${shortDay(to)}`;
  if (year) return `${dayMonth(from)} to ${shortDay(to)}`;
  return `${shortDay(from)} to ${shortDay(to)}`;
}
