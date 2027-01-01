import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  APP_CAPABILITIES,
  BackendStateSchema,
  AgreeToProviderSchema,
  ChangeOptionsSchema,
  EventRecordSchema,
  FolderLevelSchema,
  FolderRefSchema,
  MachineBackendSchema,
  MachineResponseSchema,
  NewPromptSchema,
  NewSessionSchema,
  OptionsChangedPayloadSchema,
  PROMPT_TEXT_MAX_BYTES,
  ProjectListSchema,
  PromptReceiptSchema,
  QueueNewsSchema,
  QueueSchema,
  QueueWithSignaturesSchema,
  SessionOptionsSchema,
  SessionSummarySchema,
} from "../src/index.ts";

test("only the opt-in queue shape carries a signature record for each waiting message", () => {
  const base = { sessionId: "01a2828f-ee81-7000-82f0-a9a7b63225da", held: true };
  const item = { id: "m1", queuedAt: "t" };
  const prompt = { ...item, text: "waiting", deviceId: null };
  const plain = { ...base, prompts: [prompt] };
  const detail = { ...base, prompts: [{ ...prompt, signatureRecorded: false, permissions: "ask" as const }] };
  expect(QueueSchema.parse(plain)).toEqual(plain);
  expect(QueueSchema.safeParse(detail).success).toBe(false);
  expect(QueueWithSignaturesSchema.parse(detail)).toEqual(detail);
  expect(QueueWithSignaturesSchema.safeParse(plain).success).toBe(false);
  expect(QueueWithSignaturesSchema.safeParse({ ...base, prompts: [{ ...prompt, signatureRecorded: "false", permissions: "ask" }] }).success).toBe(false);
  expect(QueueWithSignaturesSchema.safeParse({ ...base, prompts: [{ ...prompt, signatureRecorded: true }] }).success).toBe(false);
  expect(QueueWithSignaturesSchema.safeParse({ ...base, prompts: [{ ...prompt, signatureRecorded: true, permissions: "all" }] }).success).toBe(false);
  expect(QueueWithSignaturesSchema.safeParse({ ...detail, reason: "unsigned" }).success).toBe(false);
  expect(QueueNewsSchema.safeParse(plain).success).toBe(false);
  expect(QueueNewsSchema.safeParse({ ...base, prompts: [{ ...item, signatureRecorded: false }] }).success).toBe(false);
});

test("both queue shapes say of the words of a denial that they are that, and never that a message is not (details-v1)", () => {
  const base = { sessionId: "01a2828f-ee81-7000-82f0-a9a7b63225da", held: true };
  const prompt = { id: "m1", text: "use the trash", queuedAt: "t", deviceId: null };
  const signature = { signatureRecorded: true, permissions: "ask" as const };
  for (const [shape, more] of [[QueueSchema, {}], [QueueWithSignaturesSchema, signature]] as const) {
    const words = { ...base, prompts: [{ ...prompt, ...more, withDenial: true }] };
    expect<unknown>(shape.parse(words)).toEqual(words);
    expect(shape.safeParse({ ...base, prompts: [{ ...prompt, ...more, withDenial: false }] }).success).toBe(false);
  }
});

test("a held queue says in one of four words what it waits for, and an older monadd in none (details-v1)", () => {
  const base = { sessionId: "01a2828f-ee81-7000-82f0-a9a7b63225da", held: true };
  for (const shape of [QueueSchema, QueueWithSignaturesSchema, QueueNewsSchema]) {
    expect(shape.safeParse({ ...base, prompts: [] }).success).toBe(true);
    for (const heldFor of ["message", "choice", "asking", "switch"] as const) {
      expect(shape.parse({ ...base, heldFor, prompts: [] })).toEqual({ ...base, heldFor, prompts: [] });
    }
    expect(shape.safeParse({ ...base, heldFor: "option", prompts: [] }).success).toBe(false);
  }
});

/**
 * The bodies of milestone 3b's routes against the phone's own types (ios/MonadKit/Sources/MonadKit/API/Shapes.swift):
 * what monadd sends must decode there (every field that is not optional, not null; nothing it does not know), and
 * what the phone's encoder sends (sorted keys, an optional that is nil left out) must parse here.
 */

/** Each field of a Swift type: true when it is not optional there, so it must be there and not null. */
const SWIFT: Record<string, Record<string, boolean>> = {
  Project: { id: true, name: true, branch: false, hasChanges: false, lastSessionAt: false, folder: false },
  // The app skips harness, hint, version, receiver, provider, modes, readsUnasked and seesPictures until its build that shows them.
  Backend: { id: true, name: true, state: true, models: false, harness: false, hint: false, version: false, receiver: false, provider: false, modes: false, readsUnasked: false, seesPictures: false },
  ModelChoice: { id: true, name: true, description: false, efforts: false, seesPictures: false },
  PromptReceipt: { id: true, state: true },
  SessionOptions: { models: true, model: false, effort: false },
};

