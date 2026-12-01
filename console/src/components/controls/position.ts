// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import { useLayoutEffect, useState, type CSSProperties, type RefObject } from 'react';

const EDGE = 8;
const GAP = 4;

export interface PlaceOptions {
  /** Line the popup up with the start or the end of what opened it. */
  readonly align?: 'start' | 'end';
  /** As wide as what opened it, at least. */
  readonly matchWidth?: boolean;
  readonly maxHeight?: number;
  /**
   * On a screen narrower than this, a popup that fits neither below nor
   * above sits along the bottom edge instead, as wide as the screen.
   */
  readonly sheetUnder?: number;
}

/**
 * Where a popup goes: under what opened it, or above when there is more room
 * there, and always inside the screen, so a phone never has to scroll to it.
 */
export function place(
  anchor: DOMRect,
  pop: { width: number; height: number },
  view: { width: number; height: number },
  options: PlaceOptions = {},
): CSSProperties {
  const room = view.width - EDGE * 2;
  const width = Math.min(
    options.matchWidth === true ? Math.max(anchor.width, pop.width) : pop.width,
    room,
  );
  const wanted = options.align === 'end' ? anchor.right - width : anchor.left;
  const left = Math.max(EDGE, Math.min(wanted, view.width - EDGE - width));
  const below = view.height - anchor.bottom - GAP - EDGE;
  const above = anchor.top - GAP - EDGE;
  const tallest = options.maxHeight ?? Infinity;
  const height = Math.min(pop.height, tallest);
  if (
    options.sheetUnder !== undefined &&
    view.width < options.sheetUnder &&
    height > Math.max(below, above)
  ) {
    return {
      position: 'fixed',
      left: EDGE,
      bottom: EDGE,
      width: room,
      maxHeight: view.height - EDGE * 2,
    };
  }
  const down = below >= height || below >= above;
  const maxHeight = Math.max(Math.min(tallest, down ? below : above), 120);
  const style: CSSProperties = { position: 'fixed', left, maxHeight };
  if (options.matchWidth === true) style.width = width;
  else style.maxWidth = room;
  if (down) style.top = anchor.bottom + GAP;
  else style.bottom = view.height - anchor.top + GAP;
  return style;
}

// Before it is measured the popup is see-through but still there, so focus
// can move into it in the same moment it opens.
const HIDDEN: CSSProperties = { position: 'fixed', top: 0, left: 0, opacity: 0 };

/** Keeps an open popup placed against what opened it while the page scrolls or resizes. */
export function usePlacement(
  open: boolean,
  anchor: RefObject<HTMLElement | null>,
  pop: RefObject<HTMLElement | null>,
  options: PlaceOptions = {},
): CSSProperties {
  const [style, setStyle] = useState<CSSProperties>(HIDDEN);
  const { align, matchWidth, maxHeight, sheetUnder } = options;
  useLayoutEffect(() => {
    if (!open) {
      setStyle(HIDDEN);
      return;
    }
    const update = () => {
      const a = anchor.current;
      const p = pop.current;
      if (a === null || p === null) return;
      const view = {
        width: document.documentElement.clientWidth || window.innerWidth,
        height: window.innerHeight,
      };
      const opts: PlaceOptions = {
        ...(align === undefined ? {} : { align }),
        ...(matchWidth === undefined ? {} : { matchWidth }),
        ...(maxHeight === undefined ? {} : { maxHeight }),
        ...(sheetUnder === undefined ? {} : { sheetUnder }),
      };
      setStyle(
        place(
          a.getBoundingClientRect(),
          { width: p.offsetWidth, height: p.scrollHeight },
          view,
          opts,
        ),
      );
    };
    update();
    const onScroll = (e: Event) => {
      // The list scrolling itself does not move it.
      if (e.target instanceof Node && pop.current?.contains(e.target) === true) return;
      update();
    };
    window.addEventListener('scroll', onScroll, { passive: true, capture: true });
    window.addEventListener('resize', update);
    return () => {
      window.removeEventListener('scroll', onScroll, { capture: true });
      window.removeEventListener('resize', update);
    };
  }, [open, anchor, pop, align, matchWidth, maxHeight, sheetUnder]);
  return style;
}
