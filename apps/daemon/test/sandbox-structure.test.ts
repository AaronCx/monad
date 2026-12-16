import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

/**
 * The sandbox policy allows every tool call without asking. One route leads to it, `monad exec` with
 * MONAD_SANDBOX=1, and this pins that route: no module monadd loads holds it, and no other CLI command loads it.
 */

const ROOT = join(import.meta.dir, "..", "..", "..");
const nameOf = (file: string) => relative(ROOT, file).split(sep).join("/");
const textOf = (name: string) => readFileSync(join(ROOT, name), "utf8");
const SOURCES = [...new Bun.Glob("{apps,packages}/*/src/**/*.ts").scanSync({ cwd: ROOT, absolute: true })]
  .map(nameOf)
  .sort();
const transpiler = new Bun.Transpiler({ loader: "ts" });

/** The repository's own modules a file imports, statically or not. */
function importsOf(name: string, kinds = ["import-statement", "dynamic-import", "require-call"]): string[] {
  return transpiler
    .scanImports(textOf(name))
    .filter(({ kind }) => kinds.includes(kind))
    .map(({ path }) => Bun.resolveSync(path, dirname(join(ROOT, name))))
    .filter((file) => isAbsolute(file) && !file.includes(`${sep}node_modules${sep}`))
    .map(nameOf);
}

/** Every module of the repository that loading `entry` loads. */
function graphOf(entry: string, kinds?: string[]): Set<string> {
  const seen = new Set<string>();
  const visit = (name: string) => {
    if (!seen.has(name) && name.endsWith(".ts")) {
      seen.add(name);
      importsOf(name, kinds).forEach(visit);
    }
  };
  visit(entry);
  return seen;
}

const holding = (pattern: RegExp) => SOURCES.filter((name) => pattern.test(textOf(name)));
const importing = (target: string) => SOURCES.filter((name) => importsOf(name).includes(target));

test("the sandbox policy is defined in sandbox.ts and used by exec.ts, nowhere else", () => {
  expect(holding(/createSandboxPolicy|SandboxPermissionPolicy/)).toEqual([
    "apps/cli/src/exec.ts",
    "apps/cli/src/sandbox.ts",
  ]);
  expect(holding(/policy:sandbox/)).toEqual(["apps/cli/src/sandbox.ts", "packages/protocol/src/events.ts"]);
  expect(holding(/MONAD_SANDBOX/)).toEqual(["apps/cli/src/exec.ts", "apps/cli/src/sandbox.ts", "apps/daemon/src/main.ts"]);
  expect(importing("apps/cli/src/sandbox.ts")).toEqual(["apps/cli/src/exec.ts"]);
  expect(importing("apps/cli/src/exec.ts")).toEqual(["apps/cli/src/main.ts"]);
});

test("monad loads exec.ts only for the exec command", () => {
  const main = textOf("apps/cli/src/main.ts");
  expect(main.split("exec.ts")).toHaveLength(2);
  expect(main).toMatch(/\n {4}case "exec":\n(?: {6}\/\/.*\n)* {6}await \(await import\("\.\/exec\.ts"\)\)\.cmdExec\(rest\);\n {6}break;\n/);
  // What every command loads at start.
  const always = graphOf("apps/cli/src/main.ts", ["import-statement", "require-call"]);
  expect(always.has("apps/cli/src/main.ts")).toBe(true);
  expect([...always].filter((name) => name === "apps/cli/src/exec.ts" || name.endsWith("/sandbox.ts"))).toEqual([]);
});

test("no module monadd loads holds the sandbox policy", () => {
  const daemon = graphOf("apps/daemon/src/main.ts");
  expect(daemon.has("packages/engine/src/policy.ts")).toBe(true);
  expect(daemon.has("packages/backends/src/native/index.ts")).toBe(true);
  expect([...daemon].filter((name) => name.startsWith("apps/cli/"))).toEqual([]);
  const policy = /createSandboxPolicy|SandboxPermissionPolicy|"policy:sandbox"|MONAD_SANDBOX === "1"/;
  expect([...daemon].filter((name) => policy.test(textOf(name)))).toEqual(["packages/protocol/src/events.ts"]);
});
