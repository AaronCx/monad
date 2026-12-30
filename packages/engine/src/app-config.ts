import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type AppConfig, AppConfigSchema } from "@aaroncx/protocol";
import { z } from "zod";
import { checkOwnFile, replaceOwnFile } from "./own-file.ts";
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
  return readAs(AppConfigSchema, path, fstat);
}

/** What readAppConfig does, for the schema that the caller needs. */
function readAs<T>(schema: z.ZodType<T>, path: string, fstat: typeof fstatSync): T | undefined {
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
    const { data, error } = schema.safeParse(parsed);
    if (error) {
      if (error.issues.every((issue) => issue.path[0] === "address")) {
        throw new Error(
          `the address for phones in ${path} is not one that monad takes; run monad device expose, which writes a new one, or take "address" out of that file`,
        );
      }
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
  replaceOwnFile(path, `${JSON.stringify(parsed, null, 2)}\n`);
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

/**
 * Switches one of monad's own ways in app.json: the door for the home network, or the relay, with null for none. Off is no field: an older
 * monadd refuses one that it does not know. An address that stayed only for these ways goes with the last of them.
 */
export function saveAppWay(way: { home: boolean } | { relay: string | null }, path = appConfigPath()): void {
  const { home, relay, withdrawn, address, ...rest } = { ...ensureAppConfig(path), ...way };
  const on = { ...(home ? { home } : {}), ...(relay ? { relay } : {}) };
  const signed = address !== undefined && !(withdrawn && Object.keys(on).length === 0);
  writeAppConfig({ ...rest, ...on, ...(signed ? { address, ...(withdrawn ? { withdrawn } : {}) } : {}) }, path);
}

/** app.json with any address in it, for the one place that writes over the address without reading it. */
const AnyAddressSchema = AppConfigSchema.extend({ address: z.unknown().optional() });

/**
 * Sets the public address in app.json, which is made when there is none yet, and keeps the rest. It also takes the
 * place of an address that readAppConfig refuses, so that `monad device expose` can repair such a file. Whatever else
 * is wrong with the file throws as it does there.
 */
export function saveAppAddress(address: string, path = appConfigPath()): void {
  const { withdrawn: _, ...saved } = readAs(AnyAddressSchema, path, fstatSync) ?? { machineId: randomUUID() };
  writeAppConfig({ ...saved, address }, path);
}
