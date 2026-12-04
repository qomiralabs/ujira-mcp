// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Keeps a webhook from being turned on the server's own network. A project
// names any URL it likes, so without this a delivery could reach the cloud
// metadata service, the database, or anything else only the server can see.
//
// The URL is checked when it is registered, and the host is resolved and every
// address checked again at each delivery, because what a name resolves to can
// change after it was registered. The delivery then connects to the address
// that was checked and no other, so a second lookup cannot answer differently
// in between.

import { lookup as dnsLookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

export type UrlRefusal =
  'URL_INVALID' | 'NOT_HTTPS' | 'CREDENTIALS' | 'HOST_INVALID' | 'PRIVATE_ADDRESS' | 'UNRESOLVABLE';

export class WebhookUrlError extends Error {
  override readonly name = 'WebhookUrlError';

  constructor(readonly code: UrlRefusal) {
    // The URL is the caller's and may carry a token, so it is never in the message.
    super(`the webhook URL is refused: ${code}`);
  }
}

/** The longest URL the endpoint table keeps. */
export const MAX_URL_LENGTH = 2048;

/** A slow resolver must not hold a delivery or a request for long. */
export const RESOLVE_TIMEOUT_MS = 3_000;

// Every range that is not a host on the public internet: private networks,
// loopback, link local (where cloud metadata services answer), carrier grade
// NAT, documentation and benchmarking ranges, multicast and reserved space.
// IPv4 mapped, NAT64 and 6to4 addresses are refused whole rather than decoded,
// since a public receiver has no reason to be reached through one.
//
// Two lists, because one list matches an IPv4 address against its IPv6 rules
// in mapped form, and ::ffff:0:0/96 would then refuse every IPv4 address.
const BLOCKED_V4 = new BlockList();
const BLOCKED_V6 = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  BLOCKED_V4.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 96],
  ['::1', 128],
  ['::ffff:0:0', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  BLOCKED_V6.addSubnet(network, prefix, 'ipv6');
}

/** True for any address a webhook must never reach, and for anything that is not an address. */
export function isBlockedAddress(address: string): boolean {
  // A zone index names an interface on this host, which is never public.
  if (address.includes('%')) return true;
  const family = isIP(address);
  if (family === 4) return BLOCKED_V4.check(address, 'ipv4');
  if (family === 6) return BLOCKED_V6.check(address, 'ipv6');
  return true;
}

/** The host as an address, when the URL names one directly; WHATWG keeps brackets on IPv6. */
function literalAddress(hostname: string): string | undefined {
  const bare =
    hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  return isIP(bare) === 0 ? undefined : bare;
}

export interface UrlOptions {
  /** Plain http, for a local receiver in development. Never in production. */
  readonly allowHttp?: boolean;
}

/**
 * The URL as it will be stored, or a refusal. Checks only what the text says;
 * where the host resolves is checked by `resolvePublic`.
 */
export function parseWebhookUrl(raw: string, options: UrlOptions = {}): URL {
  if (raw.length === 0 || raw.length > MAX_URL_LENGTH) throw new WebhookUrlError('URL_INVALID');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new WebhookUrlError('URL_INVALID');
  }
  if (url.protocol !== 'https:' && !(options.allowHttp === true && url.protocol === 'http:')) {
    throw new WebhookUrlError('NOT_HTTPS');
  }
  if (url.username !== '' || url.password !== '') throw new WebhookUrlError('CREDENTIALS');
  const host = url.hostname.toLowerCase();
  const literal = literalAddress(host);
  if (literal !== undefined) {
    if (isBlockedAddress(literal)) throw new WebhookUrlError('PRIVATE_ADDRESS');
  } else if (
    // A name with no dot is an intranet name, and these always mean this host.
    !host.includes('.') ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new WebhookUrlError('HOST_INVALID');
  }
  // The fragment never reaches a receiver; keeping it would only confuse the list.
  url.hash = '';
  if (url.href.length > MAX_URL_LENGTH) throw new WebhookUrlError('URL_INVALID');
  return url;
}

export interface ResolvedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

/** Resolves a name to every address it has. Tests pass their own. */
export type Resolver = (hostname: string) => Promise<readonly ResolvedAddress[]>;

export const systemResolver: Resolver = async (hostname) => {
  const found = await dnsLookup(hostname, { all: true, order: 'verbatim' });
  return found.map((entry) => ({ address: entry.address, family: entry.family === 6 ? 6 : 4 }));
};

/**
 * Every address the host has, refused if any one of them is not public. Mixed
 * answers are refused whole: a name that also points inside is not one to
 * send to, whichever address a connection would have picked.
 */
export async function resolvePublic(
  url: URL,
  resolver: Resolver = systemResolver,
  timeoutMs: number = RESOLVE_TIMEOUT_MS,
  blocked: (address: string) => boolean = isBlockedAddress,
): Promise<ResolvedAddress> {
  const literal = literalAddress(url.hostname);
  if (literal !== undefined) {
    if (blocked(literal)) throw new WebhookUrlError('PRIVATE_ADDRESS');
    return { address: literal, family: isIP(literal) === 6 ? 6 : 4 };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new WebhookUrlError('UNRESOLVABLE'));
    }, timeoutMs);
  });
  let addresses: readonly ResolvedAddress[];
  try {
    addresses = await Promise.race([resolver(url.hostname), late]);
  } catch (error) {
    if (error instanceof WebhookUrlError) throw error;
    throw new WebhookUrlError('UNRESOLVABLE');
  } finally {
    clearTimeout(timer);
  }
  const [first] = addresses;
  if (first === undefined) throw new WebhookUrlError('UNRESOLVABLE');
  if (addresses.some((entry) => blocked(entry.address))) {
    throw new WebhookUrlError('PRIVATE_ADDRESS');
  }
  return first;
}
