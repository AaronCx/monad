/**
 * A QR code encoder for `monad device pair` (ISO/IEC 18004): byte mode only, error correction L or M, versions
 * 1 to 40. It exists so the pairing link can be shown as a code in the terminal without a dependency. Checked
 * module by module against an independent encoder for the same version, level and mask
 * (apps/cli/test/qr.test.ts and its fixtures).
 */

export type QrLevel = "L" | "M";

export interface QrCode {
  version: number;
  level: QrLevel;
  mask: number;
  /** Modules per side: 17 + 4 * version. */
  size: number;
  /** modules[y][x], true for a dark module. No quiet zone. */
  modules: boolean[][];
}

export interface QrOptions {
  /** The lowest level allowed. Default L. */
  level?: QrLevel;
  /** Use M instead of L when the data still fits the same version. Default true. */
  boost?: boolean;
  /** A fixed version, for tests; otherwise the smallest that holds the data. */
  version?: number;
  /** A fixed mask 0 to 7, for tests; otherwise the one with the lowest penalty. */
  mask?: number;
}

// Per version 1 to 40 (index 0 unused): error correction codewords in each block, and the number of blocks.
const ECC_PER_BLOCK: Record<QrLevel, readonly number[]> = {
  L: [
    0, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30,
    30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30,
  ],
  M: [
    0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28,
    28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28,
  ],
};
const BLOCKS: Record<QrLevel, readonly number[]> = {
  L: [
    0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19,
    19, 20, 21, 22, 24, 25,
  ],
  M: [
    0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33,
    35, 37, 38, 40, 43, 45, 47, 49,
  ],
};
/** The two bits of the format information that name the level. */
const LEVEL_BITS: Record<QrLevel, number> = { L: 1, M: 0 };

const MIN_VERSION = 1;
const MAX_VERSION = 40;

function eccPerBlock(version: number, level: QrLevel): number {
  return ECC_PER_BLOCK[level][version] as number;
}

function blockCount(version: number, level: QrLevel): number {
  return BLOCKS[level][version] as number;
}

/** Modules left for data and error correction once every function pattern is drawn, remainder bits included. */
function rawDataModules(version: number): number {
  let modules = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const align = Math.floor(version / 7) + 2;
    modules -= (25 * align - 10) * align - 55;
    if (version >= 7) {
      modules -= 36;
    }
  }
  return modules;
}

function dataCodewords(version: number, level: QrLevel): number {
  return Math.floor(rawDataModules(version) / 8) - eccPerBlock(version, level) * blockCount(version, level);
}

/** Bits the data takes in byte mode: the mode, the count, the bytes. */
function bitsNeeded(length: number, version: number): number {
  return 4 + (version <= 9 ? 8 : 16) + 8 * length;
}

function fits(length: number, version: number, level: QrLevel): boolean {
  return bitsNeeded(length, version) <= dataCodewords(version, level) * 8;
}

// ---------------------------------------------------------------- Reed-Solomon over GF(256), polynomial 0x11d

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let value = 1;
  for (let i = 0; i < 255; i += 1) {
    EXP[i] = value;
    LOG[value] = i;
    value <<= 1;
    if (value & 0x100) {
      value ^= 0x11d;
    }
  }
  for (let i = 255; i < 512; i += 1) {
    EXP[i] = EXP[i - 255] as number;
  }
}

function gfMultiply(a: number, b: number): number {
  return a === 0 || b === 0 ? 0 : (EXP[(LOG[a] as number) + (LOG[b] as number)] as number);
}

/** The generator polynomial of the given degree, highest term first and its leading 1 left out. */
function generator(degree: number): number[] {
  let poly = [1];
  for (let i = 0; i < degree; i += 1) {
    // Multiply by (x - a^i); subtraction is xor in GF(256).
    const next = new Array<number>(poly.length + 1).fill(0);
    poly.forEach((coefficient, j) => {
      next[j] = (next[j] as number) ^ coefficient;
      next[j + 1] = (next[j + 1] as number) ^ gfMultiply(coefficient, EXP[i] as number);
    });
    poly = next;
  }
  return poly.slice(1);
}

