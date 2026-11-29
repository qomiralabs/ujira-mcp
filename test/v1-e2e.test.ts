// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The pieces of the nightly testnet run that need no server: which settings
// are missing, the /v1 client against a fake fetch, waiting, and the evidence
// file, which must refuse anything that is not a public id or hash.

import { randomBytes } from 'node:crypto';

import { Keypair } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';

import {
  ALL_SECRET_NAMES,
  ApiFailure,
  assertPublicOnly,
  EvidenceRefused,
  evidenceText,
  horizonAmount,
  horizonMinor,
  isNetworkFailure,
  missingSettings,
  payoutVerdict,
  READ_ATTEMPTS,
  READ_RETRY_MS,
  reasonOf,
  retryNetwork,
  sessionCookieFrom,
  V1Client,
  waitFor,
  WaitStopped,
  WaitTimeout,
  type Clock,
  type Fetch,
} from '../examples/v1-e2e-lib.js';

function fakeClock(): Clock & { slept: number[] } {
  let now = 0;
  const slept: number[] = [];
  return {
    slept,
    now: () => now,
    sleep: (ms) => {
      slept.push(ms);
      now += ms;
      return Promise.resolve();
    },
  };
}

describe('missingSettings', () => {
  it('names what is unset or blank, never a value', () => {
    const env = {
      UJIRA_AGENT_SECRET: 'a value that must not come back',
      UJIRA_EXECUTOR_SECRET: '  ',
      UJIRA_FEE_SPONSOR_SECRET: '',
    };
    const missing = missingSettings(env, ALL_SECRET_NAMES);
    expect(missing).toEqual([
      'UJIRA_EXECUTOR_SECRET',
      'UJIRA_FEE_SPONSOR_SECRET',
      'UJIRA_KEY_ENCRYPTION_KEY',
      'UJIRA_TREASURY_SECRET',
    ]);
    expect(missing.join()).not.toContain('must not come back');
  });

  it('lists the five secrets of the testnet-nightly environment', () => {
    expect([...ALL_SECRET_NAMES].sort()).toEqual([
      'UJIRA_AGENT_SECRET',
      'UJIRA_EXECUTOR_SECRET',
      'UJIRA_FEE_SPONSOR_SECRET',
      'UJIRA_KEY_ENCRYPTION_KEY',
      'UJIRA_TREASURY_SECRET',
    ]);
  });
});

describe('sessionCookieFrom', () => {
  it('finds the session cookie among others', () => {
    expect(
      sessionCookieFrom([
        'other=1; Path=/',
        'ujira_session=abc.def; Path=/v1; HttpOnly; Secure; SameSite=Lax',
      ]),
    ).toBe('abc.def');
  });

  it('is undefined without one, or with an empty one', () => {
    expect(sessionCookieFrom([])).toBeUndefined();
    expect(sessionCookieFrom(['ujira_session=; Max-Age=0'])).toBeUndefined();
    expect(sessionCookieFrom(['ujira_sessionx=abc'])).toBeUndefined();
  });
});

interface Seen {
  url: string;
  init: RequestInit;
}

function fakeFetch(answer: { status: number; body?: unknown; cookies?: string[] }): {
  fetcher: Fetch;
  seen: Seen[];
} {
  const seen: Seen[] = [];
  return {
    seen,
    fetcher: (url, init) => {
      seen.push({ url, init });
      const headers = new Headers();
      for (const c of answer.cookies ?? []) headers.append('set-cookie', c);
      return Promise.resolve(
        new Response(answer.body === undefined ? '' : JSON.stringify(answer.body), {
          status: answer.status,
          headers,
        }),
      );
    },
  };
}

const headersOf = (s: Seen | undefined) => (s?.init.headers ?? {}) as Record<string, string>;

