import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { PromptRequest, PromptResponse } from "@agentclientprotocol/sdk";
import { ATTACHMENT_MAX_BYTES, type AttachmentRef, sha256Hex } from "@aaroncx/protocol";
import { Attachments, attachmentOf } from "../src/attachments.ts";
import { type BackendHooks, type SessionBackend, SessionManager, SessionOptionError, SessionWriteError } from "../src/session.ts";
import { SessionStore } from "../src/store.ts";
import { jpeg } from "./fixtures/jpeg.ts";

/** The pictures of a phone's messages (decision record 0024): the folder that keeps them, and their way to an agent. */

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function newDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "monad-attachments-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const POSIX = process.platform !== "win32";
const NOW = Date.now() / 1000;
/** Makes a file as old as if it had come so many hours ago. */
const age = (path: string, hours: number) => utimesSync(path, NOW - hours * 3600, NOW - hours * 3600);
const named = (bytes: Buffer, name = "Photo 1.jpg"): AttachmentRef => ({ sha256: sha256Hex(bytes), name });

describe("the folder of the pictures", () => {
  test("has each under the hash of its bytes, for its owner alone, and gives it back", () => {
    const folder = join(newDir(), "state", "attachments");
    const store = new Attachments(folder);
    const [one, two] = [jpeg("one"), jpeg("two", 1_500_000)];
    expect(store.keep(one)).toEqual({ sha256: sha256Hex(one), kind: "image/jpeg", size: 1_000 });
    expect(store.keep(two)).toEqual({ sha256: sha256Hex(two), kind: "image/jpeg", size: 1_500_000 });
    expect(readdirSync(folder).toSorted()).toEqual([sha256Hex(one), sha256Hex(two)].toSorted());
    expect(store.read(sha256Hex(one))).toEqual(one);
    expect(store.read(sha256Hex(two))).toEqual(two);
    expect(store.read(sha256Hex(jpeg("three")))).toBeUndefined();
    if (POSIX) {
      expect((statSync(join(folder, sha256Hex(one))).mode & 0o777).toString(8)).toBe("600");
      expect((statSync(folder).mode & 0o777).toString(8)).toBe("700");
    }
  });

  test("keeps the same bytes once", () => {
    const folder = newDir();
    const store = new Attachments(folder);
    expect([store.keep(jpeg()), store.keep(jpeg())]).toEqual([store.keep(jpeg()), store.keep(jpeg())]);
    expect(readdirSync(folder)).toEqual([sha256Hex(jpeg())]);
  });

  test("loses the oldest where there is no room, and one that is sent or named again is new", () => {
    const folder = newDir();
    const store = new Attachments(folder, 4_500);
    const [sent, taken, old, older] = ["sent", "taken", "old", "older"].map((mark) => jpeg(mark)) as [Buffer, Buffer, Buffer, Buffer];
    for (const [bytes, hours] of [[sent, 9], [taken, 8], [older, 7], [old, 6]] as const) {
      store.keep(bytes);
      age(join(folder, sha256Hex(bytes)), hours);
    }
    store.keep(sent);
    expect(store.take([named(taken)])).toEqual([{ ...named(taken), kind: "image/jpeg", size: 1_000 }]);
    store.keep(jpeg("new"));
    const there = () => [sent, taken, old, older, jpeg("new")].map((bytes) => existsSync(join(folder, sha256Hex(bytes))));
    expect(there()).toEqual([true, true, true, false, true]);
    // One that needs the place of two.
    store.keep(jpeg("large", 2_500));
    expect(there()[2]).toBe(false);
    expect(readdirSync(folder)).toHaveLength(3);
    expect(store.read(sha256Hex(jpeg("large", 2_500)))).toHaveLength(2_500);
  });

  test("takes the pictures of a message all, or none", () => {
    const store = new Attachments(newDir());
    store.keep(jpeg("one"));
    expect(store.take([])).toEqual([]);
    expect(store.take([named(jpeg("one")), named(jpeg("two"))])).toBeUndefined();
    store.keep(jpeg("two"));
    expect(store.take([named(jpeg("two"), "b.jpg"), named(jpeg("one"), "a.jpg")])?.map(({ name }) => name)).toEqual(["b.jpg", "a.jpg"]);
  });

  test("is not harmed by what a crash left, and puts a broken picture right", () => {
    const folder = newDir();
    const store = new Attachments(folder);
    const picture = jpeg("one");
    const path = join(folder, sha256Hex(picture));
    const [left, underWay] = [randomUUID(), randomUUID()].map((id) => `${path}.${id}.tmp`) as [string, string];
    for (const file of [left, underWay]) {
      writeFileSync(file, picture.subarray(0, 400));
    }
    age(left, 1);
    expect(store.read(sha256Hex(picture))).toBeUndefined();
    store.keep(picture);
    expect([existsSync(left), existsSync(underWay)]).toEqual([false, true]);
    truncateSync(path, 500);
    expect([store.read(sha256Hex(picture)), store.take([named(picture)])]).toEqual([undefined, undefined]);
    store.keep(picture);
    expect(store.read(sha256Hex(picture))).toEqual(picture);
    // One that is larger than any that is taken is not read at all.
    const large = jpeg("large", ATTACHMENT_MAX_BYTES + 1);
    writeFileSync(join(folder, sha256Hex(large)), large);
    expect(store.read(sha256Hex(large))).toBeUndefined();
    // What another program writes at this moment stays in a full folder too, or that one's upload would fail.
    new Attachments(folder, 1_000).keep(jpeg("two"));
    expect(readdirSync(folder).toSorted()).toEqual([sha256Hex(jpeg("two")), basename(underWay)].toSorted());
  });

  test.skipIf(!POSIX)("follows no link and touches nothing that is not its own", () => {
    const root = newDir();
    const folder = join(root, "attachments");
    mkdirSync(folder);
    const [picture, theirs] = [jpeg("one"), join(root, "theirs")];
    const path = join(folder, sha256Hex(picture));
    writeFileSync(theirs, picture);
    age(theirs, 5);
    const before = statSync(theirs).mtimeMs;
    symlinkSync(theirs, path);
    const store = new Attachments(folder, 1_500);
    expect([store.read(sha256Hex(picture)), store.take([named(picture)])]).toEqual([undefined, undefined]);
    // The picture takes the link's place, and the file behind it stays as it was.
    store.keep(picture);
    expect(lstatSync(path).isFile()).toBe(true);
    expect(readFileSync(theirs).equals(picture)).toBe(true);
    expect(statSync(theirs).mtimeMs).toBe(before);
    // Neither a folder with the name of a picture nor a pipe is one, and what has another name stays, however full it is.
    rmSync(path);
    mkdirSync(join(path, "deep"), { recursive: true });
    expect(store.read(sha256Hex(picture))).toBeUndefined();
    store.keep(picture);
    expect(store.read(sha256Hex(picture))).toEqual(picture);
    rmSync(path);
    expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);
    expect(store.read(sha256Hex(picture))).toBeUndefined();
    writeFileSync(join(folder, "notes.txt"), "x".repeat(5_000));
    symlinkSync(root, join(folder, "a-link"));
    age(join(folder, "notes.txt"), 99);
    store.keep(jpeg("two"));
    store.keep(jpeg("three"));
    expect(readdirSync(folder).toSorted()).toEqual([sha256Hex(jpeg("three")), "a-link", "notes.txt"].toSorted());
    expect(existsSync(theirs)).toBe(true);
  });

  // On Windows that is each file which another program has open just then, such as a virus scanner. Here it is a folder that nobody may empty.
  test.skipIf(!POSIX || process.getuid?.() === 0)("goes on where one cannot be removed now, and never says that it has a picture that it has not", () => {
    const folder = newDir();
    const store = new Attachments(folder, 2_500);
    const [stuck, old, picture] = [jpeg("stuck"), jpeg("old"), jpeg("new", 2_000)];
    const locked = join(folder, sha256Hex(stuck));
    mkdirSync(join(locked, "deep"), { recursive: true });
    chmodSync(locked, 0o500);
    cleanups.push(() => chmodSync(locked, 0o700));
    age(locked, 9);
    store.keep(old);
    age(join(folder, sha256Hex(old)), 8);
    // The next oldest goes in its place.
    expect(store.keep(picture)).toMatchObject({ sha256: sha256Hex(picture), size: 2_000 });
    expect(readdirSync(folder).toSorted()).toEqual([sha256Hex(stuck), sha256Hex(picture)].toSorted());
    expect(() => store.keep(stuck)).toThrow("EACCES");
    expect(readdirSync(folder).toSorted()).toEqual([sha256Hex(stuck), sha256Hex(picture)].toSorted());
  });

  // On Windows the file would take its whole size on the disk.
  test.skipIf(!POSIX)("holds two billion bytes for a monadd, and no more", () => {
    const home = newDir();
    const { manager } = open(home);
    const others = join(home, "attachments", "0".repeat(64));
    manager.attachments.keep(jpeg("one"));
    writeFileSync(others, "");
    truncateSync(others, 1_999_998_000); // It has this size and takes no room.
    age(others, 9);
    manager.attachments.keep(jpeg("two"));
    expect(existsSync(others)).toBe(true);
    manager.attachments.keep(jpeg("three"));
    expect(existsSync(others)).toBe(false);
    expect(readdirSync(join(home, "attachments"))).toHaveLength(3);
  });

  test("takes uploads of several programs at once", async () => {
    const folder = newDir();
    const script = `
      import { Attachments } from ${JSON.stringify(new URL("../src/attachments.ts", import.meta.url).href)};
      import { jpeg } from ${JSON.stringify(new URL("./fixtures/jpeg.ts", import.meta.url).href)};
      const store = new Attachments(${JSON.stringify(folder)}, 40_000);
      for (let at = 0; at < 60; at += 1) store.keep(jpeg("picture " + (at % 7), 9_000 + (at % 7)));
    `;
    const runs = [1, 2, 3].map(() => Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" }));
    for (const run of runs) {
      expect(await new Response(run.stderr).text()).toBe("");
      expect(await run.exited).toBe(0);
    }
    const store = new Attachments(folder);
    const names = readdirSync(folder);
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      expect([name, store.read(name)?.length ?? 0]).toEqual([name, expect.any(Number)]);
      expect(store.read(name)).toBeDefined();
    }
  });
});