/** The error correction codewords of one block: the remainder of data * x^degree divided by the generator. */
function errorCorrection(data: readonly number[], degree: number): number[] {
  const divisor = generator(degree);
  const remainder = new Array<number>(degree).fill(0);
  for (const byte of data) {
    const factor = byte ^ (remainder.shift() as number);
    remainder.push(0);
    divisor.forEach((coefficient, i) => {
      remainder[i] = (remainder[i] as number) ^ gfMultiply(coefficient, factor);
    });
  }
  return remainder;
}

// ---------------------------------------------------------------- codewords

function dataCodewordsFor(bytes: Uint8Array, version: number, level: QrLevel): number[] {
  const capacityBits = dataCodewords(version, level) * 8;
  const bits: number[] = [];
  const push = (value: number, length: number): void => {
    for (let i = length - 1; i >= 0; i -= 1) {
      bits.push((value >>> i) & 1);
    }
  };
  push(0b0100, 4);
  push(bytes.length, version <= 9 ? 8 : 16);
  for (const byte of bytes) {
    push(byte, 8);
  }
  // The terminator, up to four zero bits, then zeros to the next byte.
  push(0, Math.min(4, capacityBits - bits.length));
  push(0, (8 - (bits.length % 8)) % 8);
  const codewords: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    codewords.push(bits.slice(i, i + 8).reduce((byte, bit) => (byte << 1) | bit, 0));
  }
  for (let pad = 0xec; codewords.length < capacityBits / 8; pad ^= 0xec ^ 0x11) {
    codewords.push(pad);
  }
  return codewords;
}

/** The data split into blocks, each with its error correction, interleaved as the symbol stores them. */
function interleaved(data: readonly number[], version: number, level: QrLevel): number[] {
  const blocks = blockCount(version, level);
  const ecc = eccPerBlock(version, level);
  const total = Math.floor(rawDataModules(version) / 8);
  const shortBlocks = blocks - (total % blocks);
  const shortData = Math.floor(total / blocks) - ecc;
  const dataBlocks: number[][] = [];
  const eccBlocks: number[][] = [];
  let offset = 0;
  for (let i = 0; i < blocks; i += 1) {
    const length = shortData + (i < shortBlocks ? 0 : 1);
    const block = data.slice(offset, offset + length);
    offset += length;
    dataBlocks.push(block);
    eccBlocks.push(errorCorrection(block, ecc));
  }
  const out: number[] = [];
  for (let i = 0; i <= shortData; i += 1) {
    for (const block of dataBlocks) {
      if (i < block.length) {
        out.push(block[i] as number);
      }
    }
  }
  for (let i = 0; i < ecc; i += 1) {
    for (const block of eccBlocks) {
      out.push(block[i] as number);
    }
  }
  return out;
}

// ---------------------------------------------------------------- the symbol

/** Where alignment patterns are centred, on both axes; none for version 1. */
function alignmentPositions(version: number): number[] {
  if (version === 1) {
    return [];
  }
  const count = Math.floor(version / 7) + 2;
  const size = 17 + 4 * version;
  const step = Math.floor((version * 8 + count * 3 + 5) / (count * 4 - 4)) * 2;
  const positions = [6];
  for (let position = size - 7; positions.length < count; position -= step) {
    positions.splice(1, 0, position);
  }
  return positions;
}

class Grid {
  readonly modules: boolean[][];
  readonly reserved: boolean[][];

  constructor(readonly size: number) {
    this.modules = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
    this.reserved = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  }

  /** Draws a function module, which data and masks never touch. */
  fixed(x: number, y: number, dark: boolean): void {
    (this.modules[y] as boolean[])[x] = dark;
    (this.reserved[y] as boolean[])[x] = true;
  }

  isReserved(x: number, y: number): boolean {
    return (this.reserved[y] as boolean[])[x] as boolean;
  }

  get(x: number, y: number): boolean {
    return (this.modules[y] as boolean[])[x] as boolean;
  }

  set(x: number, y: number, dark: boolean): void {
    (this.modules[y] as boolean[])[x] = dark;
  }
}

