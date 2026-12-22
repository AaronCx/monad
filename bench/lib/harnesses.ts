/**
 * bench/harnesses.json: one entry per harness, holding the literal fragment of
 * Harbor's agent configuration, with `$name` where a value comes from the run.
 * bench/harnesses.md explains the choices.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { findBuild } from "./builds.ts";
import { BENCH_DIR } from "./suites.ts";

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

export interface HarnessDefinition {
  /** The pinned release, or `$commit` for monad, whose release is a build. */
  version: string;
  /** Whether the model requests leave from the task container or from Harbor itself. */
  runs_on: "container" | "host";
  agent: { [key: string]: Json };
}

export interface Harness extends HarnessDefinition {
  /** What result rows call it. Two monad builds share the id and differ in `version`. */
  id: string;
  /** monad only: the commit, the hash of its code and the directory of its binaries. */
  build?: { commit: string; code: string; dir: string };
}

export function readHarnessDefinitions(): Record<string, HarnessDefinition> {
  return JSON.parse(readFileSync(join(BENCH_DIR, "harnesses.json"), "utf8")) as Record<string, HarnessDefinition>;
}

/**
 * A harness from the command line: `terminus-2`, or `monad-native@<commit>` for
 * one built by bench/build.ts. Name monad twice, with two commits, to compare a
 * change with its baseline.
 */
export function selectHarness(spec: string, distDir?: string): Harness {
  const [id, commit, ...rest] = spec.split("@") as [string, ...string[]];
  const definitions = readHarnessDefinitions();
  const definition = Object.hasOwn(definitions, id) ? definitions[id] : undefined;
  if (!definition || rest.length > 0) {
    throw new Error(`unknown harness ${spec}; bench/harnesses.json has ${Object.keys(definitions).join(", ")}`);
  }
  if (definition.version === "$commit") {
    if (!commit) throw new Error(`${id} needs a commit: ${id}@<commit>`);
    const build = findBuild(commit, distDir);
    return { ...definition, id, version: build.commit, build };
  }
  if (commit) throw new Error(`${id} is pinned to ${definition.version} in bench/harnesses.json`);
  return { ...definition, id };
}

/**
 * Fills the placeholders. A string that is only a placeholder takes the value
 * with its type, so `"$context_window"` becomes a number; inside a longer
 * string, and in a key, it becomes text. An unknown placeholder is an error: a
 * typo must not reach Harbor as a literal setting.
 */
export function fill(template: Json, values: Record<string, string | number>): Json {
  const lookup = (name: string): string | number => {
    const value = values[name];
    if (value === undefined) throw new Error(`harnesses.json uses $${name}, which this run does not set`);
    return value;
  };
  const text = (input: string): string => input.replace(/\$([a-z_]+)/g, (_, name: string) => String(lookup(name)));
  if (typeof template === "string") {
    const whole = /^\$([a-z_]+)$/.exec(template);
    return whole ? lookup(whole[1]!) : text(template);
  }
  if (Array.isArray(template)) return template.map((item) => fill(item, values));
  if (template !== null && typeof template === "object") {
    return Object.fromEntries(Object.entries(template).map(([key, value]) => [text(key), fill(value, values)]));
  }
  return template;
}
