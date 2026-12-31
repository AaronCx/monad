import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { lookAtServer, type ServerLook } from "../../src/native/found.ts";
import { wholeName } from "../../src/native/servers.ts";
import { type FakeModel, KOBOLD, startFakeOllama } from "../fixtures/fake-ollama.ts";
import { forgetServers } from "../fixtures/forget-servers.ts";

/** A look at a server for the list of models (decision record 0017, "Servers that are found"): what it asks, and what it takes. */

setDefaultTimeout(30_000);

const servers: { stop: () => unknown }[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.stop();
  }
  forgetServers();
});
function ollama(options: Parameters<typeof startFakeOllama>[0] = {}) {
  const server = startFakeOllama(options);
  servers.push(server);
  return server;
}
/** Any other program, or an Ollama with a trick. */
function other(fetch: (path: string, request: Request) => Response | Promise<Response>) {
  const paths: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch: (request) => {
      const { pathname } = new URL(request.url);
      paths.push(pathname);
      return fetch(pathname, request);
    },
  });
  servers.push({ stop: () => server.stop(true) });
  return { url: `http://127.0.0.1:${server.port}/`, paths };
}
const version = () => Response.json({ version: "0.21.2" });
const running = new AbortController().signal;
const see = async (url: string): Promise<ServerLook> => await lookAtServer(url)(running);
/** The models of a look, by what monad can do with them. */
const fits = (look: ServerLook) => (look.is === "ollama" ? Object.fromEntries(look.models.map(({ name, fits }) => [name, fits])) : look.is);
const TALKS = { context: 4096, capabilities: ["completion"] };

test("an Ollama is asked for its version and its lists, and each model once, until it is another one", async () => {
  const sees = ["completion", "tools", "vision"];
  const server = ollama({ models: { "qwen3:8b": { context: 40_960 }, "tiny:latest": { context: 8192, capabilities: sees } } });
  const look = lookAtServer(`${server.url}v1`);
  const models = [
    { name: "qwen3:8b", fits: "yes", context: 40_960, seesPictures: false },
    { name: "tiny:latest", fits: "yes", context: 8192, seesPictures: true },
  ] as const;
  expect(await look(running)).toEqual({ is: "ollama", models: [...models] });
  expect(server.paths()).toEqual(["GET /api/version", "GET /api/tags", "POST /api/show", "POST /api/show"]);
  expect(await look(running)).toEqual({ is: "ollama", models: [...models] });
  expect(server.paths().slice(4)).toEqual(["GET /api/version", "GET /api/tags"]);
  // One came, one went, and one is another model under the same name.
  const { "qwen3:8b": _gone, ...rest } = server.state.models;
  server.state.models = { ...rest, "tiny:latest": { context: 16_384 }, new: { context: 32_768, capabilities: sees } };
  expect(await look(running)).toEqual({
    is: "ollama",
    models: [{ name: "tiny:latest", fits: "yes", context: 16_384, seesPictures: false }, { name: "new", fits: "yes", context: 32_768, seesPictures: true }],
  });
  expect(server.requests.slice(8).map(({ body }) => body.model).sort()).toEqual(["new", "tiny:latest"]);
  const { requests, state } = server;
  const models2 = state.models;
  state.models = {};
  expect(await look(running)).toEqual({ is: "ollama", models: [] });
  // What went is forgotten: a server that always has other names would fill the memory.
  const before = requests.length;
  state.models = models2;
  await look(running);
  expect(requests.slice(before).map(({ body }) => body.model).sort()).toEqual(["new", "tiny:latest", undefined, undefined]);
  expect(server.chats()).toEqual([]);
});

test("what monad cannot work with is told apart, and a model of another company is not even asked about", async () => {
  const remote = "https://ollama.com:443";
  const models: Record<string, FakeModel> = {
    "qwen3:8b": { context: 40_960 },
    "gemma3:4b": TALKS,
    "embed:latest": { context: 2048, capabilities: ["embedding"] },
    "big:120b-cloud": { context: 131_072, remote },
    "big:cloud": { context: 131_072 },
    mine: { context: 131_072, remote },
  };
  const server = ollama({ models });
  expect(fits(await see(server.url))).toEqual({
    "qwen3:8b": "yes", "gemma3:4b": "no-tools", "embed:latest": "no-chat", "big:120b-cloud": "elsewhere", "big:cloud": "elsewhere", mine: "elsewhere",
  });
  expect(server.requests.flatMap(({ body }) => body.model ?? []).sort()).toEqual(["embed:latest", "gemma3:4b", "qwen3:8b"]);
});

