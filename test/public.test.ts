// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import type { AddressInfo } from 'node:net';

import { describe, expect, it } from 'vitest';

import { createHttpServer } from '../src/mcp/http.js';
import {
  WindowLimiter,
  clientAddress,
  loadHttpSettings,
  rateKey,
  type HttpSettings,
} from '../src/mcp/public.js';

describe('WindowLimiter', () => {
  it('allows the limit per window and opens again when it ends', () => {
    let now = 0;
    const limiter = new WindowLimiter(2, 1000, () => now);
    expect(limiter.take('a')).toEqual({ ok: true });
    expect(limiter.take('a')).toEqual({ ok: true });
    now = 400;
    expect(limiter.take('a')).toEqual({ ok: false, retryAfterMs: 600 });
    expect(limiter.take('b')).toEqual({ ok: true });
    now = 1000;
    expect(limiter.take('a')).toEqual({ ok: true });
    // b's window, opened at 400, ends at 1400 and is still counted.
    expect(limiter.size).toBe(2);
    now = 1400;
    limiter.take('c');
    expect(limiter.size).toBe(2);
  });

  it('refuses new keys once full, so a flood of addresses cannot grow memory', () => {
    let now = 0;
    const limiter = new WindowLimiter(1, 1000, () => now, 2);
    limiter.take('a');
    limiter.take('b');
    expect(limiter.take('c')).toEqual({ ok: false, retryAfterMs: 1000 });
    now = 1000;
    expect(limiter.take('c')).toEqual({ ok: true });
  });
});

describe('clientAddress', () => {
  const trust = { trustProxy: true };

  it('reads X-Real-IP, then the last X-Forwarded-For entry, then the socket', () => {
    expect(clientAddress({ 'x-real-ip': '203.0.113.5' }, '10.0.0.1', trust)).toBe('203.0.113.5');
    expect(clientAddress({ 'x-forwarded-for': '1.1.1.1, 203.0.113.6 ' }, '10.0.0.1', trust)).toBe(
      '203.0.113.6',
    );
    expect(clientAddress({}, '::ffff:10.0.0.1', trust)).toBe('10.0.0.1');
    expect(clientAddress({ 'x-real-ip': 'not an address' }, undefined, trust)).toBe('unknown');
  });

  it('reads only the named header when one is set', () => {
    const fly = { trustProxy: true, header: 'Fly-Client-IP' };
    const headers = { 'fly-client-ip': '203.0.113.7', 'x-real-ip': '192.0.2.1' };
    expect(clientAddress(headers, '10.0.0.1', fly)).toBe('203.0.113.7');
    expect(clientAddress({ 'x-real-ip': '192.0.2.1' }, '10.0.0.1', fly)).toBe('10.0.0.1');
    expect(clientAddress({ 'x-forwarded-for': '192.0.2.1' }, '10.0.0.1', fly)).toBe('10.0.0.1');
  });

  it('takes the last value of a pinned header a caller also sent', () => {
    // A proxy that adds its own line rather than replacing the caller's leaves
    // both; Node joins them in order, so the proxy's is last.
    const pinned = { trustProxy: true, header: 'X-Real-IP' };
    expect(clientAddress({ 'x-real-ip': '192.0.2.1, 203.0.113.9' }, '10.0.0.1', pinned)).toBe(
      '203.0.113.9',
    );
  });

  it('ignores proxy headers when not behind a proxy', () => {
    expect(
      clientAddress({ 'x-real-ip': '203.0.113.5' }, '198.51.100.1', { trustProxy: false }),
    ).toBe('198.51.100.1');
  });
});

