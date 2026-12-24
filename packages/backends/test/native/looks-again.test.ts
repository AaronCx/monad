import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { startFakeOllama } from "../fixtures/fake-ollama.ts";
import type { FakeGguf, FakeLmModel } from "../fixtures/fake-servers.ts";
import { cleanUpServers, FILE, failed, LLAMA, LM, llama, lmStudio, on, readme, RESULT, said, started, until, VLLM, vllm } from "./model-servers.ts";
import { errors } from "./scripted.ts";

/**
 * Who answers is asked right before every request that has the chat in it (decision record 0017, "Other model servers"): before
 * each step of a turn, and before each request that the SDK sends once more. A turn can take an hour, and then another program can
 * have the port.
 */

setDefaultTimeout(60_000);
afterEach(cleanUpServers);

const CHAT = /\/chat(?:\/completions)?$/;
interface Met {
  method: string;
  path: string;
  body: string;
}

/**
 * What monad talks to: the server at `url`, until another program takes its place. `after` says when: as the first answer to a chat is
 * complete, or in place of it, with a failure that the SDK tries again after.
 */
function placeOf(url: string, after: "an answer" | "a failure" | "never", other: (met: Met) => Response = () => new Response("<html>")) {
  const stranger: Met[] = [];
  const paths: string[] = [];
  const state = { isTaken: false, silent: 0 };
  const server = started(
    Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      async fetch(request) {
        const { pathname, search } = new URL(request.url);
        const [body, { method }] = [await request.text(), request];
        paths.push(`${method} ${pathname}`);
        if (state.isTaken) {
          const met = { method, path: pathname, body };
          stranger.push(met);
          return other(met);
        }
        if (state.silent > 0) {
          state.silent -= 1;
          return await new Promise<Response>(() => {});
        }
        const isChat = CHAT.test(pathname) && body.includes('"stream":true');
        if (isChat && after === "a failure") {
          state.isTaken = true;
          return new Response("the model server ends", { status: 503 });
        }
        const answer = await fetch(new URL(pathname + search, url), { method, ...(body === "" ? {} : { body }), headers: { "content-type": "application/json" } });
        const { status, headers } = answer;
        const text = await answer.text();
        state.isTaken = isChat && after === "an answer";
        return new Response(text, { status, headers });
      },
    }),
  );
  return { port: String(server.port), url: `http://127.0.0.1:${server.port}/v1`, stranger, paths, state };
}

const servers = () =>
  [
    [LM, "lm-studio", "LM Studio", lmStudio().url],
    [LLAMA, "llama-cpp", "llama.cpp", llama().url],
    [VLLM, "vllm", "vLLM", vllm().url],
    ["native:ollama/qwen3:8b", "ollama", "Ollama", started(startFakeOllama()).url],
  ] as const;

/** A session on it, under the name that monad has for it and under one of the owner's. */
const both = async (backend: string, name: "lm-studio" | "llama-cpp" | "vllm" | "ollama", place: () => ReturnType<typeof placeOf>) =>
  await Promise.all(
    [name, "pc"].map(async (provider) => {
      const at = place();
      const own = { config: { providers: { pc: { baseURL: at.url } } } };
      const run = await (provider === "pc" ? on(backend.replace(name, "pc"), {}, own) : on(backend, { [name]: at.port }));
      readme(run);
      return { provider, at, run };
    }),
  );

describe("another program that takes the place of the model server gets nothing of the chat", () => {
  test.each(["an answer", "a failure"] as const)("behind %s", async (after) => {
    await Promise.all(
      servers().map(async ([backend, name, what, url]) => {
        for (const { provider, at, run } of await both(backend, name, () => placeOf(url, after))) {
          expect(await failed(run.prompt("read it, a secret"))).toBe(
            `${provider} does not answer like ${what} does. Another program may be in its place. Check it on the computer that it runs on, or choose another model.`,
          );
          // It was asked who it is, and heard no word of the chat.
          expect(at.stranger.length).toBeGreaterThan(0);
          expect(at.stranger.filter(({ method, body }) => method !== "GET" || body !== "")).toEqual([]);
        }
      }),
    );
  });

  test("and so does another kind of model server, for which this chat was not made", async () => {
    const next = llama();
    const at = placeOf(lmStudio().url, "an answer", ({ path }) => (path === "/props" || path === "/v1/models" ? new Response(null, { status: 307, headers: { location: next.url } }) : new Response("no", { status: 404 })));
    const run = await on(LM.replace("lm-studio", "pc"), {}, { config: { providers: { pc: { baseURL: at.url } } } });
    readme(run);
    expect(await failed(run.prompt("read it"))).toStartWith("pc does not answer like LM Studio does.");
    expect(at.stranger.map(({ path }) => path)).toEqual(["/lmstudio-greeting"]);
  });
});

