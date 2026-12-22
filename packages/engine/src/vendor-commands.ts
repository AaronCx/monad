import type { ContentBlock, SessionNotification } from "@agentclientprotocol/sdk";
import { parseBackendId } from "@aaroncx/protocol";

/** What a person is told of a message that monad does not send. */
export const COMMAND_REFUSED = "This command works only in Claude's own terminal.";

/**
 * The commands that act by themselves when a message to Claude begins with one: no tool is called, so monad would not
 * be asked (decision record 0007). Each was sent to Claude Code 2.1.341 behind adapter 0.117.1, unless it says so.
 * packages/backends/test/vendor-commands.test.ts says of every other command why it may go, and fails for a new one.
 *
 * - plugin, plugins, marketplace: install a plugin and change the user's settings.
 * - remote-control: opens the session on claude.ai.
 * - mcp: enables, disables and restarts the user's MCP servers.
 * - config, its other name settings, output-style and autocompact: write settings files.
 * - reload-plugins: starts what a plugin brings.
 * - heapdump: writes the program's memory, with what is secret in it, to the desktop.
 * - insights: reads the user's other sessions and writes a report of them.
 * - loop, its other name proactive: read the project's `.claude/loop.md`, which a link can lead to any file of the
 *   computer, and the text goes to the model.
 * - design-consent, design-revoke: change what the user's account on claude.ai lets an agent do.
 * - Not measured to act, because they need what a test does not have, and refused for what they say they do:
 *   auto-mode-setup and fast write settings, focus is a setting, __remote-workflow and workflow-launch-exec run a
 *   script that a server sent.
 */
export const REFUSED_COMMANDS: readonly string[] = [
  "plugin",
  "plugins",
  "marketplace",
  "remote-control",
  "mcp",
  "config",
  "settings",
  "output-style",
  "autocompact",
  "reload-plugins",
  "heapdump",
  "insights",
  "loop",
  "proactive",
  "design-consent",
  "design-revoke",
  "auto-mode-setup",
  "fast",
  "focus",
  "__remote-workflow",
  "workflow-launch-exec",
];

/** The first word of a message with a slash before it, and whether "(MCP)" follows. */
const COMMAND = /^[\s\p{C}]*\/(\S+)(\s+\(MCP\))?/iu;

/**
 * Whether monad refuses to send this message to the session's backend. It reads more as a command than the vendor does:
 * the adapter takes a message of one block, also after white space, and Claude Code the last block, only at its start,
 * and both only in small letters. Here any block counts, a link's address too, which the adapter sends as text.
 *
 * A prompt of an MCP server is refused as well: it calls a program that is not the vendor's, which a tool call would
 * ask about. The adapter lists it as `/mcp:server:name` and sends `/server:name (MCP)`, and Claude Code also takes
 * `/mcp__server__name`, which nothing lists.
 */
export function refusesCommand(backend: string | undefined, prompt: readonly ContentBlock[]): boolean {
  if (parseBackendId(backend ?? "claude-acp")?.kind !== "claude-acp") {
    return false;
  }
  return prompt.some((block) => {
    const text =
      block.type === "text" ? block.text : block.type === "resource_link" ? block.uri : block.type === "resource" ? block.resource.uri : "";
    const [, word = "", mcpPrompt] = COMMAND.exec(text) ?? [];
    const name = word.replace(/\p{C}/gu, "").toLowerCase();
    return REFUSED_COMMANDS.includes(name) || /^mcp(:|__)/.test(name) || mcpPrompt !== undefined;
  });
}

/** The vendor's list of its commands without those that monad refuses: a client would offer what always fails. */
export function withoutRefusedCommands(backend: string | undefined, params: SessionNotification): SessionNotification {
  const { update } = params;
  if (update.sessionUpdate !== "available_commands_update") {
    return params;
  }
  const availableCommands = update.availableCommands.filter(
    ({ name }) => !refusesCommand(backend, [{ type: "text", text: `/${name}` }]),
  );
  return { ...params, update: { ...update, availableCommands } };
}
