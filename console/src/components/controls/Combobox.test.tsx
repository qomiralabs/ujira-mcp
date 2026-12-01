// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { Combobox, matches } from './Combobox';
import type { Choice } from './Select';

const MANDATES: Choice[] = [
  { value: '', label: 'Any mandate' },
  { value: 'm1', label: 'Weekly payouts' },
  { value: 'm2', label: 'Grants round' },
  { value: 'm3', label: 'Weekend shifts' },
];

function Harness({ onChange = () => undefined }: { onChange?: (v: string) => void }) {
  const [value, setValue] = useState('');
  return (
    <>
      <Combobox
        label="Mandate"
        value={value}
        options={MANDATES}
        onChange={(v) => {
          setValue(v);
          onChange(v);
        }}
      />
      <button type="button">After</button>
    </>
  );
}

function input() {
  return screen.getByRole<HTMLInputElement>('combobox', { name: 'Mandate' });
}

function activeLabel() {
  const id = input().getAttribute('aria-activedescendant');
  return id === null ? null : document.getElementById(id)?.textContent;
}

describe('matches', () => {
  it('keeps the options whose label has the text, any case', () => {
    expect(matches(MANDATES, 'WEEK').map((o) => o.value)).toEqual(['m1', 'm3']);
    expect(matches(MANDATES, '  ')).toBe(MANDATES);
  });
});

describe('Combobox', () => {
  it('is a labelled text box with list autocomplete, and no datalist', () => {
    render(<Harness />);
    expect(document.querySelector('datalist')).toBeNull();
    expect(input().value).toBe('Any mandate');
    expect(input().getAttribute('aria-autocomplete')).toBe('list');
    expect(input().getAttribute('aria-expanded')).toBe('false');
  });

  it('narrows the list as you type, says how many match, and Enter picks', async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<Harness onChange={onChange} />);
    await user.click(input());
    await user.keyboard('week');
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([
      'Weekly payouts',
      'Weekend shifts',
    ]);
    expect(screen.getByText('2 matches')).toBeTruthy();
    expect(activeLabel()).toBe('Weekly payouts');
    await user.keyboard('{ArrowDown}');
    expect(activeLabel()).toBe('Weekend shifts');
    await user.keyboard('{ArrowDown}');
    expect(activeLabel()).toBe('Weekly payouts');
    await user.keyboard('{ArrowUp}');
    expect(activeLabel()).toBe('Weekend shifts');
    await user.keyboard('{Enter}');
    expect(onChange).toHaveBeenCalledWith('m3');
    expect(input().value).toBe('Weekend shifts');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('says when nothing matches', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(input());
    await user.keyboard('zzz');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(screen.getAllByText('Nothing matches').length).toBeGreaterThan(0);
  });

  it('opens with the arrows and picks with a click', async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<Harness onChange={onChange} />);
    input().focus();
    await user.keyboard('{ArrowDown}');
    expect(screen.getAllByRole('option')).toHaveLength(4);
    expect(activeLabel()).toBe('Any mandate');
    await user.click(screen.getByRole('option', { name: 'Grants round' }));
    expect(onChange).toHaveBeenCalledWith('m2');
    expect(document.activeElement).toBe(input());
  });

  it('puts the chosen label back on Escape and on leaving', async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<Harness onChange={onChange} />);
    await user.click(input());
    await user.keyboard('gra{Escape}');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(input().value).toBe('Any mandate');
    await user.keyboard('gra');
    await user.tab();
    expect(input().value).toBe('Any mandate');
    expect(onChange).not.toHaveBeenCalled();
  });
});
