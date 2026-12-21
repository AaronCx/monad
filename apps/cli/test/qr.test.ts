import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { pairingLink } from "@aaroncx/protocol";
import { encodeQr, penalty, type QrLevel } from "../src/qr.ts";
import { drawQr, fittingQuietZone, NARROW_QUIET_ZONE, QUIET_ZONE, qrWidth } from "../src/qr-terminal.ts";

/**
 * The encoder against matrices that python-qrcode, an independent encoder, made for the same data, version,
 * level and mask (fixtures/qr-reference.json). While it was written it also matched python-qrcode on 640
 * cases (48 random pairing links at every mask, and every version 1 to 40 at L and M) and segno wherever segno
 * pads by the standard, and zxing-cpp decoded the terminal drawings of 24 links; that harness is not part of
 * the suite because it needs Python.
 */

interface ReferenceCase {
  name: string;
  text?: string;
  hex?: string;
  version: number;
  level: QrLevel;
  mask: number;
  rows: string[];
}

const reference = JSON.parse(readFileSync(new URL("./fixtures/qr-reference.json", import.meta.url), "utf8")) as {
  cases: ReferenceCase[];
};

function bytesOf(c: ReferenceCase): Uint8Array {
  return c.text === undefined ? new Uint8Array(Buffer.from(c.hex as string, "hex")) : new TextEncoder().encode(c.text);
}

function rowsOf(modules: boolean[][]): string[] {
  return modules.map((row) => row.map((dark) => (dark ? "1" : "0")).join(""));
}

describe("encodeQr against an independent encoder", () => {
  for (const c of reference.cases) {
    test(`${c.name}: version ${c.version} ${c.level}, mask ${c.mask}, module by module`, () => {
      const code = encodeQr(bytesOf(c), { version: c.version, level: c.level, boost: false, mask: c.mask });
      expect(code.size).toBe(17 + 4 * c.version);
      expect(rowsOf(code.modules)).toEqual(c.rows);
    });
  }

  test("a link gets the smallest version that holds it, at level L", () => {
    for (const c of reference.cases.filter((c) => c.text !== undefined)) {
      const code = encodeQr(c.text as string);
      expect([code.version, code.level]).toEqual([c.version, c.level]);
    }
  });
});

describe("encodeQr's choices", () => {
  test("version 1 holds 17 bytes at L and 14 at M; one more needs version 2", () => {
    expect(encodeQr(new Uint8Array(17), { boost: false }).version).toBe(1);
    expect(encodeQr(new Uint8Array(18), { boost: false }).version).toBe(2);
    expect(encodeQr(new Uint8Array(14), { level: "M" }).version).toBe(1);
    expect(encodeQr(new Uint8Array(15), { level: "M" }).version).toBe(2);
  });

  test("M is used instead of L when the data fits the same version, unless boosting is off", () => {
    expect(encodeQr(new Uint8Array(14)).level).toBe("M");
    expect(encodeQr(new Uint8Array(15)).level).toBe("L");
    expect(encodeQr(new Uint8Array(14), { boost: false }).level).toBe("L");
  });

  test("the mask chosen has the lowest penalty of the eight", () => {
    const text = pairingLink({
      address: "https://box.example.ts.net:7443",
      pairingId: "0b0e2d4c-1a2b-4c3d-8e4f-5a6b7c8d9e0f",
      secret: "S_-BE-wMfHCCwW80icQ3wPzRJ42YJAuH54DhoL4_Kss",
      machineId: "402350ca-9dfc-46b6-a887-85ad79ff9b0d",
    });
    const chosen = encodeQr(text);
    const scores = Array.from({ length: 8 }, (_, mask) => penalty(encodeQr(text, { mask }).modules));
    expect(penalty(chosen.modules)).toBe(Math.min(...scores));
    expect(scores.indexOf(Math.min(...scores))).toBe(chosen.mask);
  });

  test("refuses what no version holds, a version out of range and a mask out of range", () => {
    expect(() => encodeQr(new Uint8Array(2954))).toThrow("do not fit");
    expect(() => encodeQr(new Uint8Array(100), { version: 2 })).toThrow("version 2");
    expect(() => encodeQr("x", { version: 41 })).toThrow("versions 1 to 40");
    expect(() => encodeQr("x", { mask: 8 })).toThrow("mask");
  });

  test("a string is encoded as its UTF-8 bytes", () => {
    const text = "Grüße";
    expect(rowsOf(encodeQr(text, { mask: 1 }).modules)).toEqual(
      rowsOf(encodeQr(new TextEncoder().encode(text), { mask: 1 }).modules),
    );
  });
});

