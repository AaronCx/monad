import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { askForModels } from "../../src/native/catalog.ts";

/** The lists of models that a provider gives, for `monad model add` (decision record 0017). Only fakes are asked. */

setDefaultTimeout(30_000);

const servers: { stop: () => unknown }[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.stop();
  }
});

/** A program that answers what `answer` says, and keeps what it was asked. */
function serve(answer: (path: string, headers: Headers) => Response | Promise<Response>) {
  const asked: { what: string; headers: Headers }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch: ({ method, url, headers }) => {
      const { pathname, search } = new URL(url);
      asked.push({ what: `${method} ${pathname}${search}`, headers });
      return answer(pathname, headers);
    },
  });
  servers.push({ stop: () => server.stop(true) });
  return { url: `http://127.0.0.1:${server.port}/`, asked };
}
/** The company's own address, with this server in its place. */
const inPlaceOf = (url: string, own: string) => ((asked: string, init: RequestInit) => fetch(asked.replace(own, url), init)) as typeof fetch;
const KEY = "sk-test-0123456789abcdef";
const list = (...data: object[]) => Response.json({ data });

test("Anthropic: the key in its own header, the sizes from its list", async () => {
  const own = "https://api.anthropic.com/v1/";
  const { url, asked } = serve(() =>
    list(
      { type: "model", id: "claude-x", display_name: "Claude X", max_input_tokens: 1_000_000, max_tokens: 128_000, capabilities: { image_input: { supported: true }, batch: { supported: true } } },
      { type: "model", id: "claude-blind", capabilities: { image_input: { supported: false } } },
      { type: "model", id: "claude-old", display_name: "Claude Old", max_input_tokens: null, max_tokens: null, capabilities: null },
    ),
  );
  expect(await askForModels("anthropic", own.slice(0, -1), KEY, inPlaceOf(url, own))).toEqual({
    is: "models",
    baseURL: own.slice(0, -1),
    models: [
      { id: "claude-x", label: "Claude X", context: 1_000_000, output: 128_000, seesPictures: true },
      { id: "claude-blind", seesPictures: false },
      { id: "claude-old", label: "Claude Old" }, // Nobody says it of this one.
    ],
  });
  expect(asked.map(({ what, headers }) => [what, headers.get("x-api-key"), headers.get("anthropic-version"), headers.get("authorization")])).toEqual([
    ["GET /models?limit=1000", KEY, "2023-06-01", null],
  ]);
});

test("OpenAI: the newest first, and nothing that is for no chat", async () => {
  const own = "https://api.openai.com/v1/";
  const ids = ["gpt-old", "gpt-new", "text-embedding-3-small", "whisper-1", "gpt-4o-mini-tts", "gpt-image-1", "dall-e-3", "gpt-realtime", "gpt-4o-audio-preview", "omni-moderation-latest", "sora-2", "davinci-002", "gpt-4o-transcribe"];
  const { url, asked } = serve(() => list(...ids.map((id, index) => ({ id, object: "model", created: index, owned_by: "openai" }))));
  expect(await askForModels("openai", own.slice(0, -1), KEY, inPlaceOf(url, own))).toMatchObject({ models: [{ id: "gpt-new" }, { id: "gpt-old" }] });
  expect(asked.map(({ what, headers }) => [what, headers.get("authorization")])).toEqual([["GET /models", `Bearer ${KEY}`]]);
});

