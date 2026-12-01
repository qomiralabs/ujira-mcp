// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { DatePicker, DateRangePicker, type DayRange } from './DatePicker';
import {
  addDays,
  addMonths,
  endOfWeek,
  isDay,
  longDay,
  monthGrid,
  rangeText,
  startOfWeek,
  today,
} from './dates';

const NOW = '2026-12-01';

describe('calendar days', () => {
  it('checks, adds and clamps days in UTC', () => {
    expect(isDay('2026-02-29')).toBe(false);
    expect(isDay('2028-02-29')).toBe(true);
    expect(isDay('2026-1-01')).toBe(false);
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-03-29', -1)).toBe('2026-03-28');
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28');
    expect(addMonths('2026-03-31', -13)).toBe('2025-02-28');
    expect(today(new Date(2026, 11, 1, 23, 30))).toBe('2026-12-01');
  });

  it('starts weeks on Monday and draws six of them', () => {
    expect(startOfWeek('2026-12-01')).toBe('2026-11-30');
    expect(endOfWeek('2026-12-01')).toBe('2026-12-06');
    const grid = monthGrid('2026-12-15');
    expect(grid).toHaveLength(6);
    expect(grid[0]?.[0]).toBe('2026-11-30');
    expect(grid[5]?.[6]).toBe('2027-01-10');
    expect(longDay('2026-12-01')).toBe('Tuesday 1 December 2026');
  });

  it('says a range in as few words as it takes', () => {
    expect(rangeText(null, null)).toBe('Any time');
    expect(rangeText('2026-12-01', null)).toBe('From 1 Dec 2026');
    expect(rangeText(null, '2026-12-05')).toBe('Until 5 Dec 2026');
    expect(rangeText('2026-12-01', '2026-12-01')).toBe('1 Dec 2026');
    expect(rangeText('2026-12-01', '2026-12-05')).toBe('1 to 5 Dec 2026');
    expect(rangeText('2026-11-28', '2026-12-05')).toBe('28 Nov to 5 Dec 2026');
    expect(rangeText('2025-12-28', '2026-01-05')).toBe('28 Dec 2025 to 5 Jan 2026');
  });
});

function Single({ onChange = () => undefined }: { onChange?: (d: string | null) => void }) {
  const [value, setValue] = useState<string | null>('2026-12-10');
  return (
    <DatePicker
      label="Pay day"
      value={value}
      now={NOW}
      onChange={(d) => {
        setValue(d);
        onChange(d);
      }}
    />
  );
}

function focusedDay() {
  return document.activeElement?.getAttribute('data-day');
}

describe('DatePicker', () => {
  it('opens a labelled date dialog from a button, focused on the chosen day', async () => {
    const user = userEvent.setup();
    render(<Single />);
    expect(document.querySelector('input[type="date"]')).toBeNull();
    const button = screen.getByRole('button', { name: 'Pay day 10 Dec 2026' });
    expect(button.getAttribute('aria-haspopup')).toBe('dialog');
    await user.click(button);
    const dialog = screen.getByRole('dialog', { name: 'Choose pay day' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    const grid = within(dialog).getByRole('grid', { name: 'December 2026' });
    expect(within(grid).getAllByRole('columnheader')).toHaveLength(7);
    expect(focusedDay()).toBe('2026-12-10');
    const chosen = within(grid).getByRole('gridcell', { name: 'Thursday 10 December 2026' });
    expect(chosen.getAttribute('aria-selected')).toBe('true');
    const now = within(grid).getByRole('gridcell', { name: 'Tuesday 1 December 2026' });
    expect(now.getAttribute('aria-current')).toBe('date');
  });

  it('moves by day, week, month and year from the keyboard, and Enter picks', async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<Single onChange={onChange} />);
    await user.click(screen.getByRole('button', { name: /Pay day/ }));
    await user.keyboard('{ArrowRight}');
    expect(focusedDay()).toBe('2026-12-11');
    await user.keyboard('{ArrowDown}');
    expect(focusedDay()).toBe('2026-12-18');
    await user.keyboard('{Home}');
    expect(focusedDay()).toBe('2026-12-14');
    await user.keyboard('{End}');
    expect(focusedDay()).toBe('2026-12-20');
    await user.keyboard('{PageDown}');
    expect(focusedDay()).toBe('2027-01-20');
    expect(screen.getByRole('grid', { name: 'January 2027' })).toBeTruthy();
    await user.keyboard('{Shift>}{PageUp}{/Shift}');
    expect(focusedDay()).toBe('2026-01-20');
    await user.keyboard('{ArrowUp}{ArrowLeft}');
    expect(focusedDay()).toBe('2026-01-12');
    await user.keyboard('{Enter}');
    expect(onChange).toHaveBeenCalledWith('2026-01-12');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Pay day 12 Jan 2026' }),
    );
  });

  it('closes on Escape unchanged, keeps Tab inside, and clears', async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<Single onChange={onChange} />);
    const button = screen.getByRole('button', { name: /Pay day/ });
    await user.click(button);
    await user.keyboard('{ArrowRight}{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(button);
    expect(onChange).not.toHaveBeenCalled();

    await user.click(button);
    const dialog = screen.getByRole('dialog');
    await user.tab();
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Clear' }));
    await user.tab();
    expect(document.activeElement).toBe(
      within(dialog).getByRole('button', { name: 'Previous month' }),
    );
    await user.click(within(dialog).getByRole('button', { name: 'Next month' }));
    expect(within(dialog).getByRole('grid', { name: 'January 2027' })).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'Clear' }));
    expect(onChange).toHaveBeenCalledWith(null);
    expect(screen.getByRole('button', { name: 'Pay day Any day' })).toBeTruthy();
  });
});