test("a model that only its own page calls another company's is one all the same", async () => {
  const server = other((path) =>
    path === "/api/version"
      ? version()
      : Response.json(path === "/api/tags" ? { models: [{ name: "mine", digest: "1" }] } : { model_info: {}, capabilities: ["completion", "tools"], remote_host: "https://ollama.com:443" }),
  );
  expect(fits(await see(server.url))).toEqual({ mine: "elsewhere" });
});

test("a name can hold what no phone may read, or no name at all: such a one is counted and not repeated", async () => {
  const odd = [
    "a b", "x\ny", "\u001b[31mred", "../up", "/home/me/model.gguf", "C:\\models\\m", "me@example", "https://192.0.2.7/m", "qwen?key=1", "",
    "registry.example:5000/me/m:1", "192.0.2.7/me/m", "nas.local/me/m", "nas/me/m", "box.example.ts.net/me/m", "fritz.box/me/m", "a/b/c/d", "x".repeat(300), "m\u200bx", "é", "sk-0123456789abcdef0123",
    // An address in another place than Ollama has one.
    "192.0.2.7:11434", "192.0.2.7/m", "nas.local:11434", "localhost:11434", "nas.lan/m:1", "me.example/m", "hf.co/me.example/m", "me/nas.local", "m:192.0.2.7", "hf.co/me/nas.home:1",
  ];
  const good = ["hf.co/someone/Some-GGUF:Q4_K_M", "someone/model:latest", "Model_1.5-x", "modelscope.cn/a/b", "llama3.2:3b-v1.2.3", "me/m.gguf:q4.0"];
  const server = other((path, request) =>
    path === "/api/version"
      ? version()
      : path === "/api/tags"
        ? Response.json({ models: [...odd.map((name) => ({ name, digest: "1" })), { name: 7 }, null, ...good.map((name) => ({ name, digest: "1" })), { name: good[0], digest: "1" }] })
        : request.json().then(() => Response.json({ model_info: {}, capabilities: ["completion", "tools"] })),
  );
  expect(await see(server.url)).toEqual({ is: "ollama", models: good.map((name) => ({ name, fits: "yes", seesPictures: false })), odd: odd.length + 2 });
  expect(server.paths.filter((path) => path === "/api/show")).toHaveLength(good.length);
});

test("no more than 200 models are taken, of whatever kind, and the rest is a number", async () => {
  const context = 40_960;
  const names = Array.from({ length: 230 }, (_, index) => (index % 2 === 0 ? `m:${index}` : `m:${index}-cloud`));
  const server = ollama({ models: Object.fromEntries(names.map((name) => [name, { context }])) });
  const look = await lookAtServer(server.url, { limitMs: 10_000 })(running);
  expect(look).toEqual({ is: "ollama", models: names.slice(0, 200).map((name, index) => (index % 2 === 0 ? { name, fits: "yes", context, seesPictures: false } : { name, fits: "elsewhere" })), more: 30 });
  expect(server.requests).toHaveLength(102);
});

test("a list as long as one may be costs no time", async () => {
  const names = Array.from({ length: 50_000 }, (_, index) => `m${index}`);
  const server = other((path) => (path === "/api/version" ? version() : path === "/api/tags" ? Response.json({ models: names.map((name) => ({ name })) }) : Response.json({ details: {} })));
  const look = lookAtServer(server.url, { limitMs: 10_000 });
  await look(running);
  const start = performance.now();
  expect(await look(running)).toMatchObject({ models: { length: 200 }, more: 49_800 });
  expect(performance.now() - start).toBeLessThan(1000);
});

