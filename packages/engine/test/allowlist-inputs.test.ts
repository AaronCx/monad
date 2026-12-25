import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { normalizeFileName } from "../src/containment.ts";
import {
  decideFixPermission,
  editedExecAllowlistInputs,
  isExecAllowlistInput,
} from "../src/policy.ts";
import { FakeFs } from "./fixtures/fake-fs.ts";
import { temporaryFolders } from "../../backends/test/fixtures/temporary-folders.ts";

const temporary = temporaryFolders();

/**
 * The "allowlist inputs edited" rule (decision record 0009) compares file
 * names the way Windows matches them, on every OS (status.md finding 3,
 * scout F8): case, alternate data streams, trailing dots and spaces, and 8.3
 * aliases.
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
      payload: { outcome: { outcome: "selected", optionId: "allow" }, by: "policy:fix", toolCallId: "e1" },
    },
  ];
}

describe("allowlist input names are normalized", () => {
  test("reproduction 1(c): Package.json counts, as the same file on a case-insensitive filesystem", () => {
    const dir = temporary("monad-input-case-");
    writeFileSync(join(dir, "package.json"), "{}");
    // At 085e590 both answered false, while on this Mac (and on Windows)
    // Package.json opens package.json.
    expect(isExecAllowlistInput("Package.json")).toBe(true);
    expect(isExecAllowlistInput(join(dir, "Package.json"))).toBe(true);
    expect(editedExecAllowlistInputs(grantedEdit(join(dir, "Package.json")))).toBe(true);
  });

  test("case, alternate data streams, trailing dots and spaces, on every OS", () => {
    for (const path of [
      "PACKAGE.JSON",
      "/wt/Package.Json",
      "C:\\wt\\BUN.LOCK",
      "bun.lockB",
      "Yarn.lock",
      "PNPM-LOCK.YAML",
      "package.json::$DATA",
      "package.json:stream",
      "package.json.",
      "package.json ",
      "package.json. .",
      "/wt/bun.lock:x:$DATA",
      "C:\\wt\\sub\\package-lock.json.",
      "npm-shrinkwrap.json ",
      // U+017F upper-cases to S, as NTFS's upcase table maps it.
      "package.j\u017fon",
    ]) {
      expect([path, isExecAllowlistInput(path)]).toEqual([path, true]);
      expect([path, editedExecAllowlistInputs(grantedEdit(path))]).toEqual([path, true]);
    }
  });

  test("names that are not inputs stay out", () => {
    // Absolute, since verify pass V2-2 counts every relative location
    // whatever its name (its target is unknown); these were relative.
    const dir = temporary("monad-input-names-");
    for (const name of [
      "src/package.json.ts",
      "README.md",
      "tsconfig.json",
      "lock.json",
      "package.jsonx",
      "Package.json/inner.ts",
    ]) {
      const path = join(dir, name);
      expect([path, isExecAllowlistInput(path)]).toEqual([path, false]);
      expect([path, editedExecAllowlistInputs(grantedEdit(path))]).toEqual([path, false]);
    }
    const win = new FakeFs("win32").dir("C:\\wt").host();
    expect(editedExecAllowlistInputs(grantedEdit("C:\\wt\\package.json\\x.ts"), win)).toBe(false);
  });

  test("normalizeFileName", () => {
    expect(normalizeFileName("Package.JSON::$DATA")).toBe("package.json");
    expect(normalizeFileName("bun.lock. ")).toBe("bun.lock");
    expect(normalizeFileName("bun\ufb01\ufe0fg.toml")).toBe("bunfig.toml");
    expect(normalizeFileName("A~1")).toBe("a~1");
  });

  test("an 8.3 alias is compared by its long name, and counts when it does not resolve", () => {
    const fs = new FakeFs("win32")
      .dir("C:\\wt\\src")
      .dir("C:\\wt\\Long Directory", { short: "LONGDI~1" })
      .file("C:\\wt\\package.json", { short: "PACKAG~1.JSO" })
      .file("C:\\wt\\package-lock.json", { short: "PACKAG~2.JSO" })
      .file("C:\\wt\\src\\very-long-name.ts", { short: "VERY-L~1.TS" });
    const host = fs.host();
    expect(editedExecAllowlistInputs(grantedEdit("C:\\wt\\PACKAG~1.JSO"), host)).toBe(true);
    expect(editedExecAllowlistInputs(grantedEdit("C:\\wt\\packag~2.jso"), host)).toBe(true);
    expect(editedExecAllowlistInputs(grantedEdit("C:\\wt\\src\\VERY-L~1.TS"), host)).toBe(false);
    // Does not resolve: not there, relative, or in a form never judged.
    for (const path of ["C:\\wt\\PACKAG~9.JSO", "PACKAG~1.JSO", "src\\X~1", "D:PACKAG~1.JSO"]) {
      expect([path, editedExecAllowlistInputs(grantedEdit(path), host)]).toEqual([path, true]);
    }
    // An alias in a directory above the file is not the file's name.
    expect(editedExecAllowlistInputs(grantedEdit("C:\\wt\\LONGDI~1\\a.ts"), host)).toBe(false);
  });

  test("on POSIX a file really named like an alias is that file", () => {
    const fs = new FakeFs("posix").file("/wt/PACKAG~1.JSO").file("/wt/package.json");
    expect(editedExecAllowlistInputs(grantedEdit("/wt/PACKAG~1.JSO"), fs.host())).toBe(false);
    // POSIX has no 8.3 aliases, so a name that does not exist is not one
    // either (verify pass F3; short-name-alias.test.ts).
    expect(editedExecAllowlistInputs(grantedEdit("/wt/PACKAG~2.JSO"), fs.host())).toBe(false);
  });

  test("once such an edit is granted, every execute forwards", () => {
    const context = {
      worktree: "/wt",
      trust: "trusted" as const,
      execAllowlist: ["git status", "bun run test"],
      execAllowlistInputsEdited: editedExecAllowlistInputs(grantedEdit("/wt/Package.json")),
    };
    const verdict = decideFixPermission(
      {
        sessionId: "s",
        toolCall: {
          toolCallId: "x",
          name: "Bash",
          kind: "execute",
          rawInput: { command: "bun run test" },
        },
        options: OPTIONS,
      },
      context,
    );
    expect(verdict).toEqual({ kind: "forward" });
  });
});
