// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The image's base is pinned by digest, so a rebuild cannot pick up another
// Node or Debian than the one this commit was tested on, and a tag moved by
// whoever controls it cannot change what ships. Every stage builds on that
// same base: dependencies installed or code compiled under one Node and run
// under another is a difference no test here would see.

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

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
