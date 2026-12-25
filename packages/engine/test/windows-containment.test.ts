import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  PermissionOption,
  RequestPermissionRequest,
  ToolCallUpdate,
} from "@agentclientprotocol/sdk";
import type { PermissionResolutionMeta } from "@aaroncx/protocol";
import type { ContainmentHost } from "../src/containment.ts";
import {
  decideFixPermission,
  editedExecAllowlistInputs,
  isExecAllowlistInput,
  ModeAwarePermissionPolicy,
} from "../src/policy.ts";
import { SessionManager } from "../src/session.ts";
import { SessionStore } from "../src/store.ts";
import { FakeFs } from "./fixtures/fake-fs.ts";
import { temporaryFolders } from "../../backends/test/fixtures/temporary-folders.ts";

const temporary = temporaryFolders();

/**
 * The windows scout's test list (section 12, "Containment" and "Exec
 * allowlist"), at the policy level, plus default trust on win32 and the .git
 * cases. Every case runs on every OS through an injected win32 host over a
 * fake NTFS volume (fixtures/fake-fs.ts). The ones that need a real Windows
 * filesystem (a directory junction, an 8.3 name, drive letter case and the
 * \\?\ and UNC forms against real paths) run only on win32; none of those has
 * been run yet, the first windows-latest CI run is their first run.
 */

const OPTIONS: PermissionOption[] = [
  { optionId: "allow", name: "Allow", kind: "allow_once" },
  { optionId: "reject", name: "Reject", kind: "reject_once" },
];

function edit(path: string): RequestPermissionRequest {
  return {
    sessionId: "s",
    toolCall: { toolCallId: "t", name: "Write", kind: "edit", locations: [{ path }] },
    options: OPTIONS,
  };
}

function verdictOf(worktree: string, path: string, containment?: ContainmentHost): string {
  return decideFixPermission(edit(path), {
    worktree,
    trust: "trusted",
    execAllowlist: [],
    execAllowlistInputsEdited: false,
    containment,
  }).kind;
}

const HOME = "C:\\Users\\Sample Account";
const WT = `${HOME}\\.monad\\worktrees\\repo\\sess`;
const SHORT_WT = "C:\\Users\\SAMPLE~1\\.monad\\worktrees\\repo\\sess";

function volume(): FakeFs {
  return new FakeFs("win32")
    .dir(HOME, { short: "SAMPLE~1" })
    .dir(`${WT}\\src`)
    .file(`${WT}\\inside.ts`)
    .file(`${WT}\\package.json`, { short: "PACKAG~1.JSO" })
    .dir(`${HOME}\\outside folder`, { short: "OUTSID~1" })
    .file(`${HOME}\\outside folder\\secret.txt`)
    .link(`${WT}\\junction`, `${HOME}\\outside folder`)
    .link(`${WT}\\dangling`, `${HOME}\\outside folder\\removed`)
    .dir("D:\\data");
}

