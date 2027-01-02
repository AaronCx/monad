import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { editFile } from "../../src/native/tools/edit-file.ts";
import { readFile } from "../../src/native/tools/read-file.ts";
import { writeFile } from "../../src/native/tools/write-file.ts";
import { cleanUp, makeSession, NEVER, type Session, WINDOWS } from "./helpers.ts";

afterEach(cleanUp);

const posix = test.skipIf(WINDOWS);

const edit = async ({ ctx }: Session, path: string, old_string: string, new_string: string) =>
  (await editFile.run({ path, old_string, new_string }, ctx, NEVER)).text;
const write = async ({ ctx }: Session, path: string, content: string) =>
  (await writeFile.run({ path, content }, ctx, NEVER)).text;

describe("edit_file", () => {
  function withFile(content: string | Buffer): { session: Session; file: string } {
    const session = makeSession();
    const file = join(session.cwd, "a.txt");
    writeFileSync(file, content);
    return { session, file };
  }

  test("replaces the one occurrence and says where", async () => {
    const { session, file } = withFile("one\ntwo\nthree\n");
    expect(await edit(session, "a.txt", "two", "2a\n2b")).toBe("edited a.txt: lines 2-3");
    expect(readFileSync(file, "utf8")).toBe("one\n2a\n2b\nthree\n");
    expect(await edit(session, file, "one\n", "")).toBe(`edited ${file}: lines 1-1`);
    expect(readFileSync(file, "utf8")).toBe("2a\n2b\nthree\n");
  });

  test("fails without touching the file when there is no match, or more than one", async () => {
    const content = "x\nab ab\n\nab\n";
    const { session, file } = withFile(content);
    await expect(edit(session, "a.txt", "X", "y")).rejects.toThrow(
      "old_string was not found in a.txt; read the file again and copy the text exactly, including whitespace",
    );
    await expect(edit(session, "a.txt", "ab", "y")).rejects.toThrow(
      "old_string occurs 3 times in a.txt (lines 2, 2, 4); include more surrounding lines so it occurs once",
    );
    writeFileSync(file, "q\n".repeat(9));
    await expect(edit(session, "a.txt", "q\n", "y")).rejects.toThrow("9 times in a.txt (lines 1, 2, 3, 4, 5, ...)");
    expect(readFileSync(file, "utf8")).toBe("q\n".repeat(9));
  });

  test("the replacement is literal, and every other byte stays as it was", async () => {
    const latin1 = Buffer.from([0xe9, 0x0a, 0xff]);
    const { session, file } = withFile(Buffer.concat([latin1, Buffer.from("\r\ncafé = 1\r\n"), latin1]));
    await edit(session, "a.txt", "café", "$& $1 thé");
    expect(readFileSync(file)).toEqual(
      Buffer.concat([latin1, Buffer.from("\r\n$& $1 thé = 1\r\n"), latin1]),
    );
  });

  test("an empty old_string does not fit the schema", () => {
    const input = { path: "a.txt", old_string: "", new_string: "x" };
    expect(editFile.inputSchema.safeParse(input).success).toBe(false);
  });

  test("a missing file and a huge one are refused", async () => {
    const { session, file } = withFile("");
    await expect(edit(session, "gone.txt", "a", "b")).rejects.toThrow(
      "gone.txt does not exist; use write_file to create it",
    );
    expect(existsSync(join(session.cwd, "gone.txt"))).toBe(false);
    truncateSync(file, 21 * 1024 * 1024);
    await expect(edit(session, "a.txt", "a", "b")).rejects.toThrow("too large to read");
  });

  posix("keeps the file's mode", async () => {
    const { session, file } = withFile("run me\n");
    chmodSync(file, 0o755);
    await edit(session, "a.txt", "me", "this");
    expect(statSync(file).mode & 0o777).toBe(0o755);
  });
});

