// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import { describe, expect, it } from 'vitest';

import { caseProblems, methodNames, registryProblems } from './cross-tenant.js';

const repositories = {
  payouts: { create: () => undefined, find: () => undefined, LIMIT: 10 },
  receipts: { list: () => undefined },
};

describe('the cross tenant case matrix', () => {
  it('lists every repository method, and nothing that is not a function', () => {
    expect(methodNames(repositories)).toEqual(['payouts.create', 'payouts.find', 'receipts.list']);
  });

  it('passes when every method has a case', () => {
    expect(caseProblems(repositories, ['payouts.create', 'payouts.find', 'receipts.list'])).toEqual(
      [],
    );
  });

  it('names a method with no case, and a case with no method', () => {
    expect(
      caseProblems(repositories, ['payouts.create', 'receipts.list', 'receipts.drop']),
    ).toEqual([
      'payouts.find has no cross-tenant case',
      'receipts.drop is not a repository method',
    ]);
  });
});

describe('the repository registry', () => {
  const payouts = { create: () => undefined };
  const receipts = { list: () => undefined };
  const sessions = { resolve: () => undefined };
  class LedgerError extends Error {}
  const modules = {
    payouts: { payouts, payoutRepositories: { payouts }, MAX: 3, STATUSES: ['queued'] },
    receipts: { receipts, LedgerError },
    sessions: { sessions },
  };
  const registry = {
    suites: { money: { payouts, receipts } },
    outside: { 'sessions#sessions': 'sealed' },
    notRepositories: { 'receipts#LedgerError': 'an error class' },
  };

  it('passes when every export is in a matrix or listed with a reason', () => {
    expect(registryProblems(modules, registry)).toEqual([]);
  });

  it('fails a new repository module no matrix takes', () => {
    const fresh = { list: () => undefined };
    expect(registryProblems({ ...modules, fresh: { fresh } }, registry)).toEqual([
      'fresh#fresh is a repository in no cross-tenant matrix',
    ]);
  });

  it('fails a new repository added to a module that is already registered', () => {
    const refunds = { create: () => undefined };
    expect(
      registryProblems({ ...modules, payouts: { ...modules.payouts, refunds } }, registry),
    ).toEqual(['payouts#refunds is a repository in no cross-tenant matrix']);
  });

  it('fails a repository written as a bare function', () => {
    const listRefunds = () => undefined;
    expect(registryProblems({ ...modules, refunds: { listRefunds } }, registry)).toEqual([
      'refunds#listRefunds is a function no list names; list it as no repository',
    ]);
  });

  it('fails a repository in two matrices, or in a matrix and outside tenancy', () => {
    expect(
      registryProblems(modules, {
        ...registry,
        suites: { money: { payouts, receipts }, again: { payouts } },
      }),
    ).toEqual(['payouts#payouts is in more than one matrix: money, again']);
    expect(
      registryProblems(modules, {
        ...registry,
        suites: { money: { payouts, receipts, sessions } },
      }),
    ).toEqual(['sessions#sessions is in a matrix and listed outside tenancy as well']);
  });

  it('fails an entry that names nothing, and a matrix entry no module exports', () => {
    const ghost = { read: () => undefined };
    expect(
      registryProblems(modules, {
        suites: { money: { payouts, receipts, ghost } },
        outside: { ...registry.outside, 'sessions#gone': 'removed' },
        notRepositories: registry.notRepositories,
      }),
    ).toEqual([
      'money.ghost is not exported from any repository module',
      'sessions#gone is listed but not exported',
    ]);
  });
});
