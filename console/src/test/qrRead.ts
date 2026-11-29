// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Reads a QR code back, for tests only: it takes the module grid (or the SVG
// path the console draws) and returns the text, the way a scanner does once
// it has found the grid. It is written from the standard on its own, with
// its own tables and its own field arithmetic, so a mistake in the encoder
// does not cancel out here. Every Reed-Solomon block must check clean, so a
// wrong codeword fails the read instead of being corrected away.

// Level M: blocks as [count, data codewords], and check codewords per block.
const LEVEL_M: Readonly<Record<number, { groups: [number, number][]; ecc: number }>> = {
  1: { groups: [[1, 16]], ecc: 10 },
  2: { groups: [[1, 28]], ecc: 16 },
  3: { groups: [[1, 44]], ecc: 26 },
  4: { groups: [[2, 32]], ecc: 18 },
  5: { groups: [[2, 43]], ecc: 24 },
  6: { groups: [[4, 27]], ecc: 16 },
  7: { groups: [[4, 31]], ecc: 18 },
  8: {
    groups: [
      [2, 38],
      [2, 39],
    ],
    ecc: 22,
  },
  9: {
    groups: [
      [3, 36],
      [2, 37],
    ],
    ecc: 22,
  },
  10: {
    groups: [
      [4, 43],
      [1, 44],
    ],
    ecc: 26,
  },
};

const ALIGN: Readonly<Record<number, number[]>> = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
};

// Mask conditions as the standard writes them, with i the row and j the column.
const MASK: readonly ((i: number, j: number) => boolean)[] = [
  (i, j) => (i + j) % 2 === 0,
  (i) => i % 2 === 0,
  (_i, j) => j % 3 === 0,
  (i, j) => (i + j) % 3 === 0,
  (i, j) => (Math.floor(i / 2) + Math.floor(j / 3)) % 2 === 0,
  (i, j) => ((i * j) % 2) + ((i * j) % 3) === 0,
  (i, j) => (((i * j) % 2) + ((i * j) % 3)) % 2 === 0,
  (i, j) => (((i + j) % 2) + ((i * j) % 3)) % 2 === 0,
];

const EXP: number[] = [];
const LOG: number[] = new Array<number>(256).fill(0);
{
  let v = 1;
  for (let i = 0; i < 255; i++) {
    EXP.push(v);
    LOG[v] = i;
    v <<= 1;
    if (v & 0x100) v ^= 0x11d;
  }
}

function mul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return EXP[((LOG[a] ?? 0) + (LOG[b] ?? 0)) % 255] ?? 0;
}

function cell(grid: readonly (readonly boolean[])[], row: number, col: number): boolean {
  const v = grid[row]?.[col];
  if (v === undefined) throw new Error(`no module at ${String(row)},${String(col)}`);
  return v;
}

export interface QrRead {
  readonly text: string;
  readonly version: number;
  readonly level: 'L' | 'M' | 'Q' | 'H';
  readonly mask: number;
}

function bchOk(bits15: number): boolean {
  let rem = bits15;
  for (let i = 14; i >= 10; i--) if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
  return rem === 0;
}

