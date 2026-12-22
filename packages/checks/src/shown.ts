import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, realpath, stat } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { type CommandRunner, fold, type RunOptions, runCommand } from "./exec";
import { tryRunGit } from "./git/run";
import { readSmallBytes, readSmallFile } from "./manifest";

/**
 * What a person is shown before a checks run starts a program, and what holds
 * the run to it (decision record 0007). Both go through the one place where a
 * check starts anything, its CommandRunner: a run with `recordCommands`
 * starts nothing and says what it would have started, and a run with
 * `onlyShown` starts a program only when its text, made again at that moment,
 * is one that was shown.
 */

/** The programs that run a script of a package.json with `run` and its name. */
const SCRIPT_RUNNERS = ["bun", "npm", "pnpm", "yarn"];
/** Those, what starts them or a tool like them, and what runs scripts in another way (`node --run`). */
const RUNNERS = new Set([...SCRIPT_RUNNERS, "bunx", "npx", "pnpx", "yarnpkg", "corepack", "run-s", "run-p", "npm-run-all", "npm-run-all2", "concurrently", "--run"]);
/** Commands that start no script, whatever scripts of the same name there are. */
const NO_SCRIPT = new Set(["bun test", "bun build", "bun audit", "npm audit", "bunx biome", "bunx eslint", "bunx tsc"]);
/** The files that decide which script a name stands for, in which folder, and with which shell it runs. */
const RUNNER_FILES = ["package.json", ".npmrc", ".yarnrc", ".yarnrc.yml", "pnpm-workspace.yaml", "bunfig.toml"];
/** So many of them are named. */
const MAX_NAMED = 5;
/** Under a command whose script monad cannot name. */
const CANNOT_TELL = "monad cannot tell which script of a package.json this runs, if any";
/** No more of them are read for one command, because monadd reads in its only thread. */
const MAX_FILES = 2_000;
const MAX_MIB = 16;

/** One argument as it is shown: quoted, unless nothing in it could be taken for the space between two. */
const shownWord = (word: string): string => (/^[\w@%+=:,./-]+$/.test(word) ? word : JSON.stringify(word));
/** A script as it is shown: on one line, whatever it holds. */
const shownScript = (script: string): string => (/[\p{Cc}\u2028\u2029]/u.test(script) ? JSON.stringify(script) : script);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const sha256 = (text: string | Buffer): string => createHash("sha256").update(text).digest("hex");

