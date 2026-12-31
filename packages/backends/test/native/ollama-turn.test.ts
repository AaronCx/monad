import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { USAGE_PARTIAL_META_KEY } from "@aaroncx/protocol";
import { KOBOLD, NOT_LOADED, RUNNER_GONE, startFakeOllama } from "../fixtures/fake-ollama.ts";
import { cleanUpDaemons, errors, results, session, updateOf } from "./scripted.ts";

/**
 * A turn on Ollama (decision record 0011, "Ollama"): the look before it, the size of the text, and what becomes of a
 * message where that look or the chat fails.
 */

setDefaultTimeout(60_000);

const QWEN = "native:ollama/qwen3:8b";
/** All that somebody has to write for it. */
const ONE_LINE = { models: { "ollama/qwen3:8b": {} } };
const SILENT = "ollama does not answer. It may be off or asleep. Try again later or choose another model.";
/** Of one that takes the connection: it is there, and monad knows no more than that. */
const BUSY = "takes the connection but does not answer. It may be busy with another chat. Try again later or choose another model.";
const STRANGER =
  "ollama does not answer like Ollama does. Another program may be in its place. Check it on the computer that it runs on, or choose another model.";

const servers: { stop: () => unknown }[] = [];
afterEach(async () => {
  await cleanUpDaemons();
  for (const server of servers.splice(0)) {
    server.stop();
  }
});
function ollama(options: Parameters<typeof startFakeOllama>[0] = {}) {
  const server = startFakeOllama(options);
  servers.push(server);
  return server;
}
/** A program that is no Ollama, or one with a trick. */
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
  return { port: String(server.port), url: `http://127.0.0.1:${server.port}/`, paths };
}
/** It waits between its pieces, because server and reader are one process here. */
const endless = () =>
  new ReadableStream({
    async pull(controller) {
      controller.enqueue(new Uint8Array(65_536).fill(32));
      await Bun.sleep(0);
    },
  });
/** A session on the Ollama at a port, with the loop's own model in place of a scripted one. */
const on = (port: string, config: object = ONE_LINE, backend = QWEN) =>
  session([], { backend, config, env: { MONAD_OLLAMA_PORT: port }, options: { model: undefined } });
type Run = Awaited<ReturnType<typeof on>>;
const failed = async (turn: Promise<unknown>) => await turn.then(() => undefined, (error: Error) => error.message);
const said = (run: Run) =>
  run.log().flatMap((event) => {
    const update = event.kind === "update" ? updateOf(event) : undefined;
    return update?.sessionUpdate === "agent_message_chunk" && update.content.type === "text" ? [update.content.text] : [];
  }).join("");
const LOOK = ["GET /api/version", "POST /api/show"];
async function until(is: () => boolean) {
  for (const start = Date.now(); !is(); await Bun.sleep(5)) {
    if (Date.now() - start > 20_000) {
      throw new Error("it did not come");
    }
  }
}

test("one line in providers.json is enough for a turn with a tool, and each request comes after a look that has nothing of the chat", async () => {
  const server = ollama();
  const run = await on(server.port);
  writeFileSync(join(run.cwd, "README.md"), "a number: 4711\n");
  await run.prompt("read it");
  expect(results(run.log())[0]).toContain("4711");
  expect(said(run)).toContain("result: ");
  expect(server.paths()).toEqual([...LOOK, "POST /api/chat", ...LOOK, "POST /api/chat"]);
  await run.prompt("and now?");
  expect(server.paths().slice(6)).toEqual([...LOOK, "POST /api/chat"]);
  expect(server.requests.slice(0, 2).map(({ body }) => body)).toEqual([{}, { model: "qwen3:8b" }]);
  expect(server.chats().map(({ body }) => [body.truncate, body.shift, body.options])).toEqual(
    Array(3).fill([false, false, { num_ctx: 32_768, num_predict: 8192 }]),
  );
  expect([server.loaded, server.state.cut]).toEqual([{ "qwen3:8b": 32_768 }, 0]);
  expect(server.chats().at(-1)?.body.messages.filter(({ role }: { role: string }) => role === "user").map(({ content }: { content: string }) => content)).toEqual(["read it", "and now?"]);
});

test("no more is asked for than the model holds, and where nobody says how much that is the turn goes on", async () => {
  const models = { "qwen3:8b": { context: 8192 }, big: { context: 131_072 }, middle: { context: 40_960 } };
  const server = ollama({ models });
  const size = async (model: string, entry: object) => {
    const run = await on(server.port, { models: { [`ollama/${model}`]: entry } }, `native:ollama/${model}`);
    await run.prompt("hi");
    const { num_ctx, num_predict } = (server.chats().at(-1) as (typeof server.requests)[number]).body.options;
    const used = run.log().map((event) => (event.kind === "update" ? updateOf(event) : undefined)).findLast((update) => update?.sessionUpdate === "usage_update");
    return [num_ctx, num_predict, used && "size" in used && used.size];
  };
  expect(await size("qwen3:8b", {})).toEqual([8192, 2048, 7372]);
  expect(await size("big", {})).toEqual([32_768, 8192, 29_491]);
  expect(await size("big", { contextWindow: 100_000 })).toEqual([100_000, 25_000, 90_000]);
  expect(await size("middle", { contextWindow: 100_000 })).toEqual([40_960, 10_240, 36_864]);
  // As some versions show a model that has no such words.
  server.state.show = ({ model_info: _none, ...shown } = {}) => Response.json(shown);
  expect(await size("middle", {})).toEqual([32_768, 8192, 29_491]);
});

