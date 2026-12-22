import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { type CommandRunner, type RunOptions, runCommand } from "./exec";

/**
 * What a person is shown before a checks run starts a program, and what holds
 * the run to it (decision record 0007). Both go through the one place where a
 * check starts anything, its CommandRunner: a run with `recordCommands`
 * starts nothing and says what it would have started, and a run with
 * `onlyShown` starts a program only when its text, made again at that moment,
 * is one that was shown.
 */

/** The programs that run a script of a package.json by its name. */
const SCRIPT_RUNNERS = new Set(["bun", "npm", "pnpm", "yarn"]);
/** Commands of bun itself, whatever scripts of the same name there are. */
const BUN_OWN = new Set(["test", "build", "audit"]);

/** One argument as it is shown: quoted, unless nothing in it could be taken for the space between two. */
const shownWord = (word: string): string => (/^[\w@%+=:,./-]+$/.test(word) ? word : JSON.stringify(word));
/** A script as it is shown: on one line, whatever it holds. */
const shownScript = (script: string): string => (/[\p{Cc}\u2028\u2029]/u.test(script) ? JSON.stringify(script) : script);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const keysIn = (value: unknown): number =>
  typeof value !== "object" || value === null
    ? 0
    : Object.values(value).reduce((sum: number, each) => sum + keysIn(each), isObject(value) ? Object.keys(value).length : 0);

/**
 * The scripts of the package.json that a command started in `cwd` finds: the
 * nearest one upwards. A string for one that monad cannot read as its runner
 * may: bun takes comments, and of a name that is there twice bun takes the
 * first and JSON.parse the last.
 */
function scriptsAt(cwd: string): Record<string, unknown> | string {
  let dir = cwd;
  while (!existsSync(join(dir, "package.json"))) {
    if (dirname(dir) === dir) {
      return {};
    }
    dir = dirname(dir);
  }
  let text = "";
  try {
    text = readFileSync(join(dir, "package.json"), "utf8");
    const manifest: unknown = JSON.parse(text);
    const written = text.match(/"(?:[^"\\]|\\.)*"(\s*:)?/g)?.filter((each) => each.endsWith(":")).length ?? 0;
    if (keysIn(manifest) === written) {
      return isObject(manifest) && isObject(manifest.scripts) ? manifest.scripts : {};
    }
  } catch {
    // Said below.
  }
  const hash = createHash("sha256").update(text).digest("hex");
  return `package.json has scripts that monad cannot show (its SHA-256 is ${hash})`;
}

/** The scripts that `words` name, with the ones that run before and after them, and those that these name in turn. */
function scriptsNamed(words: readonly string[], scripts: Record<string, unknown>): Map<string, string> {
  const named = new Map<string, string>();
  const left = [...words];
  for (let word = left.shift(); word !== undefined; word = left.shift()) {
    for (const name of [`pre${word}`, word, `post${word}`]) {
      const script = Object.hasOwn(scripts, name) ? scripts[name] : undefined;
      if (typeof script === "string" && !named.has(name)) {
        named.set(name, script);
        left.push(...script.split(/[\s;&|()'"`]+/));
      }
    }
  }
  return named;
}

/** A command as a person is shown it: its line, and under it the scripts of package.json that it runs. */
function shownCommand(argv: readonly string[], { cwd, place }: RunOptions): string {
  const line = argv.map(shownWord).join(" ") + (place === undefined ? "" : ` (in ${place})`);
  const [program = "", first = ""] = argv;
  const runner = basename(program);
  if (!SCRIPT_RUNNERS.has(runner) || (runner === "bun" && BUN_OWN.has(first))) {
    return line;
  }
  const scripts = scriptsAt(cwd);
  const under =
    typeof scripts === "string"
      ? [scripts]
      : [...scriptsNamed(argv.slice(1), scripts)].map(([name, script]) => `${shownWord(name)}: ${shownScript(script)}`);
  return [line, ...under].join("\n    ");
}

/** A runner that starts nothing, and the commands it was given, as they are shown. */
export function recordCommands(): { run: CommandRunner; commands: string[] } {
  const commands: string[] = [];
  const run: CommandRunner = async (argv, options) => {
    commands.push(shownCommand(argv, options));
    return { exitCode: 1, stdout: "", stderr: "", timedOut: false, notStarted: "only its command was asked for" };
  };
  return { run, commands };
}

/** A runner that starts a command only when `allowed` says yes to it as it would be shown now, and those it did not. */
export function onlyShown(allowed: (command: string) => boolean): { run: CommandRunner; refused: string[] } {
  const refused: string[] = [];
  const run: CommandRunner = async (argv, options) => {
    const command = shownCommand(argv, options);
    if (allowed(command)) {
      return await runCommand(argv, options);
    }
    refused.push(command);
    return { exitCode: 1, stdout: "", stderr: "", timedOut: false, notStarted: "nobody allowed this command as it is now" };
  };
  return { run, refused };
}
