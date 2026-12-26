import { afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import net from "node:net";
import { startFakeOpenAI } from "../fixtures/fake-openai.ts";
import { divert } from "../fixtures/strict-servers.ts";
import { cleanUpDaemons, errors, session } from "./scripted.ts";

/**
 * The connection test before a turn on a server of the owner's on another computer (decision record 0011, "A server that
 * is off"). A computer that is asleep takes no connection and refuses none, and a request would wait for that as long as for
 * a slow model.
 */

setDefaultTimeout(60_000);

const PC = "native:pc/qwen";
const SILENT = "pc does not answer. It may be off or asleep. Try again later or choose another model.";
const BUSY = "pc takes the connection but does not answer. It may be busy with another chat. Try again later or choose another model.";
const fake = startFakeOpenAI();
let requests: ReturnType<typeof divert>;
/** Where a connection was tried, and what became of it: no test leaves this computer. */
let tried: unknown[] = [];
let becomes: "silent" | "open" | "shut" = "silent";
let connected: { mockRestore: () => void };

beforeEach(() => {
  tried = [];
  becomes = "silent";
  requests = divert({ "http://192.0.2.7:8080": { url: new URL(fake.url).origin } });
  connected = spyOn(net, "connect").mockImplementation(((to: unknown) => {
    tried.push(to);
    const socket = new net.Socket();
    if (becomes !== "silent") {
      setTimeout(() => (becomes === "open" ? socket.emit("connect") : socket.destroy(new Error("ECONNREFUSED"))), 1);
    }
    return socket;
  }) as typeof net.connect);
});
afterEach(async () => {
  requests.mockRestore();
  connected.mockRestore();
  await cleanUpDaemons();
});

const config = (more: object = {}, baseURL = "http://192.0.2.7:8080/v1") => ({
  providers: { pc: { baseURL, ...more }, other: { baseURL: fake.url } },
  models: { "pc/qwen": {} },
});
const on = (settings: object) => session([], { backend: PC, config: settings, options: { model: undefined } });
const failed = async (turn: Promise<unknown>) => await turn.then(() => undefined, (error: Error) => error.message);

test("a silent one ends the turn after about five seconds: the message stays, and nobody gets a request", async () => {
  const run = await on(config());
  const before = fake.requests.length;
  const start = Date.now();
  expect(await failed(run.prompt("one"))).toBe(SILENT);
  const took = Date.now() - start;
  expect(took).toBeGreaterThan(4500);
  expect(took).toBeLessThan(9000);
  expect(tried).toEqual([{ host: "192.0.2.7", port: 8080 }]);
  expect([requests.mock.calls.length, fake.requests.length - before]).toEqual([0, 0]);
  expect(run.log().filter(({ kind }) => kind === "error").map(({ payload }) => payload)).toEqual([{ message: SILENT, turn: { backend: "native:pc/qwen", model: "qwen" } }]);
  // It was woken: the next message goes there, with the one before it.
  becomes = "open";
  await run.prompt("two");
  expect(fake.requests.at(-1)?.messages.slice(1).map(({ content }) => content).join("\n")).toBe("one\n\ntwo");
});

test("one that takes the connection and says nothing is there, and gets no chat before it said what it is", async () => {
  const quiet = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: () => new Promise<Response>(() => {}) });
  requests.mockRestore();
  // At the other address another program answers in this file, and that is remembered.
  requests = divert({ "http://192.0.2.9:8080": { url: quiet.url.origin } });
  becomes = "open";
  const run = await on(config({}, "http://192.0.2.9:8080/v1"));
  expect(await failed(run.prompt("one"))).toBe(BUSY);
  expect(requests).toHaveBeenCalledTimes(1);
  quiet.stop(true);
});

test("a stop ends that wait", async () => {
  const run = await on(config());
  const turn = run.prompt("one");
  for (const start = Date.now(); tried.length === 0 && Date.now() - start < 20_000; ) {
    await Bun.sleep(5);
  }
  const start = Date.now();
  await run.manager.cancel(run.id);
  expect(await turn).toMatchObject({ stopReason: "cancelled" });
  expect(Date.now() - start).toBeLessThan(2000);
  expect([requests.mock.calls.length, errors(run.log())]).toEqual([0, []]);
});

