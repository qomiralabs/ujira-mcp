// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { Dialog } from './Dialog';
import { Select, type Choice } from './Select';

const FRUIT: Choice[] = [
  { value: 'apple', label: 'Apple' },
  { value: 'banana', label: 'Banana' },
  { value: 'blueberry', label: 'Blueberry' },
  { value: 'cherry', label: 'Cherry', hint: 'Small and red' },
];

function Harness({ onChange = () => undefined }: { onChange?: (v: string) => void }) {
  const [value, setValue] = useState('banana');
  return (
    <>
      <button type="button">Before</button>
      <Select
        label="Fruit"
        value={value}
        options={FRUIT}
        onChange={(v) => {
          setValue(v);
          onChange(v);
        }}
      />
      <button type="button">After</button>
    </>
  );
}

function box() {
  return screen.getByRole('combobox', { name: 'Fruit' });
}

function activeLabel() {
  const id = box().getAttribute('aria-activedescendant');
  return id === null ? null : document.getElementById(id)?.textContent;
}

describe('Select', () => {
  it('is a labelled combobox that shows the chosen option, with no native select', () => {
    render(<Harness />);
    expect(document.querySelector('select')).toBeNull();
    expect(box().textContent).toBe('Banana');
    expect(box().getAttribute('aria-haspopup')).toBe('listbox');
    expect(box().getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByLabelText('Fruit')).toBe(box());
  });

  it('opens on click with the chosen option active and picks with a click', async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<Harness onChange={onChange} />);
    await user.click(box());
    const list = screen.getByRole('listbox', { name: 'Fruit' });
    expect(box().getAttribute('aria-expanded')).toBe('true');
    expect(box().getAttribute('aria-controls')).toBe(list.id);
    expect(activeLabel()).toBe('Banana');
    expect(screen.getByRole('option', { name: 'Banana' }).getAttribute('aria-selected')).toBe(
      'true',
    );
    await user.click(screen.getByRole('option', { name: /Cherry/ }));
    expect(onChange).toHaveBeenCalledWith('cherry');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(box().textContent).toBe('Cherry');
    expect(document.activeElement).toBe(box());
  });

  it('answers the keys a select answers', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    box().focus();
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('listbox')).toBeTruthy();
    expect(activeLabel()).toBe('Banana');
    await user.keyboard('{ArrowDown}');
    expect(activeLabel()).toBe('Blueberry');
    await user.keyboard('{End}');
    expect(activeLabel()).toContain('Cherry');
    await user.keyboard('{ArrowDown}');
    expect(activeLabel()).toContain('Cherry');
    await user.keyboard('{Home}');
    expect(activeLabel()).toBe('Apple');
    await user.keyboard('{ArrowUp}');
    expect(activeLabel()).toBe('Apple');
    await user.keyboard('{Enter}');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(box().textContent).toBe('Apple');
  });

  it('jumps by typing, and the same letter again steps through', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    box().focus();
    await user.keyboard('b');
    expect(screen.getByRole('listbox')).toBeTruthy();
    expect(activeLabel()).toBe('Blueberry');
    await user.keyboard('b');
    expect(activeLabel()).toBe('Banana');
    // A pause starts a new search.
    await new Promise((r) => setTimeout(r, 600));
    await user.keyboard('ch');
    expect(activeLabel()).toContain('Cherry');
  });

  it('closes on Escape without changing, and Tab keeps the active option', async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<Harness onChange={onChange} />);
    box().focus();
    await user.keyboard('{ArrowDown}{ArrowDown}{Escape}');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(box().textContent).toBe('Banana');
    expect(onChange).not.toHaveBeenCalled();
    await user.keyboard('{ArrowDown}{ArrowDown}');
    await user.tab();
    expect(onChange).toHaveBeenCalledWith('blueberry');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'After' }));
  });

  it('closes when the pointer goes down outside it', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(box());
    expect(screen.getByRole('listbox')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Before' }));
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('shows a hint under an option', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(box());
    expect(screen.getByRole('option', { name: 'Cherry Small and red' })).toBeTruthy();
  });

  it('cannot be opened while disabled', async () => {
    const user = userEvent.setup();
    render(<Select label="Fruit" value="apple" options={FRUIT} onChange={vi.fn()} disabled />);
    expect(box().getAttribute('aria-disabled')).toBe('true');
    expect(box().tabIndex).toBe(-1);
    await user.click(box());
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('draws its list inside an open dialog, and Escape closes only the list', async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(
      <Dialog open labelledBy="t" onClose={onClose}>
        <h2 id="t">Pick</h2>
        <Select label="Fruit" value="apple" options={FRUIT} onChange={vi.fn()} />
      </Dialog>,
    );
    await user.click(box());
    const list = screen.getByRole('listbox');
    expect(list.closest('.overlay')).not.toBeNull();
    expect(list.closest('[inert]')).toBeNull();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledOnce();
  });
});
