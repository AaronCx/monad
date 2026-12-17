import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, readSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { Secrets } from "../../src/native/output.ts";
import { locate, readRegular } from "../../src/native/tools/fs.ts";
import { readFile } from "../../src/native/tools/read-file.ts";
import { cleanUp, makeSession, NEVER, SECRET, type Session, WINDOWS } from "./helpers.ts";

afterEach(cleanUp);

const posix = test.skipIf(WINDOWS);

type Input = { path: string; start_line?: number; end_line?: number };
const read = async ({ ctx }: Session, input: Input) => (await readFile.run(input, ctx, NEVER)).text;
const numbered = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}\n`).join("");

/** The path is refused before anything is asked, and by the tool itself if it is run anyway. */
async function expectRefused(session: Session, path: string, reason: string): Promise<void> {
  expect(readFile.view({ path }, session.ctx).refuse).toBe(reason);
  await expect(read(session, { path })).rejects.toThrow(reason);
}

describe("read_file", () => {
  test("numbers the lines", async () => {
    const session = makeSession();
    writeFileSync(join(session.cwd, "a.txt"), "one\n\nthree\n");
    expect(await read(session, { path: "a.txt" })).toBe("1\tone\n2\t\n3\tthree\n");
    expect(await read(session, { path: join(session.cwd, "a.txt") })).toBe("1\tone\n2\t\n3\tthree\n");
    writeFileSync(join(session.cwd, "a.txt"), "no newline at the end");
    expect(await read(session, { path: "a.txt" })).toBe("1\tno newline at the end\n");
    writeFileSync(join(session.cwd, "a.txt"), "");
    expect(await read(session, { path: "a.txt" })).toBe("(empty file)");
  });

  test("a range shows exactly those lines and says how to go on", async () => {
    const session = makeSession();
    writeFileSync(join(session.cwd, "a.txt"), numbered(1, 10));
    expect(await read(session, { path: "a.txt", start_line: 3, end_line: 4 })).toBe(
      "3\tline 3\n4\tline 4\n[lines 3-4 of 10; continue with start_line=5]",
    );
    expect(await read(session, { path: "a.txt", start_line: 9 })).toBe("9\tline 9\n10\tline 10\n");
    expect(await read(session, { path: "a.txt", start_line: 10, end_line: 99 })).toBe("10\tline 10\n");
    for (const range of [{ start_line: 11 }, { start_line: 5, end_line: 4 }]) {
      await expect(read(session, { path: "a.txt", ...range })).rejects.toThrow("it has 10 lines");
    }
  });

  test("shows at most 2,000 lines unless asked for more", async () => {
    const session = makeSession();
    writeFileSync(join(session.cwd, "a.txt"), "x\n".repeat(3000));
    expect(await read(session, { path: "a.txt" })).toEndWith(
      "\n2000\tx\n[lines 1-2000 of 3000; continue with start_line=2001]",
    );
  });

  test("stops at the last whole line that fits", async () => {
    const session = makeSession();
    writeFileSync(join(session.cwd, "a.txt"), `${"y".repeat(997)}\n`.repeat(40));
    const text = await read(session, { path: "a.txt" });
    const rows = text.split("\n");
    // Nine rows of 1,000 characters and six of 1,001 fit in 16,000; a sixteenth does not.
    expect(rows).toHaveLength(16);
    expect(rows[14]).toBe(`15\t${"y".repeat(997)}`);
    expect(rows[15]).toBe("[lines 1-15 of 40; continue with start_line=16]");
  });

  test("cuts a very long line", async () => {
    const session = makeSession();
    writeFileSync(join(session.cwd, "a.txt"), `${"z".repeat(5000)}\nshort\n`);
    expect(await read(session, { path: "a.txt" })).toBe(`1\t${"z".repeat(2000)}...[line cut]\n2\tshort\n`);
  });

  test("a key never shows, not even part of one where a line is cut", async () => {
    const session = makeSession({ secrets: new Secrets([SECRET]) });
    writeFileSync(join(session.cwd, "a.txt"), `key=${SECRET}\n${"z".repeat(1990)}${SECRET}\n`);
    expect(await read(session, { path: "a.txt" })).toBe(
      `1\tkey=[redacted]\n2\t${"z".repeat(1990)}[redacted]\n`,
    );
  });

  test("says what is wrong with a path that is not a text file", async () => {
    const session = makeSession();
    mkdirSync(join(session.cwd, "dir"));
    writeFileSync(join(session.cwd, "bin"), Buffer.from([1, 2, 0, 3]));
    await expect(read(session, { path: "dir" })).rejects.toThrow("dir is a directory; list it with shell (ls)");
    await expect(read(session, { path: "gone.txt" })).rejects.toThrow("no such file: gone.txt");
    await expect(read(session, { path: "bin" })).rejects.toThrow("binary file (4 bytes); not shown");
  });

  test("gives up on a huge file after 20 MiB and one byte", () => {
    const session = makeSession();
    const path = join(session.cwd, "huge");
    writeFileSync(path, "");
    truncateSync(path, 21 * 1024 * 1024);
    let total = 0;
    const counting = ((...args: Parameters<typeof readSync>) => {
      const count = readSync(...args);
      total += count;
      return count;
    }) as typeof readSync;
    const at = locate(path, session.ctx, true);
    expect(() => readRegular(at, "missing", counting)).toThrow("too large to read (over 20 MiB)");
    expect(total).toBe(20 * 1024 * 1024 + 1);
  });
});

describe("what read_file never opens", () => {
  posix("a FIFO or a socket fails at once instead of waiting", async () => {
    const session = makeSession();
    expect(spawnSync("mkfifo", [join(session.cwd, "fifo")]).status).toBe(0);
    await expect(read(session, { path: "fifo" })).rejects.toThrow("fifo is not a regular file");
    const server = createServer().listen(join(session.cwd, "s"));
    await new Promise((resolve) => server.once("listening", resolve));
    // On macOS realpath itself cannot resolve a socket, so the path is refused one step earlier.
    await expect(read(session, { path: "s" })).rejects.toThrow(/not a regular file|cannot tell where s leads/);
    server.close();
  });

  posix("monadd's own descriptors, processes and devices", async () => {
    const session = makeSession();
    symlinkSync("/dev", join(session.cwd, "devices"));
    // A descriptor of an ordinary file resolves to that file, but it is still monadd's.
    writeFileSync(join(session.cwd, "open.txt"), "");
    const fd = openSync(join(session.cwd, "open.txt"), "r");
    for (const path of [
      `/dev/fd/${fd}`,
      "/dev/fd/0",
      "/dev/stdin",
      "/dev/zero",
      "/proc/self/environ",
      "/proc/self/fd/3",
      "/sys/kernel",
      "../../../../../../../../../../../../dev/zero",
      "devices/zero",
    ]) {
      const reason = `${path} is a device or process file; native tools only open regular files`;
      await expectRefused(session, path, reason);
    }
    closeSync(fd);
  });

  test("monad's state directory, also through a link, except this session's scratch", async () => {
    const session = makeSession();
    const { cwd, stateDir, ctx } = session;
    writeFileSync(join(stateDir, "providers.json"), "{}");
    symlinkSync(stateDir, join(cwd, "link"), "junction");
    mkdirSync(join(stateDir, "scratch", "other"), { recursive: true });
    mkdirSync(ctx.scratchDir);
    for (const path of [
      join(stateDir, "providers.json"),
      join(stateDir, "not-made-yet"),
      stateDir,
      join("link", "providers.json"),
      join("..", "state", "token"),
      join(stateDir, "scratch", "other", "bg-call_9.log"),
    ]) {
      const reason = `${path} is inside monad's state directory; native tools do not read or change it`;
      await expectRefused(session, path, reason);
    }
    const log = join(ctx.scratchDir, "bg-call_1.log");
    writeFileSync(log, "listening\n");
    expect(readFile.view({ path: log }, ctx).refuse).toBeUndefined();
    expect(await read(session, { path: log })).toBe("1\tlistening\n");
  });

  test("a path whose end cannot be found", async () => {
    const session = makeSession();
    symlinkSync(join(session.outside, "gone"), join(session.cwd, "dangling"), "junction");
    const reason = "monad cannot tell where dangling leads, so native tools do not open it";
    await expectRefused(session, "dangling", reason);
  });

  test("anything at all, when monad cannot place its own state directory", () => {
    const session = makeSession();
    const ctx = { ...session.ctx, stateDir: join("..", "state") };
    expect(readFile.view({ path: "a.txt" }, ctx).refuse).toContain("monad's state directory");
  });
});