function drawFinder(grid: Grid, cx: number, cy: number): void {
  for (let dy = -4; dy <= 4; dy += 1) {
    for (let dx = -4; dx <= 4; dx += 1) {
      const x = cx + dx;
      const y = cy + dy;
      if (x >= 0 && x < grid.size && y >= 0 && y < grid.size) {
        // Rings at distance 2 and 4 are light: the separator is the outer one.
        const ring = Math.max(Math.abs(dx), Math.abs(dy));
        grid.fixed(x, y, ring !== 2 && ring !== 4);
      }
    }
  }
}

function drawFunctionPatterns(grid: Grid, version: number): void {
  const size = grid.size;
  for (let i = 0; i < size; i += 1) {
    grid.fixed(6, i, i % 2 === 0);
    grid.fixed(i, 6, i % 2 === 0);
  }
  drawFinder(grid, 3, 3);
  drawFinder(grid, size - 4, 3);
  drawFinder(grid, 3, size - 4);
  const positions = alignmentPositions(version);
  const last = positions.length - 1;
  positions.forEach((cy, i) => {
    positions.forEach((cx, j) => {
      // The three corners hold finders.
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) {
        return;
      }
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          grid.fixed(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    });
  });
  // Reserve the format areas now; their bits come once the mask is known.
  drawFormat(grid, "L", 0);
  drawVersion(grid, version);
}

function bit(value: number, index: number): boolean {
  return ((value >>> index) & 1) !== 0;
}

/** The 15 format bits: level and mask, a BCH(15,5) code, xor 0x5412. Two copies, and the dark module. */
function drawFormat(grid: Grid, level: QrLevel, mask: number): void {
  const data = (LEVEL_BITS[level] << 3) | mask;
  let remainder = data;
  for (let i = 0; i < 10; i += 1) {
    remainder = (remainder << 1) ^ ((remainder >>> 9) * 0x537);
  }
  const bits = ((data << 10) | remainder) ^ 0x5412;
  const size = grid.size;
  // Around the top left finder.
  for (let i = 0; i <= 5; i += 1) {
    grid.fixed(8, i, bit(bits, i));
  }
  grid.fixed(8, 7, bit(bits, 6));
  grid.fixed(8, 8, bit(bits, 7));
  grid.fixed(7, 8, bit(bits, 8));
  for (let i = 9; i < 15; i += 1) {
    grid.fixed(14 - i, 8, bit(bits, i));
  }
  // Split between the other two finders.
  for (let i = 0; i < 8; i += 1) {
    grid.fixed(size - 1 - i, 8, bit(bits, i));
  }
  for (let i = 8; i < 15; i += 1) {
    grid.fixed(8, size - 15 + i, bit(bits, i));
  }
  grid.fixed(8, size - 8, true);
}

/** Version 7 and up: the version in 18 bits, a BCH(18,6) code, beside the two lower finders. */
function drawVersion(grid: Grid, version: number): void {
  if (version < 7) {
    return;
  }
  let remainder = version;
  for (let i = 0; i < 12; i += 1) {
    remainder = (remainder << 1) ^ ((remainder >>> 11) * 0x1f25);
  }
  const bits = (version << 12) | remainder;
  for (let i = 0; i < 18; i += 1) {
    const a = grid.size - 11 + (i % 3);
    const b = Math.floor(i / 3);
    grid.fixed(a, b, bit(bits, i));
    grid.fixed(b, a, bit(bits, i));
  }
}

/** Places the codewords in the two-column zigzag from the bottom right, skipping the vertical timing column. */
function drawCodewords(grid: Grid, codewords: readonly number[]): void {
  const size = grid.size;
  let index = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) {
      right = 5;
    }
    const upward = ((right + 1) & 2) === 0;
    for (let step = 0; step < size; step += 1) {
      const y = upward ? size - 1 - step : step;
      for (let j = 0; j < 2; j += 1) {
        const x = right - j;
        if (!grid.isReserved(x, y) && index < codewords.length * 8) {
          grid.set(x, y, bit(codewords[index >>> 3] as number, 7 - (index & 7)));
          index += 1;
        }
        // Remainder bits stay light.
      }
    }
  }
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

/** Xors a mask over every module that is not a function pattern. Applying it twice undoes it. */
function applyMask(grid: Grid, mask: number): void {
  const flip = MASKS[mask] as (x: number, y: number) => boolean;
  for (let y = 0; y < grid.size; y += 1) {
    for (let x = 0; x < grid.size; x += 1) {
      if (!grid.isReserved(x, y) && flip(x, y)) {
        grid.set(x, y, !grid.get(x, y));
      }
    }
  }
}

