import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import type { ContainmentHost } from "../src/containment.ts";
import { editedExecAllowlistInputs } from "../src/policy.ts";
import { FakeFs } from "./fixtures/fake-fs.ts";

/**
 * Verify pass F3: an unresolved name that may be an 8.3 alias counts as an
 * allowlist input, since it may name package.json or .git. At 2fcc5df that
 * was any component with a "~" and a digit, on every OS. On POSIX there are
 * no 8.3 aliases, so a new `chunk~2.js`, a deleted `backup~1.txt` or a
 * directory `~1` stopped the frozen allowlist for the whole session. Now the
 * rule holds on win32 only, and only for a name in 8.3 shape: a base of at
 * most eight characters holding "~" and a digit, and at most one dot
 * followed by at most three.
 */

const OPTIONS = [
  { optionId: "allow", name: "Allow", kind: "allow_once" as const },
  { optionId: "reject", name: "Reject", kind: "reject_once" as const },
];

function grantedEdit(path: string, kind: "edit" | "delete" = "edit") {
  const request: RequestPermissionRequest = {
    sessionId: "s",
    toolCall: { toolCallId: "e1", name: "Write", kind, locations: [{ path }] },
    options: OPTIONS,
  };
  return [
    { kind: "permission_requested", payload: request },
    {
      kind: "permission_resolved",
      payload: { outcome: { outcome: "selected", optionId: "allow" }, by: "policy:fix", toolCallId: "e1" },
    },
  ];
}

function edited(path: string, host?: ContainmentHost, kind: "edit" | "delete" = "edit"): boolean {
  return editedExecAllowlistInputs(grantedEdit(path, kind), host);
}

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("an unresolved name counts as a possible 8.3 alias on win32 only", () => {
  test("reproduction F3: on POSIX a tilde and a digit are just a name (fake filesystem)", () => {
    const host = new FakeFs("posix").dir("/wt/src").file("/wt/package.json").host();
    // At d2ea918 each of these answered true: one grant stopped the
    // allowlist for the session.
    // "/wt/GIT~1" was "GIT~1": verify pass V2-2 counts every relative
    // location, whatever its name, since its target is unknown.
    for (const path of ["/wt/chunk~2.js", "/wt/backup~1.txt", "/wt/~1/notes.md", "/wt/PACKAG~1.JSO", "/wt/GIT~1"]) {
      expect([path, edited(path, host), edited(path, host, "delete")]).toEqual([path, false, false]);
    }
  });

  test.if(process.platform !== "win32")("reproduction F3 on this machine's filesystem", () => {
    const wt = realpathSync(mkdtempSync(join(tmpdir(), "monad-tilde-")));
    dirs.push(wt);
    writeFileSync(join(wt, "package.json"), "{}");
    writeFileSync(join(wt, "backup~1.txt"), "x");
    mkdirSync(join(wt, "src"));
    for (const path of [
      join(wt, "backup~1.txt"),
      join(wt, "chunk~2.js"),
      join(wt, "~1", "notes.md"),
      join(wt, "deleted~1.txt"),
    ]) {
      expect([path, edited(path), edited(path, undefined, "delete")]).toEqual([path, false, false]);
    }
  });

  test("on win32 an unresolved name in 8.3 shape still counts", () => {
    const host = new FakeFs("win32").dir("C:\\wt\\src").file("C:\\wt\\package.json").host();
    for (const path of [
      "C:\\wt\\chunk~2.js",
      "C:\\wt\\~1\\notes.md",
      "C:\\wt\\PACKAG~1.JSO",
      "C:\\wt\\packag~1.jso. ",
      "C:\\wt\\GIT~1\\config",
      "C:\\wt\\src\\AB12CD~1",
    ]) {
      expect([path, edited(path, host)]).toEqual([path, true]);
    }
  });

  test("on win32 a name that cannot be an 8.3 alias is just a name", () => {
    const host = new FakeFs("win32").dir("C:\\wt\\src").host();
    for (const path of [
      "C:\\wt\\my-component~2.tsx",
      "C:\\wt\\a~1.json5",
      "C:\\wt\\x~1.tar.gz",
      "C:\\wt\\notes~draft.md",
      "C:\\wt\\src\\verylongname~1\\a.ts",
    ]) {
      expect([path, edited(path, host)]).toEqual([path, false]);
    }
  });
});
