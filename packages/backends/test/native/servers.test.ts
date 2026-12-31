import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { lookAtServer, type ServerLook } from "../../src/native/found.ts";
import { wholeName } from "../../src/native/servers.ts";
import { type FakeGguf, startFakeLlama, startFakeLmStudio, startFakeVllm } from "../fixtures/fake-servers.ts";
import { forgetServers } from "../fixtures/forget-servers.ts";

/** LM Studio, llama.cpp and vLLM in a look for the list of models (decision record 0017, "Other model servers"). */

setDefaultTimeout(30_000);

const servers: { stop: () => unknown }[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.stop();
  }
  forgetServers();
});
function started<S extends { stop: () => unknown }>(server: S): S {
  servers.push(server);
  return server;
}
/** Any other program. */
function other(fetch: (path: string, request: Request) => Response | Promise<Response>) {
  const paths: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch: (request) => {
      const { pathname } = new URL(request.url);
      paths.push(`${request.method} ${pathname}`);
      return fetch(pathname, request);
    },
  });
  servers.push({ stop: () => server.stop(true) });
  return { url: `http://127.0.0.1:${server.port}/v1`, paths };
}
const running = new AbortController().signal;
const see = async (url: string, only?: "lm-studio" | "llama-cpp" | "vllm"): Promise<ServerLook> => await lookAtServer(url, { only })(running);
const KINDS = ["lm-studio", "llama-cpp", "vllm"] as const;

describe("LM Studio", () => {
  test("its models with what they can do: one that is loaded with that size, any other with the one that monad loads it with and the most that it could have", async () => {
    const { url, paths } = started(
      startFakeLmStudio({
        models: {
          "qwen3-0.6b": { max: 40_960, tools: true, vision: true },
          "unsloth/qwen3-0.6b@q4_k_m": { max: 4096, tools: true },
          "smollm2-135m-instruct": { max: 131_072, loaded: { "smollm2-135m-instruct": 8192, mine: 12_032 } },
          "text-embedding-nomic": { max: 2048, type: "embedding" },
        },
      }),
    );
    const models: ServerLook = {
      is: "lm-studio",
      models: [
        { name: "qwen3-0.6b", fits: "yes", context: 32_768, most: 40_960, seesPictures: true },
        { name: "unsloth/qwen3-0.6b@q4_k_m", fits: "yes", context: 4096, most: 4096, seesPictures: false },
        { name: "smollm2-135m-instruct", fits: "no-tools", context: 8192, seesPictures: false },
        { name: "text-embedding-nomic", fits: "no-chat" },
      ],
    };
    expect(await see(url, "lm-studio")).toEqual(models);
    expect(paths()).toEqual(["GET /lmstudio-greeting", "GET /api/v1/models"]);
    // Under a name of the owner's it is found out after an Ollama was asked for.
    expect(await see(url)).toEqual(models);
    expect(paths()[2]).toBe("GET /api/version");
    expect(paths().slice(3).sort()).toEqual(["GET /api/v1/models", "GET /lmstudio-greeting", "GET /props", "GET /v1/models"]);
    // And from then on it is asked for alone.
    expect(await see(url)).toEqual(models);
    expect(paths().slice(7)).toEqual(["GET /api/version", "GET /lmstudio-greeting", "GET /api/v1/models"]);
  });

  test("a model without a file on that computer can run anywhere, so it is left out", async () => {
    const { url } = started(startFakeLmStudio({ models: { one: { max: 9000, format: null }, two: { max: 9000, size: 0 }, three: { max: 9000, format: "mlx", tools: true } } }));
    expect(await see(url)).toEqual({ is: "lm-studio", models: [{ name: "one", fits: "elsewhere" }, { name: "two", fits: "elsewhere" }, { name: "three", fits: "yes", context: 9000, most: 9000, seesPictures: false }] });
  });

  test("one that gives no list is too old under any name, and one that wants a token is any server under a name of the owner's", async () => {
    const { url, state } = started(startFakeLmStudio());
    state.old = true;
    // It would leave a part of a chat out, and does not say how much fits.
    for (const only of ["lm-studio", undefined] as const) {
      expect(await see(url, only)).toEqual({ is: "old", kind: "lm-studio", version: "" });
    }
    state.old = false;
    state.locked = true;
    expect(await see(url, "lm-studio")).toEqual({ is: "locked", kind: "lm-studio" });
    expect(await see(url)).toEqual({ is: "other" });
  });
});

