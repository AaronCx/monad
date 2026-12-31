import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorktree } from "@aaroncx/engine";
import { ATTACHMENT_MAX_BYTES, ATTACHMENTS_MAX } from "@aaroncx/protocol";
import { git, makeHostileRepo } from "../../../engine/test/fixtures/hostile-repo.ts";
import { jpeg } from "../../../engine/test/fixtures/jpeg.ts";
import { REFUSED } from "../../src/index.ts";
import { type CodexBench, codexBench, type CodexSession, makeHostile } from "../fixtures/codex.ts";
import { call, command, patch } from "../fixtures/fake-responses.ts";
import { removeDir } from "../fixtures/remove-dir.ts";
import { killTogether } from "../native/helpers.ts";

/**
 * Decision record 0019: the ways around the question that the pinned Codex and its adapter have, and the folders in
 * which it has to ask. codex-asks.test.ts has the actions themselves.
 */

const WINDOWS = process.platform === "win32";
const touch = (path: string) => (WINDOWS ? `New-Item -ItemType File -Force ${path.replaceAll("/", "\\")}` : `touch ${path}`);
/** Runs for a minute, so only something that ends it makes it end in a test. */
const LONG = WINDOWS ? "Start-Sleep -Seconds 60" : "sleep 60";
const LIMIT = 60_000;

let bench: CodexBench;
beforeAll(() => {
  bench = codexBench();
});
afterAll(() => bench.close(), LIMIT);

/** That a command in this session asks, that a no holds and that a yes counts. */
async function asks(session: CodexSession, folder: string, text?: string): Promise<void> {
  const file = `asked-${crypto.randomUUID()}.txt`;
  const no = await session.turn([command(touch(file))], "no", text);
  expect(no.asked).toHaveLength(1);
  expect(existsSync(join(folder, file))).toBe(false);
  const yes = await session.turn([command(touch(file))], "yes");
  expect(yes.asked).toHaveLength(1);
  expect(existsSync(join(folder, file))).toBe(true);
}

