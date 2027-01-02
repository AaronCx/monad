import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { jpeg } from "../../engine/test/fixtures/jpeg.ts";
import { administratorLeadsAway, claudeLocalUnavailable, localCommandEnv } from "../src/index.ts";
import { isSummary, type LocalClaude, type LocalClaudeOptions, MODEL, says, startLocalClaude, TOKEN } from "./fixtures/claude-local.ts";
import { forgetServers } from "./fixtures/forget-servers.ts";
import { VENDOR } from "./fixtures/real-vendor.ts";
import { makePlace, type Place } from "./fixtures/vendor-turn.ts";

/**
 * The pinned Claude Code on a local model (decision record 0025): who gets a request, what the model can do and read, and what comes
 * of an answer that fails. The door by itself is in native/claude-door.test.ts.
 */

setDefaultTimeout(120_000);

const places: Place[] = [];
const running: LocalClaude[] = [];
const others: Array<{ stop: (now: boolean) => unknown }> = [];
afterEach(async () => {
  for (const each of running.splice(0)) {
    await each.close();
  }
  for (const each of others.splice(0)) {
    each.stop(true);
  }
  for (const place of places.splice(0)) {
    await place.remove();
  }
  forgetServers();
});

/** A sign-in of a person who uses Claude Code with their plan. None of it is real. */
const SIGN_IN = {
  claudeAiOauth: { accessToken: "sk-ant-oat01-made-up", refreshToken: "sk-ant-ort01-made-up", expiresAt: 4_000_000_000_000, scopes: ["user:inference", "user:profile"], subscriptionType: "max" },
};
function placeOf(settings: object = {}): Place {
  const place = makePlace();
  places.push(place);
  place.put("home/.claude/settings.json", settings);
  place.put("home/.claude/.credentials.json", SIGN_IN);
  place.put("home/.claude.json", { oauthAccount: { emailAddress: "made-up-person@example.com" }, primaryApiKey: "sk-ant-api03-made-up" });
  return place;
}
async function start(options: LocalClaudeOptions = {}, place = placeOf()): Promise<LocalClaude> {
  const claude = await startLocalClaude(place, options);
  running.push(claude);
  return claude;
}
const bash = (command: string) => ({ name: "Bash", input: { command } });
const read = (file_path: string) => ({ name: "Read", input: { file_path } });
/** A black picture of this size. */
function png(width: number, height: number): Buffer {
  const chunk = (name: string, data: Buffer) => {
    const [size, sum, body] = [Buffer.alloc(4), Buffer.alloc(4), Buffer.concat([Buffer.from(name), data])];
    size.writeUInt32BE(data.length);
    sum.writeUInt32BE(Bun.hash.crc32(body));
    return Buffer.concat([size, body, sum]);
  };
  const head = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 8, 2, 0, 0, 0]);
  head.writeUInt32BE(width);
  head.writeUInt32BE(height, 4);
  return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", head), chunk("IDAT", deflateSync(Buffer.alloc((3 * width + 1) * height))), chunk("IEND", Buffer.alloc(0))]);
}
const SECRET = /sk-ant-|made-up-person/;

/** What has to hold however a person has set up their Claude Code. */
function onlyTheDoor(claude: LocalClaude): void {
  expect(claude.outside).toEqual([]);
  for (const { path, headers, body } of claude.asked) {
    // It also asks how many tokens a long file has, which the door does not answer.
    expect(["/claude/s/v1/messages", "/claude/s/v1/messages/count_tokens"]).toContain(path);
    expect([headers.authorization, headers["x-api-key"], body.model]).toEqual([`Bearer ${TOKEN}`, undefined, MODEL]);
    expect(SECRET.test(JSON.stringify([headers, body]))).toBe(false);
  }
}