describe("llama.cpp", () => {
  test("the model that it was started with, by the name of its file, and never by its path", async () => {
    const path = (id: string, more: Partial<FakeGguf> = {}) => started(startFakeLlama({ models: { [id]: { size: 8192, tools: true, ...more } } }));
    const { url, paths } = path("/Users/somebody/models/Qwen3-0.6B-Q4_K_M.gguf", { vision: true });
    expect(await see(url, "llama-cpp")).toEqual({ is: "llama-cpp", models: [{ name: "Qwen3-0.6B-Q4_K_M.gguf", fits: "yes", context: 8192, seesPictures: true }] });
    expect(paths()).toEqual(["GET /props", "GET /v1/models"]);
    for (const [id, name] of [
      ["C:\\Users\\somebody\\models\\small.gguf", "small.gguf"],
      ["models/small.gguf", "small.gguf"],
      ["./small.gguf", "small.gguf"],
      ["unsloth/Qwen3-0.6B-GGUF:Q4_K_M", "unsloth/Qwen3-0.6B-GGUF:Q4_K_M"],
      ["mine", "mine"],
    ] as const) {
      expect(await see(path(id, { tools: false }).url)).toEqual({ is: "llama-cpp", models: [{ name, fits: "no-tools", context: 8192, seesPictures: false }] });
    }
    // Nothing of such a name is repeated.
    expect(await see(path("/Users/somebody/My Models (new)/a b.gguf").url)).toEqual({ is: "llama-cpp", models: [], odd: 1 });
  });

  test("one for a voice is no model for a chat, alone as with a router", async () => {
    const { url } = started(startFakeLlama({ models: { "voice.gguf": { size: 8192, out: ["audio"] } } }));
    expect(await see(url, "llama-cpp")).toEqual({ is: "llama-cpp", models: [{ name: "voice.gguf", fits: "no-chat" }] });
  });

  test("of its build only what a build looks like is repeated: anybody can write into that place", async () => {
    const { url, state } = started(startFakeLlama());
    state.caps = false;
    for (const [build, version] of [
      ["b6100-65c797c4", "b6100-65c797c4"],
      ["b6100", "b6100"],
      ["b6100-dirty /Users/somebody/llama.cpp", "b6100"],
      ["b6100\u001b[2J", ""],
      ["b1-unknown", "b1"],
      ["\u001b]0;me\u0007 http://192.0.2.7:8080", ""],
      ["my own", ""],
      ["", ""],
    ] as const) {
      state.build = build;
      expect(await see(url, "llama-cpp")).toEqual({ is: "old", kind: "llama-cpp", version });
      expect(await see(url)).toEqual(version.startsWith("b6100") ? { is: "old", kind: "llama-cpp", version } : { is: "other" });
    }
  });

  test("while it loads it is there without a model, and the next look knows more", async () => {
    const { url, state } = started(startFakeLlama());
    state.loading = true;
    const look = lookAtServer(url, { only: "llama-cpp" });
    expect(await look(running)).toEqual({ is: "llama-cpp", models: [], loading: true });
    expect(await see(url)).toEqual({ is: "llama-cpp", models: [], loading: true }); // Under a name of the owner's as well.
    state.loading = false;
    expect(await look(running)).toMatchObject({ is: "llama-cpp", models: [{ fits: "yes" }] });
  });

  test("as a router: what is loaded says what it can do, nothing is loaded for a list, and what was seen once is kept", async () => {
    const models: Record<string, FakeGguf> = {
      "Qwen3-0.6B-Q4_K_M": { size: 40_960, tools: true, status: "unloaded" },
      "SmolLM2-135M": { size: 8192, status: "loaded", vision: true },
      voice: { size: 8192, status: "unloaded", out: ["audio"] },
      half: { size: 8192, status: "incomplete" },
      coming: { size: 8192, status: "downloading" },
    };
    const { url, state, paths } = started(startFakeLlama({ router: true, models }));
    const look = lookAtServer(url, { only: "llama-cpp" });
    expect(await look(running)).toEqual({
      is: "llama-cpp", router: true,
      models: [{ name: "Qwen3-0.6B-Q4_K_M", fits: "yes", context: 40_960 }, { name: "SmolLM2-135M", fits: "no-tools", context: 8192, seesPictures: true }, { name: "voice", fits: "no-chat" }],
    });
    expect(paths()).toEqual(["GET /props", "GET /v1/models", "GET /props?model=SmolLM2-135M&autoload=false"]);
    (state.models["SmolLM2-135M"] as FakeGguf).status = "unloaded";
    expect(await look(running)).toMatchObject({ models: [{ fits: "yes" }, { name: "SmolLM2-135M", fits: "no-tools", context: 8192, seesPictures: true }, {}] });
  });

  test("one that cuts a chat, or does not say what it can do, is too old where it stands by itself; one with a key says so", async () => {
    const { url, state } = started(startFakeLlama());
    Object.assign(state, { caps: false, build: "b6100-65c797c4" });
    const old: ServerLook = { is: "old", kind: "llama-cpp", version: "b6100-65c797c4" };
    expect(await see(url, "llama-cpp")).toEqual(old);
    expect(await see(url)).toEqual(old); // It would cut a chat there too.
    for (const build of ["b6206-d2fcd91c", "b1-abcdef0"]) {
      state.build = build;
      expect(await see(url, "llama-cpp")).toEqual({ ...old, version: build });
      expect(await see(url)).toEqual({ is: "other" });
    }
    state.build = undefined; // One of 2024 says none, and cuts.
    expect([await see(url, "llama-cpp"), await see(url)]).toEqual(Array(2).fill({ ...old, version: "" }));
    state.key = "word";
    expect(await see(url, "llama-cpp")).toEqual({ is: "locked", kind: "llama-cpp" });
    expect(await see(url)).toEqual({ is: "other" });
  });
});

