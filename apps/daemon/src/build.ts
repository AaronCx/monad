import { closeSync, openSync, readSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";
import "./check-bun.ts";

/**
 * Makes the monadd that people run, in dist or where the first word says. For Windows it is a program without a console: one with a console
 * opens a window of its own wherever Windows starts it by itself (decision record 0022).
 */
const [outfile = "dist/monadd"] = process.argv.slice(2);
const args = ["--compile", "--no-compile-autoload-bunfig", "--no-compile-autoload-dotenv"];
const { exited } = Bun.spawn([process.execPath, "build", ...args, "--outfile", outfile, "src/start.ts"], {
  cwd: join(import.meta.dir, ".."),
  stdio: ["ignore", "inherit", "inherit"],
});
const code = await exited;
if (code === 0 && process.platform === "win32") {
  takeConsoleAway(resolve(import.meta.dir, "..", `${outfile.replace(/\.exe$/, "")}.exe`));
}
process.exit(code);

/**
 * A program for Windows says in two bytes of its head whether it has a console (3) or not (2). Bun's --windows-hide-console is to write
 * them, and does nothing in 1.3.14: what makes the program for Windows is done before it comes to that (StandaloneModuleGraph.zig).
 */
function takeConsoleAway(program: string): void {
  const file = openSync(program, "r+");
  try {
    const at = (place: number, length: number): Buffer => {
      const bytes = Buffer.alloc(length);
      readSync(file, bytes, 0, length, place);
      return bytes;
    };
    const head = at(0x3c, 4).readUInt32LE();
    if (at(head, 4).toString("latin1") !== "PE\0\0" || ![2, 3].includes(at(head + 0x5c, 2).readUInt16LE())) {
      throw new Error(`${program} does not begin like a program for Windows`);
    }
    writeSync(file, Buffer.from([2, 0]), 0, 2, head + 0x5c);
  } finally {
    closeSync(file);
  }
}
