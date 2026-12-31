import { expect, test } from "bun:test";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import type { PermissionPolicyHooks } from "@aaroncx/engine";
import { parseExecFlags } from "../src/exec.ts";
import { createSandboxPolicy } from "../src/sandbox.ts";

const BACKEND = "native:openai-compatible/m@http://127.0.0.1:9/v1";
const REFUSAL =
  "--policy sandbox allows every tool call without asking and runs only with MONAD_SANDBOX=1, inside a disposable container";
const parse = (args: string[], env: Record<string, string | undefined> = {}) =>
  parseExecFlags(["--backend", BACKEND, ...args], env);

test.each([undefined, "", "0", "true", " 1", "1 "])("--policy sandbox is refused with MONAD_SANDBOX=%p", (value) => {
  expect(() => parse(["--policy", "sandbox", "hi"], { MONAD_SANDBOX: value })).toThrow(REFUSAL);
});

test("--policy sandbox is taken with MONAD_SANDBOX=1, and no other policy is", () => {
  expect(parse(["--policy", "sandbox", "hi"], { MONAD_SANDBOX: "1" }).sandbox).toBe(true);
  expect(parse(["hi"], { MONAD_SANDBOX: "1" }).sandbox).toBe(false);
  for (const policy of ["interactive", "Sandbox", ""]) {
    expect(() => parse(["--policy", policy, "hi"], { MONAD_SANDBOX: "1" })).toThrow("--policy takes one value, sandbox");
  }
});

test.each([{}, { MONAD_SANDBOX: "0" }, { MONAD_SANDBOX: "true" }])("createSandboxPolicy refuses %p", (env) => {
  const hooks = { persistRequested() {}, persistResolved() {}, setStatus() {} };
  expect(() => createSandboxPolicy(hooks, env)).toThrow(REFUSAL);
});

test("the sandbox policy allows once, logs who decided, and holds nothing", async () => {
  const log: unknown[] = [];
  const hooks: PermissionPolicyHooks = {
    persistRequested: (_id, params) => log.push(["requested", params.toolCall.toolCallId]),
    persistResolved: (_id, response, meta) => log.push(["resolved", response, meta]),
    setStatus: (_id, status) => log.push(["status", status]),
  };
  const policy = createSandboxPolicy(hooks, { MONAD_SANDBOX: "1" });
  const request = (...kinds: ("allow_always" | "allow_once" | "reject_once")[]): RequestPermissionRequest => ({
    sessionId: "s",
    toolCall: { toolCallId: "t1", title: "rm -rf build" },
    options: kinds.map((kind) => ({ optionId: `id-${kind}`, name: kind, kind })),
  });
  expect(await policy.request("s", request("allow_always", "reject_once", "allow_once"), undefined)).toEqual({
    outcome: { outcome: "selected", optionId: "id-allow_once" },
  });
  expect(await policy.request("s", request("allow_always", "reject_once"), undefined)).toEqual({
    outcome: { outcome: "cancelled" },
  });
  expect(log).toEqual([
    ["requested", "t1"],
    ["resolved", expect.anything(), { by: "policy:sandbox", optionId: "id-allow_once", toolCallId: "t1" }],
    ["requested", "t1"],
    ["resolved", { outcome: { outcome: "cancelled" } }, { by: "policy:sandbox", toolCallId: "t1" }],
  ]);
  expect([policy.pendingRequests("s"), policy.pendingRequest("s"), policy.deliverPending("s", {} as never)]).toEqual([
    [],
    undefined,
    [],
  ]);
});

test("exec serves native ids only", () => {
  const refused = (backend: string) => () => parseExecFlags(["--backend", backend, "hi"], {});
  expect(refused("claude-acp")).toThrow(
    "monad exec runs the native loop only; every other session runs through the daemon (monad run)",
  );
  expect(refused("native:openai-compatible/m@http://127.0.0.1:9/v1?key=x")).toThrow("exec needs --backend");
  expect(() => parseExecFlags(["hi"], {})).toThrow("exec needs --backend");
  expect(parse(["hi"]).backend).toBe(BACKEND);
});

test.each([
  ["500", 500],
  ["1500ms", 1500],
  ["90s", 90_000],
  ["15m", 900_000],
  ["2h", 7_200_000],
  ["596h", 2_145_600_000],
])("--timeout %s is %d ms", (text, ms) => {
  expect(parse(["--timeout", text, "hi"]).timeoutMs).toBe(ms);
});

test.each(["0", "0s", "-5s", "1.5s", "2d", "s", "597h", " 5s"])("--timeout %p is refused", (text) => {
  expect(() => parse(["--timeout", text, "hi"])).toThrow("--timeout takes a duration");
});

test("--max-steps is a whole number from 1 to 1000, absent by default", () => {
  expect(parse(["--max-steps", "1", "hi"]).maxSteps).toBe(1);
  expect(parse(["--max-steps", "1000", "hi"]).maxSteps).toBe(1000);
  expect(parse(["hi"]).maxSteps).toBeUndefined();
  for (const steps of ["0", "1001", "1.5", "x", ""]) {
    expect(() => parse(["--max-steps", steps, "hi"])).toThrow("--max-steps takes a whole number from 1 to 1000");
  }
});

test("exactly one instruction: text, - for stdin, or a file", () => {
  expect(parse(["fix the build"])).toMatchObject({ instruction: "fix the build", instructionFile: undefined });
  expect(parse(["-"]).instruction).toBe("-");
  expect(parse(["--instruction-file", "task.md"])).toMatchObject({ instruction: undefined, instructionFile: "task.md" });
  expect(parse(["--", "--not-a-flag"]).instruction).toBe("--not-a-flag");
  for (const args of [[], ["a", "b"], ["--instruction-file", "task.md", "a"]]) {
    expect(() => parse(args)).toThrow("exec takes one instruction");
  }
});

test("the other flags, and what is refused", () => {
  const flags = parse(["--summary-file", "out.json", "--thoughts", "hi"]);
  expect(flags).toMatchObject({ summaryFile: "out.json", thoughts: true, sandbox: false });
  expect(() => parse(["--verbose", "hi"])).toThrow("unknown flag --verbose");
  expect(() => parse(["hi", "--summary-file"])).toThrow("--summary-file needs a value");
});
