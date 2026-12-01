// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import { useEffect, useState } from 'react';

import { Menu } from './controls/Menu';
import { Icon, type IconName } from './ui';

type Theme = 'system' | 'light' | 'dark';
const THEME_KEY = 'ujira.console.theme';
const THEMES: readonly { theme: Theme; label: string; hint: string }[] = [
  { theme: 'system', label: 'Match this device', hint: 'Light or dark as your device is set' },
  { theme: 'light', label: 'Light', hint: 'Always light' },
  { theme: 'dark', label: 'Dark', hint: 'Always dark' },
];
const THEME_NOW: Record<Theme, string> = {
  system: 'Theme: matches this device',
  light: 'Theme: light',
  dark: 'Theme: dark',
};
const THEME_ICON: Record<Theme, IconName> = { system: 'auto', light: 'sun', dark: 'moon' };

function readTheme(): Theme {
  try {
    const v = localStorage.getItem(THEME_KEY);
    return v === 'light' || v === 'dark' ? v : 'system';
  } catch {
    return 'system';
  }
}

/** Picks the theme: the device setting, light or dark. The choice is kept on this device. */
export function ThemeToggle() {
  const [theme, setTheme] = useState<Theme>(readTheme);
  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'system') root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', theme);
    try {
      if (theme === 'system') localStorage.removeItem(THEME_KEY);
      else localStorage.setItem(THEME_KEY, theme);
    } catch {
      // Without storage the choice lasts for this visit only.
    }
  }, [theme]);
  return (
    <Menu
      label="Theme"
      buttonClassName="btn-icon"
      title={THEME_NOW[theme]}
      button={
        <>
          <Icon name={THEME_ICON[theme]} size={18} />
          <span className="sr-only">{THEME_NOW[theme]}. Change the theme</span>
        </>
      }
      items={THEMES.map((t) => ({
        id: t.theme,
        label: t.label,
        hint: t.hint,
        checked: t.theme === theme,
        onSelect: () => {
          setTheme(t.theme);
        },
      }))}
    />
  );
}
