// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The dashboard (console/) and the widget (embed/) draw every dropdown, date
// picker and dialog in the brand. These rules refuse the browser's own
// versions: a native select, datalist or dialog element, a date or time
// input, the picker and modal calls behind them, and alert, confirm and
// prompt. Each package's lint config spreads them in, and its lint test lints
// a fixture that breaks every one of them.
//
// A later flat config entry replaces a rule for the files it matches, so an
// entry that sets no-restricted-syntax, no-restricted-globals or
// no-restricted-properties for the same files must spread these in too.

const MESSAGE =
  'Use the branded control, not the browser default: no native select, datalist, dialog, date or time input, alert, confirm or prompt.';

const POPUP_DIALOGS = ['alert', 'confirm', 'prompt'];

// esquery ends a regex at the first slash, so none of these contain one.
const ELEMENTS = '^(select|datalist|dialog)$';
const DATE_TYPES = '^(date|time|datetime-local|month|week)$';
const MARKUP =
  '<(select|datalist|dialog)[\\s>]|type=["\']?(date|time|datetime-local|month|week)["\'\\s>]';

/** Native controls written as JSX or built from script. */
export const NATIVE_CONTROL_SYNTAX = [
  { selector: `JSXOpeningElement[name.name=/${ELEMENTS}/]`, message: MESSAGE },
  {
    selector: `JSXOpeningElement[name.name='input'] > JSXAttribute[name.name='type'][value.value=/${DATE_TYPES}/i]`,
    message: MESSAGE,
  },
  // A list attribute ties an input to a datalist's suggestions.
  {
    selector: "JSXOpeningElement[name.name='input'] > JSXAttribute[name.name='list']",
    message: MESSAGE,
  },
  {
    selector: `CallExpression[callee.property.name='createElement'][arguments.0.value=/${ELEMENTS}/i]`,
    message: MESSAGE,
  },
  {
    selector: `AssignmentExpression[left.property.name='type'][right.value=/${DATE_TYPES}/i]`,
    message: MESSAGE,
  },
  {
    selector: 'CallExpression[callee.property.name=/^(showModal|showPicker)$/]',
    message: MESSAGE,
  },
];

/**
 * Native controls written as markup in a string or a template, as a Lit
 * template or innerHTML would. Tests may name them in a query, so these apply
 * to source files only.
 */
export const NATIVE_MARKUP_SYNTAX = [
  { selector: `TemplateElement[value.raw=/${MARKUP}/i]`, message: MESSAGE },
  { selector: `Literal[value=/${MARKUP}/i]`, message: MESSAGE },
];

export const NATIVE_DIALOG_GLOBALS = POPUP_DIALOGS.map((name) => ({ name, message: MESSAGE }));

export const NATIVE_DIALOG_PROPERTIES = ['window', 'globalThis', 'self', 'top', 'parent'].flatMap(
  (object) => POPUP_DIALOGS.map((property) => ({ object, property, message: MESSAGE })),
);

/** The rules for source files, and the lighter set for tests. */
export function nativeControlRules({ test = false } = {}) {
  return {
    'no-restricted-syntax': [
      'error',
      ...NATIVE_CONTROL_SYNTAX,
      ...(test ? [] : NATIVE_MARKUP_SYNTAX),
    ],
    'no-restricted-globals': ['error', ...NATIVE_DIALOG_GLOBALS],
    'no-restricted-properties': ['error', ...NATIVE_DIALOG_PROPERTIES],
  };
}
