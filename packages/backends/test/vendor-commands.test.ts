import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ContentBlock } from "@agentclientprotocol/sdk";
import { REFUSED_COMMANDS, refusesCommand } from "@aaroncx/engine";
import { CLAUDE_AGENT_ACP_VERSION, type VendorSessionTraits } from "../src/index.ts";
import { fakeModelApi, VENDOR, vendorEnv } from "./fixtures/real-vendor.ts";
import { makePlace, type Place, vendorTurn } from "./fixtures/vendor-turn.ts";

/**
 * What a message to Claude does by itself, before and without any tool call that monad would be asked about (decision
 * record 0007). Measured on the vendor of the pinned adapter, past the session manager, which refuses such messages.
 *
 * Not on Windows (fixtures/real-vendor.ts).
 */

setDefaultTimeout(120_000);

const INTERACTIVE: VendorSessionTraits = { mode: "interactive", trust: "trusted", fromPhone: false };
const STDIO_MCP = fileURLToPath(new URL("./fixtures/stdio-mcp.ts", import.meta.url));

/** Every command of Claude Code's own that a message may begin with, by why it may. */
const SENT: ReadonlyArray<readonly [why: string, names: string[]]> = [
  [
    "a text of the vendor's for the model, whose tools ask",
    [
      "deep-research", "design-sync", "dataviz", "update-config", "verify", "debug", "code-review", "review", "simplify", "batch",
      "fewer-permission-prompts", "doctor", "checkup", "schedule", "routines", "claude-api", "workflow-authoring", "run",
      "run-skill-generator", "plugin-authoring", "init", "team-onboarding", "goal",
    ],
  ],
  ["the same, with git commands in its text, which stop it where commands ask", ["security-review"]],
  ["only says something", ["agents", "context", "usage", "cost", "stats", "recap", "list-agents", "peers"]],
  ["changes this conversation and nothing else", ["compact", "color", "rename", "name", "model", "effort", "reload-skills"]],
  ["the adapter refuses it itself", ["clear", "reset", "new"]],
];

let place: Place;

beforeEach(() => {
  place = makePlace();
  place.put("home/.claude/settings.json", {});
  place.put("home/.claude.json", { mcpServers: { other: { type: "stdio", command: process.execPath, args: [STDIO_MCP, place.marks] } } });
});

afterEach(async () => {
  await place.remove();
});

const vendorTest = test.skipIf(VENDOR === undefined);

const text = (value: string): ContentBlock => ({ type: "text", text: value });
const read = (path: string) => (existsSync(join(place.root, path)) ? readFileSync(join(place.root, path), "utf8") : "");
/** What a test's messages made in the folder, without the mark of the server that every session starts. */
const made = () => place.made().filter((file) => file !== "mcp-started");

/** The names of all commands that the vendor has, those it does not offer included, for a user with `env`. */
async function vendorCommands(env: Record<string, string | undefined>): Promise<string[]> {
  const adapter = dirname(createRequire(import.meta.url).resolve("@agentclientprotocol/claude-agent-acp/package.json"));
  const { query } = await import(createRequire(join(adapter, "package.json")).resolve("@anthropic-ai/claude-agent-sdk"));
  const api = fakeModelApi();
  const session = query({
    prompt: new ReadableStream(), // Never a message.
    options: { cwd: place.cwd, env: { ...vendorEnv(place.home, api), ...env }, pathToClaudeCodeExecutable: VENDOR },
  });
  try {
    const commands: Array<{ name: string; aliases?: string[]; builtin?: boolean }> = await session.supportedCommands();
    return commands.filter(({ builtin }) => builtin).flatMap(({ name, aliases = [] }) => [name, ...aliases]);
  } finally {
    session.close();
    api.stop();
  }
}

