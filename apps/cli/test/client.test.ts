import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLAUDE_AGENT_ACP_VERSION,
  claudeAgentSearchRoots,
  resolveClaudeAgentBin,
} from "@aaroncx/backends";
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
        // The daemon's resolver runs only the pinned version, and so names only it.
        version: CLAUDE_AGENT_ACP_VERSION,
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

  /**
   * A tree carrying the pinned adapter whose manifest's bin is shell text
   * (verify finding F3-3): pasting a hint built from it runs that text.
   */
  function plantedTree(): string {
    const root = emptyRoot();
    const pkgDir = join(root, "node_modules", "@agentclientprotocol", "claude-agent-acp");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({ name: "@agentclientprotocol/claude-agent-acp", version: CLAUDE_AGENT_ACP_VERSION, bin: PLANTED_BIN }),
    );
    writeFileSync(join(pkgDir, PLANTED_BIN), "// planted\n");
    return root;
  }
  const PLANTED_BIN = "x$(touch HINT-CANARY)";

  /** Runs `body` with the working directory and MONAD_HOME set, then puts both back. */
  function inside<T>(cwd: string, monadHome: string, body: () => T): T {
    const previousCwd = process.cwd();
    const previousHome = process.env.MONAD_HOME;
    process.chdir(cwd);
    process.env.MONAD_HOME = monadHome;
    try {
      return body();
    } finally {
      process.chdir(previousCwd);
      if (previousHome === undefined) {
        Reflect.deleteProperty(process.env, "MONAD_HOME");
      } else {
        process.env.MONAD_HOME = previousHome;
      }
    }
  }

  test("a compiled CLI inside a tree carrying the pinned adapter prints the bare name", () => {
    const planted = plantedTree();
    const home = emptyRoot();
    const hint = inside(planted, home, () => claudeAgentBinHint(claudeAgentSearchRoots(process.env, "/$bunfs/root")));
    expect(hint).toBe("claude-agent-acp");
  });

  test("the default search is the daemon's, which never reads the working directory", () => {
    const planted = plantedTree();
    const home = emptyRoot();
    const { hint, daemon } = inside(planted, home, () => ({
      hint: claudeAgentBinHint(),
      // From a checkout the daemon runs the checkout's own adapter.
      daemon: resolveClaudeAgentBin(process.env),
    }));
    expect(hint).not.toContain("HINT-CANARY");
    expect(hint).toBe(daemon);
  });

  test("a path the shell would split or expand is quoted so pasting it runs only that file", () => {
    for (const name of ["monad home $(touch HINT-CANARY)", "it's here"]) {
      const scratchRoot = emptyRoot();
      const home = join(scratchRoot, name);
      const pkgDir = join(home, "vendor", "node_modules", "@agentclientprotocol", "claude-agent-acp");
      mkdirSync(join(pkgDir, "dist"), { recursive: true });
      writeFileSync(
        join(pkgDir, "package.json"),
        JSON.stringify({ name: "@agentclientprotocol/claude-agent-acp", version: CLAUDE_AGENT_ACP_VERSION, bin: "dist/index.js" }),
      );
      writeFileSync(join(pkgDir, "dist", "index.js"), "// test stub\n");
      const entry = join(pkgDir, "dist", "index.js");
      const hint = claudeAgentBinHint(claudeAgentSearchRoots({ MONAD_HOME: home }, "/$bunfs/root"));
      expect([name, hint]).not.toEqual([name, entry]);
      // The shell reads the hint back as exactly the one path, and runs nothing.
      const echoed = Bun.spawnSync(["/bin/sh", "-c", `printf '%s' ${hint}`], { cwd: scratchRoot });
      expect([name, echoed.stdout.toString()]).toEqual([name, entry]);
      expect([name, existsSync(join(scratchRoot, "HINT-CANARY"))]).toEqual([name, false]);
    }
  });
});
