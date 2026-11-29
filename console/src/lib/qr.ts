// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// A small QR code encoder for one job: showing a Stellar address so a phone
// wallet can scan it. Byte mode, error correction level M, versions 1 to 10
// (up to 213 bytes), which covers every address with room to spare. The
// steps follow ISO/IEC 18004: encode the bytes, add Reed-Solomon codewords,
// interleave the blocks, place them around the function patterns, then keep
// the mask with the lowest penalty.

export interface QrCode {
  readonly version: number;
  /** Modules per side, without the quiet zone. */
  readonly size: number;
  readonly mask: number;
  /** Row by row; true is a dark module. */
  readonly modules: readonly (readonly boolean[])[];
}

// Level M, indexed by version.
const ECC_PER_BLOCK = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26] as const;
const BLOCKS = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5] as const;
const MAX_VERSION = 10;
// Level M is 00 in the format bits.
const LEVEL_M_BITS = 0;

/** Bits a version has for data and error correction together. */
function rawDataModules(version: number): number {
  let result = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const aligns = Math.floor(version / 7) + 2;
    result -= (25 * aligns - 10) * aligns - 55;
    if (version >= 7) result -= 36;
  }
  return result;
}

function at<T>(list: readonly T[], i: number): T {
  const v = list[i];
  if (v === undefined) throw new RangeError(`no entry ${String(i)}`);
  return v;
}

function dataCodewords(version: number): number {
  return Math.floor(rawDataModules(version) / 8) - at(ECC_PER_BLOCK, version) * at(BLOCKS, version);
}

function alignmentPositions(version: number): number[] {
  if (version === 1) return [];
  const aligns = Math.floor(version / 7) + 2;
  const size = version * 4 + 17;
  const step = Math.ceil((version * 4 + 4) / (aligns * 2 - 2)) * 2;
  const result = [6];
  for (let pos = size - 7; result.length < aligns; pos -= step) result.splice(1, 0, pos);
  return result;
}

// Multiplication in GF(2^8) with the QR polynomial x^8 + x^4 + x^3 + x^2 + 1.
function gfMultiply(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z & 0xff;
}

function rsDivisor(degree: number): number[] {
  const result = new Array<number>(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      result[j] = gfMultiply(at(result, j), root);
      if (j + 1 < degree) result[j] = at(result, j) ^ at(result, j + 1);
    }
    root = gfMultiply(root, 0x02);
  }
  return result;
}

function rsRemainder(data: readonly number[], divisor: readonly number[]): number[] {
  const result = divisor.map(() => 0);
  for (const b of data) {
    const factor = b ^ (result.shift() ?? 0);
    result.push(0);
    divisor.forEach((coef, i) => {
      result[i] = at(result, i) ^ gfMultiply(coef, factor);
    });
  }
  return result;
}

function pushBits(bits: number[], value: number, length: number): void {
  for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
}

/** The data codewords for these bytes at this version, padded to fill it. */
function encodeData(bytes: Uint8Array, version: number): number[] {
  const capacity = dataCodewords(version) * 8;
  const bits: number[] = [];
  pushBits(bits, 0b0100, 4);
  pushBits(bits, bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(bits, b, 8);
  pushBits(bits, 0, Math.min(4, capacity - bits.length));
  pushBits(bits, 0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < capacity; pad ^= 0xec ^ 0x11) pushBits(bits, pad, 8);
  const out: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | at(bits, i + j);
    out.push(byte);
  }
  return out;
}

function withEcc(data: readonly number[], version: number): number[] {
  const blocks = at(BLOCKS, version);
  const eccLen = at(ECC_PER_BLOCK, version);
  const raw = Math.floor(rawDataModules(version) / 8);
  const shortBlocks = blocks - (raw % blocks);
  const shortLen = Math.floor(raw / blocks);
  const divisor = rsDivisor(eccLen);
  const all: number[][] = [];
  for (let i = 0, k = 0; i < blocks; i++) {
    const block = data.slice(k, k + shortLen - eccLen + (i < shortBlocks ? 0 : 1));
    k += block.length;
    const ecc = rsRemainder(block, divisor);
    // A short block gets a placeholder so the columns line up; it is skipped below.
    if (i < shortBlocks) block.push(0);
    all.push([...block, ...ecc]);
  }
  const out: number[] = [];
  const width = at(all, 0).length;
  for (let i = 0; i < width; i++) {
    all.forEach((block, j) => {
      if (i !== shortLen - eccLen || j >= shortBlocks) out.push(at(block, i));
    });
  }
  return out;
}

const MASKS: readonly ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

