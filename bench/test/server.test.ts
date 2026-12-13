import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkEndpoint, inspectServer, serverAnswers } from "../lib/server.ts";
import { startFakeLlama } from "./fake-llama.ts";

const root = mkdtempSync(join(tmpdir(), "monad-server-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const noBudget = join(root, "none.json");

describe("checkEndpoint", () => {
  test("takes addresses that cannot send a bill", () => {
    for (const url of [
      "http://127.0.0.1:8081/v1",
      "http://localhost:8081/v1",
      "http://10.1.2.3:8081/v1",
      "http://172.16.0.9/v1",
      "http://192.168.1.2:1234/v1",
      "http://100.64.0.1:8081/v1",
      "http://100.127.255.254:8081/v1",
      "http://[::1]:8081/v1",
      "http://[fd7a:115c:a1e0::1]:8081/v1",
    ]) {
      expect(checkEndpoint(url, noBudget).href).toBe(url);
    }
    expect(checkEndpoint("http://127.0.0.1:8081/v1/", noBudget).href).toBe("http://127.0.0.1:8081/v1");
    // The proxy is on the host, where this name does not resolve.
    expect(checkEndpoint("http://host.docker.internal:8081/v1", noBudget).href).toBe("http://127.0.0.1:8081/v1");
  });

  test("refuses everything else", () => {
    for (const url of [
      "https://api.openai.com/v1",
      "https://openrouter.ai/api/v1",
      "http://8.8.8.8/v1",
      "http://172.32.0.1/v1",
      "http://100.63.255.255/v1",
      "http://100.128.0.1/v1",
      "http://169.254.169.254/v1",
      "http://0.0.0.0/v1",
      "http://[2001:4860:4860::8888]/v1",
      "http://[::ffff:8.8.8.8]/v1",
      // 8.8.8.8 and a name that only looks local.
      "http://134744072/v1",
      "http://127.0.0.1.example.com/v1",
      "http://localhost.example.com/v1",
      "http://my-machine.local/v1",
    ]) {
      expect(() => checkEndpoint(url, noBudget), url).toThrow("needs bench/budget.json");
    }
    // Another way to write 127.0.0.1 is still 127.0.0.1.
    expect(checkEndpoint("http://2130706433/v1", noBudget).hostname).toBe("127.0.0.1");
  });

  test("a budget alone does not open the door, because nothing here counts money", () => {
    const budget = join(root, "budget.json");
    writeFileSync(budget, '{ "usd_per_week": 10 }');
    expect(() => checkEndpoint("https://api.openai.com/v1", budget)).toThrow("cannot count money yet");
  });

  test("refuses what is not a plain base URL", () => {
    expect(() => checkEndpoint("127.0.0.1:8081", noBudget)).toThrow("http");
    expect(() => checkEndpoint("file:///v1", noBudget)).toThrow("http or https");
    expect(() => checkEndpoint("http://user:pass@127.0.0.1/v1", noBudget)).toThrow("plain base URL");
    expect(() => checkEndpoint("http://127.0.0.1/v1?key=1", noBudget)).toThrow("plain base URL");
    expect(() => checkEndpoint("http://127.0.0.1:8081", noBudget)).toThrow("end in /v1");
  });
});

describe("inspectServer", () => {
  test("describes a llama-server without its address or paths", async () => {
    const llama = startFakeLlama();
    const endpoint = new URL(llama.url);
    expect(await serverAnswers(endpoint)).toBe(true);
    expect(await inspectServer(endpoint, "test-model")).toEqual({
      kind: "llama-server",
      build: "b13171-abcdef",
      context_window: 32768,
      slots: 1,
      where: "this machine",
    });
    expect(inspectServer(endpoint, "another-model")).rejects.toThrow("does not list another-model; it has test-model");
    llama.stop();
    expect(await serverAnswers(endpoint)).toBe(false);
  });

  test("another server is only what it shows", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) =>
        request.url.endsWith("/v1/models")
          ? Response.json({ data: [{ id: "m" }] })
          : new Response("no", { status: 404 }),
    });
    expect(await inspectServer(new URL(`http://127.0.0.1:${server.port}/v1`), "m")).toEqual({
      kind: "openai-compatible",
      build: null,
      context_window: null,
      slots: null,
      where: "this machine",
    });
    await server.stop(true);
  });
});