test("another model gets the size that it holds itself", async () => {
  const server = ollama({ models: { "qwen3:8b": { context: 8192 }, big: { context: 131_072 } } });
  const run = await on(server.port);
  await run.prompt("one");
  run.manager.setOptions(run.id, { backend: "native:ollama/big" });
  await run.prompt("two");
  run.manager.setOptions(run.id, { backend: QWEN });
  await run.prompt("three");
  expect(server.chats().map(({ body }) => [body.model, body.options.num_ctx])).toEqual([["qwen3:8b", 8192], ["big", 32_768], ["qwen3:8b", 8192]]);
});

test("a chat that is too long ends the turn with its sentence, and nothing is left out of it", async () => {
  // A text with far more tokens than its characters let one guess, so that only the server knows.
  const server = ollama({ charsPerToken: 0.5 });
  const run = await on(server.port);
  await run.prompt("one");
  const before = server.chats().length;
  expect(await failed(run.prompt(`two ${"x".repeat(16_000)}`))).toBe("This chat no longer fits this model. Choose a model with more room.");
  expect(errors(run.log())).toEqual(["This chat no longer fits this model. Choose a model with more room."]);
  expect([server.chats().length, server.state.cut]).toEqual([before + 1, 0]);
});

describe("a stop ends the wait", () => {
  test.each([
    ["while the model is loaded", "load it", []],
    ["while it answers", "stall it", []],
    ["while the look has no answer", "hi", ["/api/version"]],
    ["while the look has half of its answers", "hi", ["/api/show"]],
  ] as const)("%s", async (_when, text, silent) => {
    const server = ollama();
    server.state.silent = [...silent];
    const run = await on(server.port);
    const turn = run.prompt(text);
    const last = () => (silent.length > 0 ? server.requests.at(-1)?.path === silent[0] : server.chats().length === 1);
    await until(last);
    const start = Date.now();
    await run.manager.cancel(run.id);
    expect(await turn).toMatchObject({ stopReason: "cancelled" });
    expect(Date.now() - start).toBeLessThan(2000);
    await until(() => server.requests.at(-1)?.aborted === true);
    expect(server.chats()).toHaveLength(silent.length > 0 ? 0 : 1);
    expect(errors(run.log())).toEqual([]);
  });

  test("and so does the end of the session", async () => {
    const server = ollama();
    const run = await on(server.port);
    const turn = failed(run.prompt("load it"));
    await until(() => server.chats().length === 1);
    const start = Date.now();
    await run.manager.close(run.id);
    await turn;
    expect(Date.now() - start).toBeLessThan(2000);
    await until(() => server.chats()[0]?.aborted === true);
  });
});

test("an Ollama that would cut a chat without a word gets none, and says why; after its update the message is in the chat", async () => {
  const server = ollama({ version: "0.12.5" });
  const run = await on(server.port);
  const old = (version: string) => `ollama is too old for monad: it is version ${version}. Update Ollama there to 0.12.6 or later, or choose another model.`;
  expect(await failed(run.prompt("one"))).toBe(old("0.12.5"));
  expect(errors(run.log())).toEqual([old("0.12.5")]);
  for (const version of ["0.9.12", "0.0.0", "0.11.99"]) {
    server.state.version = version;
    expect(await failed(run.prompt(version))).toBe(old(version));
  }
  expect(server.chats()).toEqual([]);
  for (const version of ["0.12.6", "0.12.10-rc1", "0.13.0", "1.0.0"]) {
    server.state.version = version;
    await run.prompt(version);
  }
  expect(server.chats()).toHaveLength(4);
  expect(server.chats()[0]?.body.messages.slice(1).map(({ content }: { content: string }) => content).join("\n")).toContain("one");
});

test("a model that Ollama has another company run gets no chat, because nobody agreed to that company", async () => {
  const remote = "https://ollama.com:443";
  const server = ollama({ models: { "big:120b-cloud": { context: 131_072, remote }, "big:cloud": { context: 131_072, remote }, mine: { context: 40_960, remote }, "cloud-expert:8b": { context: 40_960 } } });
  const on1 = async (model: string) => await failed((await on(server.port, { models: { [`ollama/${model}`]: {} } }, `native:ollama/${model}`)).prompt("one"));
  const elsewhere = "ollama runs this model at another company, and nobody agreed that it gets this chat. Choose another model.";
  // Ollama passes each question about one with such a tag on to that company, so nothing is asked.
  for (const cloud of ["big:120b-cloud", "big:cloud", "big:Cloud"]) {
    expect(await on1(cloud)).toBe(elsewhere);
  }
  expect(server.paths()).toEqual([]);
  expect(await on1("mine")).toBe(elsewhere);
  expect(server.chats()).toEqual([]);
  expect(await on1("cloud-expert:8b")).toBeUndefined();
  expect(server.chats()).toHaveLength(1);
});

