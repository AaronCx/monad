import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { type CommandRunner, fold, isShim, realPath, type RunOptions, runCommand } from "./exec";
import { tryRunGit } from "./git/run";
import { readSmallBytes, readSmallFile } from "./manifest";

/**
 * What a person is shown before a checks run starts a program, and what holds
 * the run to it (decision record 0007). Both go through the one place where a
 * check starts anything, its CommandRunner: a run with `recordCommands`
 * starts nothing and says what it would have started, and a run with
 * `onlyShown` starts a program only when its text, made again at that moment,
 * is one that was shown. `projectState` is for what no text shows: the files
 * of the project as they were at the question.
 */

/**
 * The runners whose scripts are shown, each with the files that can put another script, shell or program in the place
 * of what the package.json says. pnpm is none of them: version 12 installs before it runs a script, and starts the
 * scripts of that.
 */
const SCRIPT_RUNNERS: Record<string, readonly string[]> = {
  bun: ["bunfig.toml"],
  npm: [".npmrc", ".corepack.env"],
  yarn: [".yarnrc", ".yarnrc.yml", ".env.yarn", ".npmrc", ".corepack.env"],
};
/** A runner looks for its shell among the programs of the packages first. */
const SHELLS = ["sh", "bash", "zsh"].map((shell) => join("node_modules", ".bin", shell));
/** A name that every runner takes for a script's, and none for an option, a file or a pattern. */
const PLAIN_NAME = /^[\w:][\w:.-]*$/;
/** Those runners, what starts them or a tool like them, and what runs scripts in another way (`node --run`). */
const RUNNERS = new Set([...Object.keys(SCRIPT_RUNNERS), "pnpm", "bunx", "npx", "pnpx", "yarnpkg", "corepack", "run-s", "run-p", "npm-run-all", "npm-run-all2", "concurrently", "--run"]);
/** Commands that start no script, whatever scripts of the same name there are and whatever follows. */
const NO_SCRIPT = new Set(["bun test", "bun build", "bunx biome", "bunx eslint", "bunx tsc"]);
/** And those that start none as they stand: `npm audit fix` installs, and starts the scripts of that. */
const AUDITS = new Set(["bun audit", "bun audit --json", "npm audit", "npm audit --json"]);
/** The files that decide which script a name stands for, in which folder, and with which shell it runs. */
const RUNNER_FILES = ["package.json", ".npmrc", ".yarnrc", ".yarnrc.yml", "pnpm-workspace.yaml", "bunfig.toml"];
/** So many of them are named. */
const MAX_NAMED = 5;
/** Under a command whose script monad cannot name. */
const CANNOT_TELL = "monad cannot tell which script of a package.json this runs, if any";
/** No more of them are read for one command, because monadd reads in its only thread. */
const MAX_FILES = 2_000;
const MAX_MIB = 16;
/** So many files are looked at side by side, so that monadd does something else in between. */
const LOOKS_AT_ONCE = 1_000;

/** The folder as a program finds it that is started there, and looks upwards from it: not by the link that leads to it. */
const whereItIs = (cwd: string): string => realPath(cwd) ?? cwd;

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

/** Whether something beside the package.json can decide what this runner starts, from the run's folder up. */
function canBeReplaced(runner: string, options: RunOptions): boolean {
  // A version manager's shim takes the runner itself, or the node that npm and yarn run on, from a file such as
  // .tool-versions, which can name a folder of the project.
  if ([runner, ...(runner === "bun" ? [] : ["node"])].some((program) => isShim(program, options))) {
    return true;
  }
  const home = whereItIs(homedir());
  for (let dir = options.cwd; ; dir = dirname(dir)) {
    // What is in the home folder itself are the user's own settings, and no project's.
    const names = [...SHELLS, ...(dir === home ? [] : (SCRIPT_RUNNERS[runner] ?? []))];
    if (names.some((name) => existsSync(join(dir, name)))) {
      return true;
    }
    if (dirname(dir) === dir) {
      return false;
    }
  }
}

/** The first of these names, and how many more there are. */
const someOf = (names: string[]): string =>
  names.slice(0, MAX_NAMED).map(shownWord).join(", ") + (names.length > MAX_NAMED ? ` and ${names.length - MAX_NAMED} more` : "");

