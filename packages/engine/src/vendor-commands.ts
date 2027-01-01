import type { ContentBlock, SessionNotification } from "@agentclientprotocol/sdk";
import { parseBackendId } from "@aaroncx/protocol";
import { isClaudeCode } from "./gated-harness.ts";

/** What a person is told of a message that monad does not send to the session's backend. */
export function commandRefusal(backend: string | undefined): string {
  if (isLocal(backend)) {
    return "This command is not there with a local model.";
  }
  return `This command works only in ${isCodex(backend) ? "Codex" : "Claude"}'s own terminal.`;
}

const isCodex = (backend = "") => parseBackendId(backend)?.kind === "codex-acp";
const isLocal = (backend = "") => parseBackendId(backend)?.kind === "claude-local";

/** With a local model these say what it cost, which Claude Code makes up (decision record 0025). */
const PRICES: readonly string[] = ["usage", "cost", "stats"];

/**
 * The commands that act by themselves when a message to Claude begins with one: no tool is called, so monad would not
 * be asked (decision record 0007). Each was sent to Claude Code 2.1.355 behind adapter 0.119.2, unless it says so.
 * packages/backends/test/vendor-commands.test.ts says of every other command why it may go, and fails for a new one.
 *
 * - plugin, plugins, marketplace: install a plugin and change the user's settings.
 * - remote-control: opens the session on claude.ai.
 * - mcp: enables, disables and restarts the user's MCP servers.
 * - config, its other name settings, output-style and autocompact: write settings files.
 * - reload-plugins: starts what a plugin brings.
 * - heapdump: writes the program's memory, with what is secret in it, to the desktop.
 * - insights: has the model look at the user's sessions, and wrote a report of the others in 2.1.341.
 * - loop, its other name proactive: read the project's `.claude/loop.md`, which a link can lead to any file of the
 *   computer, and the text goes to the model.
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
  "auto-mode-setup",
  "fast",
  "focus",
  "__remote-workflow",
  "workflow-launch-exec",
];

/**
 * The commands of codex-acp 2.17.0 that do what monad's gate refuses (decision record 0019): Codex's own reviews and goals, which
 * run with a policy of their own, its modes, its sign-out and changes of the conversation. The gate holds without this list, and
 * a refusal of its own would come only as an error of the answer. packages/backends/test/codex/codex-harness.test.ts sends every
 * other one that Codex offers.
 */
const REFUSED_CODEX_COMMANDS: readonly string[] = ["plan", "rename", "compact", "mcp", "review", "review-branch", "review-commit", "goal", "logout"];

/** The first word of a message with a slash before it. Codex's adapter also takes one with white space behind the slash. */
const COMMAND = /^[\s\p{C}]*\/(\S+)/u;
const CODEX_COMMAND = /^[\s\p{C}]*\/\s*(\S+)/u;

/** What stands behind the slash of a prompt of an MCP server. Without `u`: with it Bun can overlook the blank (letters.ts in the protocol). */
const MCP_PROMPT = /^\S+\s+\(MCP\)/i;

/**
 * Whether monad refuses to send this message to the session's backend. It reads more as a command than the vendor does:
 * Claude's adapter takes a message of one block, also after white space, and Claude Code the last block, only at its start,
 * and both only in small letters. Here any block counts, a link's address too, which the adapter sends as text.
 *
 * A prompt of an MCP server is refused to Claude as well: it calls a program that is not the vendor's, which a tool call would
 * ask about. The adapter lists it as `/mcp:server:name` and sends `/server:name (MCP)`, and Claude Code also takes
 * `/mcp__server__name`, which nothing lists.
 */
export function refusesCommand(backend: string | undefined, prompt: readonly ContentBlock[]): boolean {
  const codex = isCodex(backend);
  if (!codex && !isClaudeCode(backend ?? "claude-acp")) {
    return false;
  }
  return prompt.some((block) => {
    const text =
      block.type === "text" ? block.text : block.type === "resource_link" ? block.uri : block.type === "resource" ? block.resource.uri : "";
    const [, word = ""] = (codex ? CODEX_COMMAND : COMMAND).exec(text) ?? [];
    const name = word.replace(/\p{C}/gu, "").toLowerCase();
    if (codex) {
      return REFUSED_CODEX_COMMANDS.includes(name);
    }
    return REFUSED_COMMANDS.includes(name) || (isLocal(backend) && PRICES.includes(name)) || /^mcp(:|__)/.test(name) || (word !== "" && MCP_PROMPT.test(text.slice(text.indexOf("/") + 1)));
  });
}

/**
 * Whether a message begins with a command, as the session's backend may take it: by its first text or its last one, since some read all of
 * them as one and Claude Code only what stands last. `/usr/bin/env` is a path, and so is every first word with a second slash.
 */
export function beginsWithCommand(backend: string, prompt: readonly ContentBlock[]): boolean {
  const texts = prompt.flatMap((block) => (block.type === "text" ? [block.text] : []));
  return [texts.at(0), texts.at(-1)].some((text = "") => {
    const word = (isCodex(backend) ? CODEX_COMMAND : COMMAND).exec(text)?.[1];
    return word !== undefined && !word.includes("/");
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