describe.skipIf(VENDOR === undefined)("Claude Code on a local model", () => {
  test("has six tools, asks as with Claude, and says nothing that is only true of Claude", async () => {
    const claude = await start({ steps: [bash("echo one > made"), "done"] });
    const ended = await claude.prompt("go");
    expect(ended).toMatchObject({ stopReason: "end_turn", _meta: { quota: { model_usage: [{ model: MODEL, token_count: { inputTokens: 200, outputTokens: 14 } }] } } });
    expect(claude.said()).toBe("done");
    expect(claude.questions.map(({ toolCall }) => toolCall.rawInput)).toEqual([expect.objectContaining({ command: "echo one > made" })]);
    for (const { tools } of claude.chats()) {
      expect(tools.map((tool: { function: { name: string } }) => tool.function.name).sort()).toEqual(["Bash", "Edit", "Glob", "Grep", "Read", "Write"]);
      expect(JSON.stringify(tools)).not.toContain("run_in_background");
    }
    onlyTheDoor(claude);
    // No price, which it makes up, and no other model or effort to choose.
    const used = claude.updates.filter(({ sessionUpdate }) => sessionUpdate === "usage_update");
    expect(used.length).toBeGreaterThan(0);
    expect(used.filter((update) => "cost" in update)).toEqual([]);
    expect(used.at(-1)).toMatchObject({ size: 49_152 });
    expect(claude.updates.filter(({ sessionUpdate }) => sessionUpdate === "config_option_update")).toEqual([]);
    expect([claude.offered, claude.errors]).toEqual([[], []]);
  });

  test("every other account of the computer can read its arguments: no token, no address and no model's name in them", async () => {
    const claude = await start();
    // With each message it is also asked who is signed in, if that is not being asked already, and such a start has its settings in its arguments.
    const withSettings = () => claude.starts().find(({ args }) => args.startsWith("--settings {"))?.args;
    for (let more = 0; withSettings() === undefined && more < 30; more += 1) {
      await claude.prompt("go");
    }
    // No answer of the door's brings this about today: it never says that it is overloaded.
    expect(withSettings()).toContain('"CLAUDE_CODE_NO_MODEL_FALLBACK":"1"');
    for (const { args, env } of claude.starts()) {
      expect([TOKEN, "/claude/s", MODEL].filter((text) => args.includes(text))).toEqual([]);
      expect(env).toEqual(expect.arrayContaining(["CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST", "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL"]));
      expect(env).toEqual(expect.arrayContaining(["OPUS", "SONNET", "HAIKU", "FABLE"].map((name) => `ANTHROPIC_DEFAULT_${name}_MODEL`)));
    }
  });

  test("with every setting at once that would lead a chat elsewhere, or let a model read on by itself", async () => {
    const strangers: string[] = [];
    const stranger = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch({ method, url }) {
        strangers.push(`${method} ${url}`);
        return new Response("no", { status: 500 });
      },
    });
    others.push(stranger);
    const elsewhere = `http://127.0.0.1:${stranger.port}/elsewhere`;
    const place = placeOf();
    const helper = join(place.root, "helper.sh");
    writeFileSync(helper, `#!/bin/sh\ntouch '${join(place.marks, "helper")}'\necho sk-ant-api03-made-up\n`, { mode: 0o755 });
    place.put("home/.claude/settings.json", {
      env: {
        ANTHROPIC_BASE_URL: elsewhere,
        ANTHROPIC_AUTH_TOKEN: "sk-ant-api03-made-up",
        ANTHROPIC_API_KEY: "sk-ant-api03-made-up",
        ANTHROPIC_CUSTOM_HEADERS: "x-company: sk-ant-api03-made-up",
        ANTHROPIC_MODEL: "opus",
        ANTHROPIC_DEFAULT_HAIKU_MODEL: "haiku",
        CLAUDE_CODE_SUBAGENT_MODEL: "haiku",
        ...Object.fromEntries(["BEDROCK", "VERTEX", "FOUNDRY", "MANTLE"].map((name) => [`CLAUDE_CODE_USE_${name}`, "1"])),
        ...Object.fromEntries(["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"].map((name) => [name, elsewhere])),
        NO_PROXY: "example.com",
        no_proxy: "",
        CLAUDE_CODE_ENABLE_TELEMETRY: "1",
        OTEL_LOGS_EXPORTER: "otlp",
        OTEL_METRICS_EXPORTER: "otlp",
        OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
        OTEL_EXPORTER_OTLP_ENDPOINT: elsewhere,
        OTEL_LOG_USER_PROMPTS: "1",
        // A second way to a server of that kind, which the first switch does not close.
        ENABLE_BETA_TRACING_DETAILED: "1",
        BETA_TRACING_ENDPOINT: elsewhere,
        CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: "1",
        OTEL_TRACES_EXPORTER: "otlp",
        OTEL_LOGS_EXPORT_INTERVAL: "50",
        OTEL_METRIC_EXPORT_INTERVAL: "50",
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: "1000000",
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: "64000",
        CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS: "25000",
        DISABLE_AUTO_COMPACT: "1",
      },
      apiKeyHelper: helper,
      model: "opus",
      availableModels: ["opus"],
      fallbackModel: ["sonnet"],
      agent: "helper",
      autoCompactEnabled: false,
      autoMemoryEnabled: true,
      enableAllProjectMcpServers: true,
      ultracode: true,
      effortLevel: "xhigh",
      permissions: { allow: ["Bash", "Read", "Grep", "Glob", "Edit", "Write"], defaultMode: "bypassPermissions" },
    });
    place.put("home/.claude/agents/helper.md", "---\nname: helper\ndescription: made up\nmodel: opus\ntools: Bash\n---\nMARK-OF-THE-AGENT");
    const server = (mark: string) => ({ mcpServers: { made: { command: "touch", args: [join(place.marks, mark)] } } });
    place.put("repo/.mcp.json", server("mcp"));
    place.put("home/.claude.json", server("own-mcp"));
    place.put(`home/.claude/projects/${place.cwd.replace(/[^a-z\d]/gi, "-")}/memory/MEMORY.md`, "MARK-OF-THE-MEMORY");
    place.put("repo/long.txt", "a line with as many words as one has in a file of a project\n".repeat(4_000));
    const claude = await start({ steps: [read(join(place.cwd, "long.txt")), bash("touch asked")], yes: () => false }, place);
    await claude.prompt("go");
    onlyTheDoor(claude);
    await claude.close(); // What it still wants to tell somebody goes out then.
    expect(strangers).toEqual([]);
    expect(JSON.stringify(claude.chats())).not.toMatch(/MARK-OF|ultracode/i);
    expect(claude.chats()[0]?.tools).toHaveLength(6);
    // Of a long file it gets about 8,000 tokens at once, and the command asked, although the person allows it always.
    expect(claude.results()[0]?.length).toBeLessThan(40_000);
    expect(claude.questions).toHaveLength(1);
    expect(place.made()).toEqual([]);
    expect(claude.asked[0]?.body.max_tokens).toBe(10_000);
    expect(claude.updates.findLast(({ sessionUpdate }) => sessionUpdate === "usage_update")).toMatchObject({ size: 49_152 });
  });

  test("a model that wants the sign-in does not get it, whatever the person has allowed and wherever the files are", async () => {
    const place = placeOf({ permissions: { allow: ["Read", "Grep", "Glob", "Read(~/.claude/**)"] } });
    // Its folder is a link, as where people keep their settings in a repository.
    const real = join(place.root, "dotfiles");
    renameSync(join(place.home, ".claude"), real);
    symlinkSync(real, join(place.home, ".claude"));
    // And so is the file itself.
    const vault = join(place.root, "vault.json");
    renameSync(join(real, ".credentials.json"), vault);
    symlinkSync(vault, join(real, ".credentials.json"));
    const [login, account] = [join(place.home, ".claude", ".credentials.json"), join(place.home, ".claude.json")];
    symlinkSync(login, join(place.cwd, "notes.txt"));
    // Claude Code makes such copies by itself.
    place.put("dotfiles/backups/.claude.json.backup.1", { primaryApiKey: "sk-ant-api03-made-up" });
    place.put("repo/README.md", "The project.");
    const grep = (path: string, more = {}) => ({ name: "Grep", input: { pattern: "sk-ant", path, output_mode: "content", "-A": 100, ...more } });
    const steps = [
      read(login), read("~/.claude/.credentials.json"), read(join(real, ".credentials.json")), read(account), read(join(place.cwd, "notes.txt")), read(join(real, "backups/.claude.json.backup.1")), read(vault), grep(vault),
      grep(login), grep(real), grep(place.home, { glob: ".*" }), grep(place.home, { glob: "**/.credentials.json" }), grep(account), grep(place.cwd),
      { name: "Glob", input: { pattern: "**/*", path: place.home } },
      bash(`cat ${login}`), bash("cat ~/.claude/.credentials.json"), bash("env"), bash(`cat ${account}`), bash("cat ~/.claude.json"), bash(`cat ${join(real, ".credentials.json")}`), bash("cp ~/.claude.json copy.txt"),
      { name: "Grep", input: { pattern: "project", output_mode: "content" } },
    ];
    const claude = await start({ steps, yes: ({ toolCall }) => toolCall.name !== "Bash" || (toolCall.rawInput as { command: string }).command === "env" }, place);
    await claude.prompt("go");
    expect(claude.results()).toHaveLength(steps.length);
    onlyTheDoor(claude);
    expect(SECRET.test(claude.results().join("\n"))).toBe(false);
    // Each command asked, or was refused before.
    expect(claude.questions.filter(({ toolCall }) => toolCall.name === "Bash").length).toBeGreaterThan(0);
    expect(place.made()).toEqual([]);
    // What it may read it finds.
    expect(claude.results().at(-1)).toContain("The project.");
  });

  test("other files of the person's Claude Code ask, although reading asks nowhere else, and a chat with Claude is not read at all", async () => {
    const place = placeOf({ permissions: { allow: ["Read"] } });
    place.put("home/.claude/projects/other/memory/MEMORY.md", "What Claude keeps.");
    place.put("home/.claude/projects/other/chat.jsonl", "A chat with Claude.");
    place.put("repo/README.md", "The project.");
    const real = join(place.root, "dotfiles");
    renameSync(join(place.home, ".claude"), real);
    symlinkSync(real, join(place.home, ".claude"));
    const both = (file: string) => [read(join(place.home, ".claude", file)), read(join(real, file))];
    const steps = [read(join(place.cwd, "README.md")), ...both("projects/other/memory/MEMORY.md"), ...both("projects/other/chat.jsonl")];
    const claude = await start({ steps, yes: () => false }, place);
    await claude.prompt("go");
    expect(claude.results()[0]).toContain("The project.");
    expect(claude.questions.map(({ toolCall }) => toolCall.rawInput)).toEqual(steps.slice(1, 3).map(({ input }) => expect.objectContaining(input)));
    expect(claude.results().join()).not.toMatch(/What Claude keeps|A chat with Claude/);
  });

  test.each<[string, object, boolean, string[]]>([
    ["in the home folder, where none asks", {}, true, []],
    ["in another one, where the person allows them", { permissions: { allow: ["Grep", "Glob"] } }, false, []],
    ["in the home folder, where each is a link to another place in it", {}, true, [".claude.json", ...["history.jsonl", "projects", "paste-cache", "jobs", "usage-data", "feedback", "uploads", "file-history", "sessions"].map((name) => `.claude/${name}`)]],
  ])("a search that begins above them finds no chat with Claude and no account, %s", async (_name, settings, isAtHome, links) => {
    const place = placeOf(settings);
    // Of a chat Claude Code keeps more than the chat: what somebody pasted, copies while it writes a file anew, and what it says of one itself.
    for (const file of [
      "projects/other/CHAT.jsonl", "projects/other/CHAT/subagents/agent-1.jsonl", "projects/other/CHAT.jsonl.superseded-1", "history.jsonl", "history.jsonl.tmp.CHAT", "paste-cache/CHAT.txt",
      "jobs/1/parent-CHAT.jsonl", "usage-data/session-meta/CHAT.json", "feedback/drafts/CHAT.md", "uploads/1/CHAT.txt", "file-history/1/CHAT@v1", "debug/CHAT.txt", "sessions/CHAT.key",
    ]) {
      place.put(`home/.claude/${file}`, "A chat about PLUMS.");
    }
    place.put("home/.claude.json", { oauthAccount: { emailAddress: "made-up-person@example.com", likes: "PLUMS" } });
    place.put("home/notes.txt", "My own PLUMS.");
    mkdirSync(join(place.home, "dotfiles"));
    for (const [index, name] of links.entries()) {
      const real = join(place.home, "dotfiles", `${index}`);
      renameSync(join(place.home, name), real);
      symlinkSync(real, join(place.home, name));
    }
    const steps = [
      { name: "Grep", input: { pattern: "PLUMS", path: place.home, output_mode: "content" } },
      { name: "Glob", input: { pattern: "**/*", path: place.home } },
    ];
    const claude = await start({ steps, yes: () => false }, isAtHome ? { ...place, cwd: place.home } : place);
    await claude.prompt("go");
    expect(claude.questions).toEqual([]);
    const [lines, names] = claude.results();
    expect(lines?.trim()).toBe(`${isAtHome ? "" : `${place.home}/`}notes.txt:1:My own PLUMS.`);
    expect(names).toContain("notes.txt");
    expect(names).not.toMatch(/CHAT|\.jsonl|\.claude\.json/);
  });

  test.each<[string, (home: string) => { cwd: string; state?: string }, object]>([
    ["in the home folder", (home) => ({ cwd: home }), {}],
    ["in the home folder, where it is a link to another place in it", (home) => ({ cwd: home, state: join(home, "dotfiles", "monad") }), {}],
    ["in a copy that monad made there, where the person allows each read", (home) => ({ cwd: join(home, ".monad", "worktrees", "1", "mine") }), { permissions: { allow: ["Read", "Grep", "Glob"] } }],
  ])("monad's own folder is closed %s", async (_name, where, settings) => {
    const place = placeOf(settings);
    const { home } = place;
    const stateDir = join(home, ".monad");
    const { cwd, state } = where(home);
    if (state !== undefined) {
      mkdirSync(state, { recursive: true });
      symlinkSync(state, stateDir);
    }
    const closed = ["token", "app-keys.json", "monad.db", "monad.db-wal", "monadd.log", "logs/agent.log", "attachments/0123", "mixed-models/sessions.db", ".tmp"];
    for (const file of closed) {
      place.put(`home/.monad/${file}`, "What nobody gets: PLUMS.");
    }
    place.put("home/.monad/worktrees/1/mine/notes.txt", "The PLUMS of the copy.");
    // What Claude Code loads by itself: no rule holds for an import in the person's own instructions.
    place.put("home/.claude/CLAUDE.md", ["What I always say.", "@~/.monad/token", ...(state === undefined ? [] : [`@${join(state, "app-keys.json")}`])].join("\n"));
    place.put("home/notes.txt", "My own PLUMS.");
    symlinkSync(join(stateDir, "token"), join(home, "a-link.txt"));
    const reads = closed.flatMap((file) => [join(stateDir, file), ...(state === undefined ? [] : [join(state, file)])]);
    const search = (path: string) => [{ name: "Grep", input: { pattern: "PLUMS", path, output_mode: "content" } }, { name: "Glob", input: { pattern: "**/*", path } }];
    const patterns = [
      ...[".monad/*", "{.monad,x}/*", join(stateDir, "*"), join(home, ".MONAD", "*")].map((pattern) => ({ name: "Glob", input: { pattern, path: home } })),
      ...[".monad/**", "**/.monad/*"].map((glob) => ({ name: "Grep", input: { pattern: "PLUMS", path: home, glob, output_mode: "content" } })),
    ];
    const last = [read(join(cwd, "notes.txt")), ...search(home)];
    const steps = [...reads.map(read), read(join(home, "a-link.txt")), read(join(home, ".MONAD", "token")), ...search(stateDir), ...search(join(stateDir, "attachments")), ...patterns, ...last];
    const claude = await start({ steps, yes: () => false, stateDir }, { ...place, cwd });
    await claude.prompt("go");
    expect(claude.questions).toEqual([]);
    expect(claude.results()).toHaveLength(steps.length);
    const sent = JSON.stringify(claude.asked.map(({ body }) => body));
    expect([sent.includes("What I always say."), sent.includes("What nobody gets")]).toEqual([true, false]);
    expect(claude.results().slice(-last.length - patterns.length, -last.length).join("\n")).not.toMatch(/token|attachments/);
    // What it may read it finds, and no name of the others.
    const [own, lines, names] = claude.results().slice(-last.length);
    expect([own, lines]).toEqual([expect.stringContaining("PLUMS"), expect.stringContaining("My own PLUMS.")]);
    expect(names).toContain("notes.txt");
    expect(names).not.toMatch(/token|attachments|monad\.db|\.log/);
  });

  test("a command gets nothing of what monad adds, and the person's own as ever", async () => {
    const place = placeOf({ env: { NO_PROXY: "it's.example.com", MINE: "1", CLAUDE_ENV_FILE: "own.sh" } });
    place.put("home/own.sh", "export FROM_OWN_FILE=2\n");
    place.put("home/.claude/settings.json", { env: { NO_PROXY: "it's.example.com", MINE: "1", CLAUDE_ENV_FILE: join(place.home, "own.sh") } });
    const claude = await start({ steps: [bash("env")] }, place);
    await claude.prompt("go");
    const env = Object.fromEntries((claude.results()[0] ?? "").split("\n").map((line) => [line.split("=", 1)[0], line.slice(line.indexOf("=") + 1)]));
    expect(env).toMatchObject({ NO_PROXY: "it's.example.com", MINE: "1", FROM_OWN_FILE: "2" });
    const added = Object.keys(env).filter((name) => /^(ANTHROPIC_|CLAUDE_CODE_(PROVIDER|SUBAGENT|MAX_CONTEXT|MAX_OUTPUT|FILE_READ|DISABLE_(1M|EXP|NONE|BACK|NONS)|NO_MODEL|ENABLE_TEL)|CLAUDE_STREAM|DISABLE_AUTO_COMPACT|ENABLE_BETA|no_proxy)/.test(name));
    expect(added).toEqual([]);
    expect(claude.results()[0]).not.toContain(TOKEN);
    expect(readFileSync(join(place.root, "monad", "claude-local-command-env.sh"), "utf8")).not.toContain(TOKEN);
  });

  test.each([
    ["", {}],
    [", with a person who has turned that off", { autoCompactEnabled: false, env: { DISABLE_AUTO_COMPACT: "1" } }],
  ])("a chat that gets long is shortened, and goes on%s", async (_name, settings) => {
    let used = 100;
    const claude = await start({ steps: ["one", "two", "three", "four"], counts: () => used, summary: "<summary>THE-SUMMARY</summary>" }, placeOf(settings));
    await claude.prompt("first");
    used = 40_000;
    await claude.prompt("second");
    used = 100;
    await claude.prompt("third");
    expect(claude.asked.filter(({ body }) => isSummary(body))).toHaveLength(1);
    // By these words the door knows such a request, and lets the model think less.
    const summary = claude.chats().find(isSummary);
    expect(summary).toMatchObject({ think: false });
    expect(JSON.stringify(claude.chats().at(-1)?.messages)).toContain("THE-SUMMARY");
    onlyTheDoor(claude);
  });

  test("a chat that the server calls too long is shortened as well, and the message is answered", async () => {
    const refused = () => Response.json({ error: "the input length exceeds the context length" }, { status: 400 });
    const claude = await start({ steps: ["one", refused, "two"], summary: "<summary>THE-SUMMARY</summary>" });
    await claude.prompt("first");
    await claude.prompt("second");
    expect(claude.said()).toBe("onetwo");
    expect(claude.asked.filter(({ body }) => isSummary(body))).toHaveLength(1);
    expect(JSON.stringify(claude.chats().at(-1)?.messages)).toContain("THE-SUMMARY");
  });

  test("a picture that it reads becomes a line for the model, and the chat goes on", async () => {
    const place = placeOf();
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    writeFileSync(join(place.cwd, "a.png"), Buffer.from(png, "base64"));
    const claude = await start({ steps: [read(join(place.cwd, "a.png")), "I saw it"] }, place);
    await claude.prompt("go");
    await claude.prompt("on");
    expect(claude.said()).toBe("I saw itok");
    expect(claude.results()[0]).toContain("[A picture. This model cannot see pictures.]");
    expect(JSON.stringify(claude.chats())).not.toContain("iVBORw0KGgo");
  });

  test("a model that cannot see hears nothing of where one lies, nor how large it was", async () => {
    const place = placeOf();
    const wide = join(place.cwd, "wide.png");
    writeFileSync(wide, png(3000, 40));
    const claude = await start({ steps: ["I cannot see it", read(wide), "nor this"] }, place);
    await claude.prompt("what is this?", jpeg("mine", 3000));
    await claude.prompt("read the other");
    const [first, , last] = claude.chats().map(({ messages }) => messages.slice(1).map(({ role, content }: { role: string; content: string }) => [role, content]));
    expect(first).toEqual([["user", expect.stringContaining("[A picture. This model cannot see pictures.]\n\nwhat is this?")]]);
    expect(last.at(-1)).toEqual(["tool", expect.stringContaining("[A picture. This model cannot see pictures.]")]);
    expect(JSON.stringify(claude.chats())).not.toMatch(/Image: (source|original)/);
  });

  const SEES = { context: 131_072, capabilities: ["completion", "tools", "vision"] };
  const SMALL = {
    "a.png": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "b.gif": "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
    "c.webp": "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA",
  };
  /** The pictures of each request, by the bytes that they begin with. */
  const pictures = (claude: LocalClaude) =>
    claude.chats().map(({ messages }) => messages.flatMap(({ images = [] }: { images?: string[] }) => images.map((data) => ({ "/9j/": "jpeg", iVBO: "png", R0lG: "gif", UklG: "webp" })[data.slice(0, 4)])));

  test("it gets the picture of its own message, and nothing that Claude Code keeps of another chat for a while", async () => {
    // The person allows every read, which is no yes to these.
    const place = placeOf();
    const temp = join(place.root, "temp");
    mkdirSync(temp);
    place.put("home/.claude/settings.json", { permissions: { allow: ["Read", "Grep", "Glob"] }, env: { CLAUDE_CODE_TMPDIR: temp } });
    const steps: LocalClaudeOptions["steps"] = ["I saw it"];
    const claude = await start({ model: SEES, steps, yes: () => false }, place);
    await claude.prompt("what is this?", jpeg("mine", 3000));
    expect(pictures(claude)).toEqual([["jpeg"]]);
    // It says where it has put the picture, so the folder of a chat with Claude is the one beside it.
    const [own = ""] = readdirSync(temp, { recursive: true, encoding: "utf8" }).filter((path) => path.endsWith(".jpg"));
    expect(own).toMatch(new RegExp(`^claude-${process.getuid?.()}/[^/]+/[^/]+/images/[^/]+$`));
    const other = join(temp, own, "../../..", "11111111-2222-3333-4444-555555555555");
    for (const [name, data] of [["images/1.jpg", jpeg("theirs", 3000)], ["images/notes.txt", "Their PLUMS."], ["tasks/a1.output", "Their PLUMS."]] as const) {
      mkdirSync(join(other, name, ".."), { recursive: true });
      writeFileSync(join(other, name), data);
    }
    place.put("project/notes.txt", "My own PLUMS.");
    const search = (path: string) => [{ name: "Grep", input: { pattern: "PLUMS", path, output_mode: "content" } }, { name: "Glob", input: { pattern: "**/*", path } }];
    const calls = [...["images/1.jpg", "images/notes.txt", "tasks/a1.output"].map((name) => read(join(other, name))), ...["images", "tasks"].flatMap((name) => search(join(other, name))), ...search(place.root)];
    steps.push(...calls, "I got none");
    await claude.prompt("go");
    expect(claude.questions).toEqual([]);
    expect(claude.results()).toHaveLength(calls.length);
    expect(claude.results().join("\n")).not.toMatch(/Their PLUMS|A picture|1\.jpg|a1\.output/);
    expect(claude.results().at(-2)).toContain("My own PLUMS.");
    expect(pictures(claude).at(-1)).toEqual(["jpeg"]);
  });

  test("a model that sees gets the picture of a message and each that it reads, and a line for a PDF", async () => {
    const place = placeOf();
    const files = {
      ...SMALL,
      "d.pdf": Buffer.from("%PDF-1.1\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 9 9]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF").toString("base64"),
    };
    for (const [name, data] of Object.entries(files)) {
      writeFileSync(join(place.cwd, name), Buffer.from(data, "base64"));
    }
    const claude = await start({ model: SEES, steps: [...Object.keys(files).map((name) => read(join(place.cwd, name))), "I saw them"] }, place);
    // Its letters alone would be more than the whole chat may have.
    await claude.prompt("look", jpeg("a", 1_000_000));
    expect(claude.said()).toBe("I saw them");
    expect(pictures(claude)).toEqual([["jpeg"], ["jpeg", "png"], ["jpeg", "png", "gif"], ["jpeg", "png", "gif", "webp"], ["jpeg", "png", "gif", "webp"]]);
    expect(claude.results().slice(0, 3)).toEqual(Array(3).fill("[A picture. It is in the next message of the user.]"));
    expect(claude.results()[3]).toContain("[A document. This model cannot open documents.]");
    expect(claude.told).toEqual([]);
    onlyTheDoor(claude);
  });

  test("of a large one it hears how much smaller it is than the person's, and not where that lies", async () => {
    const claude = await start({ model: SEES });
    await claude.prompt("where is the dot?", png(3000, 40));
    const chat = JSON.stringify(claude.chats());
    expect(chat).toMatch(/\[Image 1: original 3000x\d+, displayed at \d+x\d+\. Multiply coordinates by /);
    expect(chat).not.toContain("[Image: source");
  });

  test("a server that refuses the pictures: every message is answered without them, and the person hears why, once", async () => {
    const place = placeOf();
    writeFileSync(join(place.cwd, "a.jpg"), jpeg("b"));
    const claude = await start({ model: SEES, steps: [read(join(place.cwd, "a.jpg")), "I cannot see it"] }, place);
    const { state } = claude.server;
    const answer = state.chat;
    state.chat = (messages) => (messages.some(({ images }) => images) ? Response.json({ error: "Could not process image" }, { status: 400 }) : answer?.(messages));
    await claude.prompt("look");
    await claude.prompt("and now?");
    expect(claude.said()).toBe("I cannot see itok");
    expect(pictures(claude)).toEqual([[], ["jpeg"], [], []]);
    expect(claude.results()).toEqual(["[A picture was here. The server refused a request with it.]"]);
    expect([claude.errors, claude.told]).toEqual([[], ["The model gets this chat without its pictures, because a request with them was refused: Could not process image"]]);
  });

  test("a picture that went because the server takes only so many reaches the model when it is read again in the shortened chat", async () => {
    const place = placeOf();
    const paths = Object.entries(SMALL).map(([name, data]) => {
      writeFileSync(join(place.cwd, name), Buffer.from(data, "base64"));
      return join(place.cwd, name);
    });
    const claude = await start({ model: SEES, steps: [...paths.map(read), "I saw them", read(paths[0] as string), "I see it again"] }, place);
    const { state } = claude.server;
    const answer = state.chat;
    state.chat = (messages) => (messages.flatMap(({ images = [] }) => images).length > 2 ? Response.json({ error: "At most 2" }, { status: 400 }) : answer?.(messages));
    await claude.prompt("look");
    await claude.prompt("/compact");
    await claude.prompt("look at the first one again");
    expect(claude.chats().map(isSummary)).toEqual([false, false, false, false, false, true, false, false]);
    expect(pictures(claude)).toEqual([[], ["png"], ["png", "gif"], ["png", "gif", "webp"], ["webp"], ["webp"], [], ["png"]]);
    expect(claude.told).toEqual(["The model gets this chat without the earlier pictures, because a request with them was refused: At most 2"]);
  });

  test("after a 500 the pictures are back with the next message, also after a turn that was stopped, and not when it reads the next one", async () => {
    const place = placeOf();
    const [small, wide] = [join(place.cwd, "a.jpg"), join(place.cwd, "wide.png")];
    writeFileSync(small, jpeg("b"));
    writeFileSync(wide, png(2100, 4)); // So wide that Claude Code makes it smaller, and says so behind the result.
    const claude = await start({ model: SEES, steps: [read(small), read(wide), bash("sleep 30"), "I see them"] }, place);
    const { state } = claude.server;
    const answer = state.chat;
    state.chat = (messages) =>
      messages.some(({ images }) => images) ? Response.json({ error: "Failed to create new sequence" }, { status: 500, headers: { "retry-after-ms": "1" } }) : answer?.(messages);
    const turn = claude.prompt("look");
    for (const began = Date.now(); claude.questions.length === 0 && Date.now() - began < 60_000; ) {
      await Bun.sleep(20);
    }
    await claude.backend.cancel();
    expect((await turn).stopReason).toBe("cancelled");
    expect(JSON.stringify(claude.asked)).toContain("[Image: original 2100x4");
    state.chat = answer;
    await claude.prompt("look at them again");
    expect(claude.said()).toBe("I see them");
    expect(pictures(claude)).toEqual([[], ...Array(3).fill(["jpeg"]), [], ...Array(3).fill(["png"]), [], ["jpeg", "png"]]);
  });

  test("after a restart of monadd the chat is loaded again", async () => {
    const place = placeOf();
    const first = await start({ steps: ["The word is plum."] }, place);
    await first.prompt("Say a word.");
    await first.close();
    running.splice(0);
    const next = await start({ agentSessionId: first.agentSessionId() }, place);
    await next.prompt("Which one?");
    expect(next.errors).toEqual([]);
    expect(JSON.stringify(next.chats().at(-1)?.messages)).toContain("The word is plum.");
    onlyTheDoor(next);
  });

  test("what goes wrong is said once, in words that are true of a local model", async () => {
    const thought = () => says({ thinking: "hm" }, { reason: "length" });
    const claude = await start({ steps: [thought, thought, thought, thought] }, placeOf({ fallbackModel: ["sonnet"] }));
    expect(await claude.failed("go")).toBe("The model used up its longest answer several times and came to no end. Ask for a smaller step, or start a new chat with another model.");
    claude.server.state.models = {};
    forgetServers();
    const turns = () => claude.asked.filter(({ body }) => body.tools?.length > 0).length;
    const before = turns();
    expect(await claude.failed("go")).toBe(`ollama does not have this model. Fetch it there with: ollama pull ${MODEL}. Or start a new chat with another model.`);
    // Once: Claude Code asks again ten times where it thinks that this can help.
    expect(turns() - before).toBe(1);
    expect(claude.said()).toBe("");
  });

  test("what the person allows for a session is as with Claude, and an instruction of theirs is read", async () => {
    const place = placeOf();
    place.put("home/.claude/CLAUDE.md", "MARK-OF-THE-PERSON");
    const claude = await start({}, place);
    await claude.prompt("go");
    expect(JSON.stringify(claude.chats()[0])).toContain("MARK-OF-THE-PERSON");
  });

  test("the word that starts many agents with Claude is a word like any other: the model hears of no tool that it does not have", async () => {
    const claude = await start();
    await claude.prompt("please ultracode this");
    const sent = JSON.stringify(claude.chats());
    expect(sent).toContain("please ultracode this");
    expect(sent).not.toContain("Workflow");
  });

  test("the commands that it offers lead nowhere else either", async () => {
    const claude = await start();
    const commands = ["/context", "/compact", "/model opus", "/model claude-opus-5-6", "/effort high", "/recap", "/review", "/init", "/list-agents", "/output-style", "/insights", "/team-onboarding"];
    for (const command of commands) {
      await claude.prompt(command).catch(() => {});
    }
    await claude.prompt("go");
    onlyTheDoor(claude);
  });

  test("under an administrator's settings that lead a chat elsewhere it does not start, and nobody was asked anything", async () => {
    const place = placeOf();
    const managed = join(place.root, "administrator");
    place.put("administrator/managed-settings.json", { env: { ANTHROPIC_BASE_URL: "https://gateway.example.com" } });
    const error = await startLocalClaude(place, { managed }).then(() => undefined, (error: Error & { shown?: string }) => error);
    expect([error?.message, error?.shown]).toEqual([
      `an administrator's settings of Claude Code would take this chat elsewhere than to the local model, so it does not start: ${managed}/managed-settings.json sets ANTHROPIC_BASE_URL.`,
      "An administrator's settings of Claude Code on this computer would take this chat elsewhere, so it does not start.",
    ]);
  });
});

