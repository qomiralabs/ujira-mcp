// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import { describe, expect, it } from 'vitest';

import { tokenAmount } from '../money/index.js';
import { FeeTermsCommandError, parseFeeTermsCommand } from './fee-terms-cli.js';

const PRINCIPAL = '0b1f6a52-6f7c-4a3e-9d61-2f1c2b3a4d5e';
const PROJECT = '5a1e7c3d-1b2a-4c5d-8e9f-0a1b2c3d4e5f';

const base = [
  '--principal',
  PRINCIPAL,
  '--project',
  PROJECT,
  '--network',
  'stellar:pubnet',
  '--asset',
  'USDC',
  '--rate-bps',
  '90',
  '--operator',
  'ops-7',
];

describe('parseFeeTermsCommand', () => {
  it('reads a rate with no minimum or maximum as a minimum of zero', () => {
    expect(parseFeeTermsCommand(base)).toEqual({
      context: { principalId: PRINCIPAL, projectId: PROJECT },
      operator: 'ops-7',
      terms: {
        network: 'stellar:pubnet',
        rateBps: 90,
        minimum: tokenAmount(0n, 'USDC', 'stellar'),
        maximum: null,
      },
    });
  });

  it('reads the minimum, maximum, start and reference', () => {
    const command = parseFeeTermsCommand([
      ...base,
      '--min',
      '1000000',
      '--max',
      '50000000',
      '--from',
      '2027-01-01T00:00:00Z',
      '--reference',
      'agreement-2026-14',
    ]);
    expect(command.terms).toMatchObject({
      minimum: tokenAmount(1_000_000n, 'USDC', 'stellar'),
      maximum: tokenAmount(50_000_000n, 'USDC', 'stellar'),
      validFrom: new Date('2027-01-01T00:00:00Z'),
      reference: 'agreement-2026-14',
    });
  });

  it.each([
    ['a rate above 100', ['--rate-bps', '101']],
    ['a fractional rate', ['--rate-bps', '0.5']],
    ['a negative minimum', ['--min', '-1']],
    ['a decimal minimum', ['--min', '1.5']],
    ['a maximum below the minimum', ['--min', '10', '--max', '9']],
    ['an asset not on the network', ['--asset', 'EURC']],
    ['an operator given by name', ['--operator', 'Jane Doe']],
    ['an unknown option', ['--fee', '1']],
  ])('refuses %s', (_name, extra) => {
    const args = [...base];
    for (let i = 0; i < extra.length; i += 2) {
      const flag = extra[i] ?? '';
      const at = args.indexOf(flag);
      if (at === -1) args.push(flag, extra[i + 1] ?? '');
      else args[at + 1] = extra[i + 1] ?? '';
    }
    expect(() => parseFeeTermsCommand(args)).toThrow(FeeTermsCommandError);
  });

  it('refuses a command missing the operator', () => {
    expect(() => parseFeeTermsCommand(base.slice(0, -2))).toThrow(/operator/);
  });
});
