import { expect, test } from "bun:test";
import type { ContentBlock, SessionNotification } from "@agentclientprotocol/sdk";
import { refusesCommand, withoutRefusedCommands } from "../src/vendor-commands.ts";

/** What each of these does when it is sent: packages/backends/test/vendor-commands.test.ts. */

const text = (value: string): ContentBlock => ({ type: "text", text: value });
const link = (uri: string): ContentBlock => ({ type: "resource_link", name: "a", uri });
const refused = (...prompt: ContentBlock[]) => refusesCommand("claude-acp", prompt);

test("a command that acts by itself is refused however it is written", () => {
  for (const command of [
    "/plugin", "/plugin install x", "/plugins", "/marketplace add /x", "/remote-control", "/mcp", "/mcp enable all", "/config a=b", "/settings a=b", "/loop", "/loop 5m", "/proactive check it",
    " /plugin", "\n\n/plugin", "\t/plugin", "/plugin\ninstall x", "/plugin\u00a0x", "\u00a0/plugin", "\ufeff/plugin", "\u200b/plugin", "/plug\u200bin",
    "/plugin\u200b", "/PLUGIN", "/Remote-Control", "/mcp:server:prompt", "/mcp:server:prompt x", "/mcp__server__prompt", "/MCP__server__prompt x", "/server:prompt (MCP)", " /server:prompt\t(mcp) x",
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
    "", "/", "go", "What does /plugin do?", "go\n/plugin", "/config/app.json is wrong", "/pluginx", "/plugin-dev", "/usr/bin/env", "/compact", "/model opus",
    "/code-review low", "/mine", "!touch a", "# a note",
  ]) {
    expect({ words, refused: refused(text(words)) }).toEqual({ words, refused: false });
  }
  expect(refused(link("file:///repo/config"), { type: "image", mimeType: "image/png", data: "" })).toBe(false);
});

test("only for Claude: to another agent it is a text like any other", () => {
  expect(refusesCommand("native:openai-compatible/qwen", [text("/plugin")])).toBe(false);
});

test("a refused command is not in the list that clients offer, and nothing else of an update changes", () => {
  const offer = (...names: string[]): SessionNotification => ({
    sessionId: "s",
    update: { sessionUpdate: "available_commands_update", availableCommands: names.map((name) => ({ name, description: name })) },
  });
  const offered = offer("compact", "config", "mcp:server:prompt", "plugin", "mine");
  expect(withoutRefusedCommands("claude-acp", offered)).toEqual(offer("compact", "mine"));
  expect(withoutRefusedCommands("native:openai-compatible/qwen", offered)).toEqual(offered);
  const said: SessionNotification = {
    sessionId: "s",
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "/plugin" } },
  };
  expect(withoutRefusedCommands("claude-acp", said)).toBe(said);
});