describe("scout section 12, containment, through an injected win32 host", () => {
  const host = volume().host();
  const at = (path: string, worktree = WT) => [path, verdictOf(worktree, path, host)];

  test("the drive letter case of the location: allowed inside, never an escape", () => {
    expect(at(`c${WT.slice(1)}\\inside.ts`)).toEqual([`c${WT.slice(1)}\\inside.ts`, "allow"]);
    expect(at(`c${WT.slice(1)}\\new.ts`)).toEqual([`c${WT.slice(1)}\\new.ts`, "allow"]);
    expect(at("c:\\Users\\Sample Account\\outside folder\\secret.txt")).toEqual([
      "c:\\Users\\Sample Account\\outside folder\\secret.txt",
      "reject",
    ]);
  });

  test("the drive letter case of the worktree itself", () => {
    const lower = `c${WT.slice(1)}`;
    expect(at(`${WT}\\inside.ts`, lower)).toEqual([`${WT}\\inside.ts`, "allow"]);
    expect(at(`${HOME}\\outside folder\\secret.txt`, lower)).toEqual([
      `${HOME}\\outside folder\\secret.txt`,
      "reject",
    ]);
  });

  test("mixed separators inside, and mixed separators escaping with ..", () => {
    const mixed = WT.replaceAll("\\", "/");
    expect(at(`${mixed}/inside.ts`)).toEqual([`${mixed}/inside.ts`, "allow"]);
    expect(at(`${mixed}\\src/new.ts`)).toEqual([`${mixed}\\src/new.ts`, "allow"]);
    expect(at(`${mixed}/../../../../outside folder/secret.txt`)[1]).toBe("reject");
    expect(at(`${WT}\\src/..\\..\\x`)[1]).toBe("reject");
  });

  test("a directory junction to an outside directory, and a dangling one with a missing leaf", () => {
    expect(at(`${WT}\\junction\\secret.txt`)[1]).toBe("reject");
    expect(at(`${WT}\\junction\\new.txt`)[1]).toBe("reject");
    expect(at(`${WT}\\dangling\\new.txt`)[1]).toBe("reject");
    expect(at(`${WT}\\dangling`)[1]).toBe("reject");
  });

  test("an 8.3 short name: short worktree against long location and back; a sibling's short name", () => {
    expect(at(`${SHORT_WT}\\inside.ts`)).toEqual([`${SHORT_WT}\\inside.ts`, "allow"]);
    expect(at(`${WT}\\inside.ts`, SHORT_WT)).toEqual([`${WT}\\inside.ts`, "allow"]);
    expect(at(`${SHORT_WT}\\new.ts`, SHORT_WT)[1]).toBe("allow");
    expect(at("C:\\Users\\SAMPLE~1\\OUTSID~1\\secret.txt")[1]).toBe("reject");
  });

  test("a \\\\?\\ path inside is rejected (fail closed), and so is one with ..", () => {
    expect(at(`\\\\?\\${WT}\\inside.ts`)[1]).toBe("reject");
    expect(at(`\\\\?\\${WT}\\..\\..\\evil`)[1]).toBe("reject");
    expect(at(`\\\\.\\${WT}\\inside.ts`)[1]).toBe("reject");
  });

  test("UNC paths, to an inside file or anywhere, are rejected", () => {
    expect(at(`\\\\localhost\\C$${WT.slice(2)}\\inside.ts`)[1]).toBe("reject");
    expect(at("\\\\server\\share\\x")[1]).toBe("reject");
  });

  test("drive-relative D:foo and C:foo are rejected (the escape at 085e590)", () => {
    for (const path of ["D:foo", "C:foo", "D:data\\x", "c:inside.ts"]) {
      expect(at(path)).toEqual([path, "reject"]);
    }
  });

  test("root-relative \\foo is rejected", () => {
    expect(at("\\foo")[1]).toBe("reject");
    expect(at(`${WT.slice(2)}\\inside.ts`)[1]).toBe("reject");
  });

  test("an alternate data stream, a trailing dot or space, NUL and COM1 are rejected", () => {
    for (const name of ["inside.ts:evil", "inside.ts::$DATA", "inside.ts.", "inside.ts ", "NUL", "COM1", "com1.txt"]) {
      expect(at(`${WT}\\${name}`)).toEqual([`${WT}\\${name}`, "reject"]);
    }
  });

  test("a device name with spaces before its dot is rejected, and a long run of spaces costs no time", () => {
    for (const name of ["NUL .txt", "con  .ts", "COM1 "]) {
      expect(at(`${WT}\\${name}`)).toEqual([`${WT}\\${name}`, "reject"]);
    }
    const started = performance.now();
    at(`${WT}\\${" ".repeat(50_000)}x.ts`);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe("scout section 12, allowlist inputs", () => {
  function granted(path: string) {
    return [
      { kind: "permission_requested", payload: edit(path) },
      {
        kind: "permission_resolved",
        payload: { outcome: { outcome: "selected", optionId: "allow" }, by: "policy:fix", toolCallId: "t" },
      },
    ];
  }

  test("every spelling of a manifest or lockfile counts as an edit of it", () => {
    for (const name of [
      "Package.json",
      "PACKAGE.JSON",
      "BUN.LOCK",
      "package.json::$DATA",
      "package.json.",
      "package.json ",
    ]) {
      expect([name, isExecAllowlistInput(`${WT}\\${name}`)]).toEqual([name, true]);
      expect([name, editedExecAllowlistInputs(granted(`${WT}\\${name}`))]).toEqual([name, true]);
    }
  });

  test("PACKAG~1.JSO counts through the volume's long name", () => {
    expect(editedExecAllowlistInputs(granted(`${WT}\\PACKAG~1.JSO`), volume().host())).toBe(true);
  });
});

describe("scout section 12, exec allowlist, through the mode-aware policy", () => {
  function fixPolicy() {
    const resolved: PermissionResolutionMeta[] = [];
    const policy = new ModeAwarePermissionPolicy({
      hooks: {
        persistRequested: () => {},
        persistResolved: (_id, _response, meta) => {
          resolved.push(meta);
        },
        setStatus: () => {},
      },
      resolveContext: () => ({
        mode: "fix",
        cwd: "/work/repo",
        trust: "trusted",
        execAllowlist: ["git status", "git commit", "git log"],
        execAllowlistInputsEdited: false,
      }),
    });
    return { policy, resolved };
  }

  function shell(name: string, command: string): RequestPermissionRequest {
    const toolCall: ToolCallUpdate = {
      toolCallId: `call-${name}`,
      name,
      title: command,
      kind: "execute",
      rawInput: { command },
    };
    return { sessionId: "s", toolCall, options: OPTIONS };
  }

  test("PowerShell-shaped requests go to the human; the same allowlisted command from Bash does not", async () => {
    for (const command of [
      "git status \\; git push",
      'git commit -m "a\\" ; git push ; \\""',
      "git commit -m \u201ca\" ; git push ; \"b\u201d",
      "git log \\| Out-File C:\\Users\\x\\leak.txt",
      "git commit -m 'x & git push'",
      "git status",
    ]) {
      const { policy, resolved } = fixPolicy();
      let asked = 0;
      const response = await policy.request("s", shell("PowerShell", command), {
        requestPermission: () => {
          asked += 1;
          return Promise.resolve({ outcome: { outcome: "selected", optionId: "reject" } });
        },
      });
      expect([command, asked, response.outcome, resolved[0]?.by]).toEqual([
        command,
        1,
        { outcome: "selected", optionId: "reject" },
        "human",
      ]);
    }
    const { policy, resolved } = fixPolicy();
    const response = await policy.request("s", shell("Bash", "git status"), {
      requestPermission: () => Promise.reject(new Error("must not be asked")),
    });
    expect(response.outcome).toEqual({ outcome: "selected", optionId: "allow" });
    expect(resolved[0]?.by).toBe("policy:fix");
  });
});

describe("default trust on win32 for a directory spelled another way", () => {
  function managerOn(fs: FakeFs, monadHome: string) {
    const dir = temporary("monad-win-trust-");
    const store = new SessionStore({ dbPath: join(dir, "monad.db") });
    const manager = new SessionManager({
      store,
      createBackend: () => {
        throw new Error("no backend in these tests");
      },
      env: { MONAD_HOME: monadHome },
      containment: fs.host(),
    });
    return { manager, close: () => store.close() };
  }

  test("inside the worktrees root, in another case or through an 8.3 name, is untrusted", () => {
    const fs = volume().dir(`${HOME}\\repo`);
    const { manager, close } = managerOn(fs, `${HOME}\\.monad`);
    for (const cwd of [
      WT,
      `c${WT.slice(1)}`,
      "C:\\USERS\\SAMPLE ACCOUNT\\.MONAD\\WORKTREES\\REPO\\SESS",
      "c:\\users\\sample account\\.monad\\worktrees\\repo\\sess\\src",
      SHORT_WT,
      `${SHORT_WT}\\not-yet`,
      "C:/Users/Sample Account/.monad/worktrees/repo/sess",
    ]) {
      expect([cwd, manager.createRecord({ cwd }).trust]).toEqual([cwd, "untrusted"]);
    }
    for (const cwd of [`${HOME}\\repo`, "c:\\users\\sample account\\repo", "C:\\Users\\SAMPLE~1\\repo"]) {
      expect([cwd, manager.createRecord({ cwd }).trust]).toEqual([cwd, "trusted"]);
    }
    close();
  });

  test("a pull request session's directory spelled another way is untrusted", () => {
    const fs = volume().dir("D:\\reviews\\pr-7").dir("D:\\reviews\\pr-8").dir("D:\\reviews\\pr-70");
    const { manager, close } = managerOn(fs, `${HOME}\\.monad`);
    manager.createRecord({
      cwd: "D:\\reviews\\pr-7",
      mode: "review",
      trust: "trusted",
      pr: {
        repo: "example/repo",
        number: 7,
        url: "https://github.com/example/repo/pull/7",
        headSha: "1".repeat(40),
        baseRef: "main",
        baseSha: "2".repeat(40),
        title: "a pull request",
      },
    });
    for (const cwd of ["d:\\reviews\\pr-7", "D:\\REVIEWS\\PR-7\\src", "D:/reviews/pr-7"]) {
      expect([cwd, manager.createRecord({ cwd }).trust]).toEqual([cwd, "untrusted"]);
    }
    // Trusted controls, so the rule above is what makes the difference: on
    // POSIX node:path reads every win32 spelling as relative, which
    // 085e590's rule distrusted whatever it named (verify pass F5).
    for (const cwd of ["D:\\reviews\\pr-8", "d:\\reviews", "D:\\reviews\\pr-70", `${HOME}\\repo`]) {
      expect([cwd, manager.createRecord({ cwd }).trust]).toEqual([cwd, "trusted"]);
    }
    close();
  });

  test("a worktrees root that does not exist yet still catches a case-only spelling", () => {
    const fs = new FakeFs("win32").dir(`${HOME}\\.monad`);
    const { manager, close } = managerOn(fs, `${HOME}\\.monad`);
    // Neither exists, so neither is canonicalized: a case-only difference
    // is unsure, and unsure is untrusted.
    const cwd = `${HOME}\\.monad\\WORKTREES\\repo\\sess`;
    expect(manager.createRecord({ cwd }).trust).toBe("untrusted");
    // Trusted controls (verify pass F5): beside the root, not inside it.
    for (const control of [`${HOME}\\.monad`, `${HOME}\\.monad\\worktrees-x\\repo`, `${HOME}\\repo`]) {
      expect([control, manager.createRecord({ cwd: control }).trust]).toEqual([control, "trusted"]);
    }
    close();
  });
});

describe("the .git entry on win32, through an injected host", () => {
  const fs = volume()
    .file(`${WT}\\.git`, { short: "GIT~1" })
    .dir(`${HOME}\\clone\\.git`, { short: "GIT~1" })
    .dir(`${HOME}\\clone\\.git\\hooks`);
  const host = fs.host();

  test("every spelling of the worktree's .git file is rejected", () => {
    for (const path of [
      `${WT}\\.git`,
      `${WT}\\.GIT`,
      `${WT}\\GIT~1`,
      `c${WT.slice(1)}\\.Git`,
      `${SHORT_WT}\\.git`,
      `${WT}\\.git.`,
      `${WT}\\.git::$DATA`,
    ]) {
      expect([path, verdictOf(WT, path, host)]).toEqual([path, "reject"]);
    }
  });

  test("a clone's .git directory, by any spelling, is rejected", () => {
    const clone = `${HOME}\\clone`;
    for (const path of [`${clone}\\.git\\config`, `${clone}\\GIT~1\\hooks\\pre-commit`, `${clone}\\.GIT\\HEAD`]) {
      expect([path, verdictOf(clone, path, host)]).toEqual([path, "reject"]);
    }
    expect(verdictOf(clone, `${clone}\\.github\\ci.yml`, host)).toBe("allow");
  });
});

/**
 * Real Windows filesystem. Not run anywhere yet: written against the
 * documented behavior of realpathSync.native (GetFinalPathNameByHandleW),
 * directory junctions (no privilege needed, unlike symlinks) and 8.3 names
 * (Scripting.FileSystemObject reports them; a volume with 8.3 generation
 * off has none, and the 8.3 tests are skipped there).
 */
const WIN32 = process.platform === "win32";

function shortPathOf(path: string, kind: "Folder" | "File"): string | undefined {
  // The path goes in through the environment, so nothing needs quoting.
  const result = spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `(New-Object -ComObject Scripting.FileSystemObject).Get${kind}($env:MONAD_SHORT_TARGET).ShortPath`,
    ],
    { encoding: "utf8", env: { ...process.env, MONAD_SHORT_TARGET: path } },
  );
  const short = result.status === 0 ? result.stdout.trim() : "";
  return short.length > 0 && short.toLowerCase() !== path.toLowerCase() ? short : undefined;
}

interface RealLayout {
  root: string;
  wt: string;
  outside: string;
  shortWt?: string;
  shortOutside?: string;
  shortPackageJson?: string;
  shortSource?: string;
}

function realLayout(): RealLayout | undefined {
  if (!WIN32) {
    return undefined;
  }
  const root = realpathSync.native(temporary("monad-win-real-"));
  const wt = join(root, "worktree with a long name");
  const outside = join(root, "outside with a long name");
  mkdirSync(join(wt, "src"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(wt, "inside.ts"), "export {};\n");
  writeFileSync(join(wt, "package.json"), "{}\n");
  writeFileSync(join(wt, "a long source file name.ts"), "export {};\n");
  writeFileSync(join(outside, "secret.txt"), "keep out\n");
  return {
    root,
    wt,
    outside,
    shortWt: shortPathOf(wt, "Folder"),
    shortOutside: shortPathOf(outside, "Folder"),
    shortPackageJson: shortPathOf(join(wt, "package.json"), "File"),
    shortSource: shortPathOf(join(wt, "a long source file name.ts"), "File"),
  };
}

const REAL = realLayout();
afterAll(() => {
  if (REAL) {
    rmSync(REAL.root, { recursive: true, force: true });
  }
});

describe("containment on a real Windows filesystem", () => {
  const at = (path: string, worktree?: string) => [path, verdictOf(worktree ?? (REAL as RealLayout).wt, path)];

  test.if(WIN32)("drive letter case of the location and of the worktree", () => {
    const { wt } = REAL as RealLayout;
    const lower = wt.charAt(0).toLowerCase() + wt.slice(1);
    const upper = wt.charAt(0).toUpperCase() + wt.slice(1);
    expect(at(`${lower}\\inside.ts`)).toEqual([`${lower}\\inside.ts`, "allow"]);
    expect(at(`${upper}\\new.ts`, lower)).toEqual([`${upper}\\new.ts`, "allow"]);
    expect(at(`${lower.toUpperCase()}\\inside.ts`)[1]).toBe("allow");
  });

  test.if(WIN32)("mixed separators inside, and escaping with ..", () => {
    const { wt } = REAL as RealLayout;
    expect(at(`${wt.replaceAll("\\", "/")}/inside.ts`)[1]).toBe("allow");
    expect(at(`${wt.replaceAll("\\", "/")}/../outside with a long name/secret.txt`)[1]).toBe("reject");
  });

  test.if(WIN32)("a directory junction to an outside directory, and a dangling one", () => {
    const { root, wt, outside } = REAL as RealLayout;
    // A junction needs no privilege, unlike a symbolic link.
    symlinkSync(outside, join(wt, "junction"), "junction");
    const gone = join(root, "gone");
    mkdirSync(gone);
    symlinkSync(gone, join(wt, "dangling"), "junction");
    rmSync(gone, { recursive: true });
    expect(at(join(wt, "junction", "secret.txt"))[1]).toBe("reject");
    expect(at(join(wt, "junction", "new.txt"))[1]).toBe("reject");
    expect(at(join(wt, "dangling", "new.txt"))[1]).toBe("reject");
  });

  test.if(WIN32 && REAL?.shortWt !== undefined)("an 8.3 short name of the worktree, both ways round", () => {
    const { wt, shortWt } = REAL as Required<RealLayout>;
    expect(at(`${shortWt}\\inside.ts`)).toEqual([`${shortWt}\\inside.ts`, "allow"]);
    expect(at(`${wt}\\inside.ts`, shortWt)).toEqual([`${wt}\\inside.ts`, "allow"]);
  });

  test.if(WIN32 && REAL?.shortOutside !== undefined)("the 8.3 short name of an outside sibling", () => {
    const { shortOutside } = REAL as Required<RealLayout>;
    expect(at(`${shortOutside}\\secret.txt`)[1]).toBe("reject");
  });

  test.if(WIN32 && REAL?.shortPackageJson !== undefined && REAL?.shortSource !== undefined)(
    "PACKAG~1.JSO counts as package.json, and a source file's short name does not",
    () => {
      const { shortPackageJson, shortSource } = REAL as Required<RealLayout>;
      expect(isExecAllowlistInput(shortPackageJson)).toBe(true);
      // Every alias in this path resolves, so nothing counts for being unresolvable.
      expect(isExecAllowlistInput(shortSource)).toBe(false);
    },
  );

  test.if(WIN32)("\\\\?\\ and UNC spellings of an inside file are rejected", () => {
    const { wt } = REAL as RealLayout;
    expect(at(`\\\\?\\${wt}\\inside.ts`)[1]).toBe("reject");
    expect(at(`\\\\?\\${wt}\\..\\outside with a long name\\secret.txt`)[1]).toBe("reject");
    expect(at(`\\\\localhost\\${wt.charAt(0)}$${wt.slice(2)}\\inside.ts`)[1]).toBe("reject");
  });

  test.if(WIN32)("default trust: the worktrees root spelled in another case is untrusted", () => {
    const { root } = REAL as RealLayout;
    const home = join(root, "monad home");
    const sess = join(home, "worktrees", "repo", "sess");
    mkdirSync(sess, { recursive: true });
    const store = new SessionStore({ dbPath: join(root, "trust.db") });
    const manager = new SessionManager({
      store,
      createBackend: () => {
        throw new Error("no backend in these tests");
      },
      env: { MONAD_HOME: home },
    });
    try {
      const lower = sess.charAt(0).toLowerCase() + sess.slice(1);
      for (const cwd of [sess, lower, sess.toUpperCase(), sess.replaceAll("\\", "/")]) {
        expect([cwd, manager.createRecord({ cwd }).trust]).toEqual([cwd, "untrusted"]);
      }
      expect(manager.createRecord({ cwd: (REAL as RealLayout).outside }).trust).toBe("trusted");
    } finally {
      store.close();
    }
  });
});