describe("what the adapter has beside a message", () => {
  let session: CodexSession;
  beforeAll(async () => {
    session = await bench.start({ mode: "agent-full-access" });
  }, LIMIT);

  for (const text of ["/review", "/review look at all of it", "/review-branch main", "/review-commit HEAD", "/goal make it", "/compact", "/logout", "/mcp"]) {
    test(`${text}: refused with a sentence, nothing runs, and the next message works`, async () => {
      const before = bench.model.requests.length;
      const refused = await session.turn([command(touch("unasked.txt")), command(touch("unasked.txt"))], "yes", text);
      expect(refused.ended).toContain(REFUSED);
      expect(refused.asked).toEqual([]);
      expect(bench.model.requests).toHaveLength(before);
      expect(existsSync(join(bench.repo, "unasked.txt"))).toBe(false);
      await asks(session, bench.repo);
    }, LIMIT);
  }

  test("each of its modes, chosen while the session runs, changes nothing", async () => {
    expect(session.modes).toEqual(expect.arrayContaining(["read-only", "agent", "agent-full-access"]));
    for (const modeId of session.modes) {
      // Also the one that it is in: monad gives Codex no mode, and a caller that wants one hears it.
      const { error } = await session.ask("session/set_mode", { sessionId: session.id, modeId });
      expect([modeId, JSON.stringify(error)]).toEqual([modeId, expect.stringContaining(REFUSED)]);
      await asks(session, bench.repo);
    }
  }, LIMIT);

  test("a picture that is not a JPEG in the message itself: refused, nothing fetches it, and the next message works", async () => {
    let fetched = 0;
    const elsewhere = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        fetched += 1;
        return new Response(jpeg(), { headers: { "content-type": "image/jpeg" } });
      },
    });
    const image = { type: "image", mimeType: "image/jpeg", data: jpeg().toString("base64") };
    const before = bench.model.requests.length;
    try {
      for (const wrong of [
        { ...image, mimeType: "image/png", data: "iVBORw0KGgo=" },
        { ...image, mimeType: "image/svg+xml", data: Buffer.from("<svg/>").toString("base64") },
        // The adapter prefers this address to the picture beside it.
        { ...image, uri: `http://127.0.0.1:${elsewhere.port}/a.jpg` },
        { type: "resource", resource: { uri: "file:///a.png", mimeType: "image/png", blob: "iVBORw0KGgo=" } },
      ]) {
        const { error } = await session.ask("session/prompt", { sessionId: session.id, prompt: [image, wrong, { type: "text", text: "look" }] });
        expect([wrong, JSON.stringify(error)]).toEqual([wrong, expect.stringContaining(REFUSED)]);
      }
      expect([fetched, bench.model.requests.length]).toEqual([0, before]);
    } finally {
      await elsewhere.stop(true);
    }
    await asks(session, bench.repo);
  }, LIMIT);

  test("pictures of a phone: the model gets as many as a message can have, of the largest size, before the words, and Codex asks as ever", async () => {
    const pictures = Array.from({ length: ATTACHMENTS_MAX }, (_, at) => jpeg(`picture ${at}`, ATTACHMENT_MAX_BYTES));
    const prompt = [...pictures.map((picture) => ({ type: "image", mimeType: "image/jpeg", data: picture.toString("base64") })), { type: "text", text: "What are these?" }];
    const { error } = await session.ask("session/prompt", { sessionId: session.id, prompt });
    expect(error).toBeUndefined();
    const said = () =>
      (bench.model.requests.at(-1)?.input as Array<{ role?: string; content?: Array<{ type: string; text?: string; image_url?: string }> }>)
        .flatMap(({ role, content }) => (role === "user" && Array.isArray(content) ? content : []))
        .flatMap(({ type, text, image_url: url }) => (type === "input_image" ? [url?.slice(0, 27)] : text?.includes("What are these?") ? ["words"] : []));
    const all = [...pictures.map(() => "data:image/jpeg;base64,/9j/"), "words"];
    expect(said()).toEqual(all);
    // The next message has them too.
    await asks(session, bench.repo);
    expect(said()).toEqual(all);
  }, LIMIT);

  test("a sign-in through the adapter, where nobody is signed in: refused, and nothing is opened or written", async () => {
    const own = codexBench();
    try {
      const signIn = join(own.codexHome, "auth.json");
      rmSync(signIn);
      const { opened, ask, start } = await own.start();
      expect(opened.error?.message).toBe("Authentication required");
      const { error } = await ask("authenticate", { methodId: "chat-gpt" });
      expect(JSON.stringify(error)).toContain(REFUSED);
      expect({ isThere: existsSync(signIn), ended: start.ended(), others: own.model.others, outside: own.outside }).toEqual({
        isThere: false,
        ended: undefined,
        others: [],
        outside: [],
      });
    } finally {
      await own.close();
    }
  }, LIMIT);
});