test("a message that got no answer goes where providers.json leads by then, also when another program is in the first place", async () => {
  const [first, right] = [llama(), llama()];
  const config = (baseURL: string) => ({ providers: { pc: { baseURL } } });
  const at = placeOf(first.url, "a failure", () => {
    writeFileSync(join(run.home, "providers.json"), JSON.stringify(config(right.url)), { mode: 0o600 });
    return new Response("<html>");
  });
  const run = await on(LLAMA.replace("llama-cpp", "pc"), {}, { config: config(at.url) });
  expect(await run.prompt("hello")).toMatchObject({ stopReason: "end_turn" });
  expect([said(run), errors(run.log()), first.chats().length, right.chats().length]).toEqual(["echo: hello", [], 0, 1]);
});

test("another model that the same server has since the last step gets none of it either", async () => {
  const one = llama();
  const at = placeOf(one.url, "never");
  const { requests } = one;
  const push = requests.push.bind(requests);
  requests.push = (...asked) => {
    if (asked[0]?.path === "/v1/chat/completions") {
      setTimeout(() => {
        const [model] = Object.values(one.state.models) as [FakeGguf];
        one.state.models = { "/Users/somebody/models/other.gguf": model };
      });
    }
    return push(...asked);
  };
  const run = await on(LLAMA, { "llama-cpp": at.port });
  readme(run);
  expect(await failed(run.prompt("read it"))).toBe("llama-cpp runs another model now. Choose that one, or start it with this one again.");
  expect(one.chats()).toHaveLength(1);
  // Where the file names the model, a llama.cpp may call it otherwise, but not in the middle of a turn.
  one.state.models = { [FILE]: { size: 8192, tools: true } };
  const config = { providers: { pc: { baseURL: at.url } }, models: { "pc/mine": {} } };
  const named = await on("native:pc/mine", {}, { config });
  readme(named);
  expect(await failed(named.prompt("read it"))).toBe("pc has another model now than when this answer began. Send your message again, or choose another model.");
  expect(one.chats()).toHaveLength(2);
  expect(await named.prompt("hello")).toMatchObject({ stopReason: "end_turn" });
});

test("one that was started again without tools gets no call of them in the middle of a turn", async () => {
  const one = llama();
  const at = placeOf(one.url, "never");
  const { requests } = one;
  const push = requests.push.bind(requests);
  requests.push = (...asked) => {
    if (asked[0]?.path === "/v1/chat/completions") {
      setTimeout(() => {
        (one.state.models[FILE] as FakeGguf).tools = false;
      });
    }
    return push(...asked);
  };
  const run = await on(LLAMA, { "llama-cpp": at.port });
  readme(run);
  expect(await failed(run.prompt("read it"))).toBe("llama-cpp has another model now than when this answer began. Send your message again, or choose another model.");
  expect(one.chats()).toHaveLength(1);
  // The next message begins with what it can do now.
  await run.prompt("hello");
  expect(one.chats().at(-1)?.body.tools).toBeUndefined();
});

test("a server that is silent for a moment in the middle of a turn is asked again, and the turn goes on", async () => {
  const at = placeOf(llama().url, "never");
  const run = await on(LLAMA, { "llama-cpp": at.port });
  readme(run);
  const turn = run.prompt("read it");
  while (!at.paths.includes("POST /v1/chat/completions")) await Bun.sleep(1);
  at.state.silent = 1;
  expect(await turn).toMatchObject({ stopReason: "end_turn" });
  expect([said(run), errors(run.log()), at.state.silent]).toEqual([RESULT, [], 0]);
});