test("a model that Ollama cannot show is no reason to lose the others, and is asked about again", async () => {
  let broken = true;
  const server = other(async (path, request) => {
    if (path === "/api/version") return version();
    if (path === "/api/tags") return Response.json({ models: ["one", "two"].map((name) => ({ name, digest: name })) });
    const { model } = (await request.json()) as { model: string };
    return model === "one" && broken ? Response.json({ error: "no such file" }, { status: 500 }) : Response.json({ model_info: {}, capabilities: ["completion", "tools"] });
  });
  const look = lookAtServer(server.url);
  expect(fits(await look(running))).toEqual({ one: "unshown", two: "yes" });
  broken = false;
  expect(fits(await look(running))).toEqual({ one: "yes", two: "yes" });
  expect(server.paths.filter((path) => path === "/api/show")).toHaveLength(3);
});

test("an Ollama that is too old says so, and is asked for no list; another program with an old version of its pages is another program", async () => {
  const server = ollama({ version: "0.11.4" });
  expect(await see(server.url)).toEqual({ is: "old", version: "0.11.4" });
  expect(server.paths()).toEqual(["GET /api/version", "GET /"]);
  server.state.silent = ["/"];
  expect(await lookAtServer(server.url, { limitMs: 100 })(running)).toEqual({ is: "silent" });
  const kobold = other((path) => KOBOLD[path]?.() ?? new Response("no", { status: 404 }));
  expect(await see(kobold.url)).toEqual({ is: "other" });
  expect(kobold.paths).toEqual(["/api/version", "/", ...OTHER_LISTS]);
});

/** What the other servers that monad knows are asked, once it is no Ollama. */
const OTHER_LISTS = ["/lmstudio-greeting", "/props", "/v1/models"];

/** It waits between its pieces, because server and reader are one process here. */
const endless = (sent: { bytes: number }) =>
  new ReadableStream({
    async pull(controller) {
      sent.bytes += 65_536;
      controller.enqueue(new Uint8Array(65_536).fill(32));
      await Bun.sleep(0);
    },
  });

describe("a program that is no Ollama", () => {
  const sent = { bytes: 0 };
  const cases: [string, (path: string) => Response][] = [
    ["a page", () => new Response("<html>hello</html>", { headers: { "content-type": "text/html" } })],
    ["other JSON", () => Response.json({ error: "Unexpected endpoint or method. (GET /api/version)" })],
    ["a way to somewhere else", () => new Response(null, { status: 302, headers: { location: "/elsewhere" } })],
    ["no such page", () => new Response("404", { status: 404 })],
    ["a wish for a key", () => new Response("no", { status: 401 })],
    ["trouble", () => new Response("no", { status: 503 })],
    ["more than anybody reads", () => new Response(endless(sent))],
    ["a version, and a page for a list", (path) => (path === "/api/version" ? version() : new Response("<html>"))],
    ["a version, and no list", (path) => (path === "/api/version" ? version() : Response.json({ models: "none" }))],
    ["a version, and a list that leads elsewhere", (path) => (path === "/api/version" ? version() : Response.redirect("http://192.0.2.1/"))],
    ["a version, and a list without an end", (path) => (path === "/api/version" ? version() : new Response(endless(sent)))],
  ];
  test.each(cases)("%s", async (_what, answer) => {
    sent.bytes = 0;
    const server = other(answer);
    const start = Date.now();
    expect(await see(server.url)).toEqual({ is: "other" });
    expect(Date.now() - start).toBeLessThan(2500);
    expect(server.paths.filter((path) => !["/api/version", "/api/tags", ...OTHER_LISTS].includes(path))).toEqual([]);
    expect(sent.bytes).toBeLessThan(20 * 1024 * 1024);
  });
});

test("a list of nobody's models is an empty one: that is how some versions say it", async () => {
  const server = other((path) => (path === "/api/version" ? version() : Response.json({ models: null })));
  expect(await see(server.url)).toEqual({ is: "ollama", models: [] });
});