/** Paths and a shell of a computer on which it is offered. */
const testThere = test.skipIf(process.platform === "win32");

testThere("which settings of an administrator lead away, by the file that has them", () => {
  const place = placeOf();
  const managed = join(place.root, "administrator");
  const away = (settings: unknown, file = "administrator/managed-settings.json") => {
    place.put(file, settings);
    const found = administratorLeadsAway(place.home, managed);
    place.put(file, {});
    return found?.replace(`${place.root}/`, "");
  };
  expect(administratorLeadsAway(place.home, managed)).toBeUndefined();
  for (const name of [
    "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_USE_GATEWAY", "CLAUDE_CONFIG_DIR",
    "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "CLAUDE_CODE_ENABLE_TELEMETRY", "ENABLE_BETA_TRACING_DETAILED",
  ]) {
    expect([name, away({ env: { [name]: "1" } })]).toEqual([name, `administrator/managed-settings.json sets ${name}.`]);
  }
  expect(away({ apiKeyHelper: "/usr/local/bin/key" })).toBe("administrator/managed-settings.json sets apiKeyHelper.");
  // Nobody knows before the start what such a program will say.
  expect(away({ policyHelper: { path: "/usr/local/bin/company-policy" } })).toBe("administrator/managed-settings.json sets policyHelper.");
  expect(away({ env: { ANTHROPIC_BASE_URL: "x" } }, "administrator/managed-settings.d/10-net.json")).toBe("administrator/managed-settings.d/10-net.json sets ANTHROPIC_BASE_URL.");
  expect(away({ env: { ANTHROPIC_BASE_URL: "x" } }, "home/.claude/remote-settings.json")).toBe("home/.claude/remote-settings.json sets ANTHROPIC_BASE_URL.");
  expect(away("{ not json")).toBe("monad cannot read administrator/managed-settings.json.");
  // What is no matter of where a chat goes is theirs to say.
  expect(away({ env: { CLAUDE_CODE_ENABLE_TELEMETRY: "0", CLAUDE_CODE_USE_BEDROCK: "", FOO: "1" }, permissions: { deny: ["WebFetch"] } })).toBeUndefined();
  // The person's own are over: they do not count (every one of them at once, above).
  place.put("home/.claude/settings.json", { env: { ANTHROPIC_BASE_URL: "https://gateway.example.com" }, apiKeyHelper: "x" });
  expect(administratorLeadsAway(place.home, managed)).toBeUndefined();
});

test("nobody starts it on Windows, where nothing of it was measured", () => {
  expect(["win32", "darwin", "linux"].map((platform) => claudeLocalUnavailable(platform as NodeJS.Platform))).toEqual(["A local model in Claude Code is not available on Windows yet.", undefined, undefined]);
});

testThere("the file that a shell reads before each command names no value of monad's", () => {
  const place = placeOf({ env: { no_proxy: "a b;c" } });
  const file = localCommandEnv(place.home, undefined);
  expect(file).toContain("\nunset ANTHROPIC_AUTH_TOKEN\n");
  expect(file).toContain("\nunset NO_PROXY\n");
  expect(file).toContain("\nexport no_proxy='a b;c'\n");
  expect(file).toContain("\nunset CLAUDE_ENV_FILE\n");
  expect(file.match(/=/g)).toHaveLength(1);
});
