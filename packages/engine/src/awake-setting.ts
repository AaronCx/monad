import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type AwakeSetting, AwakeSettingSchema } from "@aaroncx/protocol";
import { z } from "zod";
import { replaceOwnFile } from "./own-file.ts";
import { monadStateDir } from "./paths.ts";

/**
 * $MONAD_HOME/awake.json: when monadd keeps this computer awake, as `monad daemon awake` sets it (decision record 0029). A file of its
 * own and no field of app.json, because an older monadd refuses an app.json with a field that it does not know, and then no phone gets in.
 */
export function awakePath(env: Record<string, string | undefined> = process.env): string {
  return join(monadStateDir(env), "awake.json");
}

const AwakeFileSchema = z.object({ awake: AwakeSettingSchema });

/** The setting, and the default where there is no such file or nothing in it that this monad knows. */
export function readAwake(path = awakePath()): AwakeSetting {
  try {
    return AwakeFileSchema.parse(JSON.parse(readFileSync(path, "utf8"))).awake;
  } catch {
    return "turns";
  }
}

export function saveAwake(awake: AwakeSetting, path = awakePath()): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  replaceOwnFile(path, `${JSON.stringify({ awake })}\n`);
}
