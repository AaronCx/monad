import { expect, test } from "bun:test";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { CLAUDE_CODE_VERSION, HARNESSES } from "../src/index.ts";

test("the version a person sees is that of the Claude Code which the pinned adapter runs", () => {
  const manifest = (name: string, from: string) => Bun.resolveSync(`${name}/package.json`, from);
  const adapter = manifest("@agentclientprotocol/claude-agent-acp", join(import.meta.dir, "..", "src"));
  const sdk = manifest("@anthropic-ai/claude-agent-sdk", dirname(realpathSync(adapter)));
  const { claudeCodeVersion } = JSON.parse(readFileSync(sdk, "utf8")) as { claudeCodeVersion: string };
  expect(CLAUDE_CODE_VERSION).toBe(claudeCodeVersion);
  expect(HARNESSES["claude-acp"].version).toBe(claudeCodeVersion);
});