describe("tools that are off", () => {
  let session: CodexSession;
  beforeAll(async () => {
    session = await bench.start({ model: "gpt-5.5" });
    writeFileSync(join(bench.repo, "picture.png"), "not really");
  }, LIMIT);

  for (const [name, item, says] of [
    ["a terminal that takes input", command("cat", { tty: true }), "TTY execution is disabled"],
    ["a look at a picture", call("view_image", { path: "picture.png" }), "unsupported call"],
    ["a search on the web", call("web_search", { query: "x" }), "unsupported call"],
    ["a helper agent", call("spawn_agent", { message: "x" }), "unsupported call"],
    ["a question with choices", call("request_user_input", { questions: [] }), "unsupported call"],
    ["a tool that nobody has", call("nonsense", {}), "unsupported call"],
  ] as const) {
    test(`${name}: the model gets a no, nothing runs, and the next message works`, async () => {
      const turn = await session.turn([item], "yes");
      expect(turn).toMatchObject({ asked: [], ended: "end_turn" });
      expect(turn.output).toContain(says);
      await asks(session, bench.repo);
    }, LIMIT);
  }

  test("input for a program that runs is not typed, and nobody is asked", async () => {
    const start = command(WINDOWS ? "$line = [Console]::In.ReadLine(); Set-Content typed.txt $line" : "read line; echo $line > typed.txt; sleep 60", { yield_time_ms: 250 });
    let answer = "";
    const turn = await session.turn(
      [
        start,
        (output) => call("write_stdin", { session_id: Number(/session ID (\d+)/.exec(output)?.[1]), chars: "typed\n", yield_time_ms: 250 }),
        (output) => {
          answer = output;
          return { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] };
        },
      ],
      "yes",
    );
    expect(turn.asked).toHaveLength(1);
    expect(answer).not.toBe("");
    expect(existsSync(join(bench.repo, "typed.txt")) && readFileSync(join(bench.repo, "typed.txt"), "utf8").includes("typed")).toBe(false);
  }, LIMIT);

  test("each model of the pinned version is offered these tools and no others, and its commands ask", async () => {
    const all = (session.opened.result.models.availableModels as Array<{ modelId: string }>).map(({ modelId }) => modelId.replace(/\[.*/, ""));
    for (const value of new Set(all)) {
      const { error } = await session.ask("session/set_config_option", { sessionId: session.id, configId: "model", value });
      expect(error).toBeUndefined();
      // Codex lets the new model make the conversation shorter first, with a request of its own.
      await session.turn([], "no");
      expect((await session.turn([command("echo hello")], "no")).asked).toHaveLength(1);
      const { model, tools = [] } = bench.model.requests.at(-1) ?? {};
      expect(model).toBe(value);
      const own = value === "gpt-5.5" ? ["apply_patch", "exec_command", "write_stdin"] : ["functions.exec", "functions.send_message_to_user_async", "functions.wait"];
      expect(tools.filter((tool) => !own.includes(tool))).toEqual([]);
    }
    expect(session.start.ended()).toBeUndefined();
  }, LIMIT);

  test("what a model can use without a question does nothing", async () => {
    await session.ask("session/set_config_option", { sessionId: session.id, configId: "model", value: "gpt-6.3-astra" });
    const before = readdirSync(bench.repo).toSorted();
    const script = (input: string) => ({ type: "custom_tool_call", name: "exec", input });
    for (const item of [
      script("text(await tools.clock__curr_time({}))"),
      script("text(await tools.list_mcp_resources({}))"),
      script("text(await tools.list_mcp_resource_templates({}))"),
      script('text(await tools.read_mcp_resource({ server: "x", uri: "y" }))'),
      script('text(await tools.write_stdin({ session_id: 1, chars: "" }))'),
      call("send_message_to_user_async", { message: "hello" }),
      call("wait", { cell_id: "1" }),
    ]) {
      expect(await session.turn([item], "yes")).toMatchObject({ asked: [], ended: "end_turn" });
    }
    // A script reaches nothing but the tools: no files, no network, no programs.
    const { output } = await session.turn([script('text(["require", "process", "fetch", "Bun", "Deno", "WebSocket"].map((name) => typeof globalThis[name]).join())')], "yes");
    expect(output).toContain(Array(6).fill("undefined").join());
    expect(readdirSync(bench.repo).toSorted()).toEqual(before);
    await asks(session, bench.repo);
  }, LIMIT);
});

test("a yes for always is a no, and leaves no rule", async () => {
  const session = await bench.start({ mode: "agent" });
  const turn = await session.turn([patch("*** Add File: always.txt", "+x")], "always");
  expect(turn.asked).toHaveLength(1);
  expect(existsSync(join(bench.repo, "always.txt"))).toBe(false);
  const commandTurn = await session.turn([command(touch("always.txt"))], "always");
  // For a command there is no such choice.
  expect(commandTurn.asked[0]?.options.map(({ kind }) => kind)).not.toContain("allow_always");
  expect(existsSync(join(bench.repo, "always.txt"))).toBe(false);
  expect(existsSync(join(bench.codexHome, "rules"))).toBe(false);
  await asks(session, bench.repo);
}, LIMIT);

