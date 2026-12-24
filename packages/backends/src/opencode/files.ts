import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isCompiled } from "../claude.ts";
import { NOBODY_ASKED, NOT_STARTED, OPENCODE_GATE_ENV } from "./gate.ts";

/** What monad writes for one start of opencode: the gate, and the second lock behind it (decision record 0021). */

/**
 * The gate's file name. opencode takes the name for the shell's: it leaves out one that is called fish or nu, without a word, and
 * starts another shell. So this never comes from the shell that the person has. On a Mac opencode's words to the model are for zsh.
 */
export const GATE_NAME = process.platform === "darwin" ? "zsh" : "bash";

/** What monad wrote for one start: the names and the text of all that is in each of these folders. */
export type Wrote = Record<string, Record<string, string>>;

/** Writes a folder that only this user can open. */
export function writeFolder(folder: string, files: Record<string, string>): Wrote {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  chmodSync(folder, 0o700);
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(folder, name), text, { mode: 0o700 });
  }
  return { [folder]: files };
}

/** The first of these folders in which anything is not as monad wrote it: gone, changed, not to be started, a link, or one file more. */
export function notAsWritten(wrote: Wrote): string | undefined {
  return Object.entries(wrote).find(([folder, files]) => {
    try {
      const names = Object.keys(files);
      const isWhole = readdirSync(folder).length === names.length;
      return !(isWhole && names.every((name) => isPlainProgram(join(folder, name)) && readFileSync(join(folder, name), "utf8") === files[name]));
    } catch {
      return true;
    }
  })?.[0];
}

function isPlainProgram(path: string): boolean {
  const stat = lstatSync(path);
  return stat.isFile() && (stat.mode & 0o100) !== 0;
}

/** A text as one word for a shell. */
export const quoted = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;

/** What starts this file: a compiled monad is one program, and one that runs from its source needs Bun and the file beside this. */
const PROGRAM = isCompiled(import.meta.dir) ? [process.execPath] : [process.execPath, join(import.meta.dir, "gate-main.ts")];

/**
 * Writes the gate that opencode starts: a real file, because an update can take away what a link leads to. It leaves the
 * session's folder before Bun starts, which reads a bunfig.toml and a .env where it is started. Where to ask is in the file and
 * not in opencode's environment.
 */
export function writeGate(folder: string, address: string, program: string[] = PROGRAM): Wrote {
  const refuse = `{ echo ${quoted(NOBODY_ASKED)}; exit ${NOT_STARTED}; }`;
  return writeFolder(folder, {
    [GATE_NAME]: [
      "#!/bin/sh",
      "# Written by monad for one start of opencode (monad's decision record 0021).",
      `here=$(pwd -P) && cd ${quoted(folder)} || ${refuse}`,
      `${OPENCODE_GATE_ENV}=${quoted(address)} exec ${program.map(quoted).join(" ")} "$here" "$@"`,
      "",
    ].join("\n"),
  });
}

/**
 * The second lock. Where the gate's file is gone, opencode starts another shell without a word: /bin/zsh on a Mac, and elsewhere
 * the bash on its path, or else /bin/sh. zsh and bash read the file that these variables name before they do anything, and the
 * only bash on this path refuses as well. The folder is opencode's whole path, so it finds no other program either.
 */
export function writeLock(folder: string): { env: Record<"PATH" | "ZDOTDIR" | "BASH_ENV", string>; wrote: Wrote } {
  const refuse = `echo "monad did not run this: monad's gate for opencode is not there any more."\nexit ${NOT_STARTED}\n`;
  const wrote = writeFolder(folder, { ".zshenv": refuse, bash: `#!/bin/sh\n${refuse}` });
  return { env: { PATH: folder, ZDOTDIR: folder, BASH_ENV: join(folder, ".zshenv") }, wrote };
}