describe('V1Client', () => {
  it('sends a session with its cookie, the app origin and the project', async () => {
    const { fetcher, seen } = fakeFetch({ status: 201, body: { ok: true } });
    const api = new V1Client('http://127.0.0.1:8080/', fetcher);
    const json = await api.call('POST', '/v1/api-keys', {
      session: { cookie: 'c1', project: 'p1' },
      body: { name: 'x' },
      idempotencyKey: 'k1',
    });
    expect(json).toEqual({ ok: true });
    expect(seen[0]?.url).toBe('http://127.0.0.1:8080/v1/api-keys');
    expect(headersOf(seen[0])).toMatchObject({
      origin: 'http://127.0.0.1:8080',
      cookie: 'ujira_session=c1',
      'ujira-project': 'p1',
      'content-type': 'application/json',
      'idempotency-key': 'k1',
    });
    expect(seen[0]?.init.body).toBe('{"name":"x"}');
  });

  it('sends a key as a Bearer token with no Origin, as a platform server does', async () => {
    const { fetcher, seen } = fakeFetch({ status: 200, body: {} });
    await new V1Client('http://127.0.0.1:8080', fetcher).call('GET', '/v1/payouts', {
      key: 'ujk_test_x',
    });
    const headers = headersOf(seen[0]);
    expect(headers['authorization']).toBe('Bearer ujk_test_x');
    expect(headers['origin']).toBeUndefined();
    expect(headers['cookie']).toBeUndefined();
    expect(seen[0]?.init.body).toBeUndefined();
  });

  it('sends the origin on a sign in call, which carries no credential yet', async () => {
    const { fetcher, seen } = fakeFetch({
      status: 200,
      body: {},
      cookies: ['ujira_session=s1; Path=/v1'],
    });
    const answer = await new V1Client('http://127.0.0.1:8080', fetcher).raw(
      'POST',
      '/v1/auth/session',
      { body: {} },
    );
    expect(headersOf(seen[0])['origin']).toBe('http://127.0.0.1:8080');
    expect(sessionCookieFrom(answer.cookies)).toBe('s1');
  });

  it('throws the error code and status, without the query string', async () => {
    const { fetcher } = fakeFetch({
      status: 404,
      body: { error: { code: 'NOT_FOUND', message: 'No such payout' } },
    });
    const failure = await new V1Client('http://127.0.0.1:8080', fetcher)
      .call('GET', '/v1/receipts?mandateId=x', { key: 'k' })
      .catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(ApiFailure);
    expect(failure).toMatchObject({ status: 404, code: 'NOT_FOUND' });
    expect((failure as Error).message).toBe('NOT_FOUND (HTTP 404) from GET /v1/receipts');
  });

  const unavailable = { error: { code: 'CHAIN_UNAVAILABLE', message: 'try again' } };

  function sequence(statuses: number[]): { fetcher: Fetch; calls: () => number } {
    let calls = 0;
    return {
      calls: () => calls,
      fetcher: () => {
        const status = statuses[Math.min(calls, statuses.length - 1)] ?? 500;
        calls += 1;
        return Promise.resolve(
          new Response(JSON.stringify(status === 503 ? unavailable : { ok: true }), { status }),
        );
      },
    };
  }

  it('asks a read again after a 503, waiting longer each time', async () => {
    const clock = fakeClock();
    const { fetcher, calls } = sequence([503, 503, 200]);
    const api = new V1Client('http://127.0.0.1:8080', fetcher, 1_000, clock);
    expect(await api.call('GET', '/v1/mandates/x', { key: 'k' })).toEqual({ ok: true });
    expect(calls()).toBe(3);
    expect(clock.slept).toEqual([READ_RETRY_MS, 2 * READ_RETRY_MS]);
  });

  it('gives up on a read after its attempts, with the code', async () => {
    const { fetcher, calls } = sequence([503]);
    const api = new V1Client('http://127.0.0.1:8080', fetcher, 1_000, fakeClock());
    await expect(api.call('GET', '/v1/mandates/x', { key: 'k' })).rejects.toMatchObject({
      status: 503,
      code: 'CHAIN_UNAVAILABLE',
    });
    expect(calls()).toBe(READ_ATTEMPTS);
  });

  it('never sends a write twice', async () => {
    const { fetcher, calls } = sequence([503, 200]);
    const api = new V1Client('http://127.0.0.1:8080', fetcher, 1_000, fakeClock());
    await expect(api.call('POST', '/v1/payouts', { key: 'k', body: {} })).rejects.toMatchObject({
      status: 503,
    });
    expect(calls()).toBe(1);
  });

  it('reads an answer that is not JSON as UNKNOWN', async () => {
    const fetcher: Fetch = () => Promise.resolve(new Response('bad gateway', { status: 502 }));
    await expect(
      new V1Client('http://127.0.0.1:8080', fetcher).call('GET', '/healthz'),
    ).rejects.toMatchObject({ status: 502, code: 'UNKNOWN' });
  });
});

