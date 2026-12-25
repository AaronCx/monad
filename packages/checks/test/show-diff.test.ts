import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { removeDir } from "../../backends/test/fixtures/remove-dir.ts";
import { type ChecksMcpBinding, createChecksMcpServer } from "../src/mcp";

/** show_diff, by which a review sees what a pull request changes: it has no shell for `git diff` (decision record 0007). */

const dirs: string[] = [];
const servers: Server[] = [];
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "monad-show-diff-"));
  dirs.push(dir);
  git("init", "-q", "-b", "main");
  mkdirSync(join(dir, "src"));
  put("src/a.txt", "one\ntwo\n");
  put("moves.txt", "a line that stays\n".repeat(20));
  commit();
});

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

afterAll(async () => {
  for (const each of dirs) {
    await removeDir(each);
  }
});

function git(...args: string[]): string {
  const identity = ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "core.autocrlf=false", "-c", "core.symlinks=true"];
  return execFileSync("git", [...identity, ...args], { cwd: dir, encoding: "utf8" }).trim();
}

const put = (path: string, content: string | Uint8Array) => writeFileSync(join(dir, path), content);

function commit(): string {
  git("add", "-A");
  git("commit", "-q", "-m", "x");
  return git("rev-parse", "HEAD");
}

/** Calls show_diff of a session, whose binding is that of a review unless `binding` says something else. */
async function showDiff(args: Record<string, unknown>, binding?: Partial<ChecksMcpBinding>): Promise<string> {
  const bounds = () => ({ base: git("rev-parse", "HEAD~1"), head: git("rev-parse", "HEAD") });
  const checks = createChecksMcpServer({ cwd: dir, sessionId: "s", trust: "untrusted", ...(binding ?? bounds()) });
  const server = createServer((req, res) => void checks.handleRequest(req, res));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`)));
  try {
    const { content } = await client.callTool({ name: "show_diff", arguments: args });
    return (content as Array<{ text: string }>).map(({ text }) => text).join("\n");
  } finally {
    await client.close();
  }
}

/** Every part of an answer, as the notes say to ask for them. */
async function inParts(args: Record<string, unknown> = {}): Promise<string[]> {
  const parts: string[] = [];
  for (let from: number | undefined = 0; from !== undefined; ) {
    const text = await showDiff({ ...args, from });
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(16_000);
    const more: RegExpExecArray | null = /\nThis is up to byte \d+ of \d+\. Call show_diff again with from: (\d+) for more\.$/.exec(text);
    parts.push(more ? text.slice(0, more.index) : text);
    from = more ? Number(more[1]) : undefined;
  }
  return parts;
}

describe("show_diff", () => {
  test("shows what the commits change, whatever is in the folder", async () => {
    put("src/a.txt", "one\nthree\n");
    renameSync(join(dir, "moves.txt"), join(dir, "moved.txt"));
    commit();
    put("src/a.txt", "not committed\n");
    rmSync(join(dir, "moved.txt"));
    const all = await showDiff({});
    expect(all).toContain("diff --git a/src/a.txt b/src/a.txt");
    expect(all).toContain("-two\n+three\n");
    expect(all).toContain("rename from moves.txt\nrename to moved.txt\n");
    expect(all).not.toContain("not committed");
    const one = await showDiff({ file: "moved.txt" });
    expect([one.startsWith("diff --git a/moves.txt b/moved.txt\n"), one.includes("three")]).toEqual([true, false]);
  });

  // git for Windows makes no link without a right that a test does not have.
  test.skipIf(process.platform === "win32")("shows of a link where it leads, and nothing of what is there", async () => {
    const secret = `${dir}-secret`;
    writeFileSync(secret, "SECRET-VALUE");
    dirs.push(secret);
    symlinkSync(secret, join(dir, "src", "link"));
    commit();
    for (const args of [{}, { file: "src/link" }]) {
      const text = await showDiff(args);
      expect([text.includes(`+${secret}`), text.includes("SECRET-VALUE")]).toEqual([true, false]);
    }
  });

  test("answers for a file that is not in it, and names no other place", async () => {
    put("src/a.txt", "one\n");
    commit();
    for (const file of ["b.txt", "/etc/hosts", "../x", ":(top)src", "--output=x", ""]) {
      expect(await showDiff({ file })).toStartWith(`This diff has no change under the name ${JSON.stringify(file)}. `);
    }
    for (const args of [{ file: 7 }, { from: -1 }, { from: 1.5 }, { from: "1" }]) {
      await expect(showDiff(args)).rejects.toThrow(/file must be a path|from must be a whole number/);
    }
  });

  test("a long one comes in parts that make up the whole", async () => {
    put("src/a.txt", Array.from({ length: 3_000 }, (_, line) => `line ${line} \u00e4\u20ac`).join("\n"));
    commit();
    const parts = await inParts();
    expect(parts.length).toBeGreaterThan(3);
    expect(parts.slice(0, -1).filter((part) => !part.endsWith("\n"))).toEqual([]);
    expect(parts.join("").match(/^\+line \d+ \u00e4\u20ac$/gm)).toHaveLength(3_000);
    expect(await showDiff({ from: 10_000_000 })).toMatch(/^The diff ends at byte \d+\.$/);
    // One line longer than a part, whose characters no cut breaks.
    put("src/a.txt", `x${"\u20ac".repeat(20_000)}\n`);
    commit();
    const long = await inParts({ file: "src/a.txt" });
    expect([long.join("").includes(`+x${"\u20ac".repeat(20_000)}\n`), long.join("").includes("\ufffd")]).toEqual([true, false]);
  });

  test("says so where git calls a file binary, which the pull request decides", async () => {
    put("src/a.txt", "one\nhidden\n");
    put(".gitattributes", "*.txt -diff\n");
    commit();
    const text = await showDiff({ file: "src/a.txt" });
    expect(text).toContain("Binary files a/src/a.txt and b/src/a.txt differ");
    expect(text).toContain("so open it.");
    expect(await showDiff({ file: ".gitattributes" })).not.toContain("so open it.");
  });

  test("and where that line is the first of a part, which the pull request decides too", async () => {
    put("z.txt", "x\n");
    put(".gitattributes", "z.txt -diff\n");
    commit();
    put("z.txt", "hidden\n");
    const fill = (last: number) => put("a.txt", [...Array(140).fill("y".repeat(99)), "y".repeat(last), ""].join("\n"));
    fill(1);
    commit();
    const before = (await inParts()).join("").indexOf("Binary files ");
    fill(1 + 14_990 - before); // So a part of 15,000 bytes would end inside of that line.
    git("add", "-A");
    git("commit", "-q", "--amend", "-m", "x");
    const second = await showDiff({ from: 14_990 });
    expect([(await showDiff({})).includes("with from: 14990 for more"), second.startsWith("Binary files "), second.includes("so open it.")]).toEqual([true, true, true]);
  });

  test("of a file that became another kind of entry, both halves", async () => {
    git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},src/a.txt`);
    git("commit", "-q", "-m", "x");
    const text = await showDiff({ file: "src/a.txt" });
    expect([text.includes("-two\n"), text.includes("+Subproject commit 1111")]).toEqual([true, true]);
  });

  test("of a session without commits of its own compares with the default branch", async () => {
    put("src/a.txt", "not committed\n");
    expect(await showDiff({}, {})).toBe("The diff is empty. It shows commits only: what is changed in the folder and not committed is not in it.");
    git("checkout", "-q", "-b", "work");
    put("src/a.txt", "one\nmore\n");
    commit();
    expect(await showDiff({}, {})).toContain("+more\n");
    git("branch", "-D", "-q", "main");
    expect(await showDiff({}, {})).toBe("There is no diff: this repository has no default branch to compare with.");
  });
});
