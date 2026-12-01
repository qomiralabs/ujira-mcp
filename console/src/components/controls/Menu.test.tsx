// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { ThemeToggle } from '../ThemeToggle';
import { Menu, type MenuItem } from './Menu';

function items(run: (id: string) => void): MenuItem[] {
  return ['Copy', 'Download', 'Delete'].map((label) => ({
    id: label,
    label,
    onSelect: () => {
      run(label);
    },
  }));
}

function setup() {
  const run = vi.fn();
  render(
    <>
      <Menu label="Row actions" button="Actions" items={items(run)} />
      <button type="button">Next</button>
    </>,
  );
  return { run, button: screen.getByRole('button', { name: 'Actions' }) };
}

function focused() {
  return document.activeElement?.textContent;
}

describe('Menu', () => {
  it('is a menu button that opens a labelled menu with focus on the first item', async () => {
    const user = userEvent.setup();
    const { button } = setup();
    expect(button.getAttribute('aria-haspopup')).toBe('menu');
    expect(button.getAttribute('aria-expanded')).toBe('false');
    await user.click(button);
    const menu = screen.getByRole('menu', { name: 'Row actions' });
    expect(button.getAttribute('aria-controls')).toBe(menu.id);
    expect(screen.getAllByRole('menuitem')).toHaveLength(3);
    expect(focused()).toBe('Copy');
  });

  it('moves with the arrows, Home, End and a letter, wrapping at the ends', async () => {
    const user = userEvent.setup();
    const { button } = setup();
    button.focus();
    await user.keyboard('{ArrowUp}');
    expect(focused()).toBe('Delete');
    await user.keyboard('{ArrowDown}');
    expect(focused()).toBe('Copy');
    await user.keyboard('{End}');
    expect(focused()).toBe('Delete');
    await user.keyboard('{Home}');
    expect(focused()).toBe('Copy');
    await user.keyboard('d');
    expect(focused()).toBe('Download');
  });

  it('runs an item on Enter and gives focus back to the button', async () => {
    const user = userEvent.setup();
    const { run, button } = setup();
    button.focus();
    await user.keyboard('{ArrowDown}{ArrowDown}{Enter}');
    expect(run).toHaveBeenCalledWith('Download');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it('closes on Escape and on Tab, which carries on past the button', async () => {
    const user = userEvent.setup();
    const { run, button } = setup();
    await user.click(button);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(button);
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('menu')).toBeTruthy();
    await user.tab();
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Next' }));
    expect(run).not.toHaveBeenCalled();
  });
});

describe('the theme menu', () => {
  it('picks a theme from three choices, each saying what it does', async () => {
    const user = userEvent.setup();
    render(<ThemeToggle />);
    const button = screen.getByRole('button', { name: /Theme: matches this device/ });
    await user.click(button);
    const choices = screen.getAllByRole('menuitemradio');
    expect(choices.map((c) => c.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false']);
    expect(focused()).toContain('Match this device');
    await user.click(screen.getByRole('menuitemradio', { name: /^Dark/ }));
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(localStorage.getItem('ujira.console.theme')).toBe('dark');
    expect(screen.getByRole('button', { name: /Theme: dark/ })).toBe(button);
    await user.click(button);
    await user.click(screen.getByRole('menuitemradio', { name: /^Match this device/ }));
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false);
  });
});
