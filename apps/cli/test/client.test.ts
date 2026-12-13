import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RequestError } from "@agentclientprotocol/sdk";
import { claudeAgentBinHint, describePromptError } from "../src/client.ts";

describe("describePromptError", () => {
  test("maps the vendor's auth_required to the login command", () => {
    const message = describePromptError(RequestError.authRequired());
    expect(message).toContain("Claude login is required");
    expect(message).toContain("--cli auth login --claudeai");
    // The daemon never proxies vendor auth; the user runs the vendor binary.
    expect(message).toContain("never stores or forwards vendor tokens");
  });

  test("maps the prompt-in-flight code to a wait message", () => {
    const error = new RequestError(-32001, "a prompt is already in flight");
    expect(describePromptError(error)).toContain("already in flight");
  });

  test("falls back to the error message for anything else", () => {
    expect(describePromptError(new Error("boom"))).toBe("error: boom");
  });
});

describe("claudeAgentBinHint", () => {
  const scratch: string[] = [];
  afterEach(() => {
    for (const dir of scratch.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /** A root whose node_modules holds no adapter (also keeps Bun from auto-installing). */
  function emptyRoot(): string {
    const root = mkdtempSync(join(tmpdir(), "monad-cli-hint-"));
    scratch.push(root);
    mkdirSync(join(root, "node_modules"));
    return root;
  }

  test("names the entry the manifest's bin points at when exports hide dist/", () => {
    const root = emptyRoot();
    const pkgDir = join(root, "node_modules", "@agentclientprotocol", "claude-agent-acp");
    mkdirSync(join(pkgDir, "dist"), { recursive: true });
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({
        name: "@agentclientprotocol/claude-agent-acp",
        version: "0.0.0-test",
        bin: { "claude-agent-acp": "dist/index.js" },
        exports: { ".": { import: "./dist/lib.js" }, "./package.json": "./package.json" },
      }),
    );
    writeFileSync(join(pkgDir, "dist", "index.js"), "// test stub\n");
    // Realpaths on both sides: tmpdir() is behind the /var symlink on macOS.
    expect(realpathSync(claudeAgentBinHint([emptyRoot(), root]))).toBe(
      realpathSync(join(pkgDir, "dist", "index.js")),
    );
  });

  test("falls back to the bare command name when no root has the adapter", () => {
    expect(claudeAgentBinHint([emptyRoot(), emptyRoot()])).toBe("claude-agent-acp");
  });
});
