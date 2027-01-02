import { expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const APPS = fileURLToPath(new URL("../../..", import.meta.url));

/** Compiles an app with its own build script, to `outfile` instead of dist. Gives the program. */
export function compile(app: string, name: string, outfile: string): string {
  const cwd = join(APPS, app);
  const { scripts } = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
  // The check of the Bun that builds stands in front, and has its own test.
  const [bun, ...args] = (scripts.build as string).replace(/^.* && /, "").split(" ");
  // What builds monadd is a program of its own, which takes the place as its word.
  const argv = args.includes("src/build.ts") ? [...args, outfile] : args.map((arg) => (arg === `dist/${name}` ? outfile : arg));
  expect([bun, argv.includes(outfile)]).toEqual(["bun", true]);
  const { exitCode, stderr } = Bun.spawnSync([process.execPath, ...argv], { cwd });
  expect([exitCode, exitCode === 0 ? "" : stderr.toString()]).toEqual([0, ""]);
  return process.platform === "win32" ? `${outfile}.exe` : outfile;
}
