import { allowsColor, type Terminal } from "./terminal.ts";

// A terminal cell is roughly twice as tall as it is wide.
const RING = [
  "      0000000",
  "   00000   00000",
  " 0000         0000",
  "0000           0000",
  "000             000",
  "0000           0000",
  " 0000         0000",
  "   00000   00000",
  "      0000000",
];

export function writeRunBanner(terminal: Terminal, env: Record<string, string | undefined> = process.env): void {
  if (!terminal.interactive) return;
  const width = terminal.columns() ?? 27;
  if (width < 5) return;

  const color = allowsColor(env);
  const trueColor = /^(truecolor|24bit)$/i.test(env.COLORTERM ?? "");
  const reset = color ? "\x1b[0m" : "";
  const ink = (rgb: number, index: number) => {
    if (!color) return "";
    return trueColor
      ? `\x1b[38;2;${rgb >> 16};${(rgb >> 8) & 255};${rgb & 255}m`
      : `\x1b[38;5;${index}m`;
  };

  // Each app colour and its nearest neighbour in xterm's fixed 256-colour palette.
  const violet = ink(0xa34cc1, 133);
  const blueViolet = ink(0x885cd4, 98);
  const sky = ink(0x74b3ce, 110);
  const turquoise = ink(0x83c6bd, 115);
  const lime = ink(0xa6d977, 150);
  const yellow = ink(0xc7b85f, 179);
  const peach = ink(0xd2a994, 180);
  const crimson = ink(0xd1355a, 167);
  const arcs = [
    violet, blueViolet, sky, sky, turquoise, turquoise, lime, lime,
    yellow, peach, peach, crimson, violet, violet, blueViolet, violet,
  ];
  const name = `${violet}m${sky}o${turquoise}n${lime}a${peach}d`;
  if (width < 19) {
    terminal.write(`${name}${reset}\n`);
    return;
  }

  const lines = RING.map((row, y) => {
    let previous = "";
    const ring = row.replace(/0/g, (_, x: number) => {
      // Clockwise from the top, with the same colour on both edges of each arc.
      const turn = (1 + Math.atan2(x - 9, 2 * (4 - y)) / (2 * Math.PI)) % 1;
      const next = arcs[Math.floor(turn * arcs.length)]!;
      if (next === previous) return "0";
      previous = next;
      return `${next}0`;
    });
    return ring + (width >= 27 && y === 4 ? `   ${name}` : "") + reset;
  });
  if (width < 27) lines.push(`       ${name}${reset}`);
  terminal.write(`${lines.join("\n")}\n`);
}