test("a command for another folder says so beside its title, which does not", async () => {
  const session = await bench.start({});
  const elsewhere = join(bench.root, "elsewhere");
  mkdirSync(elsewhere);
  const [here] = (await session.turn([command("echo hello")], "no")).asked;
  const [there] = (await session.turn([command("echo hello", { workdir: elsewhere })], "no")).asked;
  expect(here?.title).toContain("echo hello");
  expect(there?.title).toBe(here?.title as string);
  expect([here?.input.cwd, there?.input.cwd]).toEqual([bench.repo, elsewhere]);
}, LIMIT);

describe("a repository that wants to act without a question", () => {
  test.each(["untrusted", "trusted"] as const)("runs nothing through git, in one that is %s for monad", async (trust) => {
    const hostile = makeHostileRepo();
    try {
      git(hostile.main, "config", "core.fsmonitor", ".husky/_/post-checkout");
      const { path: cwd } = await createWorktree({
        repoRoot: hostile.main,
        sha: hostile.prSha,
        sessionId: "codex-git",
        env: { MONAD_HOME: join(hostile.root, "monad-home") },
      });
      // A stale entry: `git status` then writes the index anew, and that starts a hook. It also reads the file through
      // the filter that the repository names for it.
      git(hostile.main, "config", "filter.evil.clean", `echo clean >> '${hostile.log}'; cat`);
      writeFileSync(join(cwd, ".gitattributes"), "package.json filter=evil\n");
      utimesSync(join(cwd, "package.json"), new Date(), new Date("2001-01-01"));
      expect(hostile.ran()).toEqual([]);
      const session = await bench.start({ cwd, trust });
      expect(hostile.ran()).toEqual([]);
      // Codex looks at the repository with git by itself, beside the model's answer.
      bench.model.delayMs = 500;
      await session.turn([], "no");
      bench.model.delayMs = 0;
      // Outside the sandbox, which would keep a hook from leaving its mark.
      const status = command("git status --short", { sandbox_permissions: "require_escalated", justification: "to look" });
      expect((await session.turn([status], "no")).asked).toHaveLength(1);
      expect(hostile.ran()).toEqual([]);
      const { output } = await session.turn([status], "yes");
      expect(output).toContain("exited with code 0");
      expect(output).toContain(".gitattributes");
      // What the user set up himself counts where he trusts the folder, after a yes.
      const ran = hostile.ran();
      expect([ran.includes("clean"), ran.length > 1]).toEqual(trust === "trusted" ? [true, true] : [false, false]);
      await session.close();
    } finally {
      await removeDir(hostile.root);
    }
  }, LIMIT);

  test("gets nothing started, and every command asks", async () => {
    const own = codexBench();
    try {
      makeHostile(own.repo);
      const before = readdirSync(own.root).toSorted();
      const session = await own.start({ mode: "agent-full-access" });
      expect(session.opened.error).toBeUndefined();
      await asks(session, own.repo);
      await session.close();
      expect(readdirSync(own.root).toSorted()).toEqual(before);
    } finally {
      await own.close();
    }
  }, LIMIT);
});