test("one that takes or refuses a connection is asked as before: the request says what is wrong", async () => {
  const run = await on(config());
  for (const what of ["open", "shut"] as const) {
    becomes = what;
    const before = fake.requests.length;
    await run.prompt("one");
    expect(fake.requests.length - before).toBe(1);
  }
  expect(tried).toHaveLength(2);
});

describe("no connection is tried", () => {
  test("to one on this computer, which answers or refuses at once, nor to one with a key", async () => {
    const here = await on(config({}, fake.url));
    await here.prompt("one");
    const keyed = await on(config({ apiKey: "sk-0123456789abcdef" }, "https://models.example/v1"));
    expect(await failed(keyed.prompt("one"))).toBe("the test would have asked [address]");
    expect(tried).toEqual([]);
  });

  test("where a proxy gets the request, because the way past it can be shut", async () => {
    const module = JSON.stringify(import.meta.resolve("../../src/native/provider.ts"));
    // In a process of its own: Bun keeps to a proxy that it once had, also when the variable is gone.
    const code = `
      import net from "node:net";
      import { buildNativeModel } from ${module};
      const tried = [];
      net.connect = ({ host }) => {
        tried.push(host);
        const socket = new net.Socket();
        setTimeout(() => socket.emit("connect"), 1);
        return socket;
      };
      const config = { providers: { plain: { baseURL: "http://192.0.2.7:8080/v1" }, secure: { baseURL: "https://192.0.2.8/v1" } } };
      for (const provider of ["plain", "secure"]) {
        await buildNativeModel({ kind: "native", provider, model: "m" }, config, { MONAD_HOME: "none" }, { idBaseUrl: "any" })
          .look(new AbortController().signal, { fetch: async () => new Response("no", { status: 404 }) });
      }
      console.log(tried.join(" "));`;
    const run = async (variables: Record<string, string>) => {
      const { PATH, SystemRoot } = process.env;
      const child = Bun.spawn([process.execPath, "-e", code], { env: { PATH, SystemRoot, ...variables }, stdin: "ignore", stdout: "pipe" });
      return (await new Response(child.stdout).text()).trim();
    };
    const [HTTP_PROXY, https_proxy] = ["http://127.0.0.1:1", "http://127.0.0.1:1"];
    expect(await run({})).toBe("192.0.2.7 192.0.2.8");
    expect(await run({ HTTP_PROXY })).toBe("192.0.2.8");
    expect(await run({ HTTP_PROXY, https_proxy })).toBe("");
  });

  test("and when nothing comes there, the server is not said to have taken the connection: the proxy did", async () => {
    const quiet = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: () => new Promise<Response>(() => {}) });
    const module = JSON.stringify(import.meta.resolve("../../src/native/provider.ts"));
    const code = `
      import { buildNativeModel, providerErrorText } from ${module};
      for (const baseURL of ["http://192.0.2.7:8080/v1", "http://127.0.0.1:${quiet.port}/v1"]) {
        const config = { providers: { pc: { baseURL } } };
        await buildNativeModel({ kind: "native", provider: "pc", model: "m" }, config, { MONAD_HOME: "none" }, { idBaseUrl: "any" })
          .look(new AbortController().signal)
          .catch((error) => console.log(providerErrorText(error, "native:pc/m")));
      }`;
    const { PATH, SystemRoot } = process.env;
    const env = { PATH, SystemRoot, HTTP_PROXY: `http://127.0.0.1:${quiet.port}`, NO_PROXY: "127.0.0.1" };
    const child = Bun.spawn([process.execPath, "-e", code], { env, stdin: "ignore", stdout: "pipe" });
    const words = (await new Response(child.stdout).text()).trim().split("\n");
    quiet.stop(true);
    expect(words).toEqual([SILENT, BUSY]);
  });
});
