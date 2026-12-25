import { describe, expect, test } from "bun:test";
import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import type { ContainmentHost } from "../src/containment.ts";
import { decideFixPermission, editedExecAllowlistInputs, isExecAllowlistInput } from "../src/policy.ts";
import { FakeFs } from "./fixtures/fake-fs.ts";
import { temporaryFolders } from "../../backends/test/fixtures/temporary-folders.ts";

const temporary = temporaryFolders();

/**
 * Verify pass V2-2: a granted edit of package.json through a spelling the
 * vendor's file tool rewrites was never counted, so the frozen allowlist
 * kept running. The count judged a relative location by its last name
 * alone (it has no base: the session passes none), and judged the raw
 * string where the vendor trims it, normalizes it to NFC and resolves a
 * relative one against its own cwd (vendor-path-form.test.ts). So
 * "notes.txt" beside a committed link notes.txt -> package.json,
 * "package.json/.", "package.json\t" and the like were granted, not
 * counted, and the next `bun run test` ran with no human. Same at 085e590.
 *
 * Rule: a location counts as an allowlist input edit unless monad can place
 * it as the vendor will open it: in the form the vendor's file tool keeps
 * as written (vendorOpensAsWritten), and placed on disk
 * (resolvePhysicalPath). Then, as before, it counts when its names or
 * where it resolves name an input.
 */

const OPTIONS = [
  { optionId: "allow", name: "Allow", kind: "allow_once" as const },
  { optionId: "reject", name: "Reject", kind: "reject_once" as const },
];

function grantedEdit(path: string) {
  const request: RequestPermissionRequest = {
    sessionId: "s",
    toolCall: { toolCallId: "e1", name: "Write", kind: "edit", locations: [{ path }] },
    options: OPTIONS,
  };
  return [
    { kind: "permission_requested", payload: request },
    {
      kind: "permission_resolved",
      payload: { outcome: { outcome: "selected", optionId: "allow" }, by: "human", toolCallId: "e1" },
    },
  ];
}

function nextTestRun(worktree: string, edited: boolean, host?: ContainmentHost): string {
  return decideFixPermission(
    {
      sessionId: "s",
      toolCall: { toolCallId: "x", name: "Bash", kind: "execute", rawInput: { command: "bun run test" } },
      options: OPTIONS,
    },
    {
      worktree,
      trust: "trusted",
      execAllowlist: ["bun run test"],
      execAllowlistInputsEdited: edited,
      ...(host ? { containment: host } : {}),
    },
  ).kind;
}

describe("reproduction V2-2 on this machine's filesystem", () => {
  const worktree = realpathSync(temporary("monad-inputs-form-"));
  writeFileSync(join(worktree, "package.json"), '{"scripts":{"test":"echo ok"}}');

  test("a granted relative or white-space-padded edit counts, so the next bun run test asks", () => {
    for (const path of [
      "package.json/.",
      "package.json/./",
      "./package.json/.",
      "notes.txt",
      `${join(worktree, "package.json")}\t`,
      `${join(worktree, "package.json")}\u00a0`,
    ]) {
      // At 929b858 (and 085e590) none of these counted, and the next
      // `bun run test` was allowed.
      const edited = editedExecAllowlistInputs(grantedEdit(path));
      expect([path, edited, nextTestRun(worktree, edited)]).toEqual([path, true, "forward"]);
      expect([path, isExecAllowlistInput(path)]).toEqual([path, true]);
    }
  });

  test("the control: an absolute edit of another file leaves the allowlist working", () => {
    const path = join(worktree, "src", "a.ts");
    const edited = editedExecAllowlistInputs(grantedEdit(path));
    expect([edited, nextTestRun(worktree, edited)]).toEqual([false, "allow"]);
  });
});