describe("nobody is waited for", () => {
  test("one that takes no connection is off, and its place is asked again with the next look", async () => {
    const gone = ollama();
    gone.stop();
    expect(await see(gone.url)).toEqual({ is: "off" });
  });

  test("one that takes a connection and says nothing is silent after two seconds", async () => {
    const server = ollama();
    server.state.silent = ["/api/version"];
    const start = Date.now();
    expect(await see(server.url)).toEqual({ is: "silent" });
    const took = Date.now() - start;
    expect(took).toBeGreaterThan(1800);
    expect(took).toBeLessThan(4000);
  });

  test("one that says nothing just now is the other program that it was, for whoever looks, until an Ollama answers there", async () => {
    let answer: (path: string) => Response | Promise<Response> = () => new Response("no", { status: 404 });
    const server = other((path) => answer(path));
    const silent = () => new Promise<Response>(() => {});
    const quick = async (url: string) => await lookAtServer(url, { limitMs: 200 })(running);
    expect(await quick(server.url)).toEqual({ is: "other" });
    answer = silent;
    expect(await quick(`${server.url}v1`)).toEqual({ is: "other" });
    answer = (path) => (path === "/api/version" ? version() : Response.json({ models: [] }));
    expect(await quick(server.url)).toEqual({ is: "ollama", models: [] });
    answer = silent;
    expect(await quick(server.url)).toEqual({ is: "silent" });
    // A failure of a moment says nothing of what is there.
    const no = () => new Response("no", { status: 503 });
    for (const trouble of [no, (path: string) => (path === "/api/version" ? Response.json({ version: "0.11.4" }) : no())]) {
      answer = trouble;
      expect(await quick(server.url)).toEqual({ is: "other" });
      answer = silent;
      expect(await quick(server.url)).toEqual({ is: "silent" });
    }
  });

  test("one that was seen and is slow keeps what it had, and a new model that it does not show in time comes later", async () => {
    const server = ollama();
    const look = lookAtServer(server.url, { limitMs: 300 });
    const seen = await look(running);
    server.state.silent = ["/api/tags"];
    expect(await look(running)).toEqual(seen);
    server.state.silent = ["/api/version"];
    expect(await look(running)).toEqual({ is: "silent" });
    // Between the two it could have been another one.
    server.state.silent = ["/api/tags"];
    expect(await look(running)).toEqual({ is: "silent" });
    server.state.silent = ["/api/show"];
    server.state.models = { ...server.state.models, new: { context: 32_768 } };
    expect(await look(running)).toEqual({ is: "ollama", models: [{ name: "qwen3:8b", fits: "yes", context: 40_960, seesPictures: false }, { name: "new" }] });
    await look(running);
    expect(server.requests.filter(({ body }) => body.model === "new")).toHaveLength(1);
    server.state.silent = [];
    // The question that got no answer has five seconds, and only then there is another one.
    for (let tries = 0; tries < 30 && !JSON.stringify(await look(running)).includes('"name":"new","fits"'); tries += 1) {}
    expect(fits(await look(running))).toEqual({ "qwen3:8b": "yes", new: "yes" });
    expect(server.requests.filter(({ body }) => body.model === "new")).toHaveLength(2);
  });

  test("the questions about models go on when the look is over, and none is asked twice", async () => {
    const names = Array.from({ length: 9 }, (_, index) => `m:${index}`);
    let atOnce = 0;
    let most = 0;
    const server = other(async (path) => {
      if (path === "/api/version") return version();
      if (path === "/api/tags") return Response.json({ models: names.map((name) => ({ name, digest: "1" })) });
      atOnce += 1;
      most = Math.max(most, atOnce);
      await Bun.sleep(150);
      atOnce -= 1;
      return Response.json({ details: {}, capabilities: ["completion", "tools"] });
    });
    const look = lookAtServer(server.url, { limitMs: 100 });
    expect(await look(running)).toEqual({ is: "ollama", models: names.map((name) => ({ name })) });
    // Nobody looks meanwhile.
    for (let tries = 0; tries < 200 && (atOnce > 0 || server.paths.length < 11); tries += 1) {
      await Bun.sleep(50);
    }
    await Bun.sleep(50);
    expect(await look(running)).toEqual({ is: "ollama", models: names.map((name) => ({ name, fits: "yes", seesPictures: false })) });
    expect([server.paths.filter((path) => path === "/api/show").length, most]).toEqual([9, 4]);
  });

  test("whoever waits longer than a question may take hears of silence, and not of another program or a broken model", async () => {
    const [noVersion, noList, noShow] = [ollama(), ollama(), ollama()];
    noVersion.state.silent = ["/api/version"];
    noList.state.silent = ["/api/tags"];
    noShow.state.silent = ["/api/show"];
    const seen = await Promise.all([noVersion, noList, noShow].map(async ({ url }) => await lookAtServer(url, { limitMs: 8000 })(running)));
    expect(seen).toEqual([{ is: "silent" }, { is: "silent" }, { is: "ollama", models: [{ name: "qwen3:8b" }] }]);
  });

  test("a server that goes in the middle of an answer has no broken model", async () => {
    const server = ollama();
    server.state.show = () => {
      setTimeout(server.stop, 30);
      return new Response(new ReadableStream({ start: (out) => out.enqueue(new TextEncoder().encode('{"details":')) }));
    };
    expect(await see(server.url)).toEqual({ is: "ollama", models: [{ name: "qwen3:8b" }] });
  });

  test("the end of monadd ends a look, and the questions that went on after one", async () => {
    const server = ollama();
    server.state.silent = ["/api/show"];
    const stop = new AbortController();
    await lookAtServer(server.url, { limitMs: 50 })(stop.signal);
    const show = server.requests.at(-1);
    expect([show?.path, show?.aborted]).toEqual(["/api/show", false]);
    stop.abort();
    for (let tries = 0; !show?.aborted && tries < 200; tries += 1) {
      await Bun.sleep(5);
    }
    expect(show?.aborted).toBe(true);
    server.state.silent = ["/api/version"];
    const stopping = new AbortController();
    const looking = lookAtServer(server.url)(stopping.signal);
    const start = Date.now();
    setTimeout(() => stopping.abort(), 20);
    await looking;
    expect(Date.now() - start).toBeLessThan(1000);
  });
});