/** The words of a command or a script as a file system and Windows may take them: `NPM`, and `npm.cmd`, for npm. */
const wordsIn = (text: string): string[] => fold(text).split(/[^\w.-]+/).map((word) => word.replace(/\.(exe|cmd|bat|ps1)$/, ""));
/** Whether a script can start others that its text does not name: it has a runner, a pattern, a variable or a quote. */
const mayStartMore = (script: string): boolean => /[$*?[{'"`\\]/.test(script) || wordsIn(script).some((word) => RUNNERS.has(word));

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

/** The scripts that `name` stands for, with the ones that run before and after them, and those that these name in turn. */
function scriptsNamed(first: string, scripts: Record<string, unknown>): Map<string, string> {
  const named = new Map<string, string>();
  const words = new Set([first]); // It grows while it is gone through.
  for (const word of words) {
    for (const name of [`pre${word}`, word, `post${word}`]) {
      const script = Object.hasOwn(scripts, name) ? scripts[name] : undefined;
      if (typeof script === "string" && !named.has(name)) {
        named.set(name, script);
        for (const each of script.split(/[\s;&|()'"`]+/)) {
          words.add(each);
        }
      }
    }
  }
  return named;
}

/** The first of these names, and how many more there are. */
const someOf = (names: string[]): string =>
  names.slice(0, MAX_NAMED).map(shownWord).join(", ") + (names.length > MAX_NAMED ? ` and ${names.length - MAX_NAMED} more` : "");

/**
 * What of the repository can decide what a runner runs: by name, and with one hash of it all, so that a change of any
 * of them after the question is another command. The nearest package.json is among them, whose scripts can be shown but
 * not all else that it says. git lists the others, those that it ignores left out, with the folders that links lead to.
 */
async function decidingFiles(cwd: string, manifest: string | undefined): Promise<string[]> {
  const list = async (...of: string[]) => (await tryRunGit(["ls-files", "-z", ...of, "--", ":(top)"], cwd))?.split("\0").filter((each) => each !== "");
  const [tracked, others] = await Promise.all([list("--stage"), list("--others", "--exclude-standard")]);
  const files = new Set(manifest === undefined ? [] : [relative(cwd, manifest).replaceAll("\\", "/")]);
  const hash = createHash("sha256");
  const closed: string[] = [];
  const add = (file: string) => {
    // A file that was deleted is still listed.
    if (existsSync(join(cwd, file)) && files.add(file).size > MAX_FILES) {
      throw new Error(`more than ${MAX_FILES} files decide what a runner starts`);
    }
  };
  // "<mode> <object> <stage>\t<path>" of what git tracks, and the path alone of what it does not.
  const listed = [...(tracked ?? []).map((line) => [line.slice(0, 6), line.slice(line.indexOf("\t") + 1)] as const), ...(others ?? []).map((file) => ["", file] as const)];
  for (const [mode, file] of listed) {
    const name = file.slice(file.lastIndexOf("/") + 1);
    if (mode === "160000" || name === "") {
      closed.push(file);
    } else if (RUNNER_FILES.includes(/[^\0-\x7f]/.test(name) ? fold(name) : name.toLowerCase())) {
      add(file);
    } else if (mode === "" || mode === "120000") {
      const at = join(cwd, file);
      const to = await lstat(at).then(async (is) => (is.isSymbolicLink() && (await stat(at)).isDirectory() ? await realpath(at) : undefined)).catch(() => undefined);
      if (to !== undefined) {
        hash.update(JSON.stringify([file, to]));
        for (const each of RUNNER_FILES) {
          add(`${file}/${each}`);
        }
      }
    }
  }
  const names = [...files].sort();
  let left = MAX_MIB * 1024 * 1024;
  for (const file of names) {
    const bytes = readSmallBytes(join(cwd, file));
    left -= bytes.length;
    if (left < 0) {
      throw new Error(`the files that decide what a runner starts are together larger than ${MAX_MIB} MiB`);
    }
    hash.update(JSON.stringify([file, sha256(bytes)]));
  }
  return [
    ...(tracked === undefined || others === undefined ? ["monad cannot say what else decides what it runs, because git lists no files here"] : []),
    ...(names.length === 0 ? [] : [`what it runs can also depend on ${someOf(names)}, not shown here in full (SHA-256 of all: ${hash.digest("hex")})`]),
    ...(closed.length === 0 ? [] : [`monad did not look into the git repositories inside this one: ${someOf(closed.sort())}`]),
  ];
}

/**
 * A command as a person is shown it: its line, and under it the scripts of package.json that it runs. Which those are
 * monad says of `<runner> run <name>` alone: an option (`--cwd`, `--filter`, `--prefix`, `-w`) or a word before the
 * name can mean the script of another folder. It throws where one of the files cannot be read, or they are too many,
 * and the command does not start then.
 */
async function shownCommand(argv: readonly string[], { cwd, place }: RunOptions): Promise<string> {
  const line = argv.map(shownWord).join(" ") + (place === undefined ? "" : ` (in ${place})`);
  const [program = "", first = "", name = ""] = argv;
  const runner = wordsIn(program).at(-1) ?? "";
  if (NO_SCRIPT.has(`${runner} ${first}`) || !wordsIn(argv.join(" ")).some((word) => RUNNERS.has(word))) {
    return line;
  }
  const manifest = manifestAbove(cwd);
  const scripts = manifest === undefined ? {} : scriptsIn(manifest);
  const under: string[] = [];
  if (first !== "run" || argv.length !== 3 || !SCRIPT_RUNNERS.includes(runner)) {
    under.push(CANNOT_TELL);
  } else if (typeof scripts === "string") {
    under.push(scripts);
  } else if (typeof scripts[name] !== "string" || !Object.hasOwn(scripts, name)) {
    under.push(CANNOT_TELL);
  } else {
    const named = scriptsNamed(name, scripts);
    under.push(...[...named].map(([each, script]) => `${shownWord(each)}: ${shownScript(script)}`));
    if ([...named.values()].some(mayStartMore)) {
      under.push("these can start more scripts of a package.json, which monad does not show");
    }
  }
  return [line, ...under, ...(await decidingFiles(cwd, manifest))].join("\n    ");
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