function Range({ onChange }: { onChange: (r: DayRange) => void }) {
  const [value, setValue] = useState<DayRange>({ from: null, to: null });
  return (
    <DateRangePicker
      label="Dates"
      value={value}
      now={NOW}
      onChange={(r) => {
        setValue(r);
        onChange(r);
      }}
    />
  );
}

describe('DateRangePicker', () => {
  it('takes the first and last day in either order', async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<Range onChange={onChange} />);
    await user.click(screen.getByRole('button', { name: 'Dates Any time' }));
    expect(screen.getByText('Pick the first day')).toBeTruthy();
    await user.click(screen.getByRole('gridcell', { name: 'Thursday 10 December 2026' }));
    expect(screen.getByText('From 10 Dec 2026. Now pick the last day')).toBeTruthy();
    await user.click(screen.getByRole('gridcell', { name: 'Thursday 3 December 2026' }));
    expect(onChange).toHaveBeenLastCalledWith({ from: '2026-12-03', to: '2026-12-10' });
    expect(screen.getByRole('button', { name: 'Dates 3 to 10 Dec 2026' })).toBeTruthy();

    await user.click(screen.getByRole('button', { name: /Dates/ }));
    const inRange = screen
      .getAllByRole('gridcell')
      .filter((c) => c.getAttribute('aria-selected') === 'true');
    expect(inRange).toHaveLength(8);
  });

  it('picks from the keyboard, and Done keeps a range with no last day', async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<Range onChange={onChange} />);
    await user.click(screen.getByRole('button', { name: /Dates/ }));
    expect(focusedDay()).toBe(NOW);
    await user.keyboard('{Enter}{ArrowRight}{ArrowRight}{Enter}');
    expect(onChange).toHaveBeenLastCalledWith({ from: '2026-12-01', to: '2026-12-03' });

    await user.click(screen.getByRole('button', { name: /Dates/ }));
    await user.keyboard('{ArrowLeft}{Enter}');
    await user.click(screen.getByRole('button', { name: 'Done' }));
    expect(onChange).toHaveBeenLastCalledWith({ from: '2026-11-30', to: null });
    expect(screen.getByRole('button', { name: 'Dates From 30 Nov 2026' })).toBeTruthy();
  });

  it('offers quick ranges ending today, and Clear', async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<Range onChange={onChange} />);
    await user.click(screen.getByRole('button', { name: /Dates/ }));
    const quick = screen.getByRole('group', { name: 'Quick ranges' });
    await user.click(within(quick).getByRole('button', { name: 'Last 7 days' }));
    expect(onChange).toHaveBeenLastCalledWith({ from: '2026-11-25', to: NOW });
    await user.click(screen.getByRole('button', { name: /Dates/ }));
    await user.click(screen.getByRole('button', { name: 'This month' }));
    expect(onChange).toHaveBeenLastCalledWith({ from: NOW, to: NOW });
    await user.click(screen.getByRole('button', { name: /Dates/ }));
    await user.click(screen.getByRole('button', { name: 'Clear' }));
    expect(onChange).toHaveBeenLastCalledWith({ from: null, to: null });
  });
});
