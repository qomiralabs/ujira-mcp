// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Breaks the native control rule on purpose, once per line, so the lint test
// can prove each part of it fires. Never imported.

import { html, type TemplateResult } from 'lit';

export function broken(): TemplateResult {
  window.alert('Saved');
  if (!confirm('Sure?')) return html``;
  const name = prompt('Name?') ?? '';
  const picker = document.createElement('dialog');
  picker.showModal();
  const input = document.createElement('input');
  input.type = 'time';
  return html`<form>
    <select aria-label=${name}></select>
    <input type="date" aria-label=${name} />
    <datalist id="names"></datalist>
  </form>`;
}
