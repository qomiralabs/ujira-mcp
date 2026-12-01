// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The line icons, on their own so the shared controls can draw them without
// loading the rest of the interface kit.

const LINE_ICONS = {
  home: 'M3.5 9 10 3.5 16.5 9v7a1 1 0 0 1-1 1h-3v-5h-5v5h-3a1 1 0 0 1-1-1z',
  code: 'M7 6 3 10l4 4M13 6l4 4-4 4',
  key: 'M9.5 10 16 3.5M13.5 6l2 2M7 16a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z',
  activity: 'M2.5 10h3l2-5 4 10 2-5h4',
  proof: 'M12.2 12.2 16.5 16.5M6.5 8.6l1.5 1.5 2.6-2.8M8.5 13.5a5 5 0 1 0 0-10 5 5 0 0 0 0 10z',
  lock: 'M5.5 9h9a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1zM7 9V6.5a3 3 0 0 1 6 0V9',
  copy: 'M7.5 7.5h8v9h-8zM12.5 7.5v-4h-8v9h3',
  check: 'M4.5 10.5 8 14l7.5-8',
  info: 'M10 17a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM10 9.2v4.3M10 6.6v.1',
  external:
    'M11.5 3.5h5v5M16.5 3.5 9 11M14.5 11.5v4a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1h4',
  plus: 'M10 4v12M4 10h12',
  arrow: 'M4 10h11.5M11 5.5l4.5 4.5-4.5 4.5',
  back: 'M16 10H4.5M9 5.5 4.5 10 9 14.5',
  sun: 'M10 13.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM10 2v1.5M10 16.5V18M2 10h1.5M16.5 10H18M4.3 4.3l1.1 1.1M14.6 14.6l1.1 1.1M4.3 15.7l1.1-1.1M14.6 5.4l1.1-1.1',
  moon: 'M16.5 12.2A6.8 6.8 0 0 1 7.8 3.5a6.8 6.8 0 1 0 8.7 8.7z',
  auto: 'M10 17a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM10 3v14',
  more: 'M4 6h12M4 10h12M4 14h12',
  close: 'M5 5l10 10M15 5 5 15',
  power: 'M10 3v6.5M6 5.6a6 6 0 1 0 8 0',
  chevron: 'M6 8l4 4 4-4',
  download: 'M10 3.5v9M6 8.5l4 4 4-4M4 16.5h12',
  calendar:
    'M4.5 5h11a1 1 0 0 1 1 1v9.5a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zM3.5 8.5h13M7 3v3.5M13 3v3.5',
} as const;

export type IconName = keyof typeof LINE_ICONS;

/** A simple line icon for what the nine brand icons do not cover. */
export function Icon({ name, size = 20 }: { name: IconName; size?: number }) {
  return (
    <svg
      className="icon line-icon"
      width={size}
      height={size}
      viewBox="0 0 20 20"
      aria-hidden="true"
      focusable="false"
    >
      <path d={LINE_ICONS[name]} />
    </svg>
  );
}
