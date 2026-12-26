import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ModeAwarePermissionPolicy } from "@aaroncx/engine";
import type { SessionMode } from "@aaroncx/protocol";
import { AcpOutlet, type CallOutcome } from "../../src/native/acp.ts";
import { Secrets } from "../../src/native/output.ts";
import { NATIVE_TOOLS, type NativeTool } from "../../src/native/tools/index.ts";
import { cleanUp, makeSession, NEVER, SECRET, type Session, WINDOWS } from "./helpers.ts";

/**
 * What each session mode does with each native tool: the real tools build the
 * requests, the engine's real policy decides them, and what is allowed runs.
 */

afterEach(cleanUp);

const MODES: SessionMode[] = ["interactive", "review", "fix"];

interface Ran extends CallOutcome {
  /** How the policy decided, "human" when it asked one (who always says yes), undefined without a request. */
  by?: string;
  message?: string;
}

async function run(session: Session, mode: SessionMode, name: string, args: object): Promise<Ran> {
  const seen: { by?: string; message?: string } = {};
  const policy = new ModeAwarePermissionPolicy({
    hooks: {
      persistRequested: () => {},
      persistResolved: (_id, _response, meta) => {
        Object.assign(seen, { by: meta.by, message: meta.message });
      },
      setStatus: () => {},
    },
    resolveContext: () => ({
      mode,
      cwd: session.cwd,
      backendKind: "native",
      execAllowlist: ["git status", "echo"],
      execAllowlistInputsEdited: false,
    }),
  });
  const human = {
    requestPermission: () =>
      Promise.resolve({ outcome: { outcome: "selected" as const, optionId: "allow-once" } }),
  };
  const hooks = {
    onUpdate: () => {},
    requestPermission: (params: Parameters<typeof policy.request>[1]) => policy.request("s", params, human),
  };
  const outlet = new AcpOutlet("s", hooks, new Secrets([SECRET]));
  const ctx = { ...session.ctx, toolCallId: outlet.announce(name) };
  const outcome = await outlet.call(NATIVE_TOOLS.get(name) as NativeTool<any>, args, ctx, NEVER);
  return { ...outcome, ...seen };
}

function prepared(): Session {
  const session = makeSession();
  writeFileSync(join(session.cwd, "a.txt"), "inside\n");
  writeFileSync(join(session.outside, "b.txt"), "outside\n");
  symlinkSync(session.outside, join(session.cwd, "link"), "junction");
  return session;
}

describe("shell", () => {
  test("asks a human in interactive and fix, allowlisted or not, and never runs in review", async () => {
    const session = prepared();
    for (const mode of MODES) {
      const { by, ok, message } = await run(session, mode, "shell", { command: "echo hi" });
      expect([by, ok]).toEqual(mode === "review" ? ["policy:review", false] : ["human", true]);
      expect(message?.includes("run_checks") ?? false).toBe(mode === "review");
    }
  });
});

describe("read_file", () => {
  test("inside the session directory is never asked about", async () => {
    const session = prepared();
    for (const mode of MODES) {
      expect(await run(session, mode, "read_file", { path: "a.txt" })).toMatchObject({
        by: `policy:${mode}`,
        ok: true,
        text: "1\tinside\n",
      });
    }
  });

  test("outside, or through a link that leaves, asks a human, and is refused in a review", async () => {
    const session = prepared();
    for (const path of [join(session.outside, "b.txt"), join("link", "b.txt")]) {
      for (const mode of MODES) {
        const { by, ok } = await run(session, mode, "read_file", { path });
        expect([by, ok]).toEqual(mode === "review" ? ["policy:review", false] : ["human", true]);
      }
    }
  });
});

describe("edit_file and write_file", () => {
  const edits = (path: string): [string, object][] => [
    ["write_file", { path, content: "new\n" }],
    ["edit_file", { path, old_string: "new", new_string: "newer" }],
  ];

  test("inside: asked in interactive, refused in review, allowed in fix", async () => {
    const expected = { interactive: ["human", true], review: ["policy:review", false], fix: ["policy:fix", true] };
    for (const mode of MODES) {
      const session = prepared();
      for (const [name, args] of edits("a.txt")) {
        const { by, ok } = await run(session, mode, name, args);
        expect([by, ok]).toEqual(expected[mode] as [string, boolean]);
      }
    }
  });

  test("outside, through a link that leaves, or in .git: never in fix", async () => {
    const session = prepared();
    mkdirSync(join(session.cwd, ".git"));
    const places = [join(session.outside, "new.txt"), join("link", "new.txt"), join(".git", "config")];
    for (const path of places) {
      for (const [name, args] of edits(path)) {
        expect(await run(session, "fix", name, args)).toMatchObject({ by: "policy:fix", ok: false });
      }
      const [name, args] = edits(path)[0] as [string, object];
      expect(await run(session, "interactive", name, args)).toMatchObject({ by: "human", ok: true });
    }
  });
});

describe("the checks", () => {
  test("are allowed in every mode, but for a run in an interactive or a fix session, which is asked about", async () => {
    const session = prepared();
    session.ctx.checks = async (name) => ({ ok: true, text: `${name} ran` });
    for (const mode of MODES) {
      for (const name of ["run_checks", "list_checks", "check_config", "show_diff"]) {
        const by = mode !== "review" && name === "run_checks" ? "human" : `policy:${mode}`;
        expect(await run(session, mode, name, {})).toMatchObject({ by, text: `${name} ran` });
      }
    }
  });
});

describe("in every mode, without a request", () => {
  test("a file tool on monad's state directory or a device fails", async () => {
    const session = prepared();
    const paths = [join(session.stateDir, "providers.json"), ...(WINDOWS ? [] : ["/dev/zero", "/proc/self/environ"])];
    for (const mode of MODES) {
      for (const path of paths) {
        for (const [name, args] of [
          ["read_file", { path }],
          ["write_file", { path, content: "x" }],
          ["edit_file", { path, old_string: "a", new_string: "b" }],
        ] as [string, object][]) {
          const { by, ok } = await run(session, mode, name, args);
          expect([by, ok]).toEqual([undefined, false]);
        }
      }
    }
  });

  test("a call holding a key fails", async () => {
    const session = prepared();
    for (const mode of MODES) {
      const { by, ok } = await run(session, mode, "read_file", { path: SECRET });
      expect([by, ok]).toEqual([undefined, false]);
    }
  });
});