/** What lstat says of a file, by its path from the session's folder: what it is, its size, its inode and its times. */
export type ProjectState = ReadonlyMap<string, string>;
/** What is said of a folder that git lists: a repository of its own, which monad does not look into. */
const FOLDER = "folder";

async function lookAt(cwd: string, files: readonly string[]): Promise<Map<string, string>> {
  const state = new Map<string, string>();
  for (let from = 0; from < files.length; from += LOOKS_AT_ONCE) {
    const some = files.slice(from, from + LOOKS_AT_ONCE);
    const found = await Promise.all(some.map((file) => lstat(join(cwd, file), { bigint: true }).catch(() => undefined)));
    for (const [index, is] of found.entries()) {
      // git still lists a file that was deleted.
      if (is !== undefined) {
        const what = [is.isSymbolicLink() ? "link" : "file", is.mode, is.size, is.ino, is.mtimeNs, is.ctimeNs].join(" ");
        state.set(some[index] as string, is.isDirectory() ? FOLDER : what);
      }
    }
  }
  return state;
}

/** Every file that git tracks, or does not and does not ignore either. Undefined where git lists none. */
async function projectFiles(cwd: string): Promise<Map<string, string> | undefined> {
  const list = (...of: string[]) => tryRunGit(["ls-files", "-z", ...of, "--", ":(top)"], cwd);
  const [tracked, others] = await Promise.all([list("--cached"), list("--others", "--exclude-standard")]);
  return tracked === undefined || others === undefined ? undefined : await lookAt(cwd, `${tracked}${others}`.split("\0").filter((file) => file !== ""));
}

/**
 * The files of a project that decide which script a runner starts, those that git ignores left out, but with the
 * nearest package.json and with the ones in the folders that links lead to.
 */
async function runnerFiles(cwd: string, manifest: string | undefined, project: ProjectState): Promise<{ files: string[]; links: string[][] }> {
  const files = new Set(manifest === undefined ? [] : [relative(cwd, manifest).replaceAll("\\", "/")]);
  const links: string[][] = [];
  for (const [file, is] of project) {
    const name = file.slice(file.lastIndexOf("/") + 1);
    if (is !== FOLDER && RUNNER_FILES.includes(/[^\0-\x7f]/.test(name) ? fold(name) : name.toLowerCase())) {
      files.add(file);
    } else if (is.startsWith("link")) {
      const at = join(cwd, file);
      const to = await stat(at).then(async (target) => (target.isDirectory() ? await realpath(at) : undefined)).catch(() => undefined);
      if (to !== undefined) {
        links.push([file, to]);
        for (const each of RUNNER_FILES) {
          files.add(`${file}/${each}`);
        }
      }
    }
  }
  return { files: [...files].filter((file) => existsSync(join(cwd, file))).sort(), links };
}

/**
 * What of the repository can decide what a runner runs: by name, and with one hash of it all, so that a change of any
 * of them after the question is another command. The nearest package.json is among them, whose scripts can be shown but
 * not all else that it says.
 */
async function decidingFiles(cwd: string, manifest: string | undefined, project: ProjectState): Promise<string[]> {
  const { files, links } = await runnerFiles(cwd, manifest, project);
  if (files.length > MAX_FILES) {
    throw new Error(`more than ${MAX_FILES} files decide what a runner starts`);
  }
  const hash = createHash("sha256").update(JSON.stringify(links));
  let left = MAX_MIB * 1024 * 1024;
  for (const file of files) {
    const bytes = readSmallBytes(join(cwd, file));
    left -= bytes.length;
    if (left < 0) {
      throw new Error(`the files that decide what a runner starts are together larger than ${MAX_MIB} MiB`);
    }
    hash.update(JSON.stringify([file, sha256(bytes)]));
  }
  return files.length === 0 ? [] : [`what it runs can also depend on ${someOf(files)}, not shown here in full (SHA-256 of all: ${hash.digest("hex")})`];
}

