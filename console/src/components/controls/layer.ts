// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// What the dialogs and popups share: where a popup is drawn, which modal is on
// top, the rest of the page made inert under it, and the Tab order kept inside.

import { createContext, useContext, useRef } from 'react';

/**
 * Where a popup is drawn. An open dialog provides its own layer, so a list
 * opened inside it stays above it and outside the inert page.
 */
export const LayerContext = createContext<HTMLElement | null>(null);

export function useLayer(): HTMLElement {
  return useContext(LayerContext) ?? document.body;
}

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'iframe',
  '[tabindex]',
  '[contenteditable="true"]',
].join(',');

/** The elements Tab reaches inside `root`, in order. */
export function tabbables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (el) => el.tabIndex >= 0 && el.closest('[hidden], [inert]') === null,
  );
}

/** Keeps Tab and Shift+Tab inside `root`, wrapping at either end. */
export function trapTab(
  e: { key: string; shiftKey: boolean; preventDefault(): void },
  root: HTMLElement,
) {
  if (e.key !== 'Tab') return;
  const items = tabbables(root);
  const first = items[0];
  const last = items[items.length - 1];
  const active = document.activeElement;
  if (first === undefined || last === undefined) {
    e.preventDefault();
    root.focus();
    return;
  }
  const inside = active instanceof Node && root.contains(active);
  if (e.shiftKey && (!inside || active === first || active === root)) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && (!inside || active === last)) {
    e.preventDefault();
    first.focus();
  }
}

// The open modals, the top one last. Everything else in the body is inert
// while one is open, so neither a pointer nor a screen reader reaches it.
const stack: HTMLElement[] = [];
const wasInert = new Map<Element, boolean>();

function sync() {
  const top = stack[stack.length - 1];
  const root = document.documentElement;
  if (top === undefined) {
    for (const [el, inert] of wasInert) {
      if (inert) el.setAttribute('inert', '');
      else el.removeAttribute('inert');
    }
    wasInert.clear();
    root.classList.remove('modal-open');
    return;
  }
  for (const child of document.body.children) {
    if (!wasInert.has(child)) wasInert.set(child, child.hasAttribute('inert'));
    if (child === top) child.removeAttribute('inert');
    else child.setAttribute('inert', '');
  }
  root.classList.add('modal-open');
}

export function pushModal(el: HTMLElement) {
  stack.push(el);
  sync();
}

export function popModal(el: HTMLElement) {
  const at = stack.lastIndexOf(el);
  if (at !== -1) stack.splice(at, 1);
  sync();
}

export function isTopModal(el: HTMLElement): boolean {
  return stack[stack.length - 1] === el;
}

/**
 * Type ahead for a list: each key adds to what was typed in the last half
 * second, and the next label that starts with it is found. The same letter
 * pressed again steps through the labels that start with it.
 */
export function useTypeahead(): (key: string, labels: readonly string[], from: number) => number {
  const typed = useRef('');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  return (key, labels, from) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      typed.current = '';
    }, 500);
    const next = typed.current + key.toLowerCase();
    typed.current = next;
    const repeated = next.replaceAll(next.charAt(0), '') === '';
    const needle = repeated ? next.slice(0, 1) : next;
    const start = repeated ? from + 1 : Math.max(from, 0);
    const n = labels.length;
    for (let i = 0; i < n; i++) {
      const at = (start + i) % n;
      if ((labels[at] ?? '').toLowerCase().startsWith(needle)) return at;
    }
    return -1;
  };
}

/** A key that types a character, not one held with Ctrl, Alt or Meta. */
export function isPrintable(e: {
  key: string;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}) {
  return e.key.length === 1 && e.key !== ' ' && !e.ctrlKey && !e.altKey && !e.metaKey;
}
