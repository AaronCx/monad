import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { networkProblem } from "../lib/network.ts";
import { checkEndpoint, completionProblem, inspectServer, serverAnswers, wasFailing } from "../lib/server.ts";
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
    const endpoint = { url: new URL(llama.url) };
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
    expect(await inspectServer({ url: new URL(`http://127.0.0.1:${server.port}/v1`) }, "m")).toEqual({
      kind: "openai-compatible",
      build: null,
      context_window: null,
      slots: null,
      where: "this machine",
    });
    await server.stop(true);
  });
});

test("a server that wants a key gets it in a header, and a managed one is not placed", async () => {
  const llama = startFakeLlama();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      if (request.headers.get("authorization") !== "Bearer k-1") return new Response("", { status: 401 });
      const url = new URL(request.url);
      return fetch(`${llama.url.replace(/\/v1$/, "")}${url.pathname}`, { method: request.method, body: request.body });
    },
  });
  const url = new URL(`http://127.0.0.1:${server.port}/v1`);
  expect(await serverAnswers({ url })).toBe(false);
  expect(await serverAnswers({ url, key: "k-1" })).toBe(true);
  expect(await completionProblem({ url }, "test-model")).toBeUndefined();
  expect(await completionProblem({ url, key: "k-1" }, "test-model")).toBeUndefined();
  expect((await inspectServer({ url, key: "k-1" }, "test-model", true)).where).toBe("a machine the server command chose");
  await server.stop(true);
  llama.stop();
});

test("a server that cannot say what it is for a moment does not become another kind of server", async () => {
  let status = 504;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) =>
      request.url.endsWith("/v1/models") ? Response.json({ data: [{ id: "m" }] }) : new Response("no", { status }),
  });
  const endpoint = { url: new URL(`http://127.0.0.1:${server.port}/v1`) };
  const asked = await inspectServer(endpoint, "m").catch((error: Error) => error.message);
  expect(asked).toBe("the server answered /props with status 504");
  status = 501;
  expect((await inspectServer(endpoint, "m")).kind).toBe("openai-compatible");
  await server.stop(true);
});

describe("completionProblem", () => {
  test("asks for a token, because the lists look the same when the GPU has failed", async () => {
    const llama = startFakeLlama();
    const endpoint = { url: new URL(llama.url) };
    expect(await completionProblem(endpoint, "test-model")).toBeUndefined();
    llama.broken = true;
    expect(await serverAnswers(endpoint)).toBe(true);
    expect(await completionProblem(endpoint, "test-model")).toBe("the model server fails on every request (status 500)");
    llama.stop();
    expect(await completionProblem(endpoint, "test-model")).toBe("the model server does not answer");
  });

  test("tells a server that hangs, and one without the endpoint", async () => {
    let answer = (request: Request): Promise<Response> =>
      new Promise((resolve) => request.signal.addEventListener("abort", () => resolve(new Response())));
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => answer(request) });
    const endpoint = { url: new URL(`http://127.0.0.1:${server.port}/v1`) };
    const hung = await completionProblem(endpoint, "m", undefined, 50);
    expect(hung).toBe("the model server accepts a request and does not finish it");
    // A server that does not notice a client that has gone is busy for a while after every timeout.
    expect(wasFailing(hung, "openai-compatible")).toBe(false);
    expect(wasFailing(hung, "llama-server")).toBe(true);
    expect(wasFailing("the model server does not answer", "openai-compatible")).toBe(true);
    expect(wasFailing(undefined, "llama-server")).toBe(false);
    answer = async () => new Response("no", { status: 404 });
    expect(await completionProblem(endpoint, "m")).toBeUndefined();
    await server.stop(true);
  });
});

test("the network is up when every host answers something, and a host that does not is named", async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("", { status: 401 }) });
  const up = `http://127.0.0.1:${server.port}/`;
  expect(await networkProblem([up])).toBeUndefined();
  await server.stop(true);
  expect(await networkProblem([up, "http://localhost:1/"], 2000)).toBe("the network is down (no answer from 127.0.0.1, localhost)");
}, 20_000);
