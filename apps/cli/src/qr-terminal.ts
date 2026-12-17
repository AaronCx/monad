import type { QrCode } from "./qr.ts";

/**
 * Draws a QR code in a terminal with half blocks, two rows of modules per line, so a code for a pairing link
 * (version 9 or 10, 53 or 57 modules) takes about 60 columns and 30 lines, the size of a phone's terminal.
 *
 * The colours are set explicitly, black on white, from the fixed part of the 256-colour palette (16 and 231),
 * which a theme does not change: a camera needs dark modules on a light ground, and drawn in the terminal's
 * own colours the code would come out inverted on a dark background.
 */

/** The standard asks for four light modules around the code; two still scan, and save four columns. */
export const QUIET_ZONE = 4;
export const NARROW_QUIET_ZONE = 2;

const BLACK_ON_WHITE = "\x1b[38;5;16;48;5;231m";
const RESET = "\x1b[0m";
/** Indexed by top * 2 + bottom, a dark module being 1. */
const HALF_BLOCKS = [" ", "▄", "▀", "█"];

/** Columns the code takes with this quiet zone. */
export function qrWidth(code: QrCode, quietZone: number): number {
  return code.size + 2 * quietZone;
}

/** The quiet zone that fits `columns`, or undefined when even the narrow one does not. Unknown fits anything. */
export function fittingQuietZone(code: QrCode, columns: number | undefined): number | undefined {
  if (columns === undefined || qrWidth(code, QUIET_ZONE) <= columns) {
    return QUIET_ZONE;
  }
  return qrWidth(code, NARROW_QUIET_ZONE) <= columns ? NARROW_QUIET_ZONE : undefined;
}

/** The lines that draw the code, each ending with a reset so no colour runs on past it. */
export function drawQr(code: QrCode, quietZone = QUIET_ZONE): string[] {
  const span = code.size + 2 * quietZone;
  const dark = (x: number, y: number): number => {
    const mx = x - quietZone;
    const my = y - quietZone;
    const inside = mx >= 0 && my >= 0 && mx < code.size && my < code.size;
    return inside && (code.modules[my] as boolean[])[mx] ? 1 : 0;
  };
  const lines: string[] = [];
  // An odd count leaves the last line's lower half light: a little more quiet zone.
  for (let y = 0; y < span; y += 2) {
    let line = "";
    for (let x = 0; x < span; x += 1) {
      line += HALF_BLOCKS[dark(x, y) * 2 + dark(x, y + 1)];
    }
    lines.push(`${BLACK_ON_WHITE}${line}${RESET}`);
  }
  return lines;
}