describe('rateKey', () => {
  it('keys IPv4 by address and IPv6 by its /64', () => {
    expect(rateKey('203.0.113.5')).toBe('203.0.113.5');
    expect(rateKey('2001:db8:0:1:aaaa::1')).toBe('2001:db8:0:1::/64');
    expect(rateKey('2001:0db8:0000:0001:ffff:0:0:2')).toBe('2001:db8:0:1::/64');
    expect(rateKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(rateKey('::1')).toBe('0:0:0:0::/64');
    expect(rateKey('::ffff:1.2.3.4')).toBe('0:0:0:0::/64');
  });
});

describe('loadHttpSettings', () => {
  it('has safe defaults', () => {
    expect(loadHttpSettings({})).toEqual({
      port: 8080,
      host: '0.0.0.0',
      maxBodyBytes: 65_536,
      requestTimeoutMs: 120_000,
      allowedOrigins: ['https://claude.ai', 'https://claude.com'],
      clientIp: { trustProxy: false },
      limits: { maxAmount: 100_000_000n, payoutsPerHour: 5, toolCallsPerMinute: 120 },
    });
  });

  it('trusts X-Forwarded-For only when UJIRA_TRUST_PROXY is set', () => {
    const headers = { 'x-forwarded-for': '192.0.2.1, 203.0.113.6' };
    const unset = loadHttpSettings({});
    expect(clientAddress(headers, '10.0.0.1', unset.clientIp)).toBe('10.0.0.1');
    for (const off of ['0', 'false', ' ']) {
      const s = loadHttpSettings({ UJIRA_TRUST_PROXY: off });
      expect(clientAddress(headers, '10.0.0.1', s.clientIp)).toBe('10.0.0.1');
    }
    for (const on of ['1', 'true']) {
      const s = loadHttpSettings({ UJIRA_TRUST_PROXY: on });
      // The last entry is the one the proxy wrote; the first is the caller's claim.
      expect(clientAddress(headers, '10.0.0.1', s.clientIp)).toBe('203.0.113.6');
    }
  });

  it('reads every setting', () => {
    const s = loadHttpSettings({
      PORT: '3000',
      UJIRA_HTTP_HOST: '127.0.0.1',
      UJIRA_MAX_BODY_BYTES: '2048',
      UJIRA_HTTP_TIMEOUT_MS: '5000',
      UJIRA_ALLOWED_ORIGINS: 'https://Example.com/, https://claude.ai',
      UJIRA_TRUST_PROXY: '0',
      UJIRA_CLIENT_IP_HEADER: 'Fly-Client-IP',
      UJIRA_PUBLIC_MAX_AMOUNT: '50000000',
      UJIRA_PAYOUTS_PER_HOUR: '3',
      UJIRA_TOOL_CALLS_PER_MINUTE: '60',
    });
    expect(s).toEqual({
      port: 3000,
      host: '127.0.0.1',
      maxBodyBytes: 2048,
      requestTimeoutMs: 5000,
      allowedOrigins: ['https://claude.ai', 'https://claude.com', 'https://example.com'],
      clientIp: { trustProxy: false, header: 'Fly-Client-IP' },
      limits: { maxAmount: 50_000_000n, payoutsPerHour: 3, toolCallsPerMinute: 60 },
    });
  });

  it.each([
    [{ PORT: 'eighty' }, /PORT/],
    [{ PORT: '70000' }, /PORT/],
    [{ UJIRA_PUBLIC_MAX_AMOUNT: '1.5' }, /UJIRA_PUBLIC_MAX_AMOUNT/],
    [{ UJIRA_PUBLIC_MAX_AMOUNT: '0' }, /UJIRA_PUBLIC_MAX_AMOUNT/],
    [{ UJIRA_PAYOUTS_PER_HOUR: '0' }, /UJIRA_PAYOUTS_PER_HOUR/],
    [{ UJIRA_ALLOWED_ORIGINS: 'claude.ai' }, /UJIRA_ALLOWED_ORIGINS/],
    [{ UJIRA_ALLOWED_ORIGINS: 'https://a.example/path' }, /UJIRA_ALLOWED_ORIGINS/],
    [{ UJIRA_TRUST_PROXY: 'yes' }, /UJIRA_TRUST_PROXY/],
    [{ UJIRA_CLIENT_IP_HEADER: 'bad header' }, /UJIRA_CLIENT_IP_HEADER/],
    [{ UJIRA_PUBLIC_ORIGIN: 'not a url' }, /UJIRA_PUBLIC_ORIGIN/],
    // file: and friends have the origin "null", which a sandboxed frame on
    // any site can send, so allowing it would let every site in.
    [{ UJIRA_PUBLIC_ORIGIN: 'file:///srv/ujira' }, /UJIRA_PUBLIC_ORIGIN/],
    [{ UJIRA_PUBLIC_ORIGIN: 'data:text/plain,x' }, /UJIRA_PUBLIC_ORIGIN/],
  ])('refuses %o', (env, message) => {
    expect(() => loadHttpSettings(env)).toThrow(message);
  });

  it("allows the server's own public origin, since a request from it is same origin", () => {
    const s = loadHttpSettings({ UJIRA_PUBLIC_ORIGIN: 'https://UJIRA.co/' });
    expect(s.allowedOrigins).toEqual([
      'https://claude.ai',
      'https://claude.com',
      'https://ujira.co',
    ]);
    // Already listed, it is not added twice.
    const both = loadHttpSettings({
      UJIRA_PUBLIC_ORIGIN: 'https://ujira.co',
      UJIRA_ALLOWED_ORIGINS: 'https://ujira.co, https://example.com',
    });
    expect(both.allowedOrigins).toEqual([
      'https://claude.ai',
      'https://claude.com',
      'https://ujira.co',
      'https://example.com',
    ]);
  });
});

describe('the MCP origin check', () => {
  const MANDATE = `C${'A'.repeat(55)}`;

  async function post(settings: HttpSettings, origin: string): Promise<number> {
    // No mandate is served, so a request that passes the origin check is a 404
    // and one that does not is a 403, without a chain or an engine behind it.
    const server = createHttpServer({
      settings,
      extra: { mandateMcp: () => undefined, handle: () => Promise.resolve(false) },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/m/${MANDATE}/mcp`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: '{}',
      });
      await res.arrayBuffer();
      return res.status;
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error === undefined) resolve();
          else reject(error);
        });
      });
    }
  }

  it("lets the server's own public origin through and still refuses other sites", async () => {
    const settings = loadHttpSettings({ UJIRA_PUBLIC_ORIGIN: 'https://ujira.co' });
    expect(await post(settings, 'https://ujira.co')).toBe(404);
    expect(await post(settings, 'https://evil.example')).toBe(403);
    expect(await post(settings, 'https://ujira.co.evil.example')).toBe(403);
    expect(await post(settings, 'null')).toBe(403);
  });

  it('refuses the public origin when none is set, as before', async () => {
    expect(await post(loadHttpSettings({}), 'https://ujira.co')).toBe(403);
  });
});
