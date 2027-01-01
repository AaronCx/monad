import { join } from "node:path";
import { monadStateDir } from "@aaroncx/engine";

type Env = Record<string, string | undefined>;

/** Where a monad that runs from no checkout has the programs of vendors, and the only folder it looks in (claudeAgentSearchRoots). */
export const vendorFolder = (env: Env = process.env): string => join(monadStateDir(env), "vendor");

/**
 * `word` as one word of a command that somebody pastes into a terminal: exactly that text, whatever it holds.
 *
 * - macOS and Linux: for a POSIX shell, and unchanged where it holds nothing that one reads specially.
 * - Windows: a literal string of PowerShell, the default shell of its terminal. Nothing expands inside single quotes; a quote is
 *   written twice, and PowerShell takes the typographic single quotes for quotes too.
 */
export function shellWord(word: string, platform: string = process.platform): string {
  if (platform === "win32") {
    return `'${word.replace(/['\u2018\u2019\u201a\u201b]/g, "$&$&")}'`;
  }
  return /^[\w@%+:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
}

/**
 * The line that a person pastes into a terminal to have `packages` ("<name>@<version>") in the vendor folder.
 *
 * The folder gets a package.json before Bun comes. Without one of its own Bun takes the next one above it, puts everything beside that
 * and leaves the folder empty: a package.json in somebody's home is enough, and monad goes on saying that nothing is there. An empty
 * one will do, and `touch` leaves one that is there as it is. It may not have a name, because Bun then counts the folder among the
 * workspaces of such a file above. Nobody is led into the folder: where it cannot be made, Bun must not find itself in another one.
 */
export function setUpCommand(packages: string[], env: Env = process.env, platform: string = process.platform): string {
  const isWindows = platform === "win32";
  const folder = vendorFolder(env);
  const [at, manifest, ...names] = [folder, `${folder}${isWindows ? "\\" : "/"}package.json`, ...packages].map((word) => shellWord(word, platform));
  const fetch = `bun add --cwd ${at} --exact ${names.join(" ")}`;
  return isWindows
    ? // No && in the PowerShell that Windows brings along, 5.1.
      `New-Item -ItemType Directory -Force ${at} | Out-Null; if (!(Test-Path -LiteralPath ${manifest})) { Set-Content -LiteralPath ${manifest} '{}' }; ${fetch}`
    : `mkdir -p ${at} && touch ${manifest} && ${fetch}`;
}