test("one that was started again between two steps goes on, and LM Studio loads the model with the same room as before", async () => {
  const lm = lmStudio();
  const { requests } = lm;
  const push = requests.push.bind(requests);
  requests.push = (...asked) => {
    if (asked[0]?.path === "/v1/chat/completions") {
      setTimeout(() => lm.take());
    }
    return push(...asked);
  };
  const run = await on(LM, { "lm-studio": lm.port });
  readme(run);
  expect(await run.prompt("read it")).toMatchObject({ stopReason: "end_turn" });
  expect(lm.chats()).toHaveLength(2);
  expect(requests.filter(({ path }) => path === "/api/v1/chat").map(({ body }) => body.context_length)).toEqual([32_768, 32_768]);
});

describe("the address of one that is recognised", () => {
  test("can be written with or without its /v1", async () => {
    for (const [model, server] of [["qwen3-0.6b", lmStudio()], ["Qwen3-0.6B-Q4_K_M.gguf", llama()], ["granite-4.0-350m", vllm({ models: { "/models/granite-4.0-350m": 8192 } })]] as const) {
      for (const end of ["", "/", "/v1", "/v1/"]) {
        const run = await on(`native:pc/${model}`, {}, { config: { providers: { pc: { baseURL: `http://127.0.0.1:${server.port}${end}` } } } });
        readme(run);
        expect(await run.prompt("read it")).toMatchObject({ stopReason: "end_turn" });
        expect(said(run)).toBe(RESULT);
      }
      expect(server.chats()).toHaveLength(8);
    }
  });
});