test("where a proxy would get the questions about this computer nothing is asked, and the reason names no phone's business", async () => {
  const server = ollama();
  const met: string[] = [];
  const proxy = other((path, { url }) => {
    met.push(url);
    return path === "/api/version" ? version() : Response.json({ models: [] });
  });
  const gone = ollama();
  gone.stop();
  // In a process of its own, since Bun reads the proxy once.
  const code = `
    import { lookAtServer } from ${JSON.stringify(import.meta.resolve("../../src/native/found.ts"))};
    for (const url of ${JSON.stringify([server.url, gone.url])}) {
      console.log(JSON.stringify(await lookAtServer(url)(new AbortController().signal)));
    }`;
  const { PATH, SystemRoot } = process.env;
  const run = async (more: Record<string, string>, script = code) => {
    const child = Bun.spawn([process.execPath, "-e", script], { env: { PATH, SystemRoot, HTTP_PROXY: proxy.url, ...more }, stdin: "ignore", stdout: "pipe" });
    return (await new Response(child.stdout).text()).trim().split("\n").map((line) => JSON.parse(line));
  };
  expect(await run({})).toEqual([{ is: "barred", why: expect.stringContaining("add 127.0.0.1 to NO_PROXY") }, { is: "off" }]);
  expect([server.requests.length, met]).toEqual([0, []]);
  expect(await run({ NO_PROXY: "127.0.0.1" })).toEqual([expect.objectContaining({ is: "ollama" }), { is: "off" }]);
  expect(met).toEqual([]);
  // One elsewhere can be there for the proxy alone.
  expect(await run({}, code.replace(server.url, "http://pc.invalid:11434/"))).toEqual([{ is: "ollama", models: [] }, { is: "off" }]);
  expect(met).toEqual(["http://pc.invalid:11434/api/version", "http://pc.invalid:11434/api/tags"]);
  // And when nothing comes, the proxy took the connection, and nobody knows whether the server would.
  const silent = other(() => new Promise(() => {}));
  expect(await run({ HTTP_PROXY: silent.url }, code.replace(server.url, "http://pc.invalid:11434/"))).toEqual([{ is: "off" }, { is: "off" }]);
});

test("two names of one model are one, as Ollama takes them", () => {
  for (const [one, two] of [["qwen3", "qwen3:latest"], ["Qwen3:8B", "qwen3:8b"], ["library/qwen3", "qwen3"], ["registry.ollama.ai/library/qwen3:8b", "qwen3:8b"], ["registry.ollama.ai/me/m", "me/m:latest"]] as const) {
    expect(wholeName(one)).toBe(wholeName(two));
  }
  for (const [one, two] of [["qwen3", "qwen3:8b"], ["me/qwen3", "qwen3"], ["hf.co/a/b", "a/b"]] as const) {
    expect(wholeName(one)).not.toBe(wholeName(two));
  }
});
