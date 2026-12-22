import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { type CommandRunner, type RunOptions, runCommand } from "./exec";
import { tryRunGit } from "./git/run";
import { readSmallFile } from "./manifest";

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
/** Commands of a runner itself, whatever scripts of the same name there are. */
const OWN_COMMANDS = new Set(["bun test", "bun build", "bun audit", "npm audit"]);
/** The files that decide which script a name stands for, in which folder, and with which shell it runs. */
const RUNNER_FILES = ["package.json", ".npmrc", ".yarnrc", ".yarnrc.yml", "pnpm-workspace.yaml", "bunfig.toml"];
/** So many of them are named. */
const MAX_NAMED = 5;

/** One argument as it is shown: quoted, unless nothing in it could be taken for the space between two. */
const shownWord = (word: string): string => (/^[\w@%+=:,./-]+$/.test(word) ? word : JSON.stringify(word));
/** A script as it is shown: on one line, whatever it holds. */
const shownScript = (script: string): string => (/[\p{Cc}\u2028\u2029]/u.test(script) ? JSON.stringify(script) : script);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

const keysIn = (value: unknown): number =>
  typeof value !== "object" || value === null
    ? 0
    : Object.values(value).reduce((sum: number, each) => sum + keysIn(each), isObject(value) ? Object.keys(value).length : 0);

/** The nearest package.json upwards, which is the one that a command started in `cwd` finds. */
function manifestAbove(cwd: string): string | undefined {
  let dir = cwd;
  while (!existsSync(join(dir, "package.json"))) {
    if (dirname(dir) === dir) {
      return undefined;
    }
    dir = dirname(dir);
  }
  return join(dir, "package.json");
}

/**
 * The scripts of a package.json. A string for one that monad cannot read as its
 * runner may: bun takes comments, and of a name that is there twice bun takes
 * the first and JSON.parse the last.
 */
function scriptsIn(path: string): Record<string, unknown> | string {
  const text = readSmallFile(path);
  try {
    const manifest: unknown = JSON.parse(text);
    const written = text.match(/"(?:[^"\\]|\\.)*"(\s*:)?/g)?.filter((each) => each.endsWith(":")).length ?? 0;
    if (keysIn(manifest) === written) {
      return isObject(manifest) && isObject(manifest.scripts) ? manifest.scripts : {};
    }
  } catch {
    // Said below.
  }
  return `package.json has scripts that monad cannot show (its SHA-256 is ${sha256(text)})`;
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

/**
 * What else of the repository can decide what a runner runs, but for `shown`: by name, and with one hash of it all, so
 * that a change of any of them after the question is another command. git lists them, those that it ignores left out.
 */
async function otherRunnerFiles(cwd: string, shown: string | undefined): Promise<string[]> {
  const patterns = RUNNER_FILES.map((name) => `:(top,glob)**/${name}`);
  const listed = await tryRunGit(["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...patterns], cwd);
  if (listed === undefined) {
    return ["monad cannot say what else decides what it runs, because git lists no files here"];
  }
  // One with a conflict is listed three times, and one that was deleted still is.
  const files = [...new Set(listed.split("\0"))].filter((file) => file !== "" && join(cwd, file) !== shown && existsSync(join(cwd, file))).sort();
  if (files.length === 0) {
    return [];
  }
  const names = files.slice(0, MAX_NAMED).map(shownWord).join(", ") + (files.length > MAX_NAMED ? ` and ${files.length - MAX_NAMED} more` : "");
  const all = sha256(JSON.stringify(files.map((file) => [file, readSmallFile(join(cwd, file))])));
  return [`what it runs can also depend on ${names}, not shown here (SHA-256 of all: ${all})`];
}

/**
 * A command as a person is shown it: its line, and under it the scripts of package.json that it runs. Which those are
 * monad says of `<runner> run <name>` alone: an option (`--cwd`, `--filter`, `--prefix`, `-w`) or a word before the
 * name can mean the script of another folder. It throws where one of the files cannot be read, and the command does
 * not start then.
 */
async function shownCommand(argv: readonly string[], { cwd, place }: RunOptions): Promise<string> {
  const line = argv.map(shownWord).join(" ") + (place === undefined ? "" : ` (in ${place})`);
  const [program = "", first = "", name = ""] = argv;
  const runner = basename(program);
  if (!SCRIPT_RUNNERS.has(runner) || OWN_COMMANDS.has(`${runner} ${first}`)) {
    return line;
  }
  const under: string[] = [];
  let manifest: string | undefined;
  if (first === "run" && argv.length === 3 && !name.startsWith("-")) {
    manifest = manifestAbove(cwd);
    const scripts = manifest === undefined ? {} : scriptsIn(manifest);
    under.push(...(typeof scripts === "string" ? [scripts] : [...scriptsNamed([name], scripts)].map(([each, script]) => `${shownWord(each)}: ${shownScript(script)}`)));
  } else {
    under.push("monad cannot tell which script of a package.json this runs, if any");
  }
  return [line, ...under, ...(await otherRunnerFiles(cwd, manifest))].join("\n    ");
}

/** A runner that starts nothing, and the commands it was given, as they are shown. */
export function recordCommands(): { run: CommandRunner; commands: string[] } {
  const commands: string[] = [];
  const run: CommandRunner = async (argv, options) => {
    commands.push(await shownCommand(argv, options));
    return { exitCode: 1, stdout: "", stderr: "", timedOut: false, notStarted: "only its command was asked for" };
  };
  return { run, commands };
}

/** A runner that starts a command only when `allowed` says yes to it as it would be shown now, and those it did not. */
export function onlyShown(allowed: (command: string) => boolean): { run: CommandRunner; refused: string[] } {
  const refused: string[] = [];
  const run: CommandRunner = async (argv, options) => {
    const command = await shownCommand(argv, options);
    if (allowed(command)) {
      return await runCommand(argv, options);
    }
    refused.push(command);
    return { exitCode: 1, stdout: "", stderr: "", timedOut: false, notStarted: "nobody allowed this command as it is now" };
  };
  return { run, refused };
}
