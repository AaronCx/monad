import { expect, setDefaultTimeout, test } from "bun:test";
import { type GatedLook, OPENCODE_UNKNOWN } from "@aaroncx/backends";
import { BackendSetupError, NEEDS_MODEL, onlyTalks, STAYS_WITH_PROVIDER } from "@aaroncx/engine";
import { MachineResponseSchema, type PermissionsOffer, SessionOptionsSchema } from "@aaroncx/protocol";
import { gatedDoor, LOCAL, refusal } from "./fixtures/gated-door.ts";
import { waitFor } from "./helpers.ts";

/**
 * A phone and opencode (decision record 0021, "On a phone"), with a made-up opencode and a look that the test sets: what is not as it
 * is with Codex (app-codex.test.ts), which goes through the same code. The pinned opencode behind a real monadd is in
 * app-opencode-monadd.test.ts.
 */

setDefaultTimeout(60_000);

const CLAUDE = { id: "anthropic/claude-a", name: "Claude A (Anthropic)", description: "Anthropic gets this whole chat.", efforts: ["low", "high", "default"], seesPictures: true };
const OTHER = { id: "anthropic/claude-b", name: "Claude B (Anthropic)", description: "Anthropic gets this whole chat.", efforts: [], seesPictures: false };
const ROUTED = { id: "openrouter/anthropic/claude-a", name: "Claude A (OpenRouter)", description: "OpenRouter gets this whole chat.", efforts: ["low"] };
const MODELS = [CLAUDE, OTHER, ROUTED];
const HINT = "OpenRouter has more models than this list.";
const READY: GatedLook = { state: "ready", version: "1", models: MODELS, hint: HINT, detail: "opencode is signed in with Anthropic and OpenRouter." };
const STAYS = "A chat stays with the agent that it began with. For another agent start a new chat.";

const setup = (before: GatedLook | undefined = READY) =>
  gatedDoor({
    kind: "opencode-acp",
    before,
    startsOr: ({ model }) => {
      if (model === OTHER.id) {
        throw new BackendSetupError("it says more in the log", "opencode is not signed in with Anthropic. On the computer run: monad harness login opencode");
      }
    },
  });

test("the machine's list has it with who gets a chat on each model, and what the list leaves out", async () => {
  const { phone } = await setup();
  const { backends = [] } = MachineResponseSchema.parse((await phone.machine()).json);
  expect(backends.map(({ id }) => id)).toEqual(["claude-acp", "opencode-acp", LOCAL]);
  const { permissions = [], ...entry } = backends[1] ?? {};
  expect(entry).toEqual({
    id: "opencode-acp",
    name: "opencode",
    harness: { id: "opencode", name: "opencode" },
    state: "ready",
    version: "1",
    hint: HINT,
    models: MODELS,
    modes: ["interactive"],
    readsUnasked: true,
  });
  expect(permissions).toEqual([
    { id: "ask", offered: true },
    { id: "auto", offered: false, reason: "harness_cannot", message: "Only Claude Code can decide by itself in monad so far." },
    { id: "skip", offered: false, reason: "allow_on_computer", message: "The computer does not allow this phone that yet. Type there once: monad permissions allow skip" },
  ]);
});

