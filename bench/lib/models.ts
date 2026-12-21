/**
 * bench/models/<name>.json: what every request to one model carries, whichever
 * harness makes it. The proxy sets these on every request and removes what a
 * harness chose itself; the plan and the report keep a copy.
 *
 *     {
 *       "served_name": "the name the server lists",
 *       "context_length": 32768,
 *       "output_limit": 8192,
 *       "settings": { "temperature": 0.6, "top_p": 0.95, "reasoning_effort": "high" }
 *     }
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Json } from "./harnesses.ts";
import { BENCH_DIR } from "./suites.ts";

export const MODELS_DIR = join(BENCH_DIR, "models");

export interface ModelFile {
  /** The name the server lists the model by. Rows carry it. */
  served_name: string;
  /** The window every harness is told, at most the server's own. */
  context_length: number;
  /** The output limit of one request. */
  output_limit: number;
  /** Sent on every request: sampling, reasoning effort, thinking budget, in the server's own names. */
  settings: Record<string, Json>;
}

/** Output limits have their own field, and the proxy writes it in the name each API uses. */
export const OUTPUT_LIMITS = ["max_tokens", "max_completion_tokens", "max_output_tokens", "n_predict"];

const FIELDS = ["served_name", "context_length", "output_limit", "settings"];
const isWhole = (value: unknown): value is number => Number.isInteger(value) && (value as number) > 0;

/** Reads and checks the file of one model. `name` is the file's name without `.json`. */
export function readModel(name: string, dir: string = MODELS_DIR): ModelFile {
  if (!/^[A-Za-z0-9][\w.-]*$/.test(name)) throw new Error(`--model ${name}: give the name of a file in bench/models/, without .json`);
  const path = join(dir, `${name}.json`);
  if (!existsSync(path)) throw new Error(`--model ${name}: there is no bench/models/${name}.json`);
  let file: Record<string, unknown>;
  try {
    file = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`bench/models/${name}.json is not JSON`);
  }
  const problem = (text: string) => new Error(`bench/models/${name}.json: ${text}`);
  const extra = Object.keys(file).find((key) => !FIELDS.includes(key));
  if (extra) throw problem(`${extra} is not a field; the fields are ${FIELDS.join(", ")}`);
  const { served_name, context_length, output_limit, settings } = file;
  if (typeof served_name !== "string" || served_name === "") throw problem("served_name must be the name the server lists");
  if (!isWhole(context_length) || !isWhole(output_limit)) throw problem("context_length and output_limit must be whole numbers");
  if (output_limit >= context_length) throw problem("output_limit must be less than context_length");
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) throw problem("settings must be an object");
  if ("seed" in settings) throw problem("no seed in settings: with a fixed seed, trials would repeat each other");
  if ("model" in settings) throw problem("the model's name is served_name");
  const limit = OUTPUT_LIMITS.find((key) => key in settings);
  if (limit) throw problem(`${limit} does not belong in settings; the output limit is output_limit`);
  return { served_name, context_length, output_limit, settings: settings as Record<string, Json> };
}