describe("a server of the owner's behind a key", () => {
  const KEY = "sk-0123456789abcdef";
  const keyed = (backend: string, baseURL: string, model: object = {}) =>
    on(backend, {}, { config: { providers: { pc: { baseURL, apiKey: KEY } }, models: { [backend.replace("native:", "")]: model } } });

  test("is looked at with its key, and all that holds for one without a key holds there", async () => {
    const lm = lmStudio({ "qwen3-0.6b": { max: 4096, tools: true }, small: { max: 8192 } });
    lm.state.key = KEY;
    const one = llama({ [FILE]: { size: 4096, tools: true } });
    one.state.key = KEY;
    const v = vllm({ models: { granite: 4096 }, key: KEY });
    for (const [model, server, id] of [["qwen3-0.6b", lm, "qwen3-0.6b"], ["Qwen3-0.6B-Q4_K_M.gguf", one, FILE], ["granite", v, "granite"]] as const) {
      const run = await keyed(`native:pc/${model}`, server.url);
      readme(run);
      await run.prompt("read it");
      expect(said(run)).toBe(RESULT);
      expect(server.chats()[0]?.body).toMatchObject({ model: id, max_tokens: 1024 });
      expect(server.requests.every(({ authorization }) => authorization === `Bearer ${KEY}`)).toBe(true);
    }
    expect(one.chats()[0]?.body).toMatchObject({ n_keep: -1 });
    const talk = await keyed("native:pc/small", lm.url);
    await talk.prompt("hello");
    expect(lm.chats().at(-1)?.body.tools).toBeUndefined();
    const before = lm.chats().length;
    const fix = await on("native:pc/small", {}, { mode: "fix", config: { providers: { pc: { baseURL: lm.url, apiKey: KEY } } } });
    expect(await failed(fix.prompt("hello"))).toStartWith("pc has this model only to talk with");
    expect(lm.chats()).toHaveLength(before);
    Object.assign(one.state, { caps: false, build: "b6100-65c797c4" });
    const old = await keyed("native:pc/any", one.url);
    expect(await failed(old.prompt("hello"))).toStartWith("pc is too old for monad: it is b6100-65c797c4.");
    expect(one.chats()).toHaveLength(2);
  });

  test("an Ollama too, under its own name and any other", async () => {
    const server = started(startFakeOllama({ key: KEY }));
    for (const provider of ["ollama", "pc"]) {
      const config = { providers: { [provider]: { baseURL: server.url, apiKey: KEY } }, models: { [`${provider}/qwen3:8b`]: {} } };
      const run = await on(`native:${provider}/qwen3:8b`, {}, { config });
      server.state.version = "0.21.2";
      await run.prompt("hello");
      expect(server.chats().at(-1)?.body).toMatchObject({ truncate: false, options: { num_ctx: 32_768 } });
      server.state.version = "0.11.4";
      expect(await failed(run.prompt("again"))).toStartWith(`${provider} is too old for monad`);
    }
    expect(server.chats()).toHaveLength(2);
  });

  test("a gateway that answers nothing but chats gets them as before, and is asked only once what it is, unless it says that it cannot say it now", async () => {
    const chunk = { id: "1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { content: "plain" }, finish_reason: "stop" }] };
    for (const [status, version] of [[401], [403], [404], [500], [429], [502], [502, "0.21.2"]] as const) {
      const paths: string[] = [];
      const gateway = started(
        Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          fetch(request) {
            const { pathname } = new URL(request.url);
            paths.push(pathname);
            if (pathname === "/api/version" && version) {
              return Response.json({ version }); // And then it cannot say more.
            }
            return pathname === "/v1/chat/completions" ? new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } }) : new Response("no", { status });
          },
        }),
      );
      const run = await keyed("native:pc/m", `http://127.0.0.1:${gateway.port}/v1`);
      await run.prompt("hello");
      const asked = paths.length;
      await run.prompt("again");
      expect([said(run), errors(run.log())]).toEqual(["plainplain", []]);
      expect(paths.at(-1)).toBe("/v1/chat/completions");
      // These two are about the moment. At the next turn a server that would cut a chat can be there.
      expect(paths.slice(asked).length > 1).toBe(status === 429 || status === 502);
    }
  });

  test("a key that was put right, and a gateway that is well again, count at the next turn", async () => {
    const KEY_OF = (apiKey: string, baseURL: string) => JSON.stringify({ providers: { pc: { baseURL, apiKey } } });
    const lm = lmStudio({ "qwen3-0.6b": { max: 4096, tools: true } });
    const ollama = started(startFakeOllama({ key: KEY }));
    lm.state.key = KEY;
    for (const [server, model] of [[lm, "qwen3-0.6b"], [ollama, "qwen3:8b"]] as const) {
      const run = await keyed(`native:pc/${model}`, server.url);
      writeFileSync(join(run.home, "providers.json"), KEY_OF("sk-fedcba9876543210", server.url), { mode: 0o600 });
      expect(await failed(run.prompt("hello"))).toContain("key");
      writeFileSync(join(run.home, "providers.json"), KEY_OF(KEY, server.url), { mode: 0o600 });
      await run.prompt("hello");
      expect(server.chats().at(-1)?.body).toMatchObject(server === lm ? { max_tokens: 1024 } : { truncate: false });
    }
  });

  /** A gateway before a server, which answers by itself what `says` has an answer to. */
  function gateway(url: string, says: (path: string) => Response | Promise<Response> | undefined) {
    const paths: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      async fetch(request) {
        const { pathname, search } = new URL(request.url);
        paths.push(pathname);
        const body = await request.text();
        const { method, headers } = request;
        return (await says(pathname)) ?? (await fetch(new URL(pathname + search, url), { method, headers, ...(body === "" ? {} : { body }) }));
      },
    });
    started(server);
    return { url: `http://127.0.0.1:${server.port}`, paths };
  }
  const isChat = (path: string) => path.endsWith("/chat/completions");
  /** What the longest answer is where the loop knows that the model holds 4,096. */
  const KNOWS = 1024;
  const LOCKED = "does not accept the API key for what it says of its models, or wants one and has none. Check it on the computer that monad runs on.";
  const longest = (server: { chats: () => { body: { max_tokens?: number } }[] }) => server.chats().map(({ body }) => body.max_tokens);

  test("a gateway whose server is off is none: it is asked again as soon as a chat was not answered there", async () => {
    const page = () => new Response("<html>Welcome</html>", { headers: { "content-type": "text/html" } });
    const says = [502, 404, 403, 500].map((status) => () => new Response("no", { status }));
    for (const off of [...says, page]) {
      const lm = lmStudio({ "qwen3-0.6b": { max: 4096, tools: true } });
      let isUp = false;
      const { url } = gateway(lm.url, () => (isUp ? undefined : off()));
      const run = await keyed("native:pc/qwen3-0.6b", `${url}/v1`);
      await failed(run.prompt("hello"));
      isUp = true;
      await run.prompt("hello");
      expect(longest(lm)).toEqual([KNOWS]);
    }
  });

  test("and one that worked is asked again after a chat that failed", async () => {
    const lm = lmStudio({ "qwen3-0.6b": { max: 4096, tools: true } });
    let now: "alone" | "broken" | "whole" = "alone";
    const { url, paths } = gateway(lm.url, (path) => (now === "whole" || (now === "alone" && isChat(path)) ? undefined : new Response("no", { status: isChat(path) ? 400 : 404 })));
    const run = await keyed("native:pc/qwen3-0.6b", `${url}/v1`);
    await run.prompt("hello");
    const asked = paths.length;
    await run.prompt("hello");
    expect(paths.slice(asked)).toEqual(["/v1/chat/completions"]);
    now = "broken";
    await failed(run.prompt("hello"));
    now = "whole";
    await run.prompt("hello");
    expect(longest(lm).at(-1)).toBe(KNOWS);
  });

  test("a server that comes back in the middle of a turn gets the chat only with the next message, which knows it", async () => {
    const lm = lmStudio({ "qwen3-0.6b": { max: 4096, tools: true } });
    let isUp = false;
    const { url } = gateway(lm.url, (path) => {
      const was = isUp;
      isUp ||= isChat(path);
      return was ? undefined : new Response("bad gateway", { status: 502 });
    });
    const run = await keyed("native:pc/qwen3-0.6b", `${url}/v1`);
    expect(await failed(run.prompt("hello"))).toBe("pc answers again only now. Send your message again.");
    expect(lm.chats()).toEqual([]);
    await run.prompt("hello");
    expect(longest(lm)).toEqual([KNOWS]);
  });

  test("one that monad does not know, and that is slow once after a failure, still gets the chat in that turn", async () => {
    const lm = lmStudio();
    let chats = 0;
    let isSlow = false;
    const { url, paths } = gateway(lm.url, (path) => {
      if (isChat(path)) {
        chats += 1;
        isSlow = chats === 1;
        return isSlow ? new Response("no", { status: 503 }) : undefined;
      }
      if (isSlow && path === "/lmstudio-greeting") {
        isSlow = false;
        return new Promise<Response>(() => {});
      }
      return new Response("no", { status: 404 });
    });
    const run = await on("native:pc/qwen3-0.6b", {}, { config: { providers: { pc: { baseURL: `${url}/v1` } }, models: { "pc/qwen3-0.6b": {} } } });
    await run.prompt("hello");
    expect([said(run), paths.filter(isChat).length]).toEqual(["echo: hello", 2]);
  });

  test("what one key may see says nothing of what another one may", async () => {
    const lm = lmStudio({ "qwen3-0.6b": { max: 4096, tools: true } });
    const LITTLE = "sk-fedcba9876543210";
    let key = "";
    const two = started(
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        idleTimeout: 0,
        async fetch(request) {
          const { pathname } = new URL(request.url);
          key = request.headers.get("authorization") ?? "";
          const body = await request.text();
          return key.endsWith(LITTLE) && !isChat(pathname) ? new Response("no", { status: 403 }) : await fetch(new URL(pathname, lm.url), { method: request.method, ...(body === "" ? {} : { body }) });
        },
      }),
    );
    const baseURL = `http://127.0.0.1:${two.port}/v1`;
    const config = { providers: { pc: { baseURL, apiKey: KEY }, little: { baseURL, apiKey: LITTLE } }, models: { "pc/qwen3-0.6b": {}, "little/qwen3-0.6b": {} } };
    const [full, little] = [await on("native:pc/qwen3-0.6b", {}, { config }), await on("native:little/qwen3-0.6b", {}, { config })];
    for (const run of [full, little, full]) {
      await run.prompt("hello");
    }
    expect(longest(lm).map((size) => size === KNOWS)).toEqual([true, false, true]);
  });

  test("an answer that ends late says nothing of who is there by then", async () => {
    const chunk = { id: "1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { content: "late" }, finish_reason: "stop" }] };
    for (const isGood of [true, false]) {
      const server = started(startFakeOllama());
      let now: "alone" | "whole" | "sick" = "alone";
      const { promise, resolve } = Promise.withResolvers<void>();
      const answer = () =>
        isGood ? new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } }) : new Response("no", { status: 400 });
      const { url, paths } = gateway(server.url, (path) => {
        if (now === "alone") {
          return isChat(path) ? promise.then(answer) : new Response("no", { status: 404 });
        }
        return now === "sick" && !isChat(path) ? new Response("no", { status: 502 }) : undefined;
      });
      const [early, later] = [await keyed("native:pc/qwen3:8b", `${url}/v1`), await keyed("native:pc/qwen3:8b", `${url}/v1`)];
      const first = failed(early.prompt("hello"));
      await until(() => paths.some(isChat));
      now = "whole";
      await later.prompt("hello");
      resolve();
      expect((await first) === undefined).toBe(isGood);
      if (isGood) {
        await later.prompt("hello");
      }
      now = "sick";
      expect(await failed(later.prompt("hello"))).toStartWith("pc takes the connection but does not answer.");
      expect(server.chats().map(({ body }) => body.truncate)).toEqual(isGood ? [false, false] : [false]);
    }
  });

  test("a gateway in the place of a server that monad knew is one from its first answer on", async () => {
    const lm = lmStudio();
    let isServer = true;
    const { url, paths } = gateway(lm.url, (path) => (isServer || isChat(path) ? undefined : new Response("no", { status: 404 })));
    const run = await keyed("native:pc/qwen3-0.6b", `${url}/v1`);
    await run.prompt("hello");
    isServer = false;
    await run.prompt("hello");
    const asked = paths.length;
    await run.prompt("hello");
    expect(paths.slice(asked)).toEqual(["/v1/chat/completions"]);
  });

  test("an LM Studio that says who it is and not what it holds gets no chat, because it would cut it", async () => {
    const lm = lmStudio();
    for (const apiKey of [KEY, undefined]) {
      const { url } = gateway(lm.url, (path) => (path.startsWith("/api/") ? new Response("no", { status: 403 }) : undefined));
      const run = await on("native:pc/qwen3-0.6b", {}, { config: { providers: { pc: { baseURL: `${url}/v1`, ...(apiKey && { apiKey }) } }, models: { "pc/qwen3-0.6b": {} } } });
      expect(await failed(run.prompt("hello"))).toBe(`pc ${LOCKED}`);
    }
    expect(lm.chats()).toEqual([]);
  });

  test("one that monad knew gets no chat while the gateway before it cannot say that it is there", async () => {
    const lm = lmStudio({ "qwen3-0.6b": { max: 4096, tools: true } });
    const ollama = started(startFakeOllama());
    for (const [server, model] of [[lm, "qwen3-0.6b"], [ollama, "qwen3:8b"]] as const) {
      for (const status of [502, 429]) {
        let isWell = true;
        const { url } = gateway(server.url, (path) => (isWell || isChat(path) ? undefined : new Response("no", { status })));
        const run = await keyed(`native:pc/${model}`, `${url}/v1`);
        await run.prompt("hello");
        const before = server.requests.length;
        isWell = false;
        expect(await failed(run.prompt("hello"))).toStartWith("pc takes the connection but does not answer.");
        expect(server.requests).toHaveLength(before);
        isWell = true;
        await run.prompt("hello");
        expect(server.requests.length).toBeGreaterThan(before);
      }
    }
  });

  test("silence at the first question alone makes neither a gateway of one nor a stranger of one that was known", async () => {
    for (const isKnown of [true, false]) {
      const lm = lmStudio({ "qwen3-0.6b": { max: 4096, tools: true } });
      let now: "well" | "broken" | "quiet" = isKnown ? "well" : "broken";
      const { url } = gateway(lm.url, (path) => {
        const isQuiet = now === "quiet" && path === "/api/version";
        return isQuiet ? new Promise<Response>(() => {}) : now === "broken" ? new Response("no", { status: 502 }) : undefined;
      });
      const run = await keyed("native:pc/qwen3-0.6b", `${url}/v1`);
      const turn = async (next: typeof now) => {
        now = next;
        return await failed(run.prompt("hello"));
      };
      if (isKnown) {
        expect(await turn("well")).toBeUndefined();
      }
      expect(await turn("broken")).toBeString();
      expect(await turn("quiet")).toEqual(isKnown ? expect.stringContaining("takes the connection but does not answer") : undefined);
      expect(await turn("well")).toBeUndefined();
      expect(longest(lm).map((size) => size === KNOWS)).toEqual(isKnown ? [true, true] : [false, true]);
    }
  });

  test("an answer that breaks off is none, so one that was known gets no chat until it says again who it is", async () => {
    for (const page of ["/api/version", "/api/show"]) {
      const server = started(startFakeOllama());
      let breaks = false;
      // Bun's own server ends a body that fails as if it were whole.
      const between = createServer(async (request, response) => {
        const body = await new Response(request as unknown as ReadableStream).text();
        if (breaks && request.url === page) {
          breaks = false;
          response.writeHead(200, { "content-length": 500 });
          response.write('{"ver');
          setTimeout(() => request.socket.destroy(), 50); // At once, even the headers would not arrive.
          return;
        }
        const known = ["/", "/api/version", "/api/show", "/api/ps", "/api/chat"].find((each) => each === request.url);
        const answer = known ? await fetch(new URL(known, server.url), { method: request.method, ...(body && { body }) }) : new Response("no", { status: 404 });
        response.writeHead(answer.status, { "content-type": answer.headers.get("content-type") ?? "" });
        response.end(await answer.text());
      });
      await new Promise<void>((resolve) => between.listen(0, "127.0.0.1", resolve));
      started({ stop: () => between.close() });
      const run = await keyed("native:pc/qwen3:8b", `http://127.0.0.1:${(between.address() as AddressInfo).port}/v1`);
      await run.prompt("hello");
      breaks = true;
      expect(await failed(run.prompt("hello"))).toStartWith("pc takes the connection but does not answer.");
      expect(breaks).toBe(false);
      await run.prompt("hello");
      expect(server.chats().map(({ body }) => body.truncate)).toEqual([false, false]);
    }
  });

  test("an Ollama that says who it is and not who runs the model gets no chat", async () => {
    const server = started(startFakeOllama());
    const UNSAID = "does not say who runs this model, so it gets no chat. Try again later, or choose another model.";
    for (const [status, says] of [
      [401, LOCKED],
      [403, LOCKED],
      [500, UNSAID],
    ] as const) {
      const { url } = gateway(server.url, (path) => (path === "/api/show" ? new Response("no", { status }) : undefined));
      const run = await keyed("native:pc/qwen3:8b", `${url}/v1`);
      expect(await failed(run.prompt("hello"))).toBe(`pc ${says}`);
    }
    expect(server.chats()).toEqual([]);
  });

  test("a page that a gateway does not pass on, or that says nothing, is not an Ollama that lacks the model", async () => {
    const server = started(startFakeOllama({ models: { "qwen3:8b": { context: 40_960, remote: "https://ollama.com:443" } } }));
    const chats: string[] = [];
    for (const [show, says] of [
      [() => new Response("404 page not found", { status: 404 }), "pc does not say who runs this model, so it gets no chat. Try again later, or choose another model."],
      [() => Response.json({ error: "not found" }, { status: 404 }), "pc does not say who runs this model, so it gets no chat. Try again later, or choose another model."],
      [() => new Promise<Response>(() => {}), "pc takes the connection but does not answer. It may be busy with another chat. Try again later or choose another model."],
    ] as const) {
      const { url } = gateway(server.url, (path) => {
        if (isChat(path)) {
          chats.push(path);
        }
        return path === "/api/show" ? show() : undefined;
      });
      const run = await keyed("native:pc/qwen3:8b", `${url}/v1`);
      expect(await failed(run.prompt("hello"))).toBe(says);
    }
    expect([chats, server.chats()]).toEqual([[], []]);
  });

  test("a model that an Ollama does not have makes no gateway of it", async () => {
    const server = started(startFakeOllama({ key: KEY }));
    const chunk = { id: "1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { content: "plain" }, finish_reason: "stop" }] };
    // It has another model for one that nobody has.
    const { url } = gateway(server.url, (path) => (isChat(path) ? new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } }) : undefined));
    const run = await on("native:pc/not-there:8b", {}, { config: { providers: { pc: { baseURL: `${url}/v1`, apiKey: KEY } }, models: { "pc/not-there:8b": {}, "pc/qwen3:8b": {} } } });
    await run.prompt("hello");
    expect(said(run)).toBe("plain");
    run.manager.setOptions(run.id, { backend: "native:pc/qwen3:8b" });
    await run.prompt("hello");
    expect(server.chats().map(({ body }) => body.truncate)).toEqual([false]);
  });

  test("a gateway that takes its time for a page that hides nothing is waited for once", async () => {
    const lm = lmStudio();
    const { url, paths } = gateway(lm.url, (path) => (isChat(path) ? undefined : path === "/v1/models" ? new Promise<Response>(() => {}) : new Response("no", { status: 404 })));
    const run = await keyed("native:pc/qwen3-0.6b", `${url}/v1`);
    await run.prompt("hello");
    const asked = paths.length;
    await run.prompt("hello");
    expect(paths.slice(asked)).toEqual(["/v1/chat/completions"]);
  });

  test("one that says nothing to a question gets the chat as before too, and is asked again the next time", async () => {
    const at = placeOf(llama().url, "never");
    at.state.silent = 1;
    const run = await keyed("native:pc/Qwen3-0.6B-Q4_K_M.gguf", at.url);
    await run.prompt("hello");
    expect(at.paths).toEqual(["GET /api/version", "POST /v1/chat/completions"]);
    await run.prompt("again");
    expect([said(run), errors(run.log())]).toEqual(["echo: helloecho: again", []]);
    expect(at.paths.at(-1)).toBe("POST /v1/chat/completions");
    // Known by now, it gets none that it could not say anything to.
    at.state.silent = 100;
    expect(await failed(run.prompt("and now?"))).toStartWith("pc takes the connection but does not answer.");
    expect(at.paths.filter((path) => path.startsWith("POST"))).toHaveLength(2);
    // Nor is one a gateway for good where the page of LM Studio alone gave no answer.
    const lm = lmStudio({ "qwen3-0.6b": { max: 4096, tools: true } });
    let isQuiet = true;
    const { url } = gateway(lm.url, (path) => (!isQuiet || isChat(path) ? undefined : path === "/lmstudio-greeting" ? new Promise<Response>(() => {}) : new Response("no", { status: 404 })));
    const other = await keyed("native:pc/qwen3-0.6b", `${url}/v1`);
    await other.prompt("hello");
    isQuiet = false;
    await other.prompt("hello");
    expect(longest(lm).at(-1)).toBe(KNOWS);
  });

  test("one that nobody reaches has its sentence, and gets no chat", async () => {
    const gone = llama();
    gone.stop();
    const run = await keyed("native:pc/m", gone.url);
    expect(await failed(run.prompt("hello"))).toBe("pc does not answer. It may be off or asleep. Try again later or choose another model.");
  });
});

test("a name in the file is the server's own, in large or small letters", async () => {
  const models: Record<string, FakeLmModel> = { "qwen3-0.6b": { max: 8192, tools: true } };
  const lm = lmStudio(models);
  const named = (model: string) => on(`native:pc/${model}`, {}, { config: { providers: { pc: { baseURL: lm.url } }, models: { [`pc/${model}`]: {} } } });
  const run = await named("QWEN3-0.6b");
  await run.prompt("hello");
  expect([said(run), lm.chats()[0]?.body.model]).toEqual(["echo: hello", "qwen3-0.6b"]);
  const other = await named("some-name");
  expect(await failed(other.prompt("hello"))).toBe(
    "pc does not have a model of this name. Fetch it there, correct the name in providers.json on the computer, or choose another model.",
  );
  expect(lm.chats()).toHaveLength(1);
});
