import { describe, expect, test } from "bun:test";
import { networkInterfaces } from "node:os";
import {
  BACKEND_META_KEY,
  BackendIdSchema,
  type BackendSpec,
  isHereUrl,
  isLoopbackUrl,
  ListSessionsResponseSchema,
  modelInId,
  parseBackendId,
  PermissionResolvedBySchema,
  POLICY_META_KEY,
  safeBaseUrl,
  SessionRecordSchema,
  StoredSessionRecordSchema,
} from "../src/index.ts";

const COMPATIBLE = { kind: "native", provider: "openai-compatible" } as const;

const VALID: [string, BackendSpec][] = [
  ["claude-acp", { kind: "claude-acp" }],
  ["codex-acp", { kind: "codex-acp" }],
  ["opencode-acp", { kind: "opencode-acp" }],
  [
    "native:openai-compatible/qwen-coder@http://127.0.0.1:8080/v1",
    { ...COMPATIBLE, model: "qwen-coder", baseURL: "http://127.0.0.1:8080/v1" },
  ],
  [
    "native:openai-compatible/Qwen/Qwen3.5-9B@http://host.docker.internal:8080/v1",
    { ...COMPATIBLE, model: "Qwen/Qwen3.5-9B", baseURL: "http://host.docker.internal:8080/v1" },
  ],
  ["native:openai-compatible/qwen3.5:9b-q4_K_M", { ...COMPATIBLE, model: "qwen3.5:9b-q4_K_M" }],
  ["native:anthropic/claude@2025", { kind: "native", provider: "anthropic", model: "claude@2025" }],
  ["native:openai/gpt-x", { kind: "native", provider: "openai", model: "gpt-x" }],
  // A provider is a short name of the owner's (decision record 0017).
  ["native:openrouter/anthropic/claude-x", { kind: "native", provider: "openrouter", model: "anthropic/claude-x" }],
  ["native:my-pc2/qwen3:8b", { kind: "native", provider: "my-pc2", model: "qwen3:8b" }],
  [`native:0${"p".repeat(31)}/x`, { kind: "native", provider: `0${"p".repeat(31)}`, model: "x" }],
  ["native:openai-compatible/a@b@https://h/v1", { ...COMPATIBLE, model: "a@b", baseURL: "https://h/v1" }],
  ["claude-local:ollama/qwen3:8b", { kind: "claude-local", provider: "ollama", model: "qwen3:8b" }],
  ["claude-local:my-pc2/unsloth/Qwen3-8B@q4_k_m", { kind: "claude-local", provider: "my-pc2", model: "unsloth/Qwen3-8B@q4_k_m" }],
  [`native:openai/${"m".repeat(200)}`, { kind: "native", provider: "openai", model: "m".repeat(200) }],
];

const INVALID = [
  "native:openai/gpt-x@https://gateway.example/v1",
  "native:anthropic/claude@https://gateway.example/v1",
  "native:openai-compatible/m@http://127.0.0.1:8080",
  "native:openai-compatible/m@http://u:p@h/v1",
  "native:openai-compatible/m@HTTP://u:p@h/v1",
  "native:openai-compatible/m@http://h/v1?key=x",
  "native:openai-compatible/m@http://h/v1?",
  "native:openai-compatible/m@http://h/v1#f",
  "native:openai-compatible/m@http://h\\v1",
  "native:openai-compatible/m@http://h/v1\n",
  "native:openai-compatible/@http://h/v1",
  "native:Gemini/x",
  "native:-pc/x",
  "native:my pc/x",
  "native:my_pc/x",
  "native:pc.example/x",
  "native:pc\n/x",
  "native:p\u00e9/x",
  `native:${"p".repeat(33)}/x`,
  // Only openai-compatible has an address in an id.
  "native:pc/x@http://127.0.0.1:8080/v1",
  "native:openai-compatible/",
  "native:openai-compatible/a b",
  "native:openai-compatible/a\u0007b",
  "native:openai-compatible/a\ufeffb",
  "native:openai-compatible/a\ufb01\ufeffb",
  `native:openai/${"m".repeat(201)}`,
  "native:/x",
  "native:x",
  "native:",
  "NATIVE:openai/x",
  "codex",
  "codex-acp/gpt",
  "Codex-acp",
  "opencode",
  "opencode-acp/openai/gpt-6",
  "claude-local",
  "claude-local:ollama",
  "claude-local:ollama/",
  "claude-local:my pc/x",
  "claude-local:ollama/qwen 3",
  "claude-local:openai-compatible/m@http://127.0.0.1:8080/v1",
  "claude-local:ollama/m@http://127.0.0.1:11434/v1",
  " claude-acp",
  "",
];