function expectSwiftReads(type: string, value: unknown): void {
  const fields = SWIFT[type] as Record<string, boolean>;
  const object = value as Record<string, unknown>;
  for (const [name, needed] of Object.entries(fields)) {
    if (needed) {
      expect({ type, name, present: object[name] !== undefined && object[name] !== null }).toEqual({ type, name, present: true });
    }
  }
  for (const name of Object.keys(object)) {
    expect({ type, name, known: name in fields }).toEqual({ type, name, known: true });
  }
}

describe("the shapes of milestone 3b, as the phone reads and sends them", () => {
  test("what monadd answers", () => {
    const list = ProjectListSchema.parse({
      projects: [{ id: "01a2828f-ee81-7000-82f0-a9a7b63225da", name: "monad", branch: null, hasChanges: null, lastSessionAt: null, folder: null }],
      areas: [],
      recent: [],
    });
    for (const project of list.projects) {
      expectSwiftReads("Project", project);
    }
    const backend = MachineBackendSchema.parse({
      id: "claude-acp",
      name: "Claude",
      state: "unknown",
      models: [{ id: "opus", name: "Opus", efforts: ["low", "high"] }, { id: "haiku", name: "Haiku" }],
    });
    expectSwiftReads("Backend", backend);
    for (const model of backend.models ?? []) {
      expectSwiftReads("ModelChoice", model);
    }
    expect(
      MachineResponseSchema.parse({
        id: "a8b0c2a4-3f1e-4b7a-9a51-2c4d1d5e6f70",
        name: "Build box",
        platform: "darwin",
        version: "0.1.0",
        capabilities: ["start-v1"],
        backends: [backend],
      }).backends,
    ).toHaveLength(1);
    expectSwiftReads("PromptReceipt", PromptReceiptSchema.parse({ id: "m1", state: "queued" }));
    expect(QueueSchema.parse({ sessionId: "01a2828f-ee81-7000-82f0-a9a7b63225da", held: true, prompts: [] }).held).toBe(true);
    expect(QueueNewsSchema.safeParse({ sessionId: "01a2828f-ee81-7000-82f0-a9a7b63225da", held: false, prompts: [{ id: "m1", queuedAt: "t" }] }).success).toBe(true);
  });

  test("the examples of harness-v1, which the app's own tests are to read too", () => {
    const { examples, options } = JSON.parse(readFileSync(new URL("../src/machine-examples.json", import.meta.url), "utf8")) as {
      examples: Array<{ name: string; answer: unknown }>;
      options: Array<{ name: string; answer: unknown }>;
    };
    const states = new Set<string>();
    for (const { name, answer } of examples) {
      const { backends = [], ...machine } = MachineResponseSchema.parse(answer);
      expect(machine.capabilities.filter((name) => (APP_CAPABILITIES as readonly string[]).includes(name))).toEqual(machine.capabilities);
      expect(machine.capabilities).toContain("providers-v1");
      expect<unknown>({ name, answer: { ...machine, backends } }).toEqual({ name, answer });
      expect(backends[0]?.id).toBe("claude-acp");
      for (const backend of backends) {
        expectSwiftReads("Backend", backend);
        states.add(backend.state);
      }
    }
    expect([...states].sort()).toEqual([...BackendStateSchema.options].sort());
    // What a session can run on, with the models of its own that the machine's list does not have.
    for (const { name, answer } of options) {
      const parsed = SessionOptionsSchema.parse(answer);
      expect<unknown>({ name, answer: parsed }).toEqual({ name, answer });
      for (const backend of parsed.own ?? []) {
        expectSwiftReads("Backend", backend);
      }
    }
    expect(options.some(({ answer }) => SessionOptionsSchema.parse(answer).own)).toBe(true);
  });

  test("the examples of folders-v1, which the app's own tests are to read too", () => {
    const examples = JSON.parse(readFileSync(new URL("../src/folder-examples.json", import.meta.url), "utf8"));
    for (const list of [examples.projects, examples.projectsWithoutAnArea]) {
      expect(ProjectListSchema.parse(list)).toEqual(list);
    }
    expect(FolderRefSchema.parse(examples.level.body)).toEqual(examples.level.body);
    expect(FolderLevelSchema.parse(examples.level.answer)).toEqual(examples.level.answer);
    expect(NewSessionSchema.parse(examples.start.body)).toEqual(examples.start.body);
    expect(SessionSummarySchema.parse(examples.start.answer)).toEqual(examples.start.answer);
  });

  test("a start in a folder of an area: in place of a project, never the area itself, and at most 32 names", () => {
    const areaId = "a1b2c3d4-0000-4000-8000-000000000001";
    const body = { backend: "claude-acp", mode: "interactive", prompt: { id: "m1", text: "x" } };
    const isTaken = (more: object) => NewSessionSchema.safeParse({ ...body, ...more }).success;
    const folder = { areaId, path: ["github", "monad"] };
    expect([{ folder }, { folder, projectId: null }, { folder: null }, { folder: null, projectId: areaId }].map(isTaken)).toEqual([true, true, true, true]);
    expect(isTaken({ folder, projectId: areaId })).toBe(false);
    expect(isTaken({ folder: { areaId, path: [] } })).toBe(false);
    // To look into, the area itself is one.
    expect(FolderRefSchema.safeParse({ areaId, path: [] }).success).toBe(true);
    const wrong = [
      { path: ["a"] },
      { areaId: "a1", path: ["a"] },
      { areaId, path: "github/monad" },
      { areaId, path: [""] },
      { areaId, path: [1] },
      { areaId, path: ["x".repeat(256)] },
      { areaId, path: Array.from({ length: 33 }, () => "a") },
      { ...folder, cwd: "/" },
    ];
    for (const ref of wrong) {
      expect({ ref, look: FolderRefSchema.safeParse(ref).success, start: isTaken({ folder: ref }) }).toEqual({ ref, look: false, start: false });
    }
  });

  test("a start with what the person saw: who gets the chat, and what the folder was, each part for itself", () => {
    const body = { backend: "native:pc/qwen", mode: "interactive", prompt: { id: "m1", text: "x" } };
    const [projectId, provider] = ["a1b2c3d4-0000-4000-8000-000000000001", { ask: "It gets this chat.", mark: "0123456789abcdef" }];
    const taken = [
      { shown: {} },
      { shown: { provider } },
      { projectId, shown: { provider, folder: { registered: true, repository: true } } },
      { projectId, shown: { folder: { registered: false } } },
      { folder: { areaId: projectId, path: ["github"] }, shown: { folder: { repository: false } } },
      { projectId, shown: { folder: {} } },
    ];
    for (const more of taken) {
      expect(NewSessionSchema.parse({ ...body, ...more })).toEqual({ ...body, ...more });
    }
    const refused = [
      { shown: null },
      { shown: { provider: { ask: provider.ask } } },
      { shown: { provider: { mark: provider.mark } } },
      { shown: { provider: { ...provider, baseURL: "http://x" } } },
      { projectId, shown: { folder: { registered: "yes" } } },
      { projectId, shown: { folder: { path: ["github"] } } },
      { projectId, shown: { mode: "interactive" } },
      // A plain chat has no folder that anybody could have seen.
      { shown: { folder: { registered: true } } },
      { projectId: null, folder: null, shown: { folder: {} } },
    ];
    for (const more of refused) {
      expect({ more, ok: NewSessionSchema.safeParse({ ...body, ...more }).success }).toEqual({ more, ok: false });
    }
  });

  test("what the phone sends: its encoder sorts keys and leaves a nil optional out", () => {
    const id = "6f1c2d3e-4b5a-4c6d-8e7f-90a1b2c3d4e5";
    expect(NewSessionSchema.parse(JSON.parse(`{"backend":"claude-acp","mode":"interactive","ownCopy":false,"prompt":{"id":"${id}","text":"hi"}}`))).toEqual({
      backend: "claude-acp",
      mode: "interactive",
      ownCopy: false,
      prompt: { id, text: "hi" },
    });
    const full = `{"backend":"claude-acp","effort":"high","mode":"fix","model":"opus","ownCopy":true,"projectId":"${id}","prompt":{"id":"${id}","text":"x"}}`;
    expect(NewSessionSchema.parse(JSON.parse(full)).projectId).toBe(id);
    expect(NewSessionSchema.parse({ ...JSON.parse(full), projectId: null }).projectId).toBeNull();
    // Nothing that names a place or a program.
    for (const extra of [{ cwd: "/" }, { command: ["sh"] }, { env: {} }, { mcpServers: [] }, { baseURL: "http://x" }]) {
      expect(NewSessionSchema.safeParse({ ...JSON.parse(full), ...extra }).success).toBe(false);
    }
  });

  test("a change of the model or the effort: one or both, never null, and nothing else; the answer is whole", () => {
    for (const body of [{ model: "opus" }, { effort: "high" }, { effort: "high", model: "opus" }]) {
      expect(ChangeOptionsSchema.parse(body)).toEqual(body);
    }
    const refused = [{}, { model: null }, { model: "opus", effort: null }, { model: "" }, { effort: "" }, { model: "x".repeat(201) }, { effort: "x".repeat(101) }];
    const more = ["backend", "harness", "provider", "mode", "cwd", "baseURL"].map((field) => ({ model: "opus", [field]: "x" }));
    for (const body of [...refused, ...more]) {
      expect({ body, ok: ChangeOptionsSchema.safeParse(body).success }).toEqual({ body, ok: false });
    }
    // Or another backend, alone. Any text may stand there: what is not in the machine's list is refused as that.
    for (const backend of ["native:pc/qwen", "native:openrouter/z-ai/glm-5", "native"]) {
      expect(ChangeOptionsSchema.parse({ backend })).toEqual({ backend });
      const agreement = { backend, ask: "It gets this chat.", mark: "0123456789abcdef" };
      expect(AgreeToProviderSchema.parse(agreement)).toEqual(agreement);
    }
    for (const body of [{ backend: "" }, { backend: null }, { backend: "x".repeat(301) }, { backend: "native:pc/x", effort: "low" }, { backend: "native:pc/x", ask: "yes" }]) {
      expect({ body, ok: ChangeOptionsSchema.safeParse(body).success }).toEqual({ body, ok: false });
    }
    const whole = { backend: "native:pc/x", ask: "yes", mark: "0123" };
    for (const body of [...Object.keys(whole).flatMap((name) => [{ ...whole, [name]: undefined }, { ...whole, [name]: "" }]), { ...whole, model: "x" }, { ...whole, mark: "x".repeat(65) }]) {
      expect({ body, ok: AgreeToProviderSchema.safeParse(body).success }).toEqual({ body, ok: false });
    }
    const models = [{ id: "opus", name: "Opus", efforts: ["low", "high"] }];
    // An absent model or effort is the vendor's own, and a model that it offers no more is still told.
    for (const answer of [{ models }, { models, model: "opus", effort: "high" }, { models, model: "gone" }, { models: [] }]) {
      expectSwiftReads("SessionOptions", SessionOptionsSchema.parse(answer));
    }
    expect(SessionOptionsSchema.safeParse({ models, model: null }).success).toBe(false);
    // details-v1: the session's backend, as its summary has it. An older monadd leaves it out.
    expect(SessionOptionsSchema.parse({ backend: "native:pc/qwen", models }).backend).toBe("native:pc/qwen");
  });

  test("the event of a change names what runs next, and who chose it", () => {
    const payload = { backend: "claude-acp", model: "opus", effort: "high", by: "Phone", deviceId: "d1" };
    expect(OptionsChangedPayloadSchema.parse(payload)).toEqual(payload);
    expect(OptionsChangedPayloadSchema.safeParse({ model: "opus" }).success).toBe(false);
    const agreed = { backend: "native:pc/qwen", model: "qwen", agreed: "The server pc, on another computer, gets this whole chat.", by: "Phone", deviceId: "d1" };
    expect(OptionsChangedPayloadSchema.parse(agreed)).toEqual(agreed);
    const event = { sessionId: "01a2828f-ee81-7000-82f0-a9a7b63225da", seq: 7, ts: "2026-12-22T10:00:00.000Z", kind: "options_changed", payload };
    expect(EventRecordSchema.parse(event)).toEqual(event as never);
  });

  test("a message: an id of a path segment's characters, a text of at most 256 KB", () => {
    expect(NewPromptSchema.safeParse({ id: "6f1c2d3e-4b5a-4c6d-8e7f-90a1b2c3d4e5", text: "x" }).success).toBe(true);
    for (const id of ["", "a/b", "a.b", "a%2F", "x".repeat(65), "é"]) {
      expect({ id, ok: NewPromptSchema.safeParse({ id, text: "x" }).success }).toEqual({ id, ok: false });
    }
    expect(NewPromptSchema.safeParse({ id: "a", text: "" }).success).toBe(false);
    expect(NewPromptSchema.safeParse({ id: "a", text: "é".repeat(PROMPT_TEXT_MAX_BYTES / 2) }).success).toBe(true);
    expect(NewPromptSchema.safeParse({ id: "a", text: "é".repeat(PROMPT_TEXT_MAX_BYTES / 2 + 1) }).success).toBe(false);
  });
});