test("a phone that the computer allows it can have nothing ask in a project, and reads before that what is different with opencode", async () => {
  const s = await setup();
  s.door.devices.allow("skip", [s.phone.deviceId as string]);
  const message =
    "opencode has no sandbox: what it runs can do all that you can on this computer, the network included. monad still refuses some things there, such as a command that is to go on after the answer, and that ends the answer.";
  const skip = (offers: PermissionsOffer[] = []) => offers.find(({ id }) => id === "skip");
  const { backends = [] } = MachineResponseSchema.parse((await s.phone.machine()).json);
  // Of the others the general words are the whole truth.
  expect(backends.map(({ id, permissions }) => [id, skip(permissions)])).toEqual([
    ["claude-acp", { id: "skip", offered: true }],
    ["opencode-acp", { id: "skip", offered: true, message }],
    [LOCAL, { id: "skip", offered: true }],
  ]);
  const options = async (id: string) => SessionOptionsSchema.parse((await s.phone.send("GET", `/app/v1/sessions/${id}/options`)).json);
  const project = { projectId: s.project.id, model: CLAUDE.id };
  const { status, json } = await s.start(project, "free", "go", "?permissions=skip");
  expect([status, json.permissions, s.store.get(json.id)?.permissions]).toEqual([200, "skip", "skip"]);
  expect(skip((await options(json.id)).permissions)).toEqual({ id: "skip", offered: true, message });
  const before = s.made();
  const elsewhere: Array<[reason: string, place: object]> = [["own_copy", { projectId: s.project.id, ownCopy: true }], ["chat", {}], ...s.inPicked.map((picked): [string, object] => ["picked_folder", picked])];
  for (const [reason, place] of elsewhere) {
    const refused = await s.start({ ...place, model: CLAUDE.id }, undefined, "go", "?permissions=skip");
    expect([reason, refused.status, refused.json.error.reason]).toEqual([reason, 403, reason]);
  }
  expect(s.made()).toEqual(before);
  expect(skip((await options((await s.started200({ model: CLAUDE.id })).id)).permissions)).toMatchObject({ offered: false, reason: "chat" });
});

test("a start names its model, and one that is not ready or has no such model is refused, before anything is made", async () => {
  const s = await setup();
  const before = s.made();
  const project = { projectId: s.project.id };
  for (const place of [project, { ...project, ownCopy: true }, ...s.inPicked, {}]) {
    for (const none of [{}, { model: null }, { effort: "low" }]) {
      expect(refusal(await s.start({ ...place, ...none }))).toEqual([400, "model_unavailable", NEEDS_MODEL]);
    }
    for (const model of ["claude-a", "anthropic/claude-z", "gpt-b"]) {
      expect(refusal(await s.start({ ...place, model }))).toEqual([400, "model_unavailable", "That model is not offered here."]);
    }
    for (const more of [{ model: ROUTED.id, effort: "high" }, { model: OTHER.id, effort: "default" }]) {
      expect(refusal(await s.start({ ...place, ...more }))).toEqual([400, "effort_unavailable", "That effort is not offered for this model."]);
    }
  }
  for (const more of [{ mode: "review" }, { ...project, mode: "review" }, { ...project, mode: "fix", ownCopy: true }]) {
    expect(refusal(await s.start({ model: CLAUDE.id, ...more }))).toEqual([400, "mode_refused", onlyTalks("opencode-acp") ?? ""]);
  }
  // Why it is not ready comes first: a model is no use then.
  s.seen.now = { state: "not_signed_in", hint: "opencode is not signed in." };
  expect(refusal(await s.start({}))).toEqual([400, "backend_unavailable", "opencode is not signed in."]);
  expect(s.made()).toEqual(before);
});

test("a chat goes where it was started, on the model that was chosen, and a start that does not come up says at whom somebody is not signed in", async () => {
  const s = await setup();
  const { id, model, effort } = await s.started200({ projectId: s.project.id, model: CLAUDE.id, effort: "high" });
  expect([model, effort, s.store.get(id)?.backend]).toEqual([CLAUDE.id, "high", "opencode-acp"]);
  await waitFor(() => s.got.length > 0, "the first message");
  expect(s.got).toEqual([{ backend: "opencode-acp", model: CLAUDE.id, effort: "high", text: "Look at the build" }]);
  for (const _time of ["first", "again"]) {
    expect(refusal(await s.start({ model: OTHER.id }, "one"))).toEqual([502, "start_failed", "opencode is not signed in with Anthropic. On the computer run: monad harness login opencode"]);
  }
});

