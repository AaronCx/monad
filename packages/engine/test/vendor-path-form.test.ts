import { describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { type ContainmentHost, vendorOpensAsWritten } from "../src/containment.ts";
import { decideFixPermission } from "../src/policy.ts";
import { FakeFs } from "./fixtures/fake-fs.ts";
import { temporaryFolders } from "../../backends/test/fixtures/temporary-folders.ts";

const temporary = temporaryFolders();

/**
 * Verify pass V2-1: the fix policy judged an edit location as the operating
 * system resolves the string, and resolved a relative one against the
 * worktree. The vendor's file tool resolves it first: Claude Code's Write
 * and Edit run file_path through expandPath, which trims white space,
 * expands "~" and "~/" to the home directory, normalizes to NFC, and
 * resolves a relative path against the vendor's own current directory
 * (READ: cli.js of Claude Code 2.1.71, function t4). So "~/.zshenv",
 * " /etc/x" and an NFD spelling beside an NFC-named link were judged inside
 * the worktree and written outside it. Same verdicts at 085e590.
 *
 * Rule: an edit location is auto-allowed only in the one form expandPath
 * leaves as it is: absolute, no white space at either end, already NFC.
 * Any other spelling that containment places inside goes to a human; one it
 * places outside, or under .git, is still rejected.
 */

const OPTIONS = [
  { optionId: "allow", name: "Allow", kind: "allow_once" as const },
  { optionId: "reject", name: "Reject", kind: "reject_once" as const },
];

function edit(...paths: string[]): RequestPermissionRequest {
  return {
    sessionId: "s",
    toolCall: {
      toolCallId: "t",
      name: "Write",
      kind: "edit",
      locations: paths.map((path) => ({ path })),
    },
    options: OPTIONS,
  };
}

function verdictOf(worktree: string, host: ContainmentHost | undefined, ...paths: string[]): string {
  return decideFixPermission(edit(...paths), {
    worktree,
    trust: "trusted",
    execAllowlist: [],
    execAllowlistInputsEdited: false,
    ...(host ? { containment: host } : {}),
  }).kind;
}

describe("reproduction V2-1 on this machine's filesystem", () => {
  const worktree = realpathSync(temporary("monad-vendor-form-"));
  mkdirSync(join(worktree, "src"));
  writeFileSync(join(worktree, "package.json"), "{}");

  test("a spelling expandPath rewrites goes to a human instead of being allowed", () => {
    for (const path of [
      "~/.zshenv",
      "~/Library/LaunchAgents/x.plist",
      "~",
      "\u00a0~/.zshenv",
      `${join(worktree, "package.json")}\u00a0`,
      "src/a.ts",
    ]) {
      // At 929b858 (and 085e590) every one of these was allowed.
      expect([path, verdictOf(worktree, undefined, path)]).toEqual([path, "forward"]);
    }
  });

  test("the control: an absolute, trimmed, NFC location inside is allowed", () => {
    expect(verdictOf(worktree, undefined, join(worktree, "src", "a.ts"))).toBe("allow");
    expect(verdictOf(worktree, undefined, join(worktree, "new-dir", "new.ts"))).toBe("allow");
  });
});

describe("POSIX (fake filesystem)", () => {
  const nfc = "caf\u00e9";
  const nfd = "cafe\u0301";
  const fs = new FakeFs("posix")
    .dir("/home/u/wt/src")
    .file("/home/u/wt/package.json")
    .dir(`/home/u/wt/${nfd}`)
    .dir("/home/u/.ssh")
    .dir("/etc")
    // Committed by the pull request: an NFC-named link out of the worktree.
    .link(`/home/u/wt/${nfc}`, "/home/u/.ssh");
  const host = fs.host();
  const wt = "/home/u/wt";

  test("leading or trailing white space, ~, relative, and non-NFC spellings forward", () => {
    for (const path of [
      "~/.zshenv",
      "~",
      " /etc/x",
      "\t/home/u/.zshenv",
      "\n/home/u/.zshenv",
      "\u3000/etc/x",
      `${wt}/package.json\t`,
      `${wt}/package.json\n`,
      `${wt}/package.json\u2028`,
      `${wt}/package.json\u3000`,
      `${wt}/src/a.ts\u200b`,
      `\ufeff${wt}/src/a.ts`,
      "src/a.ts",
      "./src/a.ts",
      "package.json/.",
      // On a byte-exact filesystem this is the NFD directory for monad, and
      // the NFC link (to ~/.ssh) for expandPath.
      `${wt}/${nfd}/authorized_keys`,
    ]) {
      expect([path, verdictOf(wt, host, path)]).toEqual([path, "forward"]);
    }
  });

  test("a location containment places outside, or under .git, is still rejected", () => {
    for (const path of [
      "/etc/x ",
      " /etc/x/../x",
      `${wt}/${nfc}/authorized_keys`,
      "/home/u/.ssh/authorized_keys\u00a0",
      "~/.git/config",
      `${wt}/.git/config `,
    ]) {
      expect([path, verdictOf(wt, host, path)]).toEqual([path, "reject"]);
    }
  });

  test("with several locations, a reject beats a forward and a forward beats an allow", () => {
    expect(verdictOf(wt, host, "src/a.ts", "/etc/x")).toBe("reject");
    expect(verdictOf(wt, host, "/etc/x", "src/a.ts")).toBe("reject");
    expect(verdictOf(wt, host, `${wt}/src/a.ts`, "src/b.ts")).toBe("forward");
    expect(verdictOf(wt, host, `${wt}/src/a.ts`, `${wt}/src/b.ts`)).toBe("allow");
  });

  test("the controls: absolute, trimmed, NFC locations inside are allowed", () => {
    for (const path of [`${wt}/src/a.ts`, `${wt}/./src/a.ts`, `${wt}//src/new.ts`, `${wt}/src/caf\u00e9.ts`]) {
      expect([path, verdictOf(wt, host, path)]).toEqual([path, "allow"]);
    }
  });
});

describe("win32 (fake filesystem)", () => {
  const fs = new FakeFs("win32")
    .dir("C:\\Users\\u\\wt\\src")
    .file("C:\\Users\\u\\wt\\package.json")
    .dir("C:\\Users\\u\\Long Name", { short: "LONGNA~1" })
    .dir("C:\\Windows");
  const host = fs.host();
  const wt = "C:\\Users\\u\\wt";

  test("leading or trailing white space, ~, relative, and non-NFC spellings forward", () => {
    for (const path of [
      "~/x.txt",
      "~\\x.txt",
      "~",
      "\u3000\\Users\\u\\evil.txt",
      "\u00a0\\Windows\\x",
      `${wt}\\package.json\u00a0`,
      `${wt}\\src\\a.ts\u2028`,
      `${wt}\\src\\a.ts\u3000`,
      "src\\a.ts",
      "src/new.ts",
      ".\\src\\a.ts",
      "package.json\\.",
      `${wt}\\src\\cafe\u0301.ts`,
    ]) {
      expect([path, verdictOf(wt, host, path)]).toEqual([path, "forward"]);
    }
  });

  test("forms containment never judges, and locations outside, are still rejected", () => {
    for (const path of [" C:\\x", "C:\\Windows\\x\u00a0", "\\Users\\u\\wt\\x", "/c/Users/u/wt/x", "D:x"]) {
      expect([path, verdictOf(wt, host, path)]).toEqual([path, "reject"]);
    }
  });

  test("the deliberate exceptions stay allowed: drive letter case, mixed separators, 8.3 names", () => {
    const longWt = "C:\\Users\\u\\Long Name";
    for (const [root, path] of [
      [wt, `${wt}\\src\\a.ts`],
      [wt, `c${wt.slice(1)}\\src\\a.ts`],
      [wt, "C:/Users/u/wt/src/new.ts"],
      [longWt, "C:\\Users\\u\\LONGNA~1\\x.ts"],
    ] as const) {
      expect([path, verdictOf(root, host, path)]).toEqual([path, "allow"]);
    }
  });
});

describe("vendorOpensAsWritten", () => {
  test("is the form expandPath leaves as it is", () => {
    const posix: ContainmentHost = { platform: "linux" };
    const win: ContainmentHost = { platform: "win32" };
    expect(vendorOpensAsWritten("/a/b", posix)).toBe(true);
    expect(vendorOpensAsWritten("/a/./b", posix)).toBe(true);
    expect(vendorOpensAsWritten("C:\\a\\b", win)).toBe(true);
    expect(vendorOpensAsWritten("c:/a/b", win)).toBe(true);
    for (const [path, host] of [
      ["a/b", posix],
      ["~/a", posix],
      [" /a", posix],
      ["/a ", posix],
      ["/a\u180e", posix],
      ["/pro\ufb01\ufeff", posix],
      ["\ufeff/a", posix],
      ["/a/cafe\u0301", posix],
      ["/a/../b", posix],
      ["a\\b", win],
      ["\\a\\b", win],
      ["C:a", win],
      ["C:\\a\u00a0", win],
    ] as const) {
      expect([path, vendorOpensAsWritten(path, host)]).toEqual([path, false]);
    }
  });
});
