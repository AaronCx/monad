import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, fstatSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type AppConfig, AppConfigSchema } from "@aaroncx/protocol";
import { checkOwnFile } from "./own-file.ts";
import { monadStateDir } from "./paths.ts";

/**
 * $MONAD_HOME/app.json: the machine's id, made once, and the public address that `monad device expose` sets
 * (decision record 0014). The address decides which Host the app listener accepts, so a file another user
 * could have written is refused, exactly like providers.json.
 */
export function appConfigPath(env: Record<string, string | undefined> = process.env): string {
  return join(monadStateDir(env), "app.json");
}

/**
 * app.json, or undefined when there is none. Throws when another user owns it or can write it, or when it is
 * not what AppConfigSchema describes; the error names the settings, never their values.
 */
export function readAppConfig(path = appConfigPath(), fstat: typeof fstatSync = fstatSync): AppConfig | undefined {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  try {
    checkOwnFile(fd, path, "monadd", fstat);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(fd, "utf8"));
    } catch {
      throw new Error(`${path} is not valid JSON`);
    }
    const { data, error } = AppConfigSchema.safeParse(parsed);
    if (error) {
      const issues = error.issues.map(({ path: at, code }) => `${at.join(".") || "the top level"} (${code})`);
      throw new Error(`${path} has settings monad does not understand: ${issues.join(", ")}`);
    }
    return data;
  } finally {
    closeSync(fd);
  }
}

/** Writes app.json 0600 in one step, a temporary file renamed over it, so no reader sees half of it. */
export function writeAppConfig(config: AppConfig, path = appConfigPath()): void {
  const parsed = AppConfigSchema.parse(config);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600 });
  // The mode of writeFileSync applies only when it creates the file.
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}

/** app.json, made with a new random machine id when there is none yet. The id never changes afterwards. */
export function ensureAppConfig(path = appConfigPath()): AppConfig {
  const existing = readAppConfig(path);
  if (existing) {
    return existing;
  }
  const config: AppConfig = { machineId: randomUUID() };
  writeAppConfig(config, path);
  return config;
}
