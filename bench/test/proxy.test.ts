import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type CountingProxy, type OpenTrial, normalize, readCount, startProxy } from "../proxy.ts";
import type { Upstream } from "../lib/server.ts";
import { type FakeLlama, busySlot, startFakeLlama } from "./fake-llama.ts";

let llama: FakeLlama;
let proxy: CountingProxy;
let trial: OpenTrial;

let upstream: Upstream | undefined;
const open = (url: string, timeoutSec = 600, oneAtATime = true) => {
  upstream = { url: new URL(url) };
  proxy = startProxy({
    upstream: () => upstream,
    port: 0,
    model: "test-model",
    settings: { temperature: 0.6, top_p: 0.95 },
    maxOutputTokens: 8192,
    oneAtATime,
  });
  trial = proxy.open(timeoutSec);
};
beforeEach(() => {
  llama = startFakeLlama();
  open(llama.url);
});
afterEach(async () => {
  await proxy.stop();
  llama.stop();
});

const post = (body: object, path = "chat/completions", init: RequestInit = {}, base = trial.path) =>
  fetch(`http://127.0.0.1:${proxy.port}${base}/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer something" },
    body: JSON.stringify({ model: "harness/name", messages: [{ role: "user", content: "a question" }], ...body }),
    ...init,
  });
const until = async (done: () => boolean) => {
  for (let i = 0; i < 400 && !done(); i++) await Bun.sleep(10);
  expect(done()).toBe(true);
};
const nothingWrong = {
  ...{ uncounted: 0, refused: 0, failed: 0, server_down: 0, down_at_end: 0, open_at_end: 0, late: 0 },
  ...{ queued: 0, queue_ms: 0 },
};

describe("counting", () => {
  test("adds up chat answers, whether streamed and whether the client asked for usage", async () => {
    llama.next({ prompt: 1000, cached: 0, output: 50 });
    llama.next({ prompt: 1100, cached: 1000, output: 7 });
    llama.next({ prompt: 1200, cached: 1100, output: 3 });
    expect(await (await post({})).json()).toMatchObject({ usage: { prompt_tokens: 1000 } });
    const asked = await (await post({ stream: true, stream_options: { include_usage: true } })).text();
    expect(asked).toContain('"usage":{"completion_tokens":7');
    // This client gets no usage object, only llama-server's timings.
    const notAsked = await (await post({ stream: true })).text();
    expect(notAsked).not.toContain('"usage":{');
    expect(notAsked.endsWith("data: [DONE]\n\n")).toBe(true);
    expect(await trial.close()).toEqual({
      requests: 3,
      input_tokens: 3300,
      cached_tokens: 2100,
      output_tokens: 60,
      ...nothingWrong,
    });
  });

  test("adds up the Responses API, streamed and not", async () => {
    llama.next({ prompt: 500, cached: 100, output: 20 });
    llama.next({ prompt: 600, cached: 500, output: 30 });
    await (await post({ input: "hi" }, "responses")).json();
    const stream = await (await post({ input: "hi", stream: true }, "responses")).text();
    expect(stream).toContain("event: response.completed");
    expect(await trial.close()).toEqual({
      requests: 2,
      input_tokens: 1100,
      cached_tokens: 600,
      output_tokens: 50,
      ...nothingWrong,
    });
  });

  test("passes a stream on as it arrives, not at the end", async () => {
    llama.next({ prompt: 1, cached: 0, output: 1, ending: "hang" });
    const reader = (await post({ stream: true })).body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('"role":"assistant"');
    await reader.cancel();
  });

  test("ends a stream after its last line, also when the server holds the connection open", async () => {
    llama.next({ prompt: 70, cached: 0, output: 5, ending: "linger" });
    const text = await (await post({ stream: true })).text();
    expect(text.endsWith("data: [DONE]\n\n")).toBe(true);
    await until(() => llama.dropped === 1);
    expect(await trial.close()).toMatchObject({ input_tokens: 70, output_tokens: 5, ...nothingWrong });
  });

  test("counts a complete answer also when the client hangs up on its last event", async () => {
    llama.next({ prompt: 70, cached: 0, output: 5, ending: "linger" });
    const client = new AbortController();
    const reader = (await post({ stream: true }, "chat/completions", { signal: client.signal })).body!.getReader();
    let text = "";
    while (!text.includes("[DONE]")) text += new TextDecoder().decode((await reader.read()).value);
    client.abort();
    await until(() => llama.dropped === 1);
    expect(await trial.close()).toMatchObject({ input_tokens: 70, output_tokens: 5, uncounted: 0 });
  });

  test("a missing cached count is unknown, the rest still counts", () => {
    expect(readCount({ usage: { prompt_tokens: 5, completion_tokens: 2 } })).toEqual({
      input: 5,
      output: 2,
      cached: null,
    });
    expect(readCount({ usage: null })).toBeUndefined();
    expect(readCount({ usage: { prompt_tokens: "5", completion_tokens: 2 } })).toBeUndefined();
    expect(readCount({ choices: [] })).toBeUndefined();
  });

  test("keeps no text", async () => {
    await (await post({ stream: true })).text();
    const usage = await trial.close();
    for (const value of Object.values(usage)) expect(typeof value).toBe("number");
  });
});

describe("a harness that goes away", () => {
  for (const stream of [true, false]) {
    test(`counts what the server had done (${stream ? "streamed" : "not streamed"})`, async () => {
      llama.slots = [busySlot(300, 4000, 25)];
      llama.next({ prompt: 9999, cached: 0, output: 9999, ending: "hang" });
      const client = new AbortController();
      const request = post({ stream }, "chat/completions", { signal: client.signal }).catch(() => undefined);
      await until(() => llama.requests.length === 1);
      if (stream) await request;
      client.abort();
      await request;
      await until(() => llama.dropped === 1);
      expect(await trial.close()).toMatchObject({
        requests: 1,
        input_tokens: 4300,
        cached_tokens: 4000,
        output_tokens: 25,
        ...nothingWrong,
      });
    });
  }

  test("is unknown, not zero, when the server cannot tell", async () => {
    await (await post({})).json();
    llama.next({ prompt: 9999, cached: 0, output: 9999, ending: "hang" });
    const request = post({ stream: true });
    await request;
    // The trial ends with the request still running.
    expect(await trial.close()).toEqual({
      requests: 2,
      input_tokens: null,
      cached_tokens: null,
      output_tokens: null,
      ...nothingWrong,
      uncounted: 1,
      open_at_end: 1,
    });
    await until(() => llama.dropped === 1);
  });

  test("is unknown with two requests in flight, because a slot has no name", async () => {
    await trial.close();
    await proxy.stop();
    // Only when requests are passed on together, which the proxy does not do by default.
    open(llama.url, 600, false);
    llama.slots = [busySlot(1, 1, 1)];
    for (let i = 0; i < 2; i++) {
      llama.next({ prompt: 1, cached: 0, output: 1, ending: "hang" });
      await post({ stream: true });
    }
    expect(await trial.close()).toMatchObject({ requests: 2, input_tokens: null, uncounted: 2 });
  });
});

describe("a server in trouble", () => {
  test("unreachable", async () => {
    llama.stop();
    expect((await post({})).status).toBe(502);
    expect(await trial.close()).toMatchObject({ requests: 1, server_down: 1 });
  });

  test("still loading", async () => {
    llama.next({ prompt: 1, cached: 0, output: 1, status: 503 });
    expect((await post({})).status).toBe(503);
    expect(await trial.close()).toMatchObject({ requests: 1, server_down: 1, refused: 0, uncounted: 0 });
  });

  test("gone in the middle of a stream", async () => {
    llama.next({ prompt: 1, cached: 0, output: 1, ending: "die" });
    await post({ stream: true })
      .then((answer) => answer.text())
      .catch(() => undefined);
    expect(await trial.close()).toMatchObject({ requests: 1, server_down: 1, uncounted: 1, input_tokens: null });
  });

  test("an error after generating is not an outage, but its tokens are unknown", async () => {
    llama.next({ prompt: 1, cached: 0, output: 1, ending: "error" });
    llama.next({ prompt: 1, cached: 0, output: 1, status: 500 });
    await (await post({ stream: true })).text();
    await (await post({})).text();
    expect(await trial.close()).toMatchObject({ requests: 2, failed: 2, server_down: 0, uncounted: 2 });
  });

  test("a failed computation is an outage, also when it comes with the status of any other error", async () => {
    llama.next({ prompt: 1, cached: 0, output: 1, status: 500, ending: "compute-error" });
    llama.next({ prompt: 1, cached: 0, output: 1, ending: "compute-error" });
    expect((await post({})).status).toBe(500);
    await (await post({ stream: true })).text();
    expect(await trial.close()).toMatchObject({ requests: 2, failed: 0, server_down: 2, down_at_end: 2, uncounted: 2 });
  });

  test("a refused request costs nothing and is passed on", async () => {
    llama.next({ prompt: 1, cached: 0, output: 1, status: 400 });
    const answer = await post({});
    expect(answer.status).toBe(400);
    expect(await answer.text()).toContain("exceed_context_size_error");
    expect(await trial.close()).toMatchObject({ requests: 1, refused: 1, uncounted: 0, input_tokens: 0 });
  });
});

describe("a server that a server command manages", () => {
  test("gets its key in a header, at the address it has now", async () => {
    const other = startFakeLlama();
    upstream = { url: new URL(llama.url), key: "key-1" };
    await (await post({})).json();
    expect(llama.headers!.get("authorization")).toBe("Bearer key-1");
    upstream = { url: new URL(other.url), key: "key-2" };
    await (await post({})).json();
    expect(other.headers!.get("authorization")).toBe("Bearer key-2");
    expect(llama.requests).toHaveLength(1);
    other.stop();
  });

  test("is not asked while it is not ready", async () => {
    upstream = undefined;
    const answer = await post({});
    expect(answer.status).toBe(503);
    expect(await answer.text()).toContain("not ready");
    expect(llama.requests).toHaveLength(0);
    expect(await trial.close()).toMatchObject({ requests: 1, server_down: 1, down_at_end: 1 });
  });
});

describe("how the trial's requests ended", () => {
  const loading = { prompt: 1, cached: 0, output: 1, status: 503 };
  const ask = async (stream = false) => (await post({ stream })).text();

  test("an outage the harness got past is not at the end, however the next answer looks", async () => {
    for (const next of [{}, { status: 400 }]) {
      llama.next(loading);
      llama.next({ prompt: 1, cached: 0, output: 1, ...next });
      await ask();
      await ask(next.status === undefined);
      expect(await trial.close()).toMatchObject({ requests: 2, server_down: 1, down_at_end: 0, open_at_end: 0 });
      trial = proxy.open(600);
    }
  });

  test("an outage the harness did not get past is", async () => {
    await ask();
    for (const next of [loading, { prompt: 1, cached: 0, output: 1, status: 500 }]) llama.next(next);
    await ask();
    await ask();
    expect(await trial.close()).toMatchObject({ requests: 3, server_down: 1, failed: 1, down_at_end: 1, open_at_end: 2 });
  });

  test("a request that the server was working on when the trial ended shows that it was back", async () => {
    llama.next(loading);
    await ask();
    llama.slots = [busySlot(300, 4000, 25)];
    llama.next({ prompt: 1, cached: 0, output: 1, ending: "hang" });
    await post({ stream: true });
    expect(await trial.close()).toMatchObject({ server_down: 1, down_at_end: 0, open_at_end: 0 });
  });
});

describe("one trial at a time", () => {
  test("a trial's path dies with it, and the next one starts at zero", async () => {
    await (await post({})).json();
    const old = trial;
    expect((await old.close()).requests).toBe(1);
    trial = proxy.open(600);
    expect((await post({}, "chat/completions", {}, old.path)).status).toBe(410);
    expect((await post({}, "chat/completions", {}, "/t/00/v1")).status).toBe(404);
    expect(llama.requests).toHaveLength(1);
    expect(await old.close()).toMatchObject({ requests: 1, late: 1 });
    expect(await trial.close()).toMatchObject({ requests: 0, late: 0 });
  });

  test("two at once is an error", () => {
    expect(() => proxy.open(600)).toThrow("open already");
  });

  test("the time limit ends it even if nobody closes it", async () => {
    await trial.close();
    trial = proxy.open(0.2);
    llama.next({ prompt: 1, cached: 0, output: 1, ending: "hang" });
    const request = post({ stream: false });
    await until(() => llama.dropped === 1);
    expect((await request).status).toBe(502);
    expect((await post({})).status).toBe(410);
  });
});

describe("one request of a trial at a time", () => {
  const hangThenAsk = async () => {
    llama.next({ prompt: 1, cached: 0, output: 1, ending: "hang" });
    const client = new AbortController();
    const first = post({ stream: true }, "chat/completions", { signal: client.signal }).catch(() => undefined);
    await until(() => llama.requests.length === 1);
    await first;
    const second = post({}).then((answer) => answer.status);
    await Bun.sleep(150);
    return { client, second };
  };

  test("the second waits until the first is done, and the waiting is counted", async () => {
    const { client, second } = await hangThenAsk();
    expect(llama.requests).toHaveLength(1);
    client.abort();
    expect(await second).toBe(200);
    expect(llama.requests).toHaveLength(2);
    const usage = await trial.close();
    expect(usage).toMatchObject({ requests: 2, queued: 1 });
    expect(usage.queue_ms).toBeGreaterThanOrEqual(140);
  });

  test("not when it is turned off", async () => {
    await trial.close();
    await proxy.stop();
    open(llama.url, 600, false);
    const { client, second } = await hangThenAsk();
    expect(llama.requests).toHaveLength(2);
    expect(await second).toBe(200);
    client.abort();
    expect(await trial.close()).toMatchObject({ requests: 2, queued: 0, queue_ms: 0 });
  });

  test("a request that waits when the trial ends never reaches the server", async () => {
    const { second } = await hangThenAsk();
    await trial.close();
    expect(await second).toBe(410);
    expect(llama.requests).toHaveLength(1);
    expect(await trial.close()).toMatchObject({ requests: 1, queued: 1, late: 1 });
  });
});

describe("the same request for every harness", () => {
  const options = { model: "m", settings: { temperature: 0.6, top_k: 20 }, maxOutputTokens: 8192 };

  test("sets model, sampling and output limit, and drops what a harness chose", () => {
    const body = {
      model: "other",
      messages: ["kept"],
      tools: ["kept"],
      stop: ["kept"],
      temperature: 0,
      top_p: 0.1,
      seed: 1,
      reasoning_effort: "none",
      chat_template_kwargs: { enable_thinking: false },
      max_completion_tokens: 64000,
    };
    expect(normalize(body, "chat/completions", options)).toEqual({
      model: "m",
      messages: ["kept"],
      tools: ["kept"],
      stop: ["kept"],
      temperature: 0.6,
      top_k: 20,
      max_tokens: 8192,
    });
    expect(body.temperature).toBe(0);
  });

  test("sets the reasoning effort and thinking budget of the model file, in the field of each API", () => {
    const settings = { temperature: 0.6, reasoning_effort: "high", thinking_budget_tokens: 4096 };
    const asked = { reasoning_effort: "none", reasoning: { effort: "low", summary: "auto" }, thinking: { type: "disabled" } };
    expect(normalize(asked, "chat/completions", { ...options, settings })).toEqual({
      model: "m",
      temperature: 0.6,
      reasoning_effort: "high",
      thinking_budget_tokens: 4096,
      max_tokens: 8192,
    });
    expect(normalize(asked, "responses", { ...options, settings })).toEqual({
      model: "m",
      temperature: 0.6,
      reasoning: { effort: "high" },
      thinking_budget_tokens: 4096,
      max_output_tokens: 8192,
    });
    // Whatever name the file uses, a harness's own value of it goes.
    expect(normalize({ custom_knob: 1 }, "chat/completions", { ...options, settings: { custom_knob: 2 } })).toMatchObject({
      custom_knob: 2,
    });
  });

  test("adds the limit where a harness has none, in the field of its API, and keeps a lower one", () => {
    expect(normalize({ input: "x" }, "responses", options)).toMatchObject({ max_output_tokens: 8192 });
    expect(normalize({ max_tokens: 100 }, "chat/completions", options)).toMatchObject({ max_tokens: 100 });
  });

  test("is what reaches the server, without the client's headers", async () => {
    await (await post({ temperature: 0, max_tokens: 99999 })).json();
    expect(llama.requests[0]).toMatchObject({ model: "test-model", temperature: 0.6, top_p: 0.95, max_tokens: 8192 });
    expect(llama.headers!.get("authorization")).toBeNull();
  });

  test("refuses what it cannot count", async () => {
    expect((await post({}, "completions")).status).toBe(404);
    expect((await post({}, "embeddings")).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${proxy.port}${trial.path}/models`)).status).toBe(200);
    expect(llama.requests).toHaveLength(0);
    expect(await trial.close()).toMatchObject({ requests: 2, refused: 2 });
  });
});
