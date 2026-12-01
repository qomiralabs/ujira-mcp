// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import { describe, expect, it } from 'vitest';

import { place } from './position';

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  };
}

const PHONE = { width: 375, height: 812 };
const DESK = { width: 1440, height: 900 };

describe('place', () => {
  it('opens under what opened it, at least as wide as it', () => {
    expect(
      place(rect(100, 100, 200, 40), { width: 150, height: 300 }, DESK, { matchWidth: true }),
    ).toEqual({ position: 'fixed', left: 100, top: 144, width: 200, maxHeight: 748 });
  });

  it('opens above when there is more room there', () => {
    const style = place(rect(100, 700, 200, 40), { width: 200, height: 400 }, DESK);
    expect(style.bottom).toBe(204);
    expect(style.top).toBeUndefined();
    expect(style.maxHeight).toBe(688);
  });

  it('keeps a popup inside the screen on a phone', () => {
    const style = place(rect(300, 100, 60, 40), { width: 316, height: 300 }, PHONE, {
      align: 'start',
    });
    expect(style.left).toBe(375 - 8 - 316);
    const end = place(rect(0, 100, 40, 40), { width: 220, height: 120 }, PHONE, { align: 'end' });
    expect(end.left).toBe(8);
  });

  it('never makes a popup wider than the screen', () => {
    const style = place(rect(10, 100, 355, 40), { width: 900, height: 100 }, PHONE, {
      matchWidth: true,
    });
    expect(style.width).toBe(359);
    expect(style.left).toBe(8);
  });

  it('sits along the bottom of a narrow screen when it fits neither way', () => {
    const anchor = rect(190, 330, 150, 40);
    expect(
      place(anchor, { width: 316, height: 500 }, PHONE, { align: 'start', sheetUnder: 560 }),
    ).toEqual({ position: 'fixed', left: 8, bottom: 8, width: 359, maxHeight: 796 });
    // Wide enough, it stays by its button and scrolls.
    expect(
      place(anchor, { width: 316, height: 500 }, { width: 768, height: 812 }, { sheetUnder: 560 })
        .top,
    ).toBe(374);
  });
});
