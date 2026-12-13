import { afterEach, describe, expect, test } from "bun:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createChecksMcpServer } from "@aaroncx/checks";
import { z } from "zod";
import { Secrets } from "../../src/native/output.ts";
import { CHECKS_TOOLS, httpChecksCaller } from "../../src/native/tools/checks.ts";
import type { NativeTool } from "../../src/native/tools/index.ts";
import { cleanUp, makeSession, NEVER, SECRET } from "./helpers.ts";

const SESSION = "0193f0c0-0000-7000-8000-00000000a71e";
const tools = CHECKS_TOOLS as NativeTool<any>[];
const runChecks = tools[0] as NativeTool<any>;

const stops: (() => unknown)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) {
    stop(); // Not awaited: one test's server never answers, so it never drains.
  }
  await cleanUp();
});

/** A caller for a local server that answers every request with `answer`. */
function callerFor(answer: (request: Request) => Response | Promise<Response>, timeoutMs?: number) {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: answer });
  stops.push(() => server.stop(true));
  return httpChecksCaller({ port: server.port as number, mountToken: "mount-token", sessionId: SESSION }, timeoutMs);
}

const reply = (result: unknown) => ({ jsonrpc: "2.0", id: 1, result });
const TABLE = reply({ content: [{ type: "text", text: "lint: pass" }, { type: "text", text: "2 checks" }] });

/** The server the daemon mounts for every session, for `cwd`. Its route adds only the token check. */
async function serveChecks(cwd: string): Promise<number> {
  const checks = createChecksMcpServer({ cwd, sessionId: SESSION, trust: "untrusted" });
  const server = createServer((req, res) => void checks.handleRequest(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stops.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return (server.address() as AddressInfo).port;
}

interface ServedTool {
  name: string;
  inputSchema: { properties: Record<string, Record<string, unknown>> };
}

describe("the checks tools", () => {
  test("have the names and parameters the monad-checks server serves", async () => {
    const response = await fetch(`http://127.0.0.1:${await serveChecks(makeSession().cwd)}/mcp/${SESSION}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const body = await response.text();
    const json = body.split("\n").find((line) => line.startsWith("data:"))?.slice("data:".length) ?? body;
    const served = (JSON.parse(json) as { result: { tools: ServedTool[] } }).result.tools;
    expect(tools.map((tool) => tool.modelName)).toEqual(served.map(({ name }) => name));
    const withoutText = (properties: Record<string, Record<string, unknown>>) =>
      Object.entries(properties).map(([name, { description: _, ...schema }]) => [name, schema]);
    for (const [index, { name, inputSchema }] of served.entries()) {
      const tool = tools[index] as NativeTool<any>;
      expect(tool.acpName).toBe(`mcp__monad-checks__${name}`);
      const own = z.toJSONSchema(tool.inputSchema).properties as Record<string, Record<string, unknown>>;
      expect(withoutText(own)).toEqual(withoutText(inputSchema.properties));
    }
  });

  test("are answered by that server", async () => {
    const { ctx, cwd } = makeSession();
    ctx.checks = httpChecksCaller({ port: await serveChecks(cwd), mountToken: "t", sessionId: SESSION });
    const { ok, text } = await (tools[1] as NativeTool<any>).run({}, ctx, NEVER);
    expect(ok).toBe(true);
    expect(text).toStartWith("config source: ");
    expect(text).toContain("secrets: ");
    expect((await runChecks.run({ only: ["secrets"], profile: "full" }, ctx, NEVER)).text).toContain(
      "untrusted session",
    );
    expect((await ctx.checks("run_checks", { profile: "slow" }, NEVER)).ok).toBe(false);
  });

  test("pass their arguments on, and cap and scrub the answer", async () => {
    const { ctx } = makeSession({ secrets: new Secrets([SECRET]) });
    const seen: unknown[] = [];
    ctx.checks = async (name, args) => {
      seen.push(name, args);
      return { ok: false, text: `${SECRET}${"x".repeat(20_000)}` };
    };
    const { ok, text } = await runChecks.run({ only: ["lint"] }, ctx, NEVER);
    expect(seen).toEqual(["run_checks", { only: ["lint"] }]);
    expect(ok).toBe(false);
    expect(text).toStartWith("[redacted]xxx");
    expect(text).toContain("bytes cut from the middle ...]");
    expect(text.length).toBeLessThan(16_100);
  });

  test("a session without a checks server fails the call", async () => {
    const { ctx } = makeSession();
    await expect(runChecks.run({}, ctx, NEVER)).rejects.toThrow("no checks server");
  });
});

describe("httpChecksCaller", () => {
  test("posts one tools/call to the session's mount with its token", async () => {
    let seen: unknown;
    const call = callerFor(async (request) => {
      const { method, url, headers } = request;
      const path = new URL(url).pathname;
      seen = { method, path, token: headers.get("authorization"), body: await request.json() };
      return Response.json(TABLE);
    });
    expect(await call("run_checks", { profile: "full" }, NEVER)).toEqual({ ok: true, text: "lint: pass\n2 checks" });
    expect(seen).toEqual({
      method: "POST",
      path: `/mcp/${SESSION}`,
      token: "Bearer mount-token",
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "run_checks", arguments: { profile: "full" } },
      },
    });
  });

  test("reads an event stream answer too", async () => {
    const call = callerFor(
      () => new Response(`event: message\ndata: ${JSON.stringify(TABLE)}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      }),
    );
    expect(await call("list_checks", {}, NEVER)).toEqual({ ok: true, text: "lint: pass\n2 checks" });
  });

  test("every kind of failure is a failed result that says why", async () => {
    const cases: [Response, string][] = [
      [Response.json(reply({ isError: true, content: [{ type: "text", text: "no diff" }] })), "no diff"],
      [Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "bad profile" } }), "run_checks failed: bad profile"],
      [Response.json({ error: "unauthorized" }, { status: 401 }), "run_checks failed: HTTP 401"],
      [Response.json({ jsonrpc: "2.0", id: 1 }), "run_checks failed: no result"],
    ];
    for (const [response, text] of cases) {
      expect(await callerFor(() => response)("run_checks", {}, NEVER)).toEqual({ ok: false, text });
    }
    const garbled = await callerFor(() => new Response("<html>"))("run_checks", {}, NEVER);
    expect(garbled.ok).toBe(false);
    expect(garbled.text).toStartWith("run_checks failed: ");
  });

  test("a server that never answers is given up on, at the limit or when the turn ends", async () => {
    const silent = () => new Promise<Response>(() => {});
    expect(await callerFor(silent, 200)("run_checks", {}, NEVER)).toEqual({
      ok: false,
      text: "run_checks did not answer within 0.2 s",
    });
    const turn = new AbortController();
    setTimeout(() => turn.abort("cancelled"), 100);
    expect(await callerFor(silent)("run_checks", {}, turn.signal)).toEqual({
      ok: false,
      text: "run_checks was stopped because the turn ended",
    });
  });
});