test("OpenRouter: the key is looked at first, since its list is for everybody, and only models with tools are offered", async () => {
  const own = "https://openrouter.ai/api/v1/";
  const tools = { supported_parameters: ["max_tokens", "tools"] };
  const { url, asked } = serve((path) =>
    path === "/key"
      ? Response.json({ data: { label: "sk-or-v1-abc...123", limit: null } })
      : list(
          { id: "z-ai/glm", name: "GLM", context_length: 200_000, top_provider: { context_length: 131_072, max_completion_tokens: 65_536 }, architecture: { modality: "text->text", input_modalities: ["text"] }, ...tools },
          { id: "anthropic/claude-x", name: "Claude X", context_length: 1_000_000, top_provider: { context_length: null, max_completion_tokens: null }, architecture: { input_modalities: ["text", "image", "file"] }, ...tools },
          { id: "anthropic/claude-x:batch", name: "Claude X (batch)", context_length: 1_000_000, ...tools },
          { id: "a/talks-only", name: "Talks", context_length: 8192, supported_parameters: ["max_tokens"] },
        ),
  );
  expect(await askForModels("openrouter", own.slice(0, -1), KEY, inPlaceOf(url, own))).toMatchObject({
    models: [
      { id: "z-ai/glm", label: "GLM", context: 131_072, output: 65_536, seesPictures: false },
      { id: "anthropic/claude-x", label: "Claude X", context: 1_000_000, seesPictures: true },
    ],
  });
  expect(asked.map(({ what }) => what)).toEqual(["GET /key", "GET /models"]);
  const refuses = serve((path) => (path === "/key" ? Response.json({ error: { message: `no such key ${KEY}` } }, { status: 401 }) : list()));
  expect(await askForModels("openrouter", own.slice(0, -1), KEY, inPlaceOf(refuses.url, own))).toEqual({ is: "refused" });
  expect(refuses.asked).toHaveLength(1);
  // Another server under that name may know nothing of the question about a key.
  const gateway = serve((path) => (path === "/v1/models" ? list({ id: "a/m", ...tools }) : new Response("no", { status: 404 })));
  expect(await askForModels("openrouter", `${gateway.url}v1`, KEY)).toMatchObject({ models: [{ id: "a/m" }] });
});

test("a server of the owner's: its list is under /v1 when the address does not say so, and no key goes there when there is none", async () => {
  const { url, asked } = serve((path) => (path === "/v1/models" ? list({ id: "local", max_model_len: 32_768 }, { id: "other" }) : new Response("no", { status: 404 })));
  const models = [{ id: "local", context: 32_768 }, { id: "other" }];
  expect(await askForModels("studio", url, undefined)).toEqual({ is: "models", baseURL: `${url}v1`, models });
  expect(await askForModels("studio", `${url}v1`, undefined)).toEqual({ is: "models", baseURL: `${url}v1`, models });
  expect(await askForModels("studio", `${url}v2`, undefined)).toEqual({ is: "strange" });
  expect(asked.map(({ what, headers }) => [what, headers.get("authorization")])).toEqual([["GET /v1/models", null], ["GET /v1/models", null], ["GET /v2/models", null]]);
  const flat = serve((path) => (path === "/models" ? list({ id: "m" }) : new Response("no", { status: 404 })));
  expect(await askForModels("studio", flat.url, undefined)).toMatchObject({ baseURL: flat.url, models: [{ id: "m" }] });
});

test("what is no model's name, or has the key in it, is left out", async () => {
  const { url } = serve(() => list({ id: "good/model:1" }, { id: "a b" }, { id: "\u001b[2J" }, { id: 7 }, { id: "x".repeat(300) }, { id: `echo-${KEY}` }, { id: "sk-0123456789abcdef0123" }, { id: "good/model:1" }));
  expect(await askForModels("studio", `${url}v1`, KEY)).toMatchObject({ models: [{ id: "good/model:1" }] });
  // A key of nobody's form is known because it is the one that was given.
  const own = serve(() => list({ id: "echo-my-house-key" }, { id: "m" }));
  expect(await askForModels("studio", `${own.url}v1`, "my-house-key")).toMatchObject({ models: [{ id: "m" }] });
});

test("a llama.cpp and a vLLM can call a model by its path, of which only the last part is offered", async () => {
  const at = (owned_by: string, hasVersion = true) =>
    serve((path) => (path === "/v1/models" ? list({ id: "/Users/somebody/models/small.gguf", owned_by }, { id: "org/small", owned_by }) : path === "/version" && hasVersion ? Response.json({ version: "0.35.0" }) : new Response("no", { status: 404 })));
  const offered = async ({ url }: { url: string }) => {
    const offer = await askForModels("pc", `${url}v1`, KEY);
    return offer.is === "models" ? offer.models.map(({ id }) => id) : offer;
  };
  expect(await offered(at("llamacpp"))).toEqual(["small.gguf", "org/small"]);
  expect(await offered(at("vllm"))).toEqual(["small.gguf", "org/small"]);
  // A gateway that lets the chat through alone would not know the short name, and nobody else says what a short one does.
  expect(await offered(at("vllm", false))).toEqual(["/Users/somebody/models/small.gguf", "org/small"]);
  expect(await offered(at("somebody"))).toEqual(["/Users/somebody/models/small.gguf", "org/small"]);
});

