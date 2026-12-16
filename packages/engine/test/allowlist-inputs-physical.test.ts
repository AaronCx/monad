import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { type ContainmentHost, fileNamesOf } from "../src/containment.ts";
import {
  decideFixPermission,
  editedExecAllowlistInputs,
  isExecAllowlistInput,
} from "../src/policy.ts";
import { FakeFs } from "./fixtures/fake-fs.ts";
import { nativePath } from "./fixtures/native-path.ts";

/**
 * Verify pass F2: the allowlist inputs rule (decision record 0009) compared
 * the location's name as written, while the filesystem may open package.json
 * or .git under another name. On HFS+ a name with an ignorable code point
 * (`pack\u200Cage.json`) is package.json: the fix policy granted the edit,
 * the rule did not fire, and `bun run test` stayed allowlisted. A link named
 * otherwise, or a custom 8.3 name, does the same for a file that exists. So
 * the rule drops the code points a filesystem may ignore, and also checks
 * where an absolute location really resolves.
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

function edited(path: string, host?: ContainmentHost): boolean {
  return editedExecAllowlistInputs(grantedEdit(path), host);
}

/** The code points HFS+ ignores in a name (TN1150's case folding table). */
const HFS_IGNORABLE = [
  0x200c, 0x200d, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x206a, 0x206b, 0x206c,
  0x206d, 0x206e, 0x206f, 0xfeff,
].map((code) => String.fromCodePoint(code));

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("an allowlist input under a name the filesystem matches to it", () => {
  test("reproduction F2: every code point HFS+ ignores, in package.json, a lockfile and .git", () => {
    // At a525d6c and at 085e590 every one of these answered false, while on
    // an HFS+ volume each opens package.json, bun.lock or .git/config.
    for (const ignorable of HFS_IGNORABLE) {
      for (const path of [
        nativePath(`/wt/pack${ignorable}age.json`),
        `${ignorable}package.json`,
        `C:\\wt\\bun.lo${ignorable}ck`,
        nativePath(`/wt/.g${ignorable}it/config`),
        nativePath(`/wt/package.json${ignorable}`),
      ]) {
        const label = JSON.stringify(path);
        expect([label, isExecAllowlistInput(path), edited(path)]).toEqual([label, true, true]);
      }
    }
  });

  test("so are the other default ignorable code points, which Linux casefold directories dropped", () => {
    for (const path of ["/wt/pack\u200bage.json", "/wt/pack\u00adage.json", "/wt/yarn\u2060.lock"].map(nativePath)) {
      const label = JSON.stringify(path);
      expect([label, isExecAllowlistInput(path), edited(path)]).toEqual([label, true, true]);
    }
  });

  test("a look-alike that no filesystem folds stays out", () => {
    // U+0430 is Cyrillic a, U+2010 a hyphen.
    const names = ["/wt/p\u0430ckage.json", "/wt/pack-age.json", "/wt/package\u2010lock.json"];
    for (const path of names.map(nativePath)) {
      const label = JSON.stringify(path);
      expect([label, isExecAllowlistInput(path), edited(path)]).toEqual([label, false, false]);
    }
  });

  test("a link named otherwise counts by where it resolves (fake filesystem, both platforms)", () => {
    const posix = new FakeFs("posix")
      .file("/wt/package.json")
      .file("/wt/src/a.ts")
      .dir("/wt/.git")
      .link("/wt/notes.md", "package.json")
      .link("/wt/settings", ".git")
      .link("/wt/b.ts", "src/a.ts");
    expect(edited("/wt/notes.md", posix.host())).toBe(true);
    expect(edited("/wt/settings/config", posix.host())).toBe(true);
    expect(edited("/wt/b.ts", posix.host())).toBe(false);
    const win32 = new FakeFs("win32")
      // A custom short name (fsutil file setshortname) need not have a ~.
      .file("C:\\wt\\package.json", { short: "NOTES.MD" })
      .file("C:\\wt\\src\\a.ts")
      .dir("C:\\wt\\.git")
      .link("C:\\wt\\cfg", "C:\\wt\\.git");
    expect(edited("C:\\wt\\NOTES.MD", win32.host())).toBe(true);
    expect(edited("C:\\wt\\notes.md", win32.host())).toBe(true);
    expect(edited("C:\\wt\\cfg\\config", win32.host())).toBe(true);
    expect(edited("C:\\wt\\src\\a.ts", win32.host())).toBe(false);
  });

  test("a drive-relative location is the name after the drive", () => {
    // `D:package.json` is package.json in drive D's current directory. At
    // 11b4e7b the drive's colon read as a stream separator, leaving `d`.
    for (const path of ["D:package.json", "c:bun.lock", "D:.git", "d:.GIT\\config", "E:yarn.lock."]) {
      expect([path, isExecAllowlistInput(path), edited(path)]).toEqual([path, true, true]);
    }
    // Verify pass V2-2: monad cannot place a drive-relative location (nor, on
    // POSIX, any relative one), so it now counts whatever its name (was
    // false). Its name is still read after the drive.
    for (const path of ["D:src\\a.ts", "D:"]) {
      expect([path, isExecAllowlistInput(path), edited(path)]).toEqual([path, true, true]);
    }
    expect(fileNamesOf("D:src\\a.ts")).toEqual(["src", "a.ts"]);
    expect(edited("C:\\wt\\a.ts", new FakeFs("win32").dir("C:\\wt").host())).toBe(false);
  });

  test.if(process.platform !== "win32")("a real symlink named otherwise stops the allowlist", () => {
    const wt = realpathSync(mkdtempSync(join(tmpdir(), "monad-input-link-")));
    dirs.push(wt);
    writeFileSync(join(wt, "package.json"), '{"scripts":{"test":"bun test"}}');
    symlinkSync("package.json", join(wt, "notes.md"));
    const context = {
      worktree: wt,
      trust: "trusted" as const,
      execAllowlist: ["git status", "bun run test"],
      execAllowlistInputsEdited: editedExecAllowlistInputs(grantedEdit(join(wt, "notes.md"))),
    };
    expect(context.execAllowlistInputsEdited).toBe(true);
    const verdict = decideFixPermission(
      {
        sessionId: "s",
        toolCall: { toolCallId: "x", name: "Bash", kind: "execute", rawInput: { command: "bun run test" } },
        options: OPTIONS,
      },
      context,
    );
    expect(verdict).toEqual({ kind: "forward" });
  });
});