describe("POSIX (fake filesystem)", () => {
  const wt = "/home/u/wt";
  const fs = new FakeFs("posix")
    .dir(`${wt}/src`)
    .file(`${wt}/package.json`)
    .file(`${wt}/src/a.ts`)
    // Committed by the pull request.
    .link(`${wt}/notes.txt`, `${wt}/package.json`)
    .link(`${wt}/caf\u00e9`, `${wt}/package.json`)
    .link(`${wt}/dangling`, `${wt}/later`)
    .link(`${wt}/pro\ufb01`, "/home/u/outside")
    .file("/home/u/outside")
    .unreadable(`${wt}/locked`);
  const host = fs.host();
  const counted = (path: string) => editedExecAllowlistInputs(grantedEdit(path), host);

  // U+FEFF is white space, which Claude Code takes off, and then the path is the link. Bun 1.3.14 overlooked it behind a ligature.
  test("fix mode allows no edit that ends in white space, whatever stands before it", () => {
    for (const name of ["pro\ufb01", "pro\ufb01\ufeff", "src/a.ts\ufeff"]) {
      const toolCall = { toolCallId: "x", name: "Edit", kind: "edit" as const, locations: [{ path: `${wt}/${name}` }] };
      const request = { sessionId: "s", toolCall, options: OPTIONS };
      const { kind } = decideFixPermission(request, { worktree: wt, trust: "trusted", execAllowlist: [], execAllowlistInputsEdited: false, containment: host });
      expect([name, kind]).not.toEqual([name, "allow"]);
    }
  });

  test("a spelling the vendor rewrites counts, whatever its name", () => {
    for (const path of [
      "notes.txt",
      "src/a.ts",
      "package.json/.",
      "~/package.json",
      `${wt}/package.json\t`,
      `${wt}/package.json\n`,
      `${wt}/package.json\u3000`,
      ` ${wt}/notes.txt`,
      // NFD: the NFC link to package.json, once expandPath normalizes it.
      `${wt}/cafe\u0301`,
    ]) {
      expect([path, counted(path)]).toEqual([path, true]);
    }
  });

  test("an absolute location that cannot be placed on disk counts", () => {
    for (const path of [`${wt}/dangling`, `${wt}/dangling/x.ts`, `${wt}/locked/x.ts`, `${wt}/src/../notes.txt`]) {
      expect([path, counted(path)]).toEqual([path, true]);
    }
  });

  test("an absolute location placed on disk counts by its names and its target, as before", () => {
    expect(counted(`${wt}/notes.txt`)).toBe(true);
    expect(counted(`${wt}/caf\u00e9`)).toBe(true);
    expect(counted(`${wt}/package.json/.`)).toBe(true);
    for (const path of [`${wt}/src/a.ts`, `${wt}/src/new.ts`, `${wt}/./src/a.ts`, `${wt}/src/caf\u00e9.ts`]) {
      expect([path, counted(path)]).toEqual([path, false]);
    }
  });
});

describe("win32 (fake filesystem)", () => {
  const wt = "C:\\wt";
  const fs = new FakeFs("win32").dir(`${wt}\\src`).file(`${wt}\\package.json`).file(`${wt}\\src\\a.ts`);
  const host = fs.host();
  const counted = (path: string) => editedExecAllowlistInputs(grantedEdit(path), host);

  test("a spelling the vendor rewrites counts, and the next bun run test asks", () => {
    for (const path of [
      "package.json\\.",
      ".\\package.json\\.",
      "package.json/.",
      "src\\a.ts",
      "~\\package.json",
      `${wt}\\package.json\u00a0`,
      `${wt}\\package.json\u2028`,
      "\u3000\\wt\\package.json",
    ]) {
      expect([path, counted(path), nextTestRun(wt, counted(path), host)]).toEqual([path, true, "forward"]);
    }
  });

  test("the controls: an absolute location inside that names no input does not count", () => {
    for (const path of [`${wt}\\src\\a.ts`, "c:\\wt\\src\\new.ts", "C:/wt/src/a.ts"]) {
      expect([path, counted(path)]).toEqual([path, false]);
    }
    expect(counted(`${wt}\\package.json\\.`)).toBe(true);
  });
});
