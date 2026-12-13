import { describe, expect, test } from "bun:test";
import type { RequestPermissionRequest, ToolCallUpdate } from "@agentclientprotocol/sdk";
import { decideFixPermission } from "../src/policy.ts";
import { bashRequest } from "./fixtures/claude-agent-acp-0.117.1.ts";

/**
 * The fix policy's exec allowlist matches a command with a POSIX sh model of
 * quoting and chaining (hasShellControlSyntax). claude-agent-acp 0.117.1 also
 * has a PowerShell tool, reported exactly like Bash (kind execute), and
 * PowerShell and cmd.exe quote and chain differently (scout F9, section 4).
 * So the allowlist applies only to a request whose trusted tool name is
 * Bash; every other execute goes to a human.
 */
const OPTIONS = [
  { optionId: "allow", name: "Allow", kind: "allow_once" as const },
  { optionId: "reject", name: "Reject", kind: "reject_once" as const },
];

const CONTEXT = {
  worktree: "/work/repo",
  trust: "trusted" as const,
  execAllowlist: ["git status", "git commit", "git log"],
  execAllowlistInputsEdited: false,
};

function execute(command: string, toolCall: Partial<ToolCallUpdate> = {}): RequestPermissionRequest {
  return {
    sessionId: "s",
    toolCall: { toolCallId: "x", title: command, kind: "execute", rawInput: { command }, ...toolCall },
    options: OPTIONS,
  };
}

/** Scout section 4: safe single commands to sh, chains to PowerShell or cmd. */
const NOT_POSIX_SAFE = [
  // PowerShell does not treat \ as an escape, so ; separates statements.
  "git status \\; git push",
  // PowerShell closes the string at \", so ; git push runs.
  'git commit -m "a\\" ; git push ; \\""',
  // PowerShell takes curly quotes as quotes.
  "git commit -m \u201ca\" ; git push ; \"b\u201d",
  // A pipe in PowerShell.
  "git log \\| Out-File C:\\Users\\x\\leak.txt",
  // cmd.exe: single quotes are not quotes.
  "git commit -m 'x & git push'",
];

describe("the exec allowlist applies to the Bash tool only", () => {
  test("reproduction 1(d): PowerShell-shaped commands named PowerShell are forwarded", () => {
    // At 085e590 all five were allowed by policy:fix.
    for (const command of NOT_POSIX_SAFE) {
      const verdict = decideFixPermission(execute(command, { name: "PowerShell" }), CONTEXT);
      expect([command, verdict.kind]).toEqual([command, "forward"]);
    }
  });

  test("an allowlisted command is forwarded unless the trusted name is exactly Bash", () => {
    for (const toolCall of [
      { name: "PowerShell" },
      {},
      { name: "bash" },
      { name: "Bash ", title: "Bash" },
      { name: "cmd" },
      // Names that disagree leave no trusted name.
      { name: "Bash", _meta: { claudeCode: { toolName: "PowerShell" } } },
      // The title is never a name.
      { title: "Bash" },
    ] as Partial<ToolCallUpdate>[]) {
      const verdict = decideFixPermission(execute("git status", toolCall), CONTEXT);
      expect([toolCall, verdict.kind]).toEqual([toolCall, "forward"]);
    }
  });

  test("a genuine Bash request keeps today's verdicts", () => {
    for (const command of ["git status", "git commit -m 'fix(policy): x'", "git --no-pager log -3"]) {
      expect([command, decideFixPermission(bashRequest(command), CONTEXT).kind]).toEqual([command, "allow"]);
    }
    for (const command of ["git push", "git status && git push", "git status; git push"]) {
      expect([command, decideFixPermission(bashRequest(command), CONTEXT).kind]).toEqual([command, "forward"]);
    }
  });
});