describe("write_file", () => {
  test("creates a file and its parents, and overwrites", async () => {
    const session = makeSession();
    const path = join("new", "dir", "a.txt");
    expect(await write(session, path, "héllo\n")).toBe(`wrote 7 bytes to ${path} (created)`);
    expect(readFileSync(join(session.cwd, path), "utf8")).toBe("héllo\n");
    expect(await write(session, path, "")).toBe(`wrote 0 bytes to ${path} (overwritten)`);
    expect(readFileSync(join(session.cwd, path), "utf8")).toBe("");
  });

  test("a directory is not a file to write", async () => {
    const session = makeSession();
    mkdirSync(join(session.cwd, "dir"));
    await expect(write(session, "dir", "x")).rejects.toThrow();
  });

  test("titles and locations name the file to write", () => {
    const { ctx, cwd } = makeSession();
    const locations = [{ path: join(cwd, "a.txt") }];
    expect(writeFile.view({ path: "a.txt", content: "" }, ctx)).toEqual({ title: "Write a.txt", locations });
    expect(editFile.view({ path: "a.txt", old_string: "a", new_string: "" }, ctx)).toEqual({
      title: "Edit a.txt",
      locations,
    });
  });
});

describe("what neither of them opens", () => {
  posix("a FIFO, without waiting for a reader", async () => {
    const session = makeSession();
    spawnSync("mkfifo", [join(session.cwd, "fifo")]);
    await expect(write(session, "fifo", "x")).rejects.toThrow("fifo is not a regular file");
    await expect(edit(session, "fifo", "a", "b")).rejects.toThrow("fifo is not a regular file");
  });

  test("monad's state directory, whichever way it is reached, and nothing is made there", async () => {
    const session = makeSession();
    const { cwd, stateDir, ctx } = session;
    symlinkSync(stateDir, join(cwd, "link"), "junction");
    mkdirSync(ctx.scratchDir, { recursive: true });
    writeFileSync(join(stateDir, "providers.json"), "{}");
    for (const path of [
      join(stateDir, "providers.json"),
      join(stateDir, "new", "a.txt"),
      join("link", "new", "a.txt"),
      // Even its own scratch directory is only for reading.
      join(ctx.scratchDir, "procs.json"),
    ]) {
      const reason = `${path} is inside monad's state directory; native tools do not read or change it`;
      expect(writeFile.view({ path, content: "x" }, ctx).refuse).toBe(reason);
      expect(editFile.view({ path, old_string: "{", new_string: "x" }, ctx).refuse).toBe(reason);
      await expect(write(session, path, "x")).rejects.toThrow(reason);
      await expect(edit(session, path, "{", "x")).rejects.toThrow(reason);
    }
    expect(readFileSync(join(stateDir, "providers.json"), "utf8")).toBe("{}");
    expect(existsSync(join(stateDir, "new"))).toBe(false);
  });

  test("monad's state directory, except the session's own review worktree inside it", async () => {
    const { stateDir, ctx } = makeSession();
    const cwd = join(stateDir, "worktrees", "repo", "session-1");
    const other = join(stateDir, "worktrees", "repo", "session-2");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(other);
    writeFileSync(join(stateDir, "providers.json"), "{}");
    const refuse = (path: string, from = cwd) =>
      writeFile.view({ path, content: "x" }, { ...ctx, cwd: from }).refuse;
    const written = await writeFile.run({ path: "a.txt", content: "x" }, { ...ctx, cwd }, NEVER);
    expect(written.text).toBe("wrote 1 bytes to a.txt (created)");
    expect(refuse(join(other, "a.txt"))).toContain("monad's state directory");
    expect(refuse(join(stateDir, "providers.json"))).toContain("monad's state directory");
    // A session opened in the state directory itself, or beside the worktrees, owns nothing there.
    expect(refuse("providers.json", stateDir)).toContain("monad's state directory");
    expect(refuse("a.txt", join(stateDir, "worktrees-not"))).toContain("monad's state directory");
    // Nor does one that was opened around the worktrees: those of other sessions are in it.
    for (const around of [join(stateDir, "worktrees"), join(stateDir, "worktrees", "repo")]) {
      expect(refuse(join(other, "a.txt"), around)).toContain("monad's state directory");
      expect(readFile.view({ path: join(other, "a.txt") }, { ...ctx, cwd: around }).refuse).toContain("monad's state directory");
    }
  });

  test("a dangling link, which a write would create a file through", async () => {
    const session = makeSession();
    symlinkSync(join(session.outside, "gone"), join(session.cwd, "dangling"), "junction");
    await expect(write(session, "dangling", "x")).rejects.toThrow("monad cannot tell where dangling leads");
    expect(existsSync(join(session.outside, "gone"))).toBe(false);
  });
});