test("after a stop the next message waits until Ollama has read the text of the one before, and is answered then", async () => {
  const server = ollama();
  server.state.readsOnMs = 700;
  const run = await on(server.port);
  const stopped = run.prompt("stall it");
  await until(() => said(run) === "one");
  await run.manager.cancel(run.id);
  expect(await stopped).toMatchObject({ stopReason: "cancelled" });
  const start = performance.now();
  await run.prompt("and now?");
  expect(performance.now() - start).toBeGreaterThan(500);
  expect([said(run), errors(run.log())]).toEqual(["oneecho: and now?", []]);
});

describe("where nobody says who runs the model, no chat goes out", () => {
  const remote = "https://ollama.com:443";
  const elsewhere = "runs this model at another company, and nobody agreed that it gets this chat. Choose another model.";
  const unsaid = "does not say who runs this model, so it gets no chat. Try again later, or choose another model.";
  const cases: [string, NonNullable<ReturnType<typeof ollama>["state"]["show"]>, string][] = [
    // Some versions leave out what a remote model holds.
    ["it names the company and nothing else", (shown = {}) => Response.json({ remote_host: shown.remote_host }), elsewhere],
    ["it names the company beside what nobody can read", (shown = {}) => Response.json({ ...shown, model_info: "none", capabilities: 7 }), elsewhere],
    // Some resolve another name of a model for a chat, and not for this question.
    ["it does not know the model", () => Response.json({ error: "model 'mine' not found" }, { status: 404 }), "does not have this model. Fetch it there with: ollama pull mine. Or choose another model."],
    ["it is in trouble", () => Response.json({ error: "no such file" }, { status: 500 }), unsaid],
    ["it may not say it", () => Response.json({ error: "remote model details are unavailable" }, { status: 403 }), unsaid],
    ["it wants a key for it", () => Response.json({ error: "unauthorized" }, { status: 401 }), "does not accept the API key, or wants one and has none (HTTP 401). Check it on the computer that monad runs on."],
    ["it answers with a page", () => new Response("<html>"), unsaid],
    ["it answers with something else", () => Response.json({ hello: "there" }), unsaid],
    ["it leads elsewhere", () => Response.redirect("http://192.0.2.1/"), unsaid],
  ];
  test.each(cases)("%s", async (_what, show, sentence) => {
    const server = ollama({ models: { mine: { context: 40_960, remote } } });
    server.state.show = show;
    for (const name of ["ollama", "pc"]) {
      const run = await on("1", { providers: { [name]: { baseURL: server.url } }, models: { [`${name}/mine`]: {} } }, `native:${name}/mine`);
      expect(await failed(run.prompt("one"))).toBe(`${name} ${sentence}`);
    }
    expect(server.paths().filter((path) => path.includes("chat"))).toEqual([]);
  });

  test("a name that a shell would take for more than one word is in no command that a person copies", async () => {
    const [plain, never] = [["hf.co/some.one/Model-GGUF:Q4_K_M", "mine"], ["x;touch${IFS}made", "$(id)", "-x", "a|b", "a\u202eb", "`id`"]];
    for (const name of [...plain, ...never]) {
      const server = ollama({ models: { [name]: { context: 40_960 } } });
      server.state.show = () => Response.json({ error: "not found" }, { status: 404 });
      const run = await on(server.port, { models: { [`ollama/${name}`]: {} } }, `native:ollama/${name}`);
      const how = plain.includes(name) ? ` with: ollama pull ${name}. Or` : ", or";
      expect(await failed(run.prompt("one"))).toBe(`ollama does not have this model. Fetch it there${how} choose another model.`);
    }
  });

  test("it says nothing in time", async () => {
    const server = ollama({ models: { mine: { context: 40_960, remote } } });
    server.state.silent = ["/api/show"];
    const run = await on(server.port, { models: { "ollama/mine": {} } }, "native:ollama/mine");
    expect(await failed(run.prompt("one"))).toBe(`ollama ${BUSY}`);
    expect(server.chats()).toEqual([]);
  });

  test("an answer that names a company is the last thing that one gets: the model was another one before the turn", async () => {
    const server = ollama({ models: { "qwen3:8b": { context: 40_960, remote } } });
    server.state.show = ({ remote_host: _not, ...shown } = {}) => Response.json(shown);
    const run = await on(server.port);
    // With a whole call in it the loop would go on.
    expect(await failed(run.prompt("both of them"))).toBe(`ollama ${elsewhere}`);
    expect([server.chats().length, results(run.log())]).toEqual([1, []]);
  });
});