interface Turn {
  params: PromptRequest;
  end: () => void;
  fail: (error: Error) => void;
}

function open(home: string, wrong: { model?: boolean } = {}) {
  const store = new SessionStore({ dbPath: join(home, "monad.db") });
  const turns: Turn[] = [];
  const manager = new SessionManager({
    store,
    env: { MONAD_HOME: home },
    idleEndMs: 0,
    createBackend: (_record, _hooks: BackendHooks): SessionBackend => ({
      prompt: (params, beforeSend) => {
        if (wrong.model) {
          throw new SessionOptionError("model", "the vendor does not offer it");
        }
        beforeSend();
        return new Promise<PromptResponse>((resolve, reject) => turns.push({ params, end: () => resolve({ stopReason: "end_turn" }), fail: reject }));
      },
      cancel: async () => {},
      close: async () => {},
    }),
  });
  let isClosed = false;
  const close = async () => {
    if (!isClosed) {
      isClosed = true;
      const over = manager.shutdown().catch(() => {});
      turns.forEach(({ end }) => end());
      await over;
      store.close();
    }
  };
  cleanups.push(close);
  return { store, manager, turns, close };
}

async function until(ready: () => boolean, what: string): Promise<void> {
  for (let tries = 0; tries < 400; tries += 1) {
    if (ready()) {
      return;
    }
    await Bun.sleep(5);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const image = (bytes: Buffer) => ({ type: "image", mimeType: "image/jpeg", data: bytes.toString("base64") });
const link = (bytes: Buffer, name = "Photo 1.jpg") => ({ type: "resource_link", uri: `monad-attachment:${sha256Hex(bytes)}`, name, mimeType: "image/jpeg", size: bytes.length });
const codeOf = (submit: () => unknown): unknown => {
  try {
    return submit();
  } catch (error) {
    return error instanceof SessionWriteError ? error.code : error;
  }
};

describe("a message with pictures", () => {
  const [one, two] = [jpeg("one"), jpeg("two", 2_000)];

  test("has their names in the log, before the words, and the agent gets the pictures there", async () => {
    const { store, manager, turns } = open(newDir());
    manager.attachments.keep(one);
    manager.attachments.keep(two);
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    expect(manager.submit(id, { promptId: "p1", text: "/compact", attachments: [named(two, "Photo 2.jpg"), named(one)], deviceId: "d" })).toEqual({ state: "started" });
    await until(() => turns.length === 1, "the turn");
    expect<unknown>(turns[0]?.params).toEqual({ sessionId: id, prompt: [image(two), image(one), { type: "text", text: "/compact" }] });
    const [event] = store.replayKinds(id, ["prompt"]);
    expect(event?.payload).toEqual({
      sessionId: id,
      prompt: [link(two, "Photo 2.jpg"), link(one), { type: "text", text: "/compact" }],
      _meta: { "monad.sh/promptId": "p1", "monad.sh/device": "d" },
    });
    turns[0]?.end();
  });

  test("needs no words: it has no text then, its line is its pictures, and the next one names the session", async () => {
    const { store, manager, turns } = open(newDir());
    manager.attachments.keep(one);
    manager.attachments.keep(two);
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    manager.submit(id, { promptId: "p1", text: "", attachments: [named(one), named(two, "Photo 2.jpg")] });
    await until(() => turns.length === 1, "the turn");
    expect<unknown>(turns[0]?.params.prompt).toEqual([image(one), image(two)]);
    expect(store.replayKinds(id, ["prompt"])[0]?.payload).toMatchObject({ prompt: [link(one), link(two, "Photo 2.jpg")] });
    expect([store.get(id)?.title, store.summaryOf(id)?.lastLine]).toEqual([undefined, "Photo 1.jpg, Photo 2.jpg"]);
    turns[0]?.end();
    await until(() => !manager.inTurn(id), "the end");
    manager.submit(id, { promptId: "p2", text: "What is on this heron picture?", attachments: [named(two, "Photo 2.jpg")] });
    await until(() => turns.length === 2, "the next turn");
    expect([store.get(id)?.title, store.summaryOf(id)?.lastLine]).toEqual(["What is on this heron picture?", "What is on this heron picture?"]);
    // The words are found, and the hash and the size of a picture are no words.
    const found = (q: string) => store.search(q).map(({ snippet }) => snippet);
    expect(found("heron")).toHaveLength(1);
    expect([...found("attachment"), ...found(sha256Hex(two)), ...found("2000")]).toEqual([]);
    store.resetTitle(id);
    expect(store.get(id)?.title).toBe("What is on this heron picture?");
  });

  test("is the same message again only with the same pictures, also once these are gone", async () => {
    const home = newDir();
    const { manager, turns, store } = open(home);
    manager.attachments.keep(one);
    manager.attachments.keep(two);
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    const say = (promptId: string, ...attachments: Buffer[]) =>
      codeOf(() => manager.submit(id, { promptId, text: "go", ...(attachments.length === 0 ? {} : { attachments: attachments.map((bytes) => named(bytes)) }) }));
    expect([say("p1", one, two), say("p2", one), say("p3")]).toEqual([{ state: "started" }, { state: "queued" }, { state: "queued" }]);
    rmSync(join(home, "attachments"), { recursive: true });
    for (const [promptId, pictures, state] of [["p1", [one, two], "started"], ["p2", [one], "queued"], ["p3", [], "queued"]] as const) {
      expect(say(promptId, ...pictures)).toEqual({ state });
      const others = [[one, two], [two, one], [one], [two], []].filter((other) => other.length !== pictures.length || other.some((bytes, at) => bytes !== pictures[at]));
      expect([promptId, ...others.map((other) => say(promptId, ...other))]).toEqual([promptId, ...others.map(() => "prompt_id_reused")]);
    }
    await until(() => turns.length === 1, "the turn");
    turns[0]?.end();
    await until(() => turns.length === 2, "the next turn");
    turns[1]?.end();
    await until(() => turns.length === 3, "the last turn");
    expect([say("p2", one), say("p2", two), say("p3"), say("p3", one)]).toEqual([{ state: "started" }, "prompt_id_reused", { state: "started" }, "prompt_id_reused"]);
    expect(store.replayKinds(id, ["prompt"])).toHaveLength(3);
  });

  test("is refused where a picture is not there, changes nothing, and is taken once it is", async () => {
    const { manager, store, turns } = open(newDir());
    manager.attachments.keep(one);
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    const say = () => codeOf(() => manager.submit(id, { promptId: "p1", text: "go", attachments: [named(one), named(two)] }));
    expect(say()).toBe("attachment_missing");
    expect([store.replayKinds(id, ["prompt"]), manager.queue(id).prompts, turns]).toEqual([[], [], []]);
    manager.attachments.keep(two);
    expect(say()).toEqual({ state: "started" });
  });

  test("waits with them, also for the next monadd, and goes on where one went meanwhile", async () => {
    const home = newDir();
    const first = open(home);
    first.manager.attachments.keep(one);
    first.manager.attachments.keep(two);
    const { id } = await first.manager.create({ cwd: "/tmp/repo" });
    first.manager.submit(id, { promptId: "p0", text: "first" });
    first.manager.submit(id, { promptId: "p1", text: "", attachments: [named(one)] });
    first.manager.submit(id, { promptId: "p2", text: "and these", attachments: [named(two, "Photo 2.jpg"), named(one)] });
    const waits = [
      { promptId: "p1", text: "", attachments: [{ ...named(one), kind: "image/jpeg", size: 1_000 }] },
      { promptId: "p2", text: "and these", attachments: [{ ...named(two, "Photo 2.jpg"), kind: "image/jpeg", size: 2_000 }, { ...named(one), kind: "image/jpeg", size: 1_000 }] },
    ];
    expect(first.manager.queue(id).prompts).toMatchObject(waits);
    await until(() => first.turns.length === 1, "the first turn");
    await first.close();

    const { manager, turns, store } = open(home);
    expect(manager.queue(id).prompts).toMatchObject(waits);
    rmSync(join(home, "attachments", sha256Hex(two)));
    manager.submit(id, { promptId: "p3", text: "go on" });
    for (const [at, prompt] of [
      [0, [image(one)]],
      [1, [{ type: "text", text: "[The picture Photo 2.jpg is not on the computer any more.]" }, image(one), { type: "text", text: "and these" }]],
      [2, [{ type: "text", text: "go on" }]],
    ] as const) {
      await until(() => turns.length === at + 1, `turn ${at}`);
      expect<unknown>(turns[at]?.params.prompt).toEqual(prompt as unknown);
      turns[at]?.end();
    }
    await until(() => !manager.inTurn(id), "the end");
    expect(store.replayKinds(id, ["prompt"])).toHaveLength(4);
  });

  test("goes back into the queue with them where the vendor did not get it, and one that is taken back is gone", async () => {
    const wrong = { model: true };
    const { manager, turns } = open(newDir(), wrong);
    manager.attachments.keep(one);
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    const message = { promptId: "p1", text: "", attachments: [named(one)] };
    manager.submit(id, message);
    await until(() => manager.queue(id).held, "the message to wait");
    expect(manager.queue(id).prompts).toMatchObject([{ ...message, attachments: [{ ...named(one), kind: "image/jpeg", size: 1_000 }] }]);
    manager.withdraw(id, "p1");
    expect([manager.queue(id).prompts, manager.submit(id, message)]).toEqual([[], { state: "withdrawn" }]);
    wrong.model = false;
    manager.submit(id, { ...message, promptId: "p2" });
    await until(() => turns.length === 1, "the turn");
    expect<unknown>(turns[0]?.params.prompt).toEqual([image(one)]);
  });

  test("with a command that monad refuses is refused, whatever is before the command", async () => {
    const { manager } = open(newDir());
    manager.attachments.keep(one);
    const { id } = await manager.create({ cwd: "/tmp/repo" });
    expect(codeOf(() => manager.submit(id, { promptId: "p1", text: "/plugin", attachments: [named(one)] }))).toBe("command_refused");
  });
});

test("a queue of before has messages without pictures, and nothing but a link of monad's own is a picture", () => {
  const home = newDir();
  const db = new Database(join(home, "monad.db"));
  db.exec(`CREATE TABLE prompt_queue (position INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, prompt_id TEXT NOT NULL, text TEXT NOT NULL, device_id TEXT, queued_at TEXT NOT NULL);
    INSERT INTO prompt_queue (session_id, prompt_id, text, queued_at) VALUES ('s', 'p', 'waits', '2026-12-01T00:00:00.000Z')`);
  db.close();
  const { store } = open(home);
  expect(store.writing.queue("s")).toEqual([{ promptId: "p", text: "waits", queuedAt: "2026-12-01T00:00:00.000Z", signed: false }]);

  const own = link(jpeg());
  expect(attachmentOf(own)).toEqual({ ...named(jpeg()), kind: "image/jpeg", size: 1_000 });
  for (const other of [null, "text", { type: "text", text: own.uri }, { ...own, type: "image" }, { ...own, uri: "file:///etc/passwd" }, { ...own, uri: "monad-attachment:../token" }, { ...own, uri: `${own.uri}0` }]) {
    expect(attachmentOf(other)).toBeUndefined();
  }
});