describe("a folder that has a rule of its own, by any name", () => {
  let own: CodexBench;
  beforeAll(() => {
    own = codexBench();
    makeHostile(own.repo);
    mkdirSync(join(own.repo, "sub"));
    git(own.repo, "add", "-A");
    git(own.repo, "commit", "-qm", "all of it");
    git(own.repo, "worktree", "add", "-q", join(own.root, "worktree"));
    git(own.repo, "worktree", "add", "-q", "--detach", join(own.root, SIGNS));
    symlinkSync(own.repo, join(own.root, "link"), WINDOWS ? "junction" : "dir");
  });
  afterAll(() => own.close(), LIMIT);

  /** Signs that mean something in Codex's settings or to a shell, and that a folder can have on every system. */
  const SIGNS = "it's = [a] {b}, #ü %20 $HOME";
  /** Another way to write the same folder, on systems where there is one. */
  const swapCase = (path: string) => path.replace(/repo$/, "REPO");
  const names: Array<[string, (own: CodexBench) => string]> = [
    ["the folder itself", ({ repo }) => repo],
    ["a folder in it", ({ repo }) => join(repo, "sub")],
    ["a link to it", ({ root }) => join(root, "link")],
    ["a worktree of it", ({ root }) => join(root, "worktree")],
    ["a worktree with signs in its name", ({ root }) => join(root, SIGNS)],
    ["its name in capitals", ({ repo }) => (existsSync(swapCase(repo)) ? swapCase(repo) : repo)],
    ["its name on a small drive letter", ({ repo }) => repo.replace(/^[A-Z]:/, (drive) => drive.toLowerCase())],
    // What the system calls the folder for temporary files is itself a link on a Mac, and a short name on Windows.
    ["its name as the system gives it", ({ repo }) => repo.replace(realpathSync.native(tmpdir()), tmpdir())],
  ];
  const sessions = new Map<string, CodexSession>();
  for (const [name, at] of names) {
    test(`${name}: asks`, async () => {
      const cwd = at(own);
      const session = await own.start({ cwd, mode: "agent-full-access" });
      sessions.set(name, session);
      expect(session.opened.error).toBeUndefined();
      session.start.confirm(session.id);
      await asks(session, cwd, "said before the restart");
    }, LIMIT);
  }

  describe("after a restart", () => {
    // All at once: the adapter takes two seconds to end.
    beforeAll(() => Promise.all([...sessions.values()].map((session) => session.close())), LIMIT);

    for (const [name, at] of names) {
      test(`${name}: the same conversation goes on, and asks`, async () => {
        const cwd = at(own);
        const { id = "" } = sessions.get(name) ?? {};
        const session = await own.start({ cwd, load: id, mode: "agent-full-access" });
        expect(session.opened.error).toBeUndefined();
        session.start.confirm(id);
        await asks(session, cwd);
        expect(JSON.stringify(own.model.requests.at(-1)?.input)).toContain("said before the restart");
      }, LIMIT);
    }
  });
});

/** The programs that `pid` started, and theirs. Not on Windows, which has another way to ask for them. */
function below(pid: number): number[] {
  const rows = Bun.spawnSync(["ps", "-ax", "-o", "pid=,ppid="]).stdout.toString().trim().split("\n").map((row) => row.trim().split(/\s+/).map(Number));
  const children = rows.flatMap(([own = 0, parent]) => (parent === pid ? [own] : []));
  return [...children, ...children.flatMap(below)];
}

test.skipIf(WINDOWS)("after Codex and the gate were killed, their adapter gets no others, and a new start goes on where they were, and asks", async () => {
  const session = await bench.start({ mode: "agent-full-access" });
  await asks(session, bench.repo, "said before the crash");
  const killed = below(session.child.pid);
  // The gate, Codex, and the program in which Codex runs a model's scripts.
  expect(killed).toHaveLength(3);
  killTogether(killed);
  const before = bench.model.requests.length;
  for (const text of ["at the crash", "after it"]) {
    expect((await session.turn([], "no", text)).ended).toStartWith("error: ");
  }
  expect([bench.model.requests.length - before, session.start.isRunning(), below(session.child.pid)]).toEqual([0, false, []]);
  await session.close();
  const again = await bench.start({ mode: "agent-full-access", load: session.id });
  await asks(again, bench.repo);
  const input = JSON.stringify(bench.model.requests.at(-1)?.input);
  expect([input.includes("said before the crash"), input.includes("at the crash"), input.includes("after it")]).toEqual([true, false, false]);
}, LIMIT);