describe("what a human is shown for a file", () => {
  test("the path that is really opened", () => {
    const { ctx, cwd, outside } = makeSession();
    mkdirSync(join(cwd, "src"));
    symlinkSync(outside, join(cwd, "link"), "junction");
    symlinkSync(join(cwd, "src"), join(cwd, "alias"), "junction");
    const title = (path: string) => readFile.view({ path }, ctx).title;
    const inside = join("src", "a.ts");
    expect(title(inside)).toBe(`Read ${inside}`);
    expect(title(join(cwd, inside))).toBe(`Read ${inside}`);
    expect(title(`src/../${inside}`)).toBe(`Read ${inside}`);
    expect(title(".")).toBe("Read .");
    expect(title(join(outside, "x"))).toBe(`Read ${join(outside, "x")}`);
    expect(title(join("..", "outside", "x"))).toBe(`Read ${join(outside, "x")}`);
    expect(title(join("link", "x"))).toBe(`Read ${join("link", "x")} -> ${join(outside, "x")}`);
    expect(title(join("alias", "a.ts"))).toBe(`Read ${join("alias", "a.ts")} -> ${inside}`);
  });

  test("the range and its first line, when one is asked for", () => {
    const { ctx, cwd } = makeSession();
    const view = (range: object) => readFile.view({ path: "a.ts", ...range }, ctx);
    const path = join(cwd, "a.ts");
    expect(view({})).toEqual({ title: "Read a.ts", locations: [{ path }] });
    expect(view({ start_line: 5 })).toEqual({ title: "Read a.ts:5-2004", locations: [{ path, line: 5 }] });
    expect(view({ end_line: 9 })).toEqual({ title: "Read a.ts:1-9", locations: [{ path }] });
  });
});