test("a connection that breaks in the middle of an answer ends the turn in plain words, whoever sent it", async () => {
  const broken = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket, bytes) {
        const path = /^\w+ (\S+)/.exec(bytes.toString())?.[1];
        const pages: Record<string, object> = { "/api/version": { version: "0.21.2" }, "/api/show": { details: {}, model_info: {} } };
        const page = pages[path ?? ""];
        if (page) {
          const body = JSON.stringify(page);
          socket.end(`HTTP/1.1 200 OK\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`);
        } else if (path?.endsWith("/chat") || path?.endsWith("/completions")) {
          const piece = path === "/api/chat" ? '{"message":{"content":"one"}}\n' : 'data: {"id":"1","choices":[{"index":0,"delta":{"content":"one"}}]}\n\n';
          socket.write(`HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n${piece.length.toString(16)}\r\n${piece}\r\n`);
          setTimeout(() => socket.end(), 50);
        }
      },
    },
  });
  try {
    const at = `http://127.0.0.1:${broken.port}/v1`;
    for (const name of ["ollama", "openai-compatible"]) {
      const run = await on(String(broken.port), { providers: { "openai-compatible": { baseURL: at } } }, `native:${name}/qwen3:8b`);
      expect(await failed(run.prompt("one"))).toBe(`${name} stopped in the middle of its answer. Try again later or choose another model.`);
    }
  } finally {
    broken.stop(true);
  }
});

test("what Ollama says of a model that it cannot run, or has no more, is monad's own sentence, and its words are in the log", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    const server = ollama();
    const run = await on(server.port);
    const heavy = "ollama could not run this model. It may need more memory than there is. Try again later or choose another model.";
    expect(await failed(run.prompt("crash please"))).toBe(heavy);
    // It is asked again before the turn ends, because the next try can work.
    server.state.chat = () => Response.json({ error: NOT_LOADED }, { status: 500, headers: { "retry-after-ms": "1" } });
    expect(await failed(run.prompt("one"))).toBe(heavy);
    expect(server.chats()).toHaveLength(4);
    // Removed after the look, while a tool of the turn ran.
    let chats = 0;
    server.state.chat = () => {
      chats += 1;
      return chats === 1 ? undefined : Response.json({ error: "model 'qwen3:8b' not found" }, { status: 404 });
    };
    const next = await on(server.port);
    expect(await failed(next.prompt("read it"))).toBe("ollama does not have this model. Fetch it there with: ollama pull qwen3:8b. Or choose another model.");
    expect([results(next.log()).length, chats]).toEqual([1, 2]);
    const logged = log.mock.calls.map(([line]) => String(line)).join("\n");
    expect([RUNNER_GONE, NOT_LOADED].filter((words) => !logged.includes(words))).toEqual([]);
  } finally {
    log.mockRestore();
  }
});

describe("a call that nobody can read", () => {
  const UNREADABLE = "error parsing tool call: invalid character ']' after object key:value pair";
  const WHAT = "The model wrote a tool call that cannot be read.";
  const PLAIN = `${WHAT} Send the message again, or choose another model.`;
  const lines = (...each: object[]) => new Response(each.map((line) => `${JSON.stringify(line)}\n`).join(""));
  const broken = (...before: object[]) => () => lines({ message: { content: "I look." } }, ...before, { error: UNREADABLE });

  test("does not end the turn: the same request goes out again, behind a look at the server as each, and the turn's count says that it lacks some", async () => {
    const server = ollama();
    const run = await on(server.port);
    const answers = [broken(), undefined, broken()];
    server.state.chat = () => answers.shift()?.();
    const ended = await run.prompt("read it");
    expect([results(run.log()).length, errors(run.log()), ended._meta]).toEqual([1, [], { [USAGE_PARTIAL_META_KEY]: true }]);
    const paths = server.paths();
    expect(paths.flatMap((path, at) => (path === "POST /api/chat" ? [paths.slice(at - 2, at)] : []))).toEqual(Array(4).fill(LOOK));
    const asked = server.chats().map(({ body }) => body.messages);
    expect([asked[1], asked[3]]).toEqual([asked[0], asked[2]]);
    // Two messages for whoever reads along, and no words of the broken one in the later requests of this turn.
    const ids = run.log().flatMap((event) => (event.kind === "update" && updateOf(event).sessionUpdate === "agent_message_chunk" ? [(updateOf(event) as { messageId?: string }).messageId] : []));
    expect(new Set(ids).size).toBe(4);
    expect(asked[2]?.filter(({ role }: { role: string }) => role === "assistant")).toEqual([expect.objectContaining({ content: "I look. " })]);
  });

  test("ends it with a sentence after the third in a row, and Ollama's words are in the log; also where each comes before a word", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const server = ollama();
      const run = await on(server.port);
      server.state.chat = broken();
      expect(await failed(run.prompt("one"))).toBe(PLAIN);
      expect(server.chats()).toHaveLength(3);
      expect(log.mock.calls.filter(([line]) => String(line).includes(UNREADABLE))).toHaveLength(3);
      server.state.chat = () => Response.json({ error: UNREADABLE }, { status: 500, headers: { "retry-after-ms": "1" } });
      expect(await failed(run.prompt("one"))).toBe(PLAIN);
      expect(server.chats()).toHaveLength(6);
    } finally {
      log.mockRestore();
    }
  });

  test("behind a whole call that one is made, and the model goes on from its result", async () => {
    const server = ollama();
    const run = await on(server.port);
    const call = { message: { content: "", tool_calls: [{ id: "call_0", function: { name: "read_file", arguments: { path: "README.md" } } }] } };
    const answers = [broken(call), undefined];
    server.state.chat = () => answers.shift()?.();
    await run.prompt("one");
    const notice = `the model's answer failed after a whole call; the turn goes on: ${WHAT}`;
    expect([results(run.log()).length, errors(run.log()), server.chats().length]).toEqual([1, [notice], 2]);
  });

  test("the message stays with the model that has begun to answer it, whatever is chosen meanwhile, and nobody else in its place gets it", async () => {
    const server = ollama({ models: { "qwen3:8b": { context: 40_960 }, other: { context: 40_960 } } });
    const run = await on(server.port);
    const answers = [
      () => {
        run.manager.setOptions(run.id, { backend: "native:ollama/other" });
        return broken()();
      },
      undefined,
    ];
    server.state.chat = () => answers.shift()?.();
    await run.prompt("one");
    expect([server.chats().map(({ body }) => body.model), said(run)]).toEqual([["qwen3:8b", "qwen3:8b"], "I look.echo: one"]);
    // The next turn has what stood in this one: the answer without the words that broke off.
    await run.prompt("two");
    expect(server.chats().at(-1)?.body).toMatchObject({ model: "other", messages: [{ role: "system" }, { role: "user", content: "one" }, { role: "assistant", content: "echo: one" }, { role: "user", content: "two" }] });

    let asked = 0;
    const strange = other(async (path) => {
      if (path === "/api/chat") {
        asked += 1;
        return broken()();
      }
      return asked > 0 ? new Response("I am another program") : await fetch(new URL(path, server.url), path === "/api/show" ? { method: "POST", body: '{"model":"qwen3:8b"}' } : {});
    });
    const next = await on(strange.port);
    expect(await failed(next.prompt("one"))).toBe(STRANGER);
    expect(asked).toBe(1);
  });
});

