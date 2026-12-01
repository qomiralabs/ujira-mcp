// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Breaks the native control rule on purpose, once per line, so the lint test
// can prove each part of it fires. Never imported.

export function Broken() {
  window.alert('Saved');
  if (!confirm('Sure?')) return null;
  const name = prompt('Name?');
  const picker = document.createElement('select');
  picker.showPicker();
  const input = document.createElement('input');
  input.type = 'date';
  document.body.innerHTML = '<dialog open>Hi</dialog>';
  return (
    <form>
      <select aria-label="Fruit">
        <option>Apple</option>
      </select>
      <input type="date" aria-label="From" />
      <input type="time" aria-label="At" />
      <input type="datetime-local" aria-label="When" />
      <input type="month" aria-label="Month" />
      <input type="week" aria-label="Week" />
      <input list="names" aria-label={name ?? ''} />
      <datalist id="names" />
      <dialog open />
    </form>
  );
}
