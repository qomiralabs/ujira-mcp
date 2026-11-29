// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import { describe, expect, it } from 'vitest';

import {
  ApiProblem,
  ApiUnreachable,
  httpClient,
  isExpiry,
  problemOf,
  referenceOf,
} from './client.js';
import { WalletChallenge } from './wallet-proof.js';

interface Sent {
  url: string;
  method: string;
  headers: Headers;
  body: unknown;
  credentials: RequestCredentials | undefined;
}

function server(status: number, answer: unknown): { sent: Sent[]; fetch: typeof fetch } {
  const sent: Sent[] = [];
  const fake = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    sent.push({
      url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      credentials: init?.credentials,
    });
    const body = typeof answer === 'string' ? answer : JSON.stringify(answer);
    return Promise.resolve(new Response(body, { status }));
  };
  return { sent, fetch: fake };
}

const SESSION = {
  recipientId: 'r-1',
  network: 'stellar:testnet',
  methods: ['stellar_wallet', 'mobile_money'],
  neverPayable: [],
  somethingAddedLater: true,
};

async function rejection(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
  } catch (error) {
    return error;
  }
  throw new Error('it did not reject');
}

describe('the HTTP client', () => {
  it('sends the embed token, never cookies, and reads the session leniently', async () => {
    const { sent, fetch } = server(200, SESSION);
    const client = httpClient({ baseUrl: 'https://ujira.co/', token: 'ujes_test_1', fetch });
    const session = await client.session();
    expect(session).toEqual({
      recipientId: 'r-1',
      network: 'stellar:testnet',
      methods: ['stellar_wallet', 'mobile_money'],
      neverPayable: [],
    });
    expect(sent[0]?.url).toBe('https://ujira.co/v1/embed/onboarding');
    expect(sent[0]?.headers.get('authorization')).toBe('Bearer ujes_test_1');
    expect(sent[0]?.credentials).toBe('omit');
  });

  it('sends only the fields the live route takes, and never a memo', async () => {
    const { sent, fetch } = server(201, { id: 'm-1', method: 'stellar_wallet', status: 'active' });
    const client = httpClient({ baseUrl: 'https://ujira.co', token: 't', fetch });
    await client.addMethod('r/1', {
      method: 'stellar_wallet',
      destination: { network: 'stellar:testnet', address: 'GABC', memo: '7', extra: 1 } as never,
      extra: true,
    } as never);
    expect(sent[0]?.url).toBe('https://ujira.co/v1/embed/recipients/r%2F1/methods');
    expect(sent[0]?.method).toBe('POST');
    expect(sent[0]?.headers.get('content-type')).toBe('application/json');
    expect(sent[0]?.body).toEqual({
      method: 'stellar_wallet',
      destination: { network: 'stellar:testnet', address: 'GABC' },
    });
  });

  it('reads the saved wallet as the live route answers it', async () => {
    const answer = {
      id: '5a1e0c3b-8d2f-4f6a-9b1c-2e3d4f5a6b7c',
      method: 'stellar_wallet',
      status: 'active',
    };
    const { fetch } = server(201, answer);
    const client = httpClient({ baseUrl: 'https://ujira.co', token: 't', fetch });
    await expect(
      client.addMethod('r', {
        method: 'stellar_wallet',
        destination: { network: 'stellar:testnet', address: 'GABC' },
      }),
    ).resolves.toEqual(answer);
  });

  it('calls the challenge and proof routes for the saved method', async () => {
    const challenge = { challengeId: 'c', message: 'm', nonce: 'n', expiresAt: 'e' };
    const asked = server(201, challenge);
    const client = httpClient({ baseUrl: 'https://ujira.co', token: 't', fetch: asked.fetch });
    await expect(client.createWalletChallenge('r', 'm-1')).resolves.toEqual(challenge);
    expect(asked.sent[0]?.url).toBe(
      'https://ujira.co/v1/embed/recipients/r/methods/m-1/wallet-challenges',
    );
    const proved = server(201, { verificationId: 'v', level: 'wallet_signature' });
    const again = httpClient({ baseUrl: 'https://ujira.co', token: 't', fetch: proved.fetch });
    await again.submitWalletProof('r', 'm-1', {
      challengeId: 'c',
      message: 'm',
      nonce: 'n',
      signature: 's',
    });
    expect(proved.sent[0]?.url).toBe(
      'https://ujira.co/v1/embed/recipients/r/methods/m-1/wallet-proofs',
    );
    expect(proved.sent[0]?.body).toEqual({
      challengeId: 'c',
      message: 'm',
      nonce: 'n',
      signature: 's',
    });
  });

  it('turns the error envelope into a problem with the status, code and reason', async () => {
    const { fetch } = server(422, {
      error: {
        code: 'DESTINATION_NOT_RECEIVABLE',
        message: 'No trustline',
        reason: 'NO_TRUSTLINE',
        requestId: 'req_1',
      },
    });
    const client = httpClient({ baseUrl: 'https://ujira.co', token: 't', fetch });
    const error = await rejection(client.session());
    expect(error).toBeInstanceOf(ApiProblem);
    expect(problemOf(error)).toEqual({
      status: 422,
      code: 'DESTINATION_NOT_RECEIVABLE',
      reason: 'NO_TRUSTLINE',
      requestId: 'req_1',
    });
    expect(isExpiry(error)).toBe(false);
    expect(referenceOf(error)).toBe('req_1');
    expect(referenceOf(new ApiUnreachable('offline'))).toBe('');
  });

  it('reads the live envelope for a refused address, with its reason and reference', async () => {
    const { fetch } = server(422, {
      error: {
        code: 'DESTINATION_INVALID',
        message: 'This address cannot be paid',
        requestId: '0b5e2c1a-7d4f-4e8b-9a61-3c2f8d0e5b17',
        reason: 'MEMO_UNSUPPORTED',
      },
    });
    const client = httpClient({ baseUrl: 'https://ujira.co', token: 't', fetch });
    const error = await rejection(
      client.addMethod('r', {
        method: 'stellar_wallet',
        destination: { network: 'stellar:testnet', address: 'GABC' },
      }),
    );
    expect(problemOf(error)).toEqual({
      status: 422,
      code: 'DESTINATION_INVALID',
      reason: 'MEMO_UNSUPPORTED',
      requestId: '0b5e2c1a-7d4f-4e8b-9a61-3c2f8d0e5b17',
    });
  });

  it('reads how long to wait from Retry-After, and only a plain count of seconds', async () => {
    const limited =
      (retryAfter: string): typeof fetch =>
      () =>
        Promise.resolve(
          new Response(JSON.stringify({ error: { code: 'RATE_LIMITED', requestId: 'r-429' } }), {
            status: 429,
            headers: { 'retry-after': retryAfter },
          }),
        );
    const waits: unknown[] = [];
    // A wait of more than an hour is not one a person sits through, so it
    // reads as a plain "try again" rather than a count nobody will watch.
    const headers = ['30', ' 7 ', '3600', '3601', '0', '-3', '1.5', 'Wed, 21 Oct 2026', ''];
    for (const header of headers) {
      const client = httpClient({
        baseUrl: 'https://ujira.co',
        token: 't',
        fetch: limited(header),
      });
      waits.push(problemOf(await rejection(client.session()))?.retryAfterSeconds);
    }
    expect(waits).toEqual([30, 7, 3600, ...headers.slice(3).map(() => undefined)]);
    const client = httpClient({ baseUrl: 'https://ujira.co', token: 't', fetch: limited('30') });
    expect(problemOf(await rejection(client.session()))).toEqual({
      status: 429,
      code: 'RATE_LIMITED',
      requestId: 'r-429',
      retryAfterSeconds: 30,
    });
  });

  it('reads a 401 as an expired token', async () => {
    const { fetch } = server(401, { error: { code: 'TOKEN_INVALID', message: 'no' } });
    const client = httpClient({ baseUrl: 'https://ujira.co', token: 't', fetch });
    expect(isExpiry(await rejection(client.session()))).toBe(true);
  });

  it('refuses an answer outside the contract, and an error without the envelope', async () => {
    const wrong = server(200, { recipientId: 'r' });
    const client = httpClient({ baseUrl: 'https://ujira.co', token: 't', fetch: wrong.fetch });
    expect(await rejection(client.session())).toBeInstanceOf(ApiUnreachable);
    const html = server(502, '<html>Bad gateway</html>');
    const other = httpClient({ baseUrl: 'https://ujira.co', token: 't', fetch: html.fetch });
    expect(await rejection(other.session())).toBeInstanceOf(ApiUnreachable);
  });

  it('says so when the request never reached UJIRA', async () => {
    const offline = (() => Promise.reject(new TypeError('Failed to fetch'))) as typeof fetch;
    const client = httpClient({ baseUrl: 'https://ujira.co', token: 't', fetch: offline });
    expect(await rejection(client.session())).toBeInstanceOf(ApiUnreachable);
  });
});

describe('the contract', () => {
  it('refuses empty and oversized text', () => {
    expect(
      WalletChallenge.safeParse({ challengeId: '', message: 'm', nonce: 'n', expiresAt: 'e' })
        .success,
    ).toBe(false);
    expect(
      WalletChallenge.safeParse({
        challengeId: 'c',
        message: 'x'.repeat(4_097),
        nonce: 'n',
        expiresAt: 'e',
      }).success,
    ).toBe(false);
  });
});