/** The 15 format bits for level M and this mask, most significant first. */
export function formatBits(mask: number): number {
  const data = (LEVEL_M_BITS << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

function versionBits(version: number): number {
  let rem = version;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  return (version << 12) | rem;
}

class Grid {
  readonly size: number;
  readonly dark: boolean[][];
  readonly fixed: boolean[][];

  constructor(size: number) {
    this.size = size;
    this.dark = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
    this.fixed = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  }

  get(x: number, y: number): boolean {
    return at(at(this.dark, y), x);
  }

  isFixed(x: number, y: number): boolean {
    return at(at(this.fixed, y), x);
  }

  set(x: number, y: number, dark: boolean): void {
    at(this.dark, y)[x] = dark;
  }

  setFixed(x: number, y: number, dark: boolean): void {
    this.set(x, y, dark);
    at(this.fixed, y)[x] = true;
  }
}

function drawFormat(g: Grid, mask: number): void {
  const bits = formatBits(mask);
  const bit = (i: number) => ((bits >>> i) & 1) === 1;
  const n = g.size;
  for (let i = 0; i <= 5; i++) g.setFixed(8, i, bit(i));
  g.setFixed(8, 7, bit(6));
  g.setFixed(8, 8, bit(7));
  g.setFixed(7, 8, bit(8));
  for (let i = 9; i < 15; i++) g.setFixed(14 - i, 8, bit(i));
  for (let i = 0; i < 8; i++) g.setFixed(n - 1 - i, 8, bit(i));
  for (let i = 8; i < 15; i++) g.setFixed(8, n - 15 + i, bit(i));
  g.setFixed(8, n - 8, true);
}

function drawFunctionPatterns(g: Grid, version: number): void {
  const n = g.size;
  for (let i = 0; i < n; i++) {
    g.setFixed(6, i, i % 2 === 0);
    g.setFixed(i, 6, i % 2 === 0);
  }
  for (const [cx, cy] of [
    [3, 3],
    [n - 4, 3],
    [3, n - 4],
  ] as const) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        if (x < 0 || x >= n || y < 0 || y >= n) continue;
        const d = Math.max(Math.abs(dx), Math.abs(dy));
        g.setFixed(x, y, d !== 2 && d !== 4);
      }
    }
  }
  const pos = alignmentPositions(version);
  const last = pos.length - 1;
  pos.forEach((px, i) => {
    pos.forEach((py, j) => {
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          g.setFixed(px + dx, py + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    });
  });
  // Reserves the format areas; the real bits go in once the mask is chosen.
  drawFormat(g, 0);
  if (version >= 7) {
    const bits = versionBits(version);
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) === 1;
      const a = n - 11 + (i % 3);
      const b = Math.floor(i / 3);
      g.setFixed(a, b, dark);
      g.setFixed(b, a, dark);
    }
  }
}

function drawCodewords(g: Grid, codewords: readonly number[]): void {
  const n = g.size;
  const total = codewords.length * 8;
  let i = 0;
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let vert = 0; vert < n; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const y = upward ? n - 1 - vert : vert;
        if (g.isFixed(x, y) || i >= total) continue;
        g.set(x, y, ((at(codewords, i >>> 3) >>> (7 - (i & 7))) & 1) === 1);
        i++;
      }
    }
  }
}

function applyMask(g: Grid, mask: number): void {
  const test = at(MASKS, mask);
  for (let y = 0; y < g.size; y++) {
    for (let x = 0; x < g.size; x++) {
      if (!g.isFixed(x, y) && test(x, y)) g.set(x, y, !g.get(x, y));
    }
  }
}

const FINDER_LIKE = [
  [true, false, true, true, true, false, true, false, false, false, false],
  [false, false, false, false, true, false, true, true, true, false, true],
] as const;

/** The four penalty rules of the standard; a lower score scans more easily. */
function penalty(g: Grid): number {
  const n = g.size;
  let score = 0;
  const lines: boolean[][] = [];
  for (let y = 0; y < n; y++) lines.push(Array.from({ length: n }, (_, x) => g.get(x, y)));
  for (let x = 0; x < n; x++) lines.push(Array.from({ length: n }, (_, y) => g.get(x, y)));
  for (const line of lines) {
    let run = 1;
    for (let i = 1; i <= n; i++) {
      if (i < n && line[i] === line[i - 1]) {
        run++;
        continue;
      }
      if (run >= 5) score += 3 + (run - 5);
      run = 1;
    }
    for (let i = 0; i + 11 <= n; i++) {
      for (const pattern of FINDER_LIKE) {
        if (pattern.every((v, k) => line[i + k] === v)) score += 40;
      }
    }
  }
  let dark = 0;
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (g.get(x, y)) dark++;
      if (x + 1 < n && y + 1 < n) {
        const c = g.get(x, y);
        if (c === g.get(x + 1, y) && c === g.get(x, y + 1) && c === g.get(x + 1, y + 1)) {
          score += 3;
        }
      }
    }
  }
  const total = n * n;
  score += (Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1) * 10;
  return score;
}

/** The smallest level M code that holds `text` as UTF-8. Throws past version 10. */
export function encodeQr(text: string): QrCode {
  const bytes = new TextEncoder().encode(text);
  let version = 1;
  for (; version <= MAX_VERSION; version++) {
    const need = 4 + (version <= 9 ? 8 : 16) + bytes.length * 8;
    if (need <= dataCodewords(version) * 8) break;
  }
  if (version > MAX_VERSION) throw new RangeError('That text is too long for this QR code.');
  const g = new Grid(version * 4 + 17);
  drawFunctionPatterns(g, version);
  drawCodewords(g, withEcc(encodeData(bytes, version), version));
  let best = 0;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let mask = 0; mask < MASKS.length; mask++) {
    applyMask(g, mask);
    drawFormat(g, mask);
    const score = penalty(g);
    if (score < bestScore) {
      best = mask;
      bestScore = score;
    }
    // Masking is an XOR, so a second pass undoes it.
    applyMask(g, mask);
  }
  applyMask(g, best);
  drawFormat(g, best);
  return { version, size: g.size, mask: best, modules: g.dark.map((row) => [...row]) };
}

/** One SVG path of every dark module, offset by a quiet zone of `margin` modules. */
export function qrPath(qr: QrCode, margin = 4): string {
  let d = '';
  qr.modules.forEach((row, y) => {
    row.forEach((dark, x) => {
      if (dark) d += `M${String(x + margin)} ${String(y + margin)}h1v1h-1z`;
    });
  });
  return d;
}