describe("vLLM", () => {
  test("its models with their size, and a folder by its name alone", async () => {
    const { url, paths } = started(startFakeVllm({ models: { "ibm-granite/granite-4.0-350m": 32_768, "/dl/granite/": 8192 } }));
    const models: ServerLook = { is: "vllm", models: [{ name: "ibm-granite/granite-4.0-350m", fits: "yes", context: 32_768 }, { name: "granite", fits: "yes", context: 8192 }] };
    expect(await see(url, "vllm")).toEqual(models);
    expect(paths()).toEqual(["GET /v1/models", "GET /version"]);
    expect(await see(url)).toEqual(models);
  });

  test("an adapter beside its model holds what that one holds", async () => {
    const models = { small: 4096, granite: 8192, "sql-lora": "granite", "/loras/lost": "gone" };
    const { url } = started(startFakeVllm({ models }));
    const held = [["small", 4096], ["granite", 8192], ["sql-lora", 8192], ["lost", 4096]].map(([name, context]) => ({ name, fits: "yes", context }));
    for (const only of ["vllm", undefined] as const) {
      expect(await see(url, only)).toEqual({ is: "vllm", models: held } as ServerLook);
    }
  });

  test("two that would have one name are one model and one that nobody can choose", async () => {
    const { url } = started(startFakeVllm({ models: { "/a/granite": 8192, "/b/granite": 4096 } }));
    expect(await see(url)).toEqual({ is: "vllm", models: [{ name: "granite", fits: "yes", context: 8192 }], odd: 1 });
  });
});

