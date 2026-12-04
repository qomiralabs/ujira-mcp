// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

import { describe, expect, it } from 'vitest';

import {
  isBlockedAddress,
  parseWebhookUrl,
  resolvePublic,
  WebhookUrlError,
  type Resolver,
} from './address-guard.js';

const answers =
  (...addresses: string[]): Resolver =>
  () =>
    Promise.resolve(
      addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }) as const),
    );

function refusal(work: () => unknown): string | undefined {
  try {
    work();
    return undefined;
  } catch (error) {
    return error instanceof WebhookUrlError ? error.code : 'other';
  }
}

async function refusalOf(work: Promise<unknown>): Promise<string | undefined> {
  try {
    await work;
    return undefined;
  } catch (error) {
    return error instanceof WebhookUrlError ? error.code : 'other';
  }
}

describe('blocked addresses', () => {
  it.each([
    '127.0.0.1',
    '127.255.255.254',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '100.100.100.200',
    '0.0.0.0',
    '255.255.255.255',
    '224.0.0.1',
    '198.18.0.1',
    '::1',
    '::',
    'fe80::1',
    'fe80::1%eth0',
    'fc00::1',
    'fd00:ec2::254',
    '::ffff:127.0.0.1',
    '::ffff:8.8.8.8',
    '64:ff9b::a9fe:a9fe',
    '2002:a9fe:a9fe::1',
    'ff02::1',
    '2001:db8::1',
    'not an address',
  ])('refuses %s', (address) => {
    expect(isBlockedAddress(address)).toBe(true);
  });

  it.each(['8.8.8.8', '1.1.1.1', '203.0.114.1', '172.32.0.1', '2606:4700:4700::1111'])(
    'lets %s through',
    (address) => {
      expect(isBlockedAddress(address)).toBe(false);
    },
  );
});

describe('the URL a project registers', () => {
  it('keeps an https URL, without its fragment', () => {
    expect(parseWebhookUrl('https://hooks.example.com/ujira?x=1#part').href).toBe(
      'https://hooks.example.com/ujira?x=1',
    );
  });

  it('refuses plain http', () => {
    expect(refusal(() => parseWebhookUrl('http://hooks.example.com/'))).toBe('NOT_HTTPS');
  });

  it('takes plain http only where development allows it', () => {
    expect(parseWebhookUrl('http://hooks.example.com/', { allowHttp: true }).protocol).toBe(
      'http:',
    );
  });

  it.each(['ftp://hooks.example.com/', 'file:///etc/passwd', 'gopher://hooks.example.com/'])(
    'refuses the scheme of %s',
    (url) => {
      expect(refusal(() => parseWebhookUrl(url))).toBe('NOT_HTTPS');
    },
  );

  it('refuses credentials in the URL', () => {
    expect(refusal(() => parseWebhookUrl('https://user:pass@hooks.example.com/'))).toBe(
      'CREDENTIALS',
    );
  });

  it.each([
    'https://127.0.0.1/',
    'https://2130706433/',
    'https://0x7f.0.0.1/',
    'https://[::1]/',
    'https://169.254.169.254/latest/meta-data/',
    'https://[::ffff:169.254.169.254]/',
    'https://10.0.0.5:8443/',
  ])('refuses the private address in %s', (url) => {
    expect(refusal(() => parseWebhookUrl(url))).toBe('PRIVATE_ADDRESS');
  });

  it.each([
    'https://localhost/',
    'https://api.localhost/',
    'https://metadata/',
    'https://printer.local/',
    'https://metadata.google.internal/',
  ])('refuses the host in %s', (url) => {
    expect(refusal(() => parseWebhookUrl(url))).toBe('HOST_INVALID');
  });

  it.each(['', 'not a url', `https://example.com/${'a'.repeat(2048)}`])(
    'refuses %j as no URL',
    (url) => {
      expect(refusal(() => parseWebhookUrl(url))).toBe('URL_INVALID');
    },
  );
});

describe('resolving at delivery time', () => {
  const url = new URL('https://hooks.example.com/ujira');

  it('answers the first address when every one is public', async () => {
    await expect(resolvePublic(url, answers('93.184.216.34', '2606:2800::1'))).resolves.toEqual({
      address: '93.184.216.34',
      family: 4,
    });
  });

  it('refuses a name that resolves to the metadata service', async () => {
    expect(await refusalOf(resolvePublic(url, answers('169.254.169.254')))).toBe('PRIVATE_ADDRESS');
  });

  it('refuses a name that resolves to loopback', async () => {
    expect(await refusalOf(resolvePublic(url, answers('127.0.0.1')))).toBe('PRIVATE_ADDRESS');
    expect(await refusalOf(resolvePublic(url, answers('::1')))).toBe('PRIVATE_ADDRESS');
  });

  it('refuses a name with one private address among public ones', async () => {
    expect(await refusalOf(resolvePublic(url, answers('93.184.216.34', '10.0.0.7')))).toBe(
      'PRIVATE_ADDRESS',
    );
  });

  it('refuses a name that was public at registration and now points inside', async () => {
    let calls = 0;
    const rebinding: Resolver = () => {
      calls += 1;
      return answers(calls === 1 ? '93.184.216.34' : '127.0.0.1')('hooks.example.com');
    };
    await expect(resolvePublic(url, rebinding)).resolves.toMatchObject({
      address: '93.184.216.34',
    });
    expect(await refusalOf(resolvePublic(url, rebinding))).toBe('PRIVATE_ADDRESS');
  });

  it('refuses a name that does not resolve', async () => {
    const missing: Resolver = () => Promise.reject(new Error('ENOTFOUND'));
    expect(await refusalOf(resolvePublic(url, missing))).toBe('UNRESOLVABLE');
    expect(await refusalOf(resolvePublic(url, answers()))).toBe('UNRESOLVABLE');
  });

  it('gives up on a resolver that does not answer in time', async () => {
    const stuck: Resolver = () => new Promise(() => undefined);
    expect(await refusalOf(resolvePublic(url, stuck, 20))).toBe('UNRESOLVABLE');
  });

  it('checks an address in the URL without asking the resolver', async () => {
    const never: Resolver = () => Promise.reject(new Error('not called'));
    await expect(resolvePublic(new URL('https://93.184.216.34/'), never)).resolves.toEqual({
      address: '93.184.216.34',
      family: 4,
    });
    expect(await refusalOf(resolvePublic(new URL('https://[fe80::1]/'), never))).toBe(
      'PRIVATE_ADDRESS',
    );
  });
});