test("a model that cannot use tools gets a chat without them, which Ollama would refuse", async () => {
  const server = ollama({ models: { "gemma3:4b": { context: 40_960, capabilities: ["completion", "vision"] } } });
  const run = await on(server.port, {}, "native:ollama/gemma3:4b");
  await run.prompt("one");
  expect(said(run)).toBe("echo: one");
  expect(server.chats().map(({ body }) => body.tools)).toEqual([undefined]);
});

test("a model with the tag of Ollama's own company gets no chat under any name, with or without a key", async () => {
  const server = ollama({ key: "sk-0123456789abcdef" });
  const at = { baseURL: `${server.url}v1` };
  const providers = { "openai-compatible": at, keyed: { ...at, apiKey: "sk-0123456789abcdef" }, openai: { ...at, apiKey: "sk-0123456789abcdef" } };
  for (const name of Object.keys(providers)) {
    const run = await on("1", { providers }, `native:${name}/gpt-oss:20b-cloud`);
    expect(await failed(run.prompt("one"))).toBe(`${name} runs this model at another company, and nobody agreed that it gets this chat. Choose another model.`);
  }
  const here = await on("1", {}, `native:openai-compatible/gpt-oss:20b-cloud@${server.url}v1`);
  expect(await failed(here.prompt("one"))).toStartWith("openai-compatible runs this model at another company");
  expect(server.requests).toEqual([]);
});

describe("a program in the place of Ollama gets nothing of a chat", () => {
  const cases: [string, () => Response][] = [
    ["a page", () => new Response("<html>hello</html>", { headers: { "content-type": "text/html" } })],
    ["other JSON", () => Response.json({ error: "Unexpected endpoint or method. (GET /api/version)" })],
    ["a version that is none", () => Response.json({ version: "http://192.0.2.1/x" })],
    ["no such page", () => new Response("404", { status: 404 })],
    ["a way to somewhere else", () => new Response(null, { status: 302, headers: { location: "/elsewhere" } })],
    ["more than anybody reads", () => new Response(endless())],
  ];
  test.each(cases)("%s", async (_what, answer) => {
    const server = other(answer);
    const run = await on(server.port);
    expect(await failed(run.prompt("one"))).toBe(STRANGER);
    expect(server.paths).toEqual(["/api/version"]);
  });

  test("one that has some of Ollama's pages, and the version of an old one", async () => {
    const server = other((path) => KOBOLD[path]?.() ?? new Response("no", { status: 404 }));
    const run = await on(server.port);
    expect(await failed(run.prompt("one"))).toBe(STRANGER);
    expect(server.paths).toEqual(["/api/version", "/"]);
  });

  test("one that wants a key says so", async () => {
    const server = ollama({ key: "sk-0123456789abcdef" });
    const run = await on(server.port);
    expect(await failed(run.prompt("one"))).toStartWith("ollama does not accept the API key, or wants one and has none (HTTP 401).");
    expect(server.paths()).toEqual(["GET /api/version"]);
  });
});