describe("drawQr", () => {
  const strip = stripVTControlCharacters;
  const glyph: Record<string, [number, number]> = { " ": [0, 0], "▄": [0, 1], "▀": [1, 0], "█": [1, 1] };
  const code = encodeQr("monad-pair://v1?test");

  test("two module rows per line, read back exactly, inside a light quiet zone", () => {
    for (const quietZone of [QUIET_ZONE, NARROW_QUIET_ZONE]) {
      const lines = drawQr(code, quietZone).map(strip);
      const span = code.size + 2 * quietZone;
      expect(lines.length).toBe(Math.ceil(span / 2));
      const read: number[][] = Array.from({ length: lines.length * 2 }, () => []);
      lines.forEach((line, y) => {
        expect(Array.from(line).length).toBe(span);
        for (const char of line) {
          const [top, bottom] = glyph[char] as [number, number];
          read[2 * y]?.push(top);
          read[2 * y + 1]?.push(bottom);
        }
      });
      for (let y = 0; y < read.length; y += 1) {
        for (let x = 0; x < span; x += 1) {
          const mx = x - quietZone;
          const my = y - quietZone;
          const inside = mx >= 0 && my >= 0 && mx < code.size && my < code.size;
          const want = inside && (code.modules[my] as boolean[])[mx] ? 1 : 0;
          expect(read[y]?.[x]).toBe(want);
        }
      }
    }
  });

  test("black on white from the fixed palette, reset at the end of every line, whatever the theme", () => {
    for (const line of drawQr(code)) {
      expect(line.startsWith("\x1b[38;5;16;48;5;231m")).toBe(true);
      expect(line.endsWith("\x1b[0m")).toBe(true);
    }
  });

  test("the quiet zone narrows to fit the terminal, and nothing is drawn when even that does not fit", () => {
    const width = qrWidth(code, QUIET_ZONE);
    expect(fittingQuietZone(code, undefined)).toBe(QUIET_ZONE);
    expect(fittingQuietZone(code, width)).toBe(QUIET_ZONE);
    expect(fittingQuietZone(code, width - 1)).toBe(NARROW_QUIET_ZONE);
    expect(fittingQuietZone(code, qrWidth(code, NARROW_QUIET_ZONE) - 1)).toBeUndefined();
  });

  test("a typical pairing link fits 61 columns with the full quiet zone, and 60 with the narrow one", () => {
    const link = pairingLink({
      address: "https://a-machine-name.tail0000ab.example.ts.net:7443",
      pairingId: "0b0e2d4c-1a2b-4c3d-8e4f-5a6b7c8d9e0f",
      secret: "S_-BE-wMfHCCwW80icQ3wPzRJ42YJAuH54DhoL4_Kss",
      machineId: "402350ca-9dfc-46b6-a887-85ad79ff9b0d",
    });
    const typical = encodeQr(link);
    expect(typical.version).toBe(9);
    expect(qrWidth(typical, QUIET_ZONE)).toBe(61);
    expect(fittingQuietZone(typical, 60)).toBe(NARROW_QUIET_ZONE);
    expect(drawQr(typical).length).toBe(31);
  });
});