/** Where a yes says nothing of a change that comes after it, because git does not say which files there are. */
function notCovered(project: ProjectState | undefined): string[] {
  const inside = [...(project ?? [])].filter(([, is]) => is === FOLDER).map(([file]) => file);
  return [
    ...(project === undefined ? ["a yes does not cover a later change of the files here, because git lists none"] : []),
    ...(inside.length === 0 ? [] : [`a yes does not cover a later change in the git repositories inside this one: ${someOf(inside.sort())}`]),
  ];
}

/**
 * The project as it is now, for changedSince: every file that git lists, and of those that it ignores the ones that
 * decide what a runner starts. No file is read, so it is quick for many of them, and a time that a program set back
 * still shows, in the ctime. What is behind a link to a folder is not looked at, and what begins with one of the
 * absolute paths in `beside` is left out.
 */
export async function projectState(folder: string, beside: readonly string[]): Promise<ProjectState> {
  const cwd = whereItIs(folder);
  const project = (await projectFiles(cwd)) ?? new Map<string, string>();
  const { files } = await runnerFiles(cwd, manifestAbove(cwd), project);
  const without = beside.map((path) => relative(cwd, join(whereItIs(dirname(path)), basename(path))).replaceAll("\\", "/") + (/[\\/]$/.test(path) ? "/" : ""));
  return new Map([...project, ...(await lookAt(cwd, files))].filter(([file]) => !without.some((path) => file.startsWith(path))));
}

/** The files that are not as they were, new and deleted ones too, or undefined where there are none. */
export function changedSince(before: ProjectState, now: ProjectState): string | undefined {
  const changed = [...new Set([...before.keys(), ...now.keys()])].filter((file) => before.get(file) !== now.get(file));
  return changed.length === 0 ? undefined : someOf(changed.sort());
}

/**
 * A command as a person is shown it: its line, and under it the scripts of package.json that it runs. Which those are
 * monad says in one case alone: `<runner> run <name>`, with a plain name and nothing there that could make the runner
 * take something else. In every other case it says that it cannot tell. Last comes what a yes does not cover, but not
 * for a run in a folder made for it alone, which is no project. It throws where one of the files cannot be read, or
 * they are too many, and the command does not start then.
 */
async function shownCommand(argv: readonly string[], options: RunOptions): Promise<string> {
  const { place } = options;
  const cwd = whereItIs(options.cwd);
  const line = argv.map(shownWord).join(" ") + (place === undefined ? "" : ` (in ${place})`);
  const project = place === undefined ? await projectFiles(cwd) : new Map<string, string>();
  const [program = "", first = "", name = ""] = argv;
  if (NO_SCRIPT.has(`${program} ${first}`) || AUDITS.has(argv.join(" ")) || !wordsIn(argv.join(" ")).some((word) => RUNNERS.has(word))) {
    return [line, ...notCovered(project)].join("\n    ");
  }
  const manifest = manifestAbove(cwd);
  const plain = first === "run" && argv.length === 3 && PLAIN_NAME.test(name) && Object.hasOwn(SCRIPT_RUNNERS, program) && !canBeReplaced(program, { ...options, cwd });
  const scripts = manifest === undefined || !plain ? {} : scriptsIn(manifest);
  const under: string[] = [];
  if (typeof scripts === "string") {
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
  return [line, ...under, ...(await decidingFiles(cwd, manifest, project ?? new Map())), ...notCovered(project)].join("\n    ");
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

/**
 * Says of a command, as it would be shown now, why it may not start, or undefined where it may. Asked before each start
 * of one run, in their order.
 */
export type RefusalOf = (command: string) => Promise<string | undefined>;

/** A runner that starts only what `refusalOf` has nothing against, and the commands it did not start, by the reason. */
export function onlyShown(refusalOf: RefusalOf): { run: CommandRunner; refused: Map<string, string[]> } {
  const refused = new Map<string, string[]>();
  const run: CommandRunner = async (argv, options) => {
    const command = await shownCommand(argv, options);
    const why = await refusalOf(command);
    if (why === undefined) {
      return await runCommand(argv, options);
    }
    refused.set(why, [...(refused.get(why) ?? []), command]);
    return { exitCode: 1, stdout: "", stderr: "", timedOut: false, notStarted: why };
  };
  return { run, refused };
}
