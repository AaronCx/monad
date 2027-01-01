import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keysOut } from "../../src/native/index.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the keys of monad's own models are taken out as they are now, and one that was there once stays out", () => {
  const MONAD_HOME = mkdtempSync(join(tmpdir(), "monad-clean-"));
  roots.push(MONAD_HOME);
  const write = (content: string) => writeFileSync(join(MONAD_HOME, "providers.json"), content, { mode: 0o600 });
  let now = 0;
  const clean = keysOut({ MONAD_HOME, OPENAI_API_KEY: "sk-from-the-environment" }, () => now);
  const said = "sk-from-the-environment, first-key-0123456789, second-key-0123456789, ollama";
  const first = { providers: { box: { baseURL: "https://box.example/v1", apiKey: "first-key-0123456789" }, ollama: { apiKey: "ollama" } } };
  write(JSON.stringify(first));
  // A word that a server on this computer takes for a key protects nothing, and is in ordinary text.
  expect(clean(said)).toBe("[redacted], [redacted], second-key-0123456789, ollama");
  write(JSON.stringify({ providers: { box: { ...first.providers.box, apiKey: "second-key-0123456789" } } }));
  // Not for each part of a long text, but soon.
  expect(clean(said)).toContain("second-key");
  now = 1000;
  expect(clean(said)).toBe("[redacted], [redacted], [redacted], ollama");
  write("{");
  now = 2000;
  expect(clean(said)).toBe("[redacted], [redacted], [redacted], ollama");
});

test("where there is no file the keys of the environment are known", () => {
  const MONAD_HOME = mkdtempSync(join(tmpdir(), "monad-clean-"));
  roots.push(MONAD_HOME);
  expect(keysOut({ MONAD_HOME, ANTHROPIC_API_KEY: "sk-ant-0123456789" })("It is sk-ant-0123456789.")).toBe("It is [redacted].");
});