describe("backend ids", () => {
  test.each(VALID)("%s parses", (id, spec) => {
    expect(parseBackendId(id)).toEqual(spec);
    expect(BackendIdSchema.parse(id)).toBe(id);
  });

  test.each(INVALID)("%p is refused by the parser and the schema", (id) => {
    expect(parseBackendId(id)).toBeUndefined();
    const result = BackendIdSchema.safeParse(id);
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toStartWith('expected "claude-acp", "codex-acp", "opencode-acp", "claude-local:<provider>/<model>" or "native:<provider>/<model>[@<base url>]"');
  });

  test("the model of an id that names one", () => {
    expect(["native:openai-compatible/qwen@http://127.0.0.1:8080/v1", "claude-local:ollama/qwen3:8b", "claude-acp", "nothing"].map(modelInId)).toEqual(["qwen", "qwen3:8b", undefined, undefined]);
  });

  test("a base URL that only needs respelling is named in its canonical form", () => {
    const message = (id: string) => BackendIdSchema.safeParse(id).error?.issues[0]?.message ?? "";
    expect(message("native:openai-compatible/m@http://127.0.0.1:8080")).toEndWith(
      "write the base URL as http://127.0.0.1:8080/",
    );
    expect(message("native:openai-compatible/m@http://H\\v1")).toEndWith("as http://h/v1");
    // A URL that could never be accepted is not repeated back: it may hold a password.
    expect(message("native:openai-compatible/m@http://u:hunter2@h")).not.toContain("hunter2");
  });
});

describe("base URLs", () => {
  test("only a canonical http(s) URL with nothing secret in it is safe", () => {
    for (const url of ["http://127.0.0.1:8080/v1", "https://api.example/v1", "http://[::1]:8080/"]) {
      expect(safeBaseUrl(url)).toBe(url);
    }
    for (const url of ["ftp://h/", "file:///etc/passwd", "h/v1", "http://h:80/", "http://127.1/", ""]) {
      expect(safeBaseUrl(url)).toBeUndefined();
    }
  });

  test("isLoopbackUrl", () => {
    for (const host of ["localhost", "127.0.0.1", "127.0.0.2", "[::1]"]) {
      expect(isLoopbackUrl(`http://${host}:8080/v1`)).toBe(true);
    }
    for (const host of ["host.docker.internal", "10.0.0.1", "127.0.0.1.example", "localhost.example", "[::2]"]) {
      expect(isLoopbackUrl(`http://${host}:8080/v1`)).toBe(false);
    }
    expect(isLoopbackUrl("http://u@localhost/")).toBe(false);
  });

  test("isHereUrl: loopback and what stands for every address of the computer, and no other of its addresses", () => {
    for (const host of ["localhost", "127.0.0.1", "127.0.0.2", "[::1]", "0.0.0.0", "[::]"]) {
      expect({ host, here: isHereUrl(`http://${host}:8080/v1`) }).toEqual({ host, here: true });
    }
    const own = Object.values(networkInterfaces()).flatMap((all = []) => all.filter(({ internal }) => !internal));
    const addresses = own.map(({ address, family }) => (family === "IPv6" ? `[${address}]` : address));
    for (const host of [...addresses, "192.0.2.7", "[2001:db8::7]", "[::2]", "0.0.0.1", "0.0.0.0.example", "pc.local"]) {
      expect({ host, here: isHereUrl(`http://${host}:8080/v1`) }).toEqual({ host, here: false });
    }
    expect(isHereUrl("http://u@0.0.0.0/")).toBe(false);
  });
});

describe("stored backend ids", () => {
  const now = new Date().toISOString();
  const record = {
    id: Bun.randomUUIDv7(),
    cwd: "/tmp/repo",
    backend: "later:future/x",
    mode: "interactive",
    status: "idle",
    createdAt: now,
    updatedAt: now,
  };

  test("an id this monad cannot run reads back and lists, but is not a valid new record", () => {
    expect(StoredSessionRecordSchema.parse(record).backend).toBe("later:future/x");
    expect(ListSessionsResponseSchema.safeParse({ sessions: [record] }).success).toBe(true);
    expect(SessionRecordSchema.safeParse(record).success).toBe(false);
  });
});

test("the extension keys and the sandbox resolver are the documented ones", () => {
  expect(BACKEND_META_KEY).toBe("monad.sh/backend");
  expect(POLICY_META_KEY).toBe("monad.sh/policy");
  expect(PermissionResolvedBySchema.parse("policy:sandbox")).toBe("policy:sandbox");
});