describe("a server under a name of the owner's is asked what it speaks", () => {
  const PC = "native:pc/qwen3:8b";
  const pc = (baseURL: string, model: object = {}, provider = "pc") =>
    on("1", { providers: { [provider]: { baseURL } }, models: { [`${provider}/qwen3:8b`]: model } }, `native:${provider}/qwen3:8b`);
  /** One that speaks the interface of all others, and has the pages of `more` beside it. */
  const plain = (more: Record<string, () => Response | Promise<Response>> = {}) =>
    other((path) => {
      const chunk = { id: "1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { content: "plain" }, finish_reason: "stop" }] };
      const isChat = path === "/v1/chat/completions";
      return more[path]?.() ?? (isChat ? new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } }) : new Response("no such page", { status: 404 }));
    });

  test("an Ollama gets its own interface, with the size of the text, whatever the end of its address", async () => {
    const server = ollama();
    for (const [index, end] of ["", "v1", "v1/"].entries()) {
      const run = await pc(`${server.url}${end}`, { contextWindow: 20_480, providerOptions: { think: false, num_ctx: 1 } });
      await run.prompt("hi");
      expect(said(run)).toBe("echo: hi");
      expect(server.paths().slice(index * 3)).toEqual([...LOOK, "POST /api/chat"]);
    }
    expect(server.chats()[0]?.body).toMatchObject({ truncate: false, think: false, options: { num_ctx: 20_480, num_predict: 5120 } });
  });

  /** Whether it is one of the other servers that monad knows. */
  const OTHERS = ["/lmstudio-greeting", "/props", "/v1/models"];

  test("any other server is asked as before, also one that has some of Ollama's pages", async () => {
    const version = (version: string) => ({ "/api/version": () => Response.json({ version }) });
    const cases: [Record<string, () => Response>, string[]][] = [
      [{}, []],
      [version("0.6.5"), ["/"]],
      [version("1.0.0"), ["/api/show", "/"]],
      [KOBOLD, ["/"]],
      [{ "/api/version": () => new Response("no", { status: 503 }) }, ["/"]],
      // What simple servers say of a page that they do not have, and a gateway that lets the chat alone through.
      ...[500, 501, 403].map((status): (typeof cases)[number] => {
        const no = () => new Response("no", { status });
        return [{ "/api/version": no, "/": no }, ["/"]];
      }),
    ];
    for (const [pages, asked] of cases) {
      const server = plain(pages);
      const run = await pc(`${server.url}v1`);
      await run.prompt("hi");
      expect([said(run), server.paths]).toEqual(["plain", ["/api/version", ...asked, ...OTHERS, "/v1/chat/completions"]]);
    }
    // This name keeps to the interface that it is called after, and nothing else is asked.
    const server = plain();
    await (await pc(`${server.url}v1`, {}, "openai-compatible")).prompt("hi");
    expect(server.paths).toEqual(["/v1/chat/completions"]);
  });

  test("an Ollama whose version cannot be had just now gets no chat in the other way, where it would be cut or passed on", async () => {
    const server = plain({ "/api/version": () => new Response("no", { status: 503 }), "/": () => new Response("Ollama is running") });
    expect(await failed((await pc(server.url)).prompt("hi"))).toBe("Service Unavailable");
    expect(server.paths).toEqual(["/api/version", "/"]);
  });

  test("whoever stands before a server and cannot reach it says nothing of it: an Ollama gets no chat in the other way a moment later", async () => {
    const remote = { "qwen3:8b": { context: 40_960, remote: "https://ollama.com:443" } };
    await Promise.all(
      [502, 503, 504].map(async (status) => {
        const server = ollama({ models: status === 504 ? remote : undefined });
        let away = 2;
        const gateway = other(async (path) => {
          away -= 1;
          // The questions come while it starts, and the chat, or its second try, when it is there.
          return away >= 0 ? Response.json({ error: "no upstream" }, { status }) : await fetch(new URL(path, server.url));
        });
        const run = await pc(`${gateway.url}v1`);
        expect(await failed(run.prompt("one"))).toBe("no upstream");
        // It is not known as another program after that either, which would get a chat without a word before it.
        server.state.silent = ["/api/version"];
        expect(await failed(run.prompt("two"))).toBe(`pc ${BUSY}`);
        expect(gateway.paths).toEqual(["/api/version", "/", "/api/version"]);
      }),
    );
  });

  test("nor is one another program that names an old version, and whose first page nobody can have just now", async () => {
    let first = () => new Response(null, { status: 502 });
    let version = (): Response | Promise<Response> => Response.json({ version: "0.11.4" });
    const server = plain({ "/api/version": () => version(), "/": () => first() });
    const run = await pc(`${server.url}v1`);
    expect(await failed(run.prompt("one"))).toBe("Bad Gateway");
    version = () => new Promise(() => {});
    expect(await failed(run.prompt("two"))).toBe(`pc ${BUSY}`);
    // Its own word makes it one, and then a gateway's trouble does not change what it was.
    first = () => new Response("no", { status: 404 });
    version = () => new Response(null, { status: 502 });
    await run.prompt("three");
    first = () => new Response(null, { status: 502 });
    expect(await failed(run.prompt("four"))).toBe("Bad Gateway");
    version = () => new Promise(() => {});
    await run.prompt("five");
    expect(server.paths.filter((path) => path === "/v1/chat/completions")).toHaveLength(2);
  });

  test("one that is silent to any of the questions gets no chat and no further question", async () => {
    const busy = plain({ "/api/version": () => new Promise(() => {}) });
    const old = plain({ "/api/version": () => Response.json({ version: "0.11.4" }), "/": () => new Promise(() => {}) });
    const ended = await Promise.all([busy, old].map(async ({ url }) => await failed((await pc(url)).prompt("hi"))));
    expect(ended).toEqual(Array(2).fill(`pc ${BUSY}`));
    expect([busy.paths, old.paths]).toEqual([["/api/version"], ["/api/version", "/"]]);
  });

  test("one that does one thing at a time answers a second chat after the first one, though it says nothing to the question before it", async () => {
    // As mlx_lm.server was up to its version 0.28.3.
    const [first, chat] = [Promise.withResolvers<void>(), "/v1/chat/completions"];
    let before: Promise<unknown> = Promise.resolve();
    const answers = plain();
    const server = other((path) => {
      const answer = before.then(async () => {
        const isFirst = path === chat && server.paths.filter((asked) => asked === chat).length === 1;
        await (isFirst ? first.promise : undefined);
        return await fetch(new URL(path, answers.url), { method: path === chat ? "POST" : "GET" });
      });
      before = answer;
      return answer;
    });
    const [one, two] = [await pc(`${server.url}v1`), await pc(`${server.url}v1`)];
    const turns = [one.prompt("one")];
    await until(() => server.paths.length === 5);
    turns.push(two.prompt("two"));
    await until(() => server.paths.length === 7);
    first.resolve();
    await Promise.all(turns);
    expect([said(one), said(two), server.paths]).toEqual(["plain", "plain", ["/api/version", ...OTHERS, chat, "/api/version", chat]]);
  });

  test("a silent one gets no chat in the way of all others where the last that answered there was an Ollama, or did not say what it is", async () => {
    let pages: Record<string, () => Response | Promise<Response>> = {};
    const silent = { "/api/version": () => new Promise<Response>(() => {}) };
    const server = plain(new Proxy({}, { get: (_none, path: string) => pages[path] }));
    const run = await pc(`${server.url}v1`);
    await run.prompt("one");
    // Started in its place, and too old for a chat.
    pages = { "/api/version": () => Response.json({ version: "0.11.4" }), "/": () => new Response("Ollama is running") };
    expect(await failed(run.prompt("two"))).toStartWith("pc is too old for monad");
    pages = silent;
    expect(await failed(run.prompt("three"))).toBe(`pc ${BUSY}`);
    expect(server.paths.filter((path) => path === "/v1/chat/completions")).toHaveLength(1);
    // Under Ollama's own name such a one gets nothing, and is still said to be another program.
    const stranger = other((path) => (stranger.paths.length === 1 ? new Response("no", { status: 404 }) : new Promise(() => void path)));
    const named = await on(stranger.port);
    expect(await failed(named.prompt("one"))).toBe(STRANGER);
    expect(await failed(named.prompt("two"))).toBe(STRANGER);
    expect(stranger.paths).toEqual(["/api/version", "/api/version"]);
  });

  test("each turn asks anew, because another program can be there by then", async () => {
    const [first, second] = [ollama(), plain()];
    const run = await pc(`${first.url}v1`);
    await run.prompt("one");
    writeFileSync(join(run.home, "providers.json"), JSON.stringify({ providers: { pc: { baseURL: `${second.url}v1` } } }), { mode: 0o600 });
    await run.prompt("two");
    expect([first.chats().length, second.paths]).toEqual([1, ["/api/version", ...OTHERS, "/v1/chat/completions"]]);
  });

  test("an Ollama that would cut a chat, pass it on, or say nothing gets none, and has its name in the sentence", async () => {
    const server = ollama({ models: { "qwen3:8b": { context: 40_960 }, "big:cloud": { context: 40_960, remote: "https://ollama.com:443" } } });
    const run = await pc(server.url);
    server.state.version = "0.11.4";
    expect(await failed(run.prompt("one"))).toBe("pc is too old for monad: it is version 0.11.4. Update Ollama there to 0.12.6 or later, or choose another model.");
    expect(server.paths()).toEqual(["GET /api/version", "GET /"]);
    server.state.version = "0.21.2";
    run.manager.setOptions(run.id, { backend: "native:pc/big:cloud" });
    expect(await failed(run.prompt("two"))).toStartWith("pc runs this model at another company");
    run.manager.setOptions(run.id, { backend: PC });
    server.state.silent = ["/api/show"];
    expect(await failed(run.prompt("three"))).toBe(`pc ${BUSY}`);
    expect([server.chats(), server.paths().filter((path) => path.includes("completions"))]).toEqual([[], []]);
  });
});

