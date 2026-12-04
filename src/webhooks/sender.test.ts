// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The sender against real local servers. A receiver on this host is exactly
// what production refuses, so these tests name a made up host, resolve it to
// the loopback server themselves, and lift the address check only where the
// test is about something else.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import type { Resolver } from './address-guard.js';
import { createWebhookSender, USER_AGENT } from './sender.js';

interface Received {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly headers: IncomingMessage['headers'];
  readonly body: string;
}

const servers: Server[] = [];

async function receiver(
  answer: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<{ port: number; received: Received[] }> {
  const received: Received[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8');
    });
    request.on('end', () => {
      received.push({ method: request.method, url: request.url, headers: request.headers, body });
      answer(request, response);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { port: (server.address() as AddressInfo).port, received };
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => {
            resolve();
          });
        }),
    ),
  );
});

const loopback: Resolver = () => Promise.resolve([{ address: '127.0.0.1', family: 4 }]);

// For tests about something other than the address check.
const local = { resolver: loopback, allowHttp: true, blocked: () => false } as const;

const request = (port: number, path = '/hook') => ({
  url: `http://hooks.example.test:${String(port)}${path}`,
  headers: { 'ujira-event-id': 'evt_1' },
  body: '{"id":"evt_1"}',
});

describe('the webhook sender', () => {
  it('posts the body and headers to the address it checked, under the name in the URL', async () => {
    const { port, received } = await receiver((_, response) => {
      response.writeHead(204).end();
    });
    const result = await createWebhookSender(local).send(request(port, '/hook?a=1'));
    expect(result).toMatchObject({ kind: 'answered', status: 204, truncated: false });
    expect(received).toHaveLength(1);
    const [got] = received;
    expect(got?.method).toBe('POST');
    expect(got?.url).toBe('/hook?a=1');
    expect(got?.body).toBe('{"id":"evt_1"}');
    expect(got?.headers['host']).toBe(`hooks.example.test:${String(port)}`);
    expect(got?.headers['content-type']).toBe('application/json');
    expect(got?.headers['user-agent']).toBe(USER_AGENT);
    expect(got?.headers['ujira-event-id']).toBe('evt_1');
  });

  it('refuses a host that resolves to loopback without connecting', async () => {
    const { port, received } = await receiver((_, response) => {
      response.writeHead(200).end();
    });
    const result = await createWebhookSender({ resolver: loopback, allowHttp: true }).send(
      request(port),
    );
    expect(result).toMatchObject({ kind: 'failed', code: 'PRIVATE_ADDRESS' });
    expect(received).toEqual([]);
  });

  it('refuses the metadata address named in the URL without resolving anything', async () => {
    const never: Resolver = () => Promise.reject(new Error('not called'));
    const result = await createWebhookSender({ resolver: never }).send({
      url: 'https://169.254.169.254/latest/meta-data/',
      headers: {},
      body: '{}',
    });
    expect(result).toMatchObject({ kind: 'failed', code: 'PRIVATE_ADDRESS' });
  });

  it('refuses plain http outside development', async () => {
    const result = await createWebhookSender({ resolver: loopback, blocked: () => false }).send(
      request(1),
    );
    expect(result).toMatchObject({ kind: 'failed', code: 'NOT_HTTPS' });
  });

  it('does not follow a redirect: the 3xx is the answer', async () => {
    const target = await receiver((_, response) => {
      response.writeHead(200).end();
    });
    const { port } = await receiver((_, response) => {
      response
        .writeHead(307, { location: `http://hooks.example.test:${String(target.port)}/hook` })
        .end();
    });
    const result = await createWebhookSender(local).send(request(port));
    expect(result).toMatchObject({ kind: 'answered', status: 307 });
    expect(target.received).toEqual([]);
  });

  it('reads no more of a large answer than the cap, and keeps its status', async () => {
    const { port } = await receiver((_, response) => {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('x'.repeat(1024 * 1024));
    });
    const result = await createWebhookSender({ ...local, maxResponseBytes: 1024 }).send(
      request(port),
    );
    expect(result).toMatchObject({ kind: 'answered', status: 200, truncated: true });
  });

  it('gives up on a receiver that does not answer in time', async () => {
    const { port } = await receiver(() => undefined);
    const result = await createWebhookSender({ ...local, timeoutMs: 150 }).send(request(port));
    expect(result).toMatchObject({ kind: 'failed', code: 'TIMEOUT' });
  });

  it('reports a refused connection as a failed attempt', async () => {
    const { port } = await receiver((_, response) => {
      response.writeHead(200).end();
    });
    const closed = servers.pop();
    await new Promise<void>((resolve) =>
      closed?.close(() => {
        resolve();
      }),
    );
    const result = await createWebhookSender(local).send(request(port));
    expect(result).toMatchObject({ kind: 'failed', code: 'CONNECTION_FAILED' });
  });

  it('stops when the worker is stopping', async () => {
    const { port } = await receiver(() => undefined);
    const stopping = new AbortController();
    const sent = createWebhookSender({ ...local, timeoutMs: 5_000 }).send(
      request(port),
      stopping.signal,
    );
    setTimeout(() => {
      stopping.abort();
    }, 50);
    expect(await sent).toMatchObject({ kind: 'failed', code: 'ABORTED' });
  });

  it('reports a non 2xx answer with its status', async () => {
    const { port } = await receiver((_, response) => {
      response.writeHead(503).end('down');
    });
    const result = await createWebhookSender(local).send(request(port));
    expect(result).toMatchObject({ kind: 'answered', status: 503 });
  });
});
