// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The image's base is pinned by digest, so a rebuild cannot pick up another
// Node or Debian than the one this commit was tested on, and a tag moved by
// whoever controls it cannot change what ships. Every stage builds on that
// same base: dependencies installed or code compiled under one Node and run
// under another is a difference no test here would see.

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { clientAddress, loadHttpSettings, rateKey } from '../src/mcp/public.js';

const DOCKERFILE = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');

// A release tag for the reader and the digest that decides what is pulled.
const PINNED = /^node:22\.\d+\.\d+-slim@sha256:[0-9a-f]{64}$/;

interface Stage {
  readonly image: string;
  readonly name: string | undefined;
}

/** Every FROM line, or a throw for one this reader does not understand. */
function stagesOf(dockerfile: string): Stage[] {
  const stages: Stage[] = [];
  for (const line of dockerfile.split('\n')) {
    if (!/^\s*FROM\b/i.test(line)) continue;
    const match = /^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?\s*$/i.exec(line);
    const image = match?.[1];
    if (image === undefined) throw new Error(`cannot read the stage line: ${line}`);
    stages.push({ image, name: match?.[2]?.toLowerCase() });
  }
  return stages;
}

/** The images pulled from a registry: a stage built on an earlier stage pulls nothing. */
function baseImagesOf(dockerfile: string): string[] {
  const named = new Set<string>();
  const images: string[] = [];
  for (const stage of stagesOf(dockerfile)) {
    if (!named.has(stage.image.toLowerCase())) images.push(stage.image);
    if (stage.name !== undefined) named.add(stage.name);
  }
  return images;
}

describe('the Dockerfile base image', () => {
  it('builds every stage on one Node image, pinned by digest', () => {
    const images = baseImagesOf(DOCKERFILE);
    // console, embed, build and the runtime.
    expect(images).toHaveLength(4);
    const [first] = images;
    expect(first).toMatch(PINNED);
    expect(images.filter((image) => image !== first)).toEqual([]);
  });

  it('reads stages the way the check needs', () => {
    const pinned = `node:22.1.2-slim@sha256:${'a'.repeat(64)}`;
    expect(
      baseImagesOf(
        [
          `FROM ${pinned} AS build`,
          'RUN true',
          `from --platform=linux/amd64 ${pinned} as other`,
          'FROM build AS again',
          'FROM node:22-slim',
        ].join('\n'),
      ),
    ).toEqual([pinned, pinned, 'node:22-slim']);
    expect(() => stagesOf('FROM')).toThrow(/cannot read/);
    expect(() => stagesOf('FROM a b c')).toThrow(/cannot read/);
  });
});

/** The ENV the last stage sets, which is what the shipped container starts with. */
function runtimeEnvOf(dockerfile: string): Record<string, string> {
  const lastStage = dockerfile.split(/^\s*FROM\b.*$/im).at(-1) ?? '';
  const joined = lastStage.replace(/\\\r?\n/g, ' ');
  const env: Record<string, string> = {};
  for (const line of joined.split('\n')) {
    const match = /^\s*ENV\s+(.*)$/i.exec(line);
    if (match?.[1] === undefined) continue;
    for (const pair of match[1].trim().split(/\s+/)) {
      const assignment = /^([A-Z0-9_]+)=([^"'\s]*)$/i.exec(pair);
      if (assignment?.[1] === undefined || assignment[2] === undefined) {
        throw new Error(`cannot read the ENV entry: ${pair}`);
      }
      env[assignment[1]] = assignment[2];
    }
  }
  return env;
}

// Railway's edge writes X-Real-IP itself, whatever the caller sent, and is the
// only way in. Anything else a request carries is the caller's own claim, so
// the image reads that one header and nothing after it: were it ever missing,
// every caller would share the edge's bucket rather than choose their own.
describe('the runtime image reads the caller address from one header', () => {
  const env = runtimeEnvOf(DOCKERFILE);
  const settings = loadHttpSettings(env);
  const edge = '10.250.0.7';

  it('trusts the proxy and pins X-Real-IP', () => {
    expect(env).toMatchObject({ UJIRA_TRUST_PROXY: '1', UJIRA_CLIENT_IP_HEADER: 'X-Real-IP' });
    expect(settings.clientIp).toEqual({ trustProxy: true, header: 'X-Real-IP' });
  });

  it('gives two spoofed values one bucket', () => {
    const real = '203.0.113.20';
    const keys = ['192.0.2.1', '198.51.100.2'].map((spoofed) =>
      rateKey(
        clientAddress(
          { 'x-real-ip': real, 'x-forwarded-for': `${spoofed}, ${spoofed}` },
          edge,
          settings.clientIp,
        ),
      ),
    );
    expect(keys).toEqual([real, real]);
  });

  it('never falls back to X-Forwarded-For', () => {
    for (const spoofed of ['192.0.2.1', '198.51.100.2']) {
      expect(clientAddress({ 'x-forwarded-for': spoofed }, edge, settings.clientIp)).toBe(edge);
    }
  });

  it('reads ENV the way the check needs', () => {
    expect(
      runtimeEnvOf(
        ['FROM a AS b', 'ENV A=1', 'FROM c', 'ENV B=2 \\', '    C=3', 'RUN true'].join('\n'),
      ),
    ).toEqual({ B: '2', C: '3' });
    expect(() => runtimeEnvOf('FROM c\nENV A="x y"')).toThrow(/cannot read/);
  });
});