test("a chat has the models of the provider that gets it, and goes to no other one", async () => {
  const s = await setup();
  const { id } = await s.started200({ model: CLAUDE.id, effort: "high" });
  const target = `/app/v1/sessions/${id}/options`;
  const options = async () => SessionOptionsSchema.parse((await s.phone.send("GET", target)).json);
  expect(await options()).toMatchObject({ backend: "opencode-acp", models: [CLAUDE, OTHER], model: CLAUDE.id, effort: "high" });
  const change = (body: object) => s.phone.send("PUT", target, { body });
  const log = s.store.replay(id).length;
  expect(refusal(await change({ model: ROUTED.id }))).toEqual([400, "model_unavailable", STAYS_WITH_PROVIDER]);
  expect(refusal(await change({ model: "anthropic/claude-z" }))).toEqual([400, "model_unavailable", "That model is not offered here."]);
  expect(refusal(await change({ model: "nothing" }))).toEqual([400, "model_unavailable", STAYS_WITH_PROVIDER]);
  expect([(await options()).model, s.store.replay(id).length]).toEqual([CLAUDE.id, log]);
  // The model's own effort is one of the list, so somebody finds the way back to it.
  expect((await change({ effort: "default" })).json).toMatchObject({ model: CLAUDE.id, effort: "default" });
  // Another model of the same provider's needs nothing, and an effort that it does not have is gone.
  const changed = (await change({ model: OTHER.id })).json;
  expect([changed.model, changed.effort]).toEqual([OTHER.id, undefined]);
});

test("a chat says whether its model sees pictures, as the list has it, also before a look, and nothing where nobody knows it", async () => {
  const s = await setup();
  const { id } = await s.started200({ model: CLAUDE.id });
  const target = `/app/v1/sessions/${id}/options`;
  expect((await s.phone.send("GET", target)).json.seesPictures).toBe(true);
  expect((await s.phone.send("PUT", target, { body: { model: OTHER.id } })).json.seesPictures).toBe(false);
  const { id: routed } = await s.started200({ model: ROUTED.id });
  expect((await s.phone.send("GET", `/app/v1/sessions/${routed}/options`)).json).not.toHaveProperty("seesPictures");
  // Before monadd has looked, it goes by what the look before its start saw.
  s.seen.listed = OPENCODE_UNKNOWN;
  s.store.writing.setCatalog("opencode-acp", { models: MODELS });
  const { backends = [] } = MachineResponseSchema.parse((await s.phone.machine()).json);
  const entry = backends.find(({ id }) => id === "opencode-acp");
  expect([entry?.models, entry?.seesPictures]).toEqual([MODELS, undefined]);
});

test("a chat that was begun at the computer on a model that the list leaves out keeps it, and finds the way back", async () => {
  const s = await setup();
  const { id } = await s.manager.create({ cwd: s.app, backend: "opencode-acp", model: "openrouter/maker/small-1", effort: "low" });
  const target = `/app/v1/sessions/${id}/options`;
  const own = { id: "openrouter/maker/small-1", name: "maker/small-1 (OpenRouter)" };
  expect((await s.phone.send("GET", target)).json).toMatchObject({ models: [own, ROUTED], model: own.id, effort: "low" });
  expect((await s.phone.send("PUT", target, { body: { model: ROUTED.id } })).json).toMatchObject({ models: [ROUTED], model: ROUTED.id, effort: "low" });
});

test("no chat goes from opencode to another agent, or from another agent to opencode", async () => {
  const s = await setup();
  const sessions = { "opencode-acp": await s.started200({ model: CLAUDE.id }), "claude-acp": await s.started200({ backend: "claude-acp" }), [LOCAL]: await s.started200({ backend: LOCAL }) };
  const before = s.got.length;
  for (const [from, to] of [["opencode-acp", "claude-acp"], ["opencode-acp", LOCAL], ["claude-acp", "opencode-acp"], [LOCAL, "opencode-acp"]] as const) {
    const { id } = sessions[from];
    const log = s.store.replay(id).length;
    const answers = [
      await s.phone.send("PUT", `/app/v1/sessions/${id}/options`, { body: { backend: to } }),
      await s.signed("POST", `/app/v1/sessions/${id}/provider`, { backend: to, ask: "The server pc gets this whole chat.", mark: "one" }),
    ];
    expect({ from, to, answers: answers.map(refusal) }).toEqual({ from, to, answers: Array(2).fill([400, "model_unavailable", STAYS]) });
    expect([s.store.get(id)?.backend, s.store.replay(id).length]).toEqual([from, log]);
  }
  expect(s.got.length).toBe(before);
});
