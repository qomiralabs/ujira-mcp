// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The policy expression reader the catalog check rests on, against the forms
// Postgres deparses policies into.

import { describe, expect, it } from 'vitest';

import { conjunctsOf } from './catalog.js';

describe('conjunctsOf', () => {
  it('splits the tenant template into its conjuncts, without the schema', () => {
    expect(
      conjunctsOf(
        '((principal_id = ujira.current_principal_id()) AND (ujira.project_scope_all() OR (project_id = ujira.current_project_id())))',
      ),
    ).toEqual([
      'principal_id = current_principal_id()',
      'project_scope_all() OR (project_id = current_project_id())',
    ]);
  });

  it('reads one comparison as one conjunct, with or without parentheses', () => {
    expect(conjunctsOf('(principal_id = ujira.current_principal_id())')).toEqual([
      'principal_id = current_principal_id()',
    ]);
    expect(conjunctsOf('principal_id = current_principal_id()')).toEqual([
      'principal_id = current_principal_id()',
    ]);
  });

  it('keeps a top level OR whole, so none of its parts counts on its own', () => {
    expect(
      conjunctsOf(
        '((principal_id = ujira.current_principal_id()) OR (project_id = ujira.current_project_id()))',
      ),
    ).toEqual(['(principal_id = current_principal_id()) OR (project_id = current_project_id())']);
  });

  it('does not split inside a quoted string or a nested group', () => {
    expect(
      conjunctsOf("((note = 'a AND b') AND ((x = 1) OR (y = 2)) AND (principal_id = z()))"),
    ).toEqual(["note = 'a AND b'", '(x = 1) OR (y = 2)', 'principal_id = z()']);
  });

  it('does not take two groups side by side for one wrapped group', () => {
    expect(conjunctsOf('(a = 1) AND (b = 2)')).toEqual(['a = 1', 'b = 2']);
    expect(conjunctsOf('(a = 1) OR (b = 2)')).toEqual(['(a = 1) OR (b = 2)']);
  });

  it('reads true as the one conjunct it is', () => {
    expect(conjunctsOf('true')).toEqual(['true']);
  });
});