describe("a stranger on the port is no model server", () => {
  const page = "<!DOCTYPE html><html><title>My app</title></html>";
  const model = { id: "gpt", object: "model" };
  const strangers: [string, (path: string) => Response | Promise<Response>][] = [
    ["a page for whatever is asked", () => new Response(page, { headers: { "content-type": "text/html" } })],
    ["nothing at any address", () => new Response("Not Found", { status: 404 })],
    ["the same JSON for whatever is asked", () => Response.json({ ok: true, models: {}, data: [], version: "1.0.0" })],
    ["an error for whatever is asked", () => Response.json({ error: { message: "Loading model", code: 503 } }, { status: 503 })],
    ["another place for whatever is asked", () => Response.redirect("http://192.0.2.1/")],
    ["OpenAI's list with models of somebody", (path) => (path === "/v1/models" ? Response.json({ object: "list", data: [{ ...model, owned_by: "openai" }] }) : new Response("", { status: 404 }))],
    ["vLLM's list from a gateway before several", (path) => (path === "/v1/models" ? Response.json({ object: "list", data: [{ ...model, owned_by: "vllm", max_model_len: 8192 }, { ...model, owned_by: "openai" }] }) : Response.json({ version: "1.0.0" }))],
    ["the properties of a llama.cpp, and another list", (path) => (path === "/props" ? Response.json({ default_generation_settings: { n_ctx: 4096 }, chat_template: "x", total_slots: 1 }) : Response.json({ data: [{ ...model, owned_by: "koboldcpp" }] }))],
    // Each of these three is as the real one is, but for the one thing that says who it is.
    ["llama.cpp's own page before the list of another program", (path) => (path === "/props" ? Response.json({ build_info: "b13368-7b923e60a", default_generation_settings: { n_ctx: 4096 }, chat_template_caps: { supports_tools: true } }) : Response.json({ data: [{ ...model, owned_by: "koboldcpp" }] }))],
    ["vLLM's list and version from a program of the same kind", (path) => Response.json(path === "/v1/models" ? { object: "list", data: [{ ...model, owned_by: "sglang", max_model_len: 8192 }] } : { version: "0.35.0" })],
    ["vLLM's list without a size", (path) => Response.json(path === "/v1/models" ? { object: "list", data: [{ ...model, owned_by: "vllm", max_model_len: null, parent: "x" }] } : { version: "0.35.0" })],
    ["llama.cpp's words while it loads, without its name", () => Response.json({ error: { message: "Loading model", type: "unavailable_error", code: 503 } }, { status: 503 })],
    ["LM Studio's greeting that means something else", (path) => (path === "/lmstudio-greeting" ? Response.json({ lmstudio: "maybe" }) : Response.json({ models: [{ key: "x", type: "llm" }] }))],
    ["a list without an end", () => new Response(new ReadableStream({ async pull(out) { out.enqueue(new Uint8Array(65_536).fill(32)); await Bun.sleep(0); } }))],
  ];
  test.each(strangers)("%s", async (_what, answer) => {
    const server = other((path) => answer(path));
    for (const kind of KINDS) {
      expect(await see(server.url, kind)).toEqual({ is: "other" });
    }
    // Asked for lists alone: no key, no chat and no word of one goes there.
    expect(server.paths.every((path) => path.startsWith("GET "))).toBe(true);
    expect(server.paths.length).toBeLessThanOrEqual(6);
    expect(await see(server.url)).toEqual({ is: "other" });
  });

  test("one that says nothing keeps nobody longer than any other look, and gets one question", async () => {
    const server = other(() => new Promise<Response>(() => {}));
    for (const kind of KINDS) {
      const start = performance.now();
      expect(await lookAtServer(server.url, { only: kind, limitMs: 300 })(running)).toEqual({ is: "silent" });
      expect(performance.now() - start).toBeLessThan(1500);
    }
    expect(server.paths).toHaveLength(3);
  });

  test("one that closes the connection, as a server for https alone does, is another program, and one that nobody has is off", async () => {
    let taken = 0;
    const open = () => {
      taken += 1;
    };
    const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open, data: (socket) => void socket.end() } });
    const url = `http://127.0.0.1:${server.port}/v1`;
    for (const kind of KINDS) {
      expect(await see(url, kind)).toEqual({ is: "other" });
    }
    expect(taken).toBeGreaterThan(0);
    // One that ends right after it took a connection is nobody, and no other program for a minute.
    const refused = Object.assign(async () => Promise.reject(Object.assign(new Error("no"), { code: "ConnectionRefused" })), { preconnect: () => {} });
    expect(await lookAtServer(url, { only: "vllm", fetch: refused })(running)).toEqual({ is: "off" });
    server.stop(true);
    expect(await see(url, "vllm")).toEqual({ is: "off" });
  });

  test("one of these on the port of another is a stranger there", async () => {
    const urls = [startFakeLmStudio(), startFakeLlama(), startFakeVllm()].map((server) => started(server).url);
    for (const [at, url] of urls.entries()) {
      const seen = await Promise.all(KINDS.map((kind) => see(url, kind)));
      expect(seen.map(({ is }) => is)).toEqual(KINDS.map((kind, index) => (index === at ? kind : "other")));
    }
  });
});