describe('waitFor', () => {
  it('reads until done, sleeping between reads', async () => {
    const clock = fakeClock();
    const values = ['queued', 'submitting', 'paid'];
    const got = await waitFor({
      what: 'paid',
      read: () => Promise.resolve(values.shift() ?? 'none'),
      judge: (s) => payoutVerdict(s, 'paid'),
      describe: (s) => s,
      timeoutMs: 60_000,
      intervalMs: 5_000,
      clock,
    });
    expect(got).toBe('paid');
    expect(clock.slept).toEqual([5_000, 5_000]);
  });

  it('stops at once on a status that will never be the target', async () => {
    await expect(
      waitFor({
        what: 'paid',
        read: () => Promise.resolve('blocked'),
        judge: (s) => payoutVerdict(s, 'paid'),
        describe: (s) => s,
        timeoutMs: 60_000,
        intervalMs: 5_000,
        clock: fakeClock(),
      }),
    ).rejects.toBeInstanceOf(WaitStopped);
  });

  it('gives up after the time limit with the last value seen', async () => {
    const failure = await waitFor({
      what: 'paid',
      read: () => Promise.resolve('pending_approval'),
      judge: (s) => payoutVerdict(s, 'paid'),
      describe: (s) => s,
      timeoutMs: 20_000,
      intervalMs: 5_000,
      clock: fakeClock(),
    }).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(WaitTimeout);
    expect((failure as Error).message).toContain('pending_approval');
  });
});

describe('retryNetwork', () => {
  const dropped = () => new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });

  it('tries again after a dropped connection, then answers', async () => {
    const clock = fakeClock();
    let calls = 0;
    const got = await retryNetwork(
      () => {
        calls += 1;
        return calls < 3 ? Promise.reject(dropped()) : Promise.resolve('ok');
      },
      4,
      clock,
    );
    expect(got).toBe('ok');
    expect(clock.slept).toEqual([3_000, 6_000]);
  });

  it('gives up after its attempts with the last failure', async () => {
    let calls = 0;
    const failure = await retryNetwork(
      () => {
        calls += 1;
        return Promise.reject(dropped());
      },
      3,
      fakeClock(),
    ).catch((e: unknown) => e);
    expect(calls).toBe(3);
    expect(reasonOf(failure)).toBe('fetch failed (ECONNRESET)');
  });

  it('never repeats a request that got an answer', async () => {
    let calls = 0;
    const answered = Object.assign(new Error('Request failed with status code 400'), {
      response: { status: 400 },
    });
    await expect(
      retryNetwork(
        () => {
          calls += 1;
          return Promise.reject(answered);
        },
        4,
        fakeClock(),
      ),
    ).rejects.toBe(answered);
    expect(calls).toBe(1);
  });

  it('knows a network failure from anything else', () => {
    expect(isNetworkFailure(dropped())).toBe(true);
    expect(isNetworkFailure(new DOMException('late', 'TimeoutError'))).toBe(true);
    expect(isNetworkFailure(Object.assign(new Error('x'), { code: 'EAI_AGAIN' }))).toBe(true);
    expect(isNetworkFailure(new Error('check failed: something'))).toBe(false);
    expect(isNetworkFailure(new TypeError('not a function'))).toBe(false);
    expect(isNetworkFailure('fetch failed')).toBe(false);
    expect(reasonOf('x')).toBe('failed');
  });
});