const FINDER_LIKE = [
  [true, false, true, true, true, false, true, false, false, false, false],
  [false, false, false, false, true, false, true, true, true, false, true],
];

/** The four penalty rules of the standard; the mask with the lowest total is used. */
export function penalty(modules: readonly (readonly boolean[])[]): number {
  const size = modules.length;
  const at = (x: number, y: number): boolean => (modules[y] as readonly boolean[])[x] as boolean;
  let score = 0;
  for (const horizontal of [true, false]) {
    const cell = (line: number, i: number): boolean => (horizontal ? at(i, line) : at(line, i));
    for (let line = 0; line < size; line += 1) {
      // Rule 1: five or more of one colour in a row: 3, and 1 more for each further module.
      let run = 1;
      for (let i = 1; i <= size; i += 1) {
        if (i < size && cell(line, i) === cell(line, i - 1)) {
          run += 1;
        } else {
          if (run >= 5) {
            score += run - 2;
          }
          run = 1;
        }
      }
      // Rule 3: 1:1:3:1:1 with four light modules on one side, inside the symbol: 40 each.
      for (let i = 0; i + 11 <= size; i += 1) {
        for (const pattern of FINDER_LIKE) {
          if (pattern.every((dark, k) => cell(line, i + k) === dark)) {
            score += 40;
          }
        }
      }
    }
  }
  // Rule 2: each 2x2 block of one colour: 3.
  for (let y = 0; y + 1 < size; y += 1) {
    for (let x = 0; x + 1 < size; x += 1) {
      const colour = at(x, y);
      if (at(x + 1, y) === colour && at(x, y + 1) === colour && at(x + 1, y + 1) === colour) {
        score += 3;
      }
    }
  }
  // Rule 4: 10 for each full 5% the share of dark modules lies away from half.
  let dark = 0;
  for (const row of modules) {
    for (const module of row) {
      dark += module ? 1 : 0;
    }
  }
  score += 10 * Math.floor(Math.abs((dark * 100) / (size * size) - 50) / 5);
  return score;
}

function chooseVersion(length: number, options: QrOptions): { version: number; level: QrLevel } {
  const lowest = options.level ?? "L";
  const versions =
    options.version === undefined
      ? Array.from({ length: MAX_VERSION }, (_, i) => i + MIN_VERSION)
      : [options.version];
  for (const version of versions) {
    if (!Number.isInteger(version) || version < MIN_VERSION || version > MAX_VERSION) {
      throw new Error(`a QR code has versions ${MIN_VERSION} to ${MAX_VERSION}`);
    }
    if (fits(length, version, lowest)) {
      const boost = lowest === "L" && (options.boost ?? true) && fits(length, version, "M");
      return { version, level: boost ? "M" : lowest };
    }
  }
  throw new Error(`${length} bytes do not fit in a QR code of ${options.version === undefined ? "any version" : `version ${options.version}`} at level ${lowest}`);
}

/** Encodes `data` (a string as UTF-8) in byte mode. */
export function encodeQr(data: Uint8Array | string, options: QrOptions = {}): QrCode {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const { version, level } = chooseVersion(bytes.length, options);
  const codewords = interleaved(dataCodewordsFor(bytes, version, level), version, level);
  const size = 17 + 4 * version;
  const grid = new Grid(size);
  drawFunctionPatterns(grid, version);
  drawCodewords(grid, codewords);
  let mask = options.mask;
  if (mask === undefined) {
    let best = Number.POSITIVE_INFINITY;
    for (let candidate = 0; candidate < MASKS.length; candidate += 1) {
      applyMask(grid, candidate);
      drawFormat(grid, level, candidate);
      const score = penalty(grid.modules);
      if (score < best) {
        best = score;
        mask = candidate;
      }
      applyMask(grid, candidate);
    }
  } else if (!Number.isInteger(mask) || mask < 0 || mask >= MASKS.length) {
    throw new Error("a QR mask is 0 to 7");
  }
  const chosen = mask as number;
  applyMask(grid, chosen);
  drawFormat(grid, level, chosen);
  return { version, level, mask: chosen, size, modules: grid.modules };
}