test("nobody there is off, and a slow one that was known keeps what it had", async () => {
  const gone = started(startFakeLlama());
  gone.stop();
  expect(await see(gone.url, "llama-cpp")).toEqual({ is: "off" });
  for (const start of [startFakeLmStudio, startFakeLlama, startFakeVllm]) {
    const server = started(start());
    const look = lookAtServer(server.url, { limitMs: 500 });
    const first = await look(running);
    expect(first).toMatchObject({ models: [{ fits: "yes" }] });
    server.silent.push("/api/v1/models", "/v1/models", "/props");
    expect(await look(running)).toEqual(first);
    // Once. Who says nothing for longer may be another program by now.
    expect(await look(running)).toEqual({ is: "silent" });
    server.silent.splice(0);
    expect(await look(running)).toEqual(first);
    server.silent.push("/api/version");
    expect(await look(running)).toEqual(first);
    expect(await look(running)).toEqual({ is: "silent" });
  }
});

test("one that takes its time for each answer is recognised under a name of the owner's in one look", async () => {
  await Promise.all(
    [startFakeLmStudio, startFakeLlama, startFakeVllm].map(async (start) => {
      const { url } = started(start());
      const slow = other(async (path) => {
        await Bun.sleep(450);
        return await fetch(new URL(path, url));
      });
      expect(await see(slow.url)).toMatchObject({ models: [{ fits: "yes" }] });
    }),
  );
});

test("one that needs longer than a look has all that it said in the next look", async () => {
  await Promise.all(
    [startFakeLmStudio, startFakeLlama, startFakeVllm].map(async (start) => {
      const server = started(start());
      const slow = other(async (path) => {
        await Bun.sleep(200);
        return await fetch(new URL(path, server.url));
      });
      const look = lookAtServer(slow.url, { limitMs: 500 });
      expect(await look(running)).toEqual({ is: "other" });
      await Bun.sleep(300);
      expect(await look(running)).toMatchObject({ models: [{ fits: "yes" }] });
      await Bun.sleep(300);
      expect(await look(running)).toMatchObject({ models: [{ fits: "yes" }] });
      // What it said last counts for one more look, and no longer.
      await Bun.sleep(500);
      server.silent.push("/lmstudio-greeting", "/props", "/v1/models");
      const seen: ServerLook[] = [];
      for (let at = 0; at < 3; at += 1) {
        seen.push(await look(running));
      }
      expect([seen[0], ...seen.slice(1)]).toEqual([expect.objectContaining({ models: expect.anything() }), { is: "silent" }, { is: "silent" }]);
    }),
  );
});

test("a file and its path are one model to monad", () => {
  expect(wholeName("/Users/somebody/models/Small.gguf")).toBe(wholeName("small.gguf"));
  expect(wholeName("C:\\models\\small.gguf")).toBe(wholeName("small.gguf"));
  expect(wholeName("me/small.gguf")).not.toBe(wholeName("other/small"));
});