describe("where nobody answers", () => {
  test("nothing listens: the turn ends at once, the message stays in the chat, and the next one goes on", async () => {
    const gone = ollama();
    gone.stop();
    const run = await on(gone.port);
    const start = Date.now();
    expect(await failed(run.prompt("one"))).toBe(SILENT);
    expect(Date.now() - start).toBeLessThan(4000); // Windows tries for 2 s before it says so.
    const turn = { backend: "native:ollama/qwen3:8b", model: "qwen3:8b" };
    expect(run.log().filter(({ kind }) => kind === "error").map(({ payload }) => payload)).toEqual([{ message: SILENT, turn }]);
    const server = ollama();
    writeFileSync(join(run.home, "providers.json"), JSON.stringify({ ...ONE_LINE, providers: { ollama: { baseURL: server.url } } }), { mode: 0o600 });
    await run.prompt("two");
    expect(server.chats()[0]?.body.messages.slice(1).map(({ content }: { content: string }) => content).join("\n")).toContain("one");
  });

  test("it is silent: the turn ends after about five seconds, and no other provider gets a request", async () => {
    const [server, pc] = [ollama(), other(() => new Response("no", { status: 400 }))];
    server.state.silent = ["/api/version"];
    const run = await on(server.port, { ...ONE_LINE, providers: { pc: { baseURL: `${pc.url}v1` } } });
    const start = Date.now();
    expect(await failed(run.prompt("one"))).toBe(`ollama ${BUSY}`);
    const took = Date.now() - start;
    expect(took).toBeGreaterThan(4500);
    expect(took).toBeLessThan(9000);
    expect([server.paths(), pc.paths]).toEqual([["GET /api/version"], []]);
  });
});

