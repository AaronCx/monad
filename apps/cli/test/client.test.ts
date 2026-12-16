import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLAUDE_AGENT_ACP_VERSION,
  claudeAgentSearchRoots,
  resolveClaudeAgentBin,
} from "@aaroncx/backends";
import { RequestError } from "@agentclientprotocol/sdk";
import { claudeAgentBinHint, commandForEntry, describePromptError, InteractiveSession } from "../src/client.ts";
import type { Renderer } from "../src/render.ts";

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
    expect(describePromptError(new RequestError(-32603, "a\x1b[2Kb\nc"))).toBe("error: a\\u{1b}[2Kb\n    c");
  });
});

test("a permission question shows no control character of what it asks about", async () => {
  const lines: string[] = [];
  const line = (text: string) => lines.push(text);
  const renderer = { line, ensureLine: () => {}, dim: (text: string) => text } as unknown as Renderer;
  const terminal = process.stdin.isTTY;
  process.stdin.isTTY = false; // Nobody can answer, so it is cancelled, also where a person runs the tests.
  try {
    await new InteractiveSession(renderer).ask({
      sessionId: "s",
      toolCall: { toolCallId: "c", title: "ls\x1b[1A\nrm x" },
      options: [{ optionId: "o", name: "Yes\r", kind: "allow_once" }],
    });
  } finally {
    process.stdin.isTTY = terminal;
  }
  expect(lines.slice(0, 2)).toEqual([
    "permission requested: ls\\u{1b}[1A\n    rm x",
    "  [1] Yes\\u{d} (allow_once)",
  ]);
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
    // The hint is the entry written the way this OS's terminal runs it;
    // how that is written is tested on its own below.
    expect(claudeAgentBinHint([emptyRoot(), root])).toBe(
      commandForEntry(join(pkgDir, "dist", "index.js")),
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
    expect(hint).toBe(commandForEntry(daemon));
  });

  /** A vendor tree under `<scratch>/<name>` holding the pinned adapter; returns its roots and entry. */
  function vendorTreeNamed(name: string): { scratchRoot: string; roots: string[]; entry: string } {
    const scratchRoot = emptyRoot();
    const home = join(scratchRoot, name);
    const pkgDir = join(home, "vendor", "node_modules", "@agentclientprotocol", "claude-agent-acp");
    mkdirSync(join(pkgDir, "dist"), { recursive: true });
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({ name: "@agentclientprotocol/claude-agent-acp", version: CLAUDE_AGENT_ACP_VERSION, bin: "dist/index.js" }),
    );
    writeFileSync(join(pkgDir, "dist", "index.js"), "// test stub\n");
    const roots = claudeAgentSearchRoots({ MONAD_HOME: home }, "/$bunfs/root");
    return { scratchRoot, roots, entry: join(pkgDir, "dist", "index.js") };
  }

  // /bin/sh is not there on Windows, and the hint there is PowerShell text.
  // The POSIX quoting is also asserted as text on every OS below.
  test.skipIf(process.platform === "win32")(
    "a path the shell would split or expand is quoted so pasting it runs only that file",
    () => {
      for (const name of ["monad home $(touch HINT-CANARY)", "it's here"]) {
        const { scratchRoot, roots, entry } = vendorTreeNamed(name);
        const hint = claudeAgentBinHint(roots);
        expect([name, hint]).not.toEqual([name, entry]);
        // The shell reads the hint back as exactly the one path, and runs nothing.
        const echoed = Bun.spawnSync(["/bin/sh", "-c", `printf '%s' ${hint}`], { cwd: scratchRoot });
        expect([name, echoed.stdout.toString()]).toEqual([name, entry]);
        expect([name, existsSync(join(scratchRoot, "HINT-CANARY"))]).toEqual([name, false]);
      }
    },
  );

  test("on Windows the hint runs the entry with node, as a PowerShell literal string", () => {
    const { roots, entry } = vendorTreeNamed("vendor home");
    expect(claudeAgentBinHint(roots, "win32")).toBe(`node '${entry}'`);
    expect(commandForEntry("C:\\Users\\a\\.monad\\vendor\\dist\\index.js", "win32")).toBe(
      "node 'C:\\Users\\a\\.monad\\vendor\\dist\\index.js'",
    );
    // Nothing expands inside the quotes, and every kind of single quote
    // PowerShell ends a string on is written twice.
    expect(commandForEntry("C:\\it's $(x)\\it\u2018s\u2019 \u201a\u201b.js", "win32")).toBe(
      "node 'C:\\it''s $(x)\\it\u2018\u2018s\u2019\u2019 \u201a\u201a\u201b\u201b.js'",
    );
  });

  test("on macOS and Linux the hint is the entry as one shell word", () => {
    expect(commandForEntry("/home/a/.monad/vendor/dist/index.js", "linux")).toBe(
      "/home/a/.monad/vendor/dist/index.js",
    );
    expect(commandForEntry("/Users/a b/it's $(x)/index.js", "darwin")).toBe(
      `'/Users/a b/it'\\''s $(x)/index.js'`,
    );
  });

  /** PowerShell where it is installed: always on Windows, and on many macOS and Linux machines. */
  const powershell =
    process.platform === "win32" ? (Bun.which("pwsh") ?? "powershell.exe") : Bun.which("pwsh");

  test.skipIf(powershell === null)(
    "PowerShell reads the Windows hint back as exactly the one path, and runs nothing",
    () => {
      for (const name of ["monad home $(New-Item HINT-CANARY)", "it's here", "it\u2019s typographic"]) {
        const { scratchRoot, roots, entry } = vendorTreeNamed(name);
        const hint = claudeAgentBinHint(roots, "win32");
        const out = join(scratchRoot, "argument.txt");
        // A function named node stands in for node.exe (PowerShell runs a
        // function before a program of the same name) and records the path
        // it was given, as UTF-8. The script travels as UTF-16 base64, so no
        // other quoting sits between it and PowerShell.
        const script = `function node { [IO.File]::WriteAllText($env:HINT_OUT, $args[0]) }\n${hint}\n`;
        const ran = Bun.spawnSync(
          [
            powershell as string,
            "-NoProfile",
            "-NonInteractive",
            "-EncodedCommand",
            Buffer.from(script, "utf16le").toString("base64"),
          ],
          { cwd: scratchRoot, env: { ...process.env, HINT_OUT: out } },
        );
        const failure = ran.exitCode === 0 ? "" : ran.stderr.toString();
        expect([name, ran.exitCode, failure]).toEqual([name, 0, ""]);
        expect([name, readFileSync(out, "utf8")]).toEqual([name, entry]);
        expect([name, existsSync(join(scratchRoot, "HINT-CANARY"))]).toEqual([name, false]);
      }
    },
    // Three PowerShell starts, the first one cold: 5.9 s on one of GitHub's
    // Ubuntu runners, past bun's default timeout of 5 s.
    60_000,
  );
});
