import { expect, test } from "bun:test";
import type { ContentBlock, SessionNotification } from "@agentclientprotocol/sdk";
import { beginsWithCommand, commandRefusal, refusesCommand, withoutRefusedCommands } from "../src/vendor-commands.ts";

/** What each of these does when it is sent: packages/backends/test/vendor-commands.test.ts. */

const text = (value: string): ContentBlock => ({ type: "text", text: value });
const link = (uri: string): ContentBlock => ({ type: "resource_link", name: "a", uri });
const refused = (...prompt: ContentBlock[]) => refusesCommand("claude-acp", prompt);

test("a command that acts by itself is refused however it is written", () => {
  for (const command of [
    "/plugin", "/plugin install x", "/plugins", "/marketplace add /x", "/remote-control", "/mcp", "/mcp enable all", "/config a=b", "/settings a=b", "/loop", "/loop 5m", "/proactive check it",
    " /plugin", "\n\n/plugin", "\t/plugin", "/plugin\ninstall x", "/plugin\u00a0x", "\u00a0/plugin", "\ufeff/plugin", "\u200b/plugin", "/plug\u200bin",
    "/plugin\u200b", "/PLUGIN", "/Remote-Control", "/mcp:server:prompt", "/mcp:server:prompt x", "/mcp__server__prompt", "/MCP__server__prompt x", "/server:prompt (MCP)", " /server:prompt\t(mcp) x",
    "/server:prompt\ufeff(MCP)", "/server:pro\ufb01\ufeff(MCP)",
  ]) {
    expect({ command, refused: refused(text(command)) }).toEqual({ command, refused: true });
  }
});

test("in any block, and as the address of a link or a file", () => {
  expect(refused(text("Please"), text("/config a=b"))).toBe(true);
  expect(refused(text("/config a=b"), text("please"))).toBe(true);
  expect(refused(text(""), link("/config a=b"))).toBe(true);
  expect(refused({ type: "resource", resource: { uri: "/config a=b", text: "" } })).toBe(true);
});

test("another text goes, also one that speaks of such a command", () => {
  for (const words of [
    "", "/", "go", "What does /plugin do?", "go\n/plugin", "/config/app.json is wrong", "/pluginx", "/plugin-dev", "/usr/bin/env", "/compact", "/model opus", "/ config a=b",
    "/code-review low", "/mine", "!touch a", "# a note",
  ]) {
    expect({ words, refused: refused(text(words)) }).toEqual({ words, refused: false });
  }
  expect(refused(link("file:///repo/config"), { type: "image", mimeType: "image/png", data: "" })).toBe(false);
});

test("only for Claude Code, with a local model too: to another agent it is a text like any other", () => {
  const local = "claude-local:ollama/qwen3:8b";
  // Of a local model Claude Code makes a price up.
  expect(["/plugin", "/usage", "/cost", "/stats", "/compact", "/context"].map((name) => refusesCommand(local, [text(name)]))).toEqual([true, true, true, true, false, false]);
  expect(refused(text("/usage"))).toBe(false);
  expect(commandRefusal(local)).toBe("This command is not there with a local model.");
  expect(refusesCommand("native:openai-compatible/qwen", [text("/plugin")])).toBe(false);
});

test("for Codex those that monad's gate refuses, each with Codex's name in the sentence", () => {
  const codex = (...prompt: ContentBlock[]) => refusesCommand("codex-acp", prompt);
  for (const name of ["plan", "rename", "compact", "mcp", "review", "review-branch", "review-commit", "goal", "logout"]) {
    expect([name, codex(text(`/${name}`)), codex(text(` /${name.toUpperCase()} it`)), codex(text("so"), text(`/${name}`)), codex(text(`/ \t${name}`))]).toEqual([name, true, true, true, true]);
  }
  for (const words of ["/status", "/skills", "$skill", "/plugin", "/config a=b", "/reviews", "/mine", "review it", "go\n/review"]) {
    expect([words, codex(text(words))]).toEqual([words, false]);
  }
  expect(refused(text("/review"))).toBe(false);
  expect(commandRefusal("codex-acp")).toBe("This command works only in Codex's own terminal.");
  expect([commandRefusal("claude-acp"), commandRefusal(undefined)]).toEqual(Array(2).fill("This command works only in Claude's own terminal."));
});

test("a message that begins with any command is known, in the first text or the last one, and a path is none", () => {
  const begins = (backend: string, ...words: string[]) => beginsWithCommand(backend, words.map(text));
  for (const words of ["/compact", "/model opus", " /mine it", "\n/status", "/mcp:server:prompt x", "/usage"]) {
    expect([words, begins("claude-acp", words), begins("codex-acp", words), begins("opencode-acp", words)]).toEqual([words, true, true, true]);
  }
  for (const words of ["", "/", "go", "Use /compact", "go\n/compact", "/usr/bin/env is missing", "/config/app.json"]) {
    expect([words, begins("claude-acp", words), begins("codex-acp", words)]).toEqual([words, false, false]);
  }
  // Codex also takes one that is not right behind its slash.
  expect([begins("codex-acp", "/ status"), begins("claude-acp", "/ status")]).toEqual([true, false]);
  // The words of a message stand behind its files, and only the files are in between.
  expect([begins("claude-acp", "[a file]", "/compact"), begins("claude-acp", "/compact", "[a file]"), begins("claude-acp", "a", "/compact", "b")]).toEqual([true, true, false]);
  expect(beginsWithCommand("claude-acp", [link("/compact")])).toBe(false);
});

test("a refused command is not in the list that clients offer, and nothing else of an update changes", () => {
  const offer = (...names: string[]): SessionNotification => ({
    sessionId: "s",
    update: { sessionUpdate: "available_commands_update", availableCommands: names.map((name) => ({ name, description: name })) },
  });
  const offered = offer("compact", "config", "mcp:server:prompt", "plugin", "mine");
  expect(withoutRefusedCommands("claude-acp", offered)).toEqual(offer("compact", "mine"));
  expect(withoutRefusedCommands("native:openai-compatible/qwen", offered)).toEqual(offered);
  expect(withoutRefusedCommands("codex-acp", offer("status", "review", "compact", "skills"))).toEqual(offer("status", "skills"));
  const said: SessionNotification = {
    sessionId: "s",
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "/plugin" } },
  };
  expect(withoutRefusedCommands("claude-acp", said)).toBe(said);
});