/** Reads the text from a grid of modules, rows first, true for dark. */
export function readQr(grid: readonly (readonly boolean[])[]): QrRead {
  const n = grid.length;
  const version = (n - 17) / 4;
  const table = LEVEL_M[version];
  const align = ALIGN[version];
  if (table === undefined || align === undefined) throw new Error(`size ${String(n)} not read`);

  // Format bits, both copies, most significant first.
  const b = (row: number, col: number) => (cell(grid, row, col) ? 1 : 0);
  const first = [
    ...[0, 1, 2, 3, 4, 5, 7].map((col) => b(8, col)),
    b(8, 8),
    b(7, 8),
    ...[5, 4, 3, 2, 1, 0].map((row) => b(row, 8)),
  ];
  const second = [
    ...[1, 2, 3, 4, 5, 6, 7].map((k) => b(n - k, 8)),
    ...[8, 7, 6, 5, 4, 3, 2, 1].map((k) => b(8, n - k)),
  ];
  const word = (bits: number[]) => bits.reduce((acc, bit) => (acc << 1) | bit, 0);
  const f1 = word(first);
  const f2 = word(second);
  if (f1 !== f2) throw new Error('the two format copies differ');
  if (!bchOk(f1 ^ 0x5412)) throw new Error('the format bits fail their check');
  if (b(n - 8, 8) !== 1) throw new Error('the dark module is missing');
  const format = (f1 ^ 0x5412) >>> 10;
  const level = (['M', 'L', 'H', 'Q'] as const)[format >>> 3] ?? 'M';
  const mask = format & 7;
  if (level !== 'M') throw new Error(`level ${level} is not read here`);

  const reserved = Array.from({ length: n }, () => new Array<boolean>(n).fill(false));
  const reserve = (r0: number, r1: number, c0: number, c1: number) => {
    for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) (reserved[r] ?? [])[c] = true;
  };
  reserve(0, 8, 0, 8);
  reserve(0, 8, n - 8, n - 1);
  reserve(n - 8, n - 1, 0, 8);
  reserve(6, 6, 0, n - 1);
  reserve(0, n - 1, 6, 6);
  for (const r of align) {
    for (const c of align) {
      const nearFinder = (r === 6 && c === 6) || (r === 6 && c > n - 9) || (r > n - 9 && c === 6);
      if (!nearFinder) reserve(r - 2, r + 2, c - 2, c + 2);
    }
  }
  if (version >= 7) {
    reserve(0, 5, n - 11, n - 9);
    reserve(n - 11, n - 9, 0, 5);
  }

  const condition = MASK[mask];
  if (condition === undefined) throw new Error('no such mask');
  const bits: number[] = [];
  let upward = true;
  for (let col = n - 1; col > 0; col -= 2) {
    if (col === 6) col = 5;
    for (let k = 0; k < n; k++) {
      const row = upward ? n - 1 - k : k;
      for (const c of [col, col - 1]) {
        if (reserved[row]?.[c] === true) continue;
        bits.push((cell(grid, row, c) ? 1 : 0) ^ (condition(row, c) ? 1 : 0));
      }
    }
    upward = !upward;
  }

  const blocks: { data: number; ecc: number; words: number[] }[] = [];
  for (const [count, data] of table.groups) {
    for (let i = 0; i < count; i++) blocks.push({ data, ecc: table.ecc, words: [] });
  }
  const totalWords = blocks.reduce((s, x) => s + x.data + x.ecc, 0);
  const codewords: number[] = [];
  for (let i = 0; i < totalWords; i++) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | (bits[i * 8 + j] ?? 0);
    codewords.push(v);
  }
  // Data codewords go round the blocks in turn, then the check codewords.
  let k = 0;
  const longest = Math.max(...blocks.map((x) => x.data));
  for (let i = 0; i < longest; i++) {
    for (const block of blocks) if (i < block.data) block.words.push(codewords[k++] ?? 0);
  }
  for (let i = 0; i < table.ecc; i++) {
    for (const block of blocks) block.words.push(codewords[k++] ?? 0);
  }
  for (const block of blocks) {
    for (let s = 0; s < block.ecc; s++) {
      const x = EXP[s] ?? 0;
      let sum = 0;
      for (const w of block.words) sum = mul(sum, x) ^ w;
      if (sum !== 0) throw new Error('a Reed-Solomon block does not check');
    }
  }

  const stream = blocks.flatMap((block) => block.words.slice(0, block.data));
  const dataBits = stream.flatMap((w) => Array.from({ length: 8 }, (_, i) => (w >>> (7 - i)) & 1));
  let p = 0;
  const take = (len: number) => {
    let v = 0;
    for (let i = 0; i < len; i++) v = (v << 1) | (dataBits[p++] ?? 0);
    return v;
  };
  const mode = take(4);
  if (mode !== 0b0100) throw new Error(`mode ${mode.toString(2)} is not byte mode`);
  const length = take(version <= 9 ? 8 : 16);
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) bytes[i] = take(8);
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  return { text, version, level, mask };
}

/** The module grid back from the console's SVG path and its viewBox side. */
export function gridFromPath(d: string, side: number, margin = 4): boolean[][] {
  const n = side - margin * 2;
  const grid = Array.from({ length: n }, () => new Array<boolean>(n).fill(false));
  for (const m of d.matchAll(/M(\d+) (\d+)h1v1h-1z/g)) {
    const x = Number.parseInt(m[1] ?? '', 10) - margin;
    const y = Number.parseInt(m[2] ?? '', 10) - margin;
    const row = grid[y];
    if (row === undefined || x < 0 || x >= n) throw new Error('a module outside the code');
    row[x] = true;
  }
  return grid;
}