test("an address that is put right while the old one is looked at gets the message", async () => {
  const right = ollama();
  const wrong = other((path) => {
    writeFileSync(join(run.home, "providers.json"), JSON.stringify({ ...ONE_LINE, providers: { ollama: { baseURL: right.url } } }), { mode: 0o600 });
    return path === "/api/version" ? Response.json({ version: "0.1.0" }) : new Response("Ollama is running");
  });
  const run = await on("1", { ...ONE_LINE, providers: { ollama: { baseURL: wrong.url } } });
  await run.prompt("one");
  expect([wrong.paths, right.paths()]).toEqual([["/api/version", "/"], [...LOOK, "POST /api/chat"]]);
  expect(errors(run.log())).toEqual([]);
});

test("one behind a key is looked at with it, and a gateway that knows the chat alone gets that; a word is no key", async () => {
  const KEY = "sk-0123456789abcdef";
  const server = ollama({ key: KEY });
  const run = await on("1", { ...ONE_LINE, providers: { ollama: { baseURL: server.url, apiKey: KEY } } });
  await run.prompt("hi");
  expect(server.paths()).toEqual([...LOOK, "POST /api/chat"]);
  const alone = other(async (path, { headers, body }) =>
    path === "/api/chat" ? await fetch(new URL(path, server.url), { method: "POST", headers, body }) : new Response("no", { status: 403 }),
  );
  const gateway = await on("1", { ...ONE_LINE, providers: { ollama: { baseURL: alone.url, apiKey: KEY } } });
  await gateway.prompt("hi");
  await gateway.prompt("again");
  expect(errors(gateway.log())).toEqual([]);
  expect(alone.paths).toEqual(["/api/version", "/api/chat", "/api/chat"]);
  const open = ollama();
  const next = await on("1", { ...ONE_LINE, providers: { ollama: { baseURL: open.url, apiKey: "ollama" } } });
  await next.prompt("hi");
  expect(open.paths()).toEqual([...LOOK, "POST /api/chat"]);
});

test("a proxy that would get its requests stops it before the first one, the look's as well", async () => {
  const server = ollama();
  const met: string[] = [];
  const proxy = other((path) => {
    met.push(path);
    return new Response("no", { status: 400 });
  });
  const module = JSON.stringify(import.meta.resolve("../../src/native/provider.ts"));
  // In a process of its own, since Bun reads the proxy once.
  const code = `
    import { buildNativeModel } from ${module};
    try {
      const env = { MONAD_HOME: "none", MONAD_OLLAMA_PORT: "${server.port}" };
      const { look } = buildNativeModel({ kind: "native", provider: "ollama", model: "qwen3:8b" }, {}, env, { idBaseUrl: "any" });
      console.log(JSON.stringify(await look(new AbortController().signal)));
    } catch (error) {
      console.log(error.message);
    }`;
  const run = async (more: Record<string, string>) => {
    const { PATH, SystemRoot } = process.env;
    const child = Bun.spawn([process.execPath, "-e", code], { env: { PATH, SystemRoot, HTTP_PROXY: proxy.url, ...more }, stdin: "ignore", stdout: "pipe" });
    return (await new Response(child.stdout).text()).trim();
  };
  expect(await run({})).toBe(
    `HTTP_PROXY is set, so a proxy would get the requests to ${server.url}, keys included; add 127.0.0.1 to NO_PROXY in the environment monad starts from`,
  );
  expect([server.paths(), met]).toEqual([[], []]);
  expect(JSON.parse(await run({ NO_PROXY: "127.0.0.1" }))).toMatchObject({ contextWindow: 29_491 });
  expect([server.paths(), met]).toEqual([LOOK, []]);
});