describe('payoutVerdict', () => {
  it('waits through the moving statuses and stops on the unpaid endings', () => {
    for (const s of ['queued', 'submitting', 'pending_approval', 'approved', 'settling']) {
      expect(payoutVerdict(s, 'paid')).toBe('wait');
    }
    for (const s of ['blocked', 'rejected', 'cancelled', 'failed', 'needs_attention']) {
      expect(payoutVerdict(s, 'paid')).toBe('stop');
    }
    expect(payoutVerdict('pending_approval', 'pending_approval')).toBe('done');
  });
});

describe('the evidence file', () => {
  const good = {
    network: 'testnet',
    run: 'rmabc123',
    startedAt: '2026-11-29T05:00:00.000Z',
    principal: Keypair.random().publicKey(),
    mandate: {
      id: '0b9c6d7e-1f2a-4b3c-8d4e-5f6a7b8c9d0e',
      contractId: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4',
    },
    payouts: [{ name: 'small', amount: '5000000', verified: true, receiptId: null }],
    transactions: [{ step: 'create_mandate', hash: randomBytes(32).toString('hex') }],
    count: 2,
  };

  it('takes ids, hashes, addresses, times, amounts and short words', () => {
    expect(() => {
      assertPublicOnly(good);
    }).not.toThrow();
    expect(JSON.parse(evidenceText(good))).toEqual(good);
  });

  const refused: [string, unknown][] = [
    ['a Stellar secret seed', Keypair.random().secret()],
    ['an API key', `ujk_test_${'a'.repeat(16)}_${'b'.repeat(59)}`],
    ['a database URL', 'postgresql://ujira_app:pw@127.0.0.1:5432/ujira'],
    ['a base64 key', randomBytes(32).toString('base64')],
    ['a sentence', 'Bearer something'],
    ['a fraction', 1.5],
  ];
  for (const [what, value] of refused) {
    it(`refuses ${what}, without repeating it`, () => {
      const failure = (() => {
        try {
          evidenceText({ ...good, payouts: [{ leaked: value }] });
          return undefined;
        } catch (error) {
          return error;
        }
      })();
      expect(failure).toBeInstanceOf(EvidenceRefused);
      expect((failure as Error).message).toBe(
        'evidence refused: $.payouts[0].leaked is not a public id, hash or word',
      );
    });
  }

  it('refuses a key that is not a plain name', () => {
    expect(() => {
      assertPublicOnly({ 'S secret': 1 });
    }).toThrow(EvidenceRefused);
  });

  it('refuses values JSON would not keep', () => {
    expect(() => {
      assertPublicOnly({ when: undefined });
    }).toThrow(EvidenceRefused);
  });
});

describe('Horizon amounts', () => {
  it('reads and writes seven decimals exactly', () => {
    expect(horizonMinor('2.5000000')).toBe(25_000_000n);
    expect(horizonMinor('0.0000001')).toBe(1n);
    expect(horizonMinor('3840')).toBe(38_400_000_000n);
    expect(horizonAmount(25_000_000n)).toBe('2.5000000');
    expect(horizonAmount(1n)).toBe('0.0000001');
  });

  it('refuses what is not a balance, and a negative amount', () => {
    expect(() => horizonMinor('-1.0')).toThrow();
    expect(() => horizonMinor('1.00000001')).toThrow();
    expect(() => horizonAmount(-1n)).toThrow(RangeError);
  });
});