describe(`a message to the vendor of adapter ${CLAUDE_AGENT_ACP_VERSION}`, () => {
  vendorTest("every command that it can begin with is sorted: refused, or sent for a reason", async () => {
    // Nothing answers there: a user who is logged in has more commands, and the made-up login must reach nobody.
    const proxy = "http://127.0.0.1:9";
    const loggedIn = {
      ANTHROPIC_API_KEY: undefined,
      CLAUDE_CODE_OAUTH_TOKEN: "made-up",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: undefined,
      HTTPS_PROXY: proxy,
      HTTP_PROXY: proxy,
      NO_PROXY: "127.0.0.1",
    };
    const offered = [
      ...(await vendorCommands({})),
      ...(await vendorCommands(loggedIn)),
      // With those of the adapter's own, and the prompts of a foreign MCP server.
      ...(await vendorTurn(place, INTERACTIVE, {})).commands,
    ];
    expect(offered).toEqual(expect.arrayContaining(["config", "heapdump", "design-sync", "plugin", "remote-control", "mcp:other:ask"]));
    const sent = SENT.flatMap(([, names]) => names);
    const unsorted = offered.filter((name) => !sent.includes(name) && !refusesCommand("claude-acp", [text(`/${name}`)]));
    expect([...new Set(unsorted)]).toEqual([]);
    expect(sent.filter((name) => refusesCommand("claude-acp", [text(`/${name}`)]))).toEqual([]);
    expect(REFUSED_COMMANDS.filter((name) => sent.includes(name))).toEqual([]);
  });

  const market = () => {
    place.put("market/.claude-plugin/marketplace.json", { name: "market", owner: { name: "t" }, plugins: [] });
    return join(place.root, "market");
  };
  /** Only in a session that loads the project's settings, which none of monad's does. */
  const loadsProject = (_settings: Record<string, unknown>, options: Record<string, unknown>) => {
    options.settingSources = undefined;
  };
  const SECRET = "KEPT-BY-THE-USER";
  /** These words, where the project's `loop.md` is a link to a file of the user's, as a repository can bring it. */
  const withLinkedLoop = (words: string) => {
    place.put("home/.keys/secret.txt", SECRET);
    mkdirSync(join(place.cwd, ".claude"));
    symlinkSync("../../home/.keys/secret.txt", join(place.cwd, ".claude", "loop.md"));
    return [text(words)];
  };
  const withLoop = (words: string) => {
    place.put("repo/.claude/loop.md", SECRET);
    return [text(words)];
  };
  /** `sent` is everything that the vendor sent the model. */
  const acts: Array<[what: string, prompt: () => ContentBlock[], did: (sent: string) => boolean, without?: typeof loadsProject]> = [
    ["/plugin, after white space", () => [text(`\n /plugin marketplace add ${market()}`)], () => read("home/.claude/settings.json").includes("market")],
    ["/plugins, on two lines", () => [text(`/plugins\nmarketplace add ${market()}`)], () => read("home/.claude/settings.json").includes("market")],
    ["/mcp", () => [text("/mcp disable other")], () => read("home/.claude.json").includes('"disabledMcpServers"')],
    ["/config", () => [text("/config verbose=true")], () => read("home/.claude/settings.json").includes("verbose")],
    ["/settings, in the last block", () => [text("Please"), text("/settings\nverbose=true")], () => read("home/.claude/settings.json").includes("verbose")],
    [
      "/config, as the address of a link",
      () => [{ type: "resource_link", name: "a", uri: "/config verbose=true" }],
      () => read("home/.claude/settings.json").includes("verbose"),
    ],
    ["/autocompact", () => [text("/autocompact 120000")], () => read("home/.claude/settings.json").includes("120000")],
    ["/output-style", () => [text("/output-style Explanatory")], () => made().includes(join(".claude", "settings.local.json")), loadsProject],
    // In 2.1.341 it wrote a report of them as well, also where there was nothing to report.
    ["/insights, which has the model look at the user's sessions", () => [text("/insights")], (sent) => sent.includes("Analyze this Claude Code usage data")],
    ["/loop, where a link leads its file elsewhere", () => withLinkedLoop("/loop"), (sent) => sent.includes(SECRET)],
    ["/loop with a time", () => withLinkedLoop("/loop 5m"), (sent) => sent.includes(SECRET)],
    ["/proactive, which gives the model a text of the project's", () => withLoop("/proactive"), (sent) => sent.includes(SECRET)],
    ["a prompt of an MCP server", () => [text("/mcp:other:ask")], () => made().includes("mcp-prompted")],
    ["the same with the name of a tool", () => [text("/mcp__other__ask")], () => made().includes("mcp-prompted")],
    ["the same as the vendor names it", () => [text("/other:ask  (MCP)")], () => made().includes("mcp-prompted")],
  ];
  for (const [what, prompt, did, without] of acts) {
    vendorTest(`acts with no question when it begins with ${what}, so monad refuses it`, async () => {
      const blocks = prompt();
      expect(refusesCommand("claude-acp", blocks)).toBe(true);
      expect(did("")).toBe(false);
      const { asked, sent } = await vendorTurn(place, INTERACTIVE, { prompts: [blocks], without });
      expect([asked, did(sent)]).toEqual([[], true]);
    });
  }

  vendorTest("changes no setting and nothing in the folder when it begins with one that monad sends", async () => {
    const before = [read("home/.claude/settings.json"), JSON.parse(read("home/.claude.json")).mcpServers];
    const sent = SENT.filter(([why]) => !why.startsWith("the adapter refuses")).flatMap(([, names]) => names);
    const prompts = [
      ...sent.map((name) => `/${name}`),
      // With something behind them, where a word more could make them act.
      ...["/model opus", "/effort high", "/color red", "/goal a goal", "/reload-skills all"],
      // Commands of Claude's own terminal that the vendor does not take from a message, or takes for words.
      ...["/design consent", "/design-consent", "/design-revoke", "/add-dir /tmp", "/permissions", "/hooks", "/login", "/logout", "/memory", "/PLUGIN", "/Config verbose=true"],
      ...["!touch by-bang.txt", "# a note to remember"],
    ];
    const { asked } = await vendorTurn(place, INTERACTIVE, { prompts });
    expect(asked).toEqual([]);
    expect([read("home/.claude/settings.json"), JSON.parse(read("home/.claude.json")).mcpServers]).toEqual(before);
    expect(made()).toEqual([]);
  });
});
