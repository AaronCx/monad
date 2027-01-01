import { closeSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { type ByItself, readByItself } from "@aaroncx/engine/by-itself";
import { isServed } from "./other-monadd.ts";

/** The account's environment with that of the file in front. Windows knows a variable by any capitalization, and a program gets both. */
function environment(own: ByItself["env"]): Record<string, string | undefined> {
  const same = (name: string) => (process.platform === "win32" ? name.toUpperCase() : name);
  const names = new Set(Object.keys(own).map(same));
  return { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !names.has(same(name)))), ...own };
}

/**
 * `monadd --by-itself`, which Windows runs at a sign-in and every five minutes (decision record 0022): starts monadd with the
 * environment and the log that `monad daemon install` gave it, and stays until it ends, because Windows starts no second one of a task
 * that runs. Gives what to end with. Nobody reads what it prints.
 */
export async function runByItself(): Promise<number> {
  let given: ByItself | undefined;
  try {
    given = readByItself();
  } catch {
    return 1; // The task is then shown as failed, and `monad daemon status` says why.
  }
  // Somebody took it back, stopped it, or started monadd by hand: nothing is wrong, and nothing is to be done.
  if (given === undefined || given.off || (await isServed(given.env))) {
    return 0;
  }
  const stateDir = given.env.MONAD_HOME as string;
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const log = openSync(join(stateDir, "monadd.log"), "a");
  const monadd = Bun.spawn([...given.program, "--foreground"], {
    cwd: stateDir,
    env: environment(given.env),
    stdin: "ignore",
    stdout: log,
    stderr: log,
    windowsHide: true,
  });
  closeSync(log);
  return await monadd.exited;
}