test("a list that comes packed is not unpacked, but for one of a company's own", async () => {
  const packed = () => new Response(Bun.gzipSync(JSON.stringify({ data: [{ id: "m" }] })), { headers: { "content-encoding": "gzip" } });
  const { url, asked } = serve(packed);
  expect(await askForModels("studio", `${url}v1`, undefined)).toEqual({ is: "strange" });
  expect(asked[0]?.headers.get("accept-encoding")).toBe("identity");
  expect(await askForModels("anthropic", "https://api.anthropic.com/v1", KEY, inPlaceOf(`${url}v1`, "https://api.anthropic.com/v1"))).toMatchObject({ models: [{ id: "m" }] });
});

test("a label with the key in it is left out", async () => {
  const { url } = serve(() => list({ id: "one", name: `for ${KEY}` }, { id: "two", name: "Two" }, { id: "three", name: "sk-0123456789abcdef0123" }));
  const { models } = (await askForModels("studio", `${url}v1`, KEY)) as Extract<Awaited<ReturnType<typeof askForModels>>, { is: "models" }>;
  expect(models).toEqual([{ id: "one" }, { id: "two", label: "Two" }, { id: "three" }]);
  const own = serve(() => list({ id: "m", name: "my-house-key" }));
  expect(await askForModels("studio", `${own.url}v1`, "my-house-key")).toMatchObject({ models: [{ id: "m" }] });
  expect(JSON.stringify(await askForModels("studio", `${own.url}v1`, "my-house-key"))).not.toContain("my-house-key");
});

test("models with the tag of Ollama's own company are not offered, but where a company's own list has them", async () => {
  const { url } = serve(() => list({ id: "gpt-oss:20b-cloud", supported_parameters: ["tools"] }, { id: "big:cloud", supported_parameters: ["tools"] }, { id: "qwen3:8b", supported_parameters: ["tools"] }));
  expect(await askForModels("studio", `${url}v1`, KEY)).toMatchObject({ models: [{ id: "qwen3:8b" }] });
  const own = (await askForModels("openrouter", "https://openrouter.ai/api/v1", KEY, inPlaceOf(`${url}v1`, "https://openrouter.ai/api/v1"))) as { models: object[] };
  expect(own.models).toHaveLength(3);
});

test("what else can come back", async () => {
  const see = async (answer: () => Response | Promise<Response>, limitMs?: number) => await askForModels("studio", `${serve(answer).url}v1`, KEY, undefined, limitMs);
  expect(await see(() => new Response("who are you", { status: 401 }))).toEqual({ is: "refused" });
  expect(await see(() => new Response("no", { status: 403 }))).toEqual({ is: "refused" });
  expect(await see(() => new Response("no", { status: 503 }))).toEqual({ is: "strange", status: 503 });
  expect(await see(() => new Response("<html>"))).toEqual({ is: "strange" });
  expect(await see(() => Response.json({ data: "none" }))).toEqual({ is: "strange" });
  const elsewhere = serve(() => list({ id: "m" }));
  expect(await see(() => Response.redirect(`${elsewhere.url}v1/models`))).toEqual({ is: "strange" });
  expect(elsewhere.asked).toEqual([]); // The key would have gone along.
  expect(await see(() => new Promise<Response>(() => {}), 200)).toEqual({ is: "off" });
  const gone = serve(() => list());
  servers.pop()?.stop();
  expect(await askForModels("studio", gone.url, undefined)).toEqual({ is: "off" });
  expect(await see(() => new Response(new ReadableStream({ pull: async (to) => { to.enqueue(new Uint8Array(1024 * 1024).fill(32)); await Bun.sleep(0); } })))).toEqual({ is: "strange" });
});
