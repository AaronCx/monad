import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { GatedLook } from "@aaroncx/backends";
import { BackendSetupError, onlyTalks, SessionOptionError, stopsAsking } from "@aaroncx/engine";
import { MachineResponseSchema, type PermissionsOffer, SessionOptionsSchema } from "@aaroncx/protocol";
import { gatedDoor, LOCAL, refusal, TALKS } from "./fixtures/gated-door.ts";
import { waitFor } from "./helpers.ts";

/**
 * A phone and Codex (decision record 0020, "On a phone"), with a made-up Codex and a look that the test sets: a start is judged by
 * the rules of one with Claude, only a ready Codex starts, and no chat goes from Codex to another agent or back. The pinned
 * Codex behind a real monadd is in app-codex-monadd.test.ts.
 */

setDefaultTimeout(60_000);

const MODELS = [
  { id: "gpt-a", name: "A", efforts: ["low", "high"] },
  { id: "gpt-b", name: "B", efforts: ["low"] },
];
const READY: GatedLook = { state: "ready", version: "1", models: MODELS };
const STAYS = "A chat stays with the agent that it began with. For another agent start a new chat.";

const setup = (before: GatedLook | undefined = READY) =>
  gatedDoor({
    kind: "codex-acp",
    before,
    startsOr: ({ model, effort, cwd }) => {
      if (model === "gpt-refused") {
        throw new SessionOptionError("model", "Codex does not offer it");
      }
      if (model === "gpt-dies") {
        const shown = { none: "Codex did not start. The reason is there", high: "Codex is not signed in. Run: monad harness login codex" }[effort ?? "none"];
        throw shown === undefined ? new Error(`something in ${cwd}`) : new BackendSetupError(`it died in ${cwd}`, shown);
      }
      if (model === "qwen") {
        throw new BackendSetupError(`the address is wrong in ${cwd}`, "monad cannot use pc as it is set up now. On the computer run: monad harness", "model");
      }
    },
  });

test("the machine's list has it right after Claude, with its models, and only that everything asks", async () => {
  const { phone, seen } = await setup();
  const list = async () => MachineResponseSchema.parse((await phone.machine()).json).backends?.map(({ permissions: _permissions, ...entry }) => entry);
  const entry = { id: "codex-acp", name: "Codex", harness: { id: "codex", name: "Codex" }, modes: ["interactive" as const], readsUnasked: false, seesPictures: true };
  expect((await list())?.map(({ id }) => id)).toEqual(["claude-acp", "codex-acp", LOCAL]);
  // Who gets a message is known of one that is ready: monad's own copy of Codex has no other provider.
  const receiver = { name: "OpenAI", ask: "OpenAI gets this message and all that the session reads." };
  expect((await list())?.[1]).toEqual({ ...entry, state: "ready", version: "1", receiver, models: MODELS });
  const { permissions } = MachineResponseSchema.parse((await phone.machine()).json).backends?.[1] ?? {};
  expect(permissions?.map(({ id, offered, reason }) => [id, offered, reason])).toEqual([
    ["ask", true, undefined],
    ["auto", false, "harness_cannot"],
    ["skip", false, "allow_on_computer"],
  ]);
  // The reason that has a path in it stays at the computer.
  seen.listed = { state: "not_available", hint: "Ask there.", detail: "it is in /a/folder" };
  expect((await list())?.[1]).toEqual({ ...entry, state: "not_installed", hint: "Ask there." });
  expect(seen.looks).toBe(0);
});

test("what the list says of a model about pictures counts before what is said of all of them", async () => {
  const s = await setup({ ...READY, models: [{ id: "gpt-a", name: "A" }, { id: "gpt-b", name: "B", seesPictures: false }] });
  const sees = async (model: string) => {
    const { json } = await s.start({ projectId: s.project.id, model }, model, "go");
    return (await s.phone.send("GET", `/app/v1/sessions/${json.id}/options`)).json.seesPictures;
  };
  expect([await sees("gpt-a"), await sees("gpt-b")]).toEqual([true, false]);
});

test("a phone that the computer allows it can have nothing ask in a project, and reads before that, and in the log, that Codex then has no sandbox", async () => {
  const s = await setup();
  s.door.devices.allow("skip", [s.phone.deviceId as string]);
  const message = "Codex then also works without its sandbox: what it runs can do all that you can on this computer, the network included.";
  const skip = (offers: PermissionsOffer[] = []) => offers.find(({ id }) => id === "skip");
  const { backends = [] } = MachineResponseSchema.parse((await s.phone.machine()).json);
  expect(backends.map(({ id, permissions }) => [id, skip(permissions)])).toEqual([
    ["claude-acp", { id: "skip", offered: true }],
    ["codex-acp", { id: "skip", offered: true, message }],
    [LOCAL, { id: "skip", offered: true }],
  ]);
  const options = async (id: string) => SessionOptionsSchema.parse((await s.phone.send("GET", `/app/v1/sessions/${id}/options`)).json);
  const { status, json } = await s.start({ projectId: s.project.id }, "free", "go", "?permissions=skip");
  expect([status, json.permissions, s.store.get(json.id)?.permissions]).toEqual([200, "skip", "skip"]);
  expect(skip((await options(json.id)).permissions)).toEqual({ id: "skip", offered: true, message });
  expect(s.store.replayKinds(json.id, ["permissions_changed"]).map(({ payload }) => payload)).toMatchObject([{ to: "skip", message: stopsAsking("skip", "codex-acp") }]);
  const before = s.made();
  const elsewhere: Array<[reason: string, place: object]> = [["own_copy", { projectId: s.project.id, ownCopy: true }], ["chat", {}], ...s.inPicked.map((picked): [string, object] => ["picked_folder", picked])];
  for (const [reason, place] of elsewhere) {
    const refused = await s.start(place, undefined, "go", "?permissions=skip");
    expect([reason, refused.status, refused.json.error.reason]).toEqual([reason, 403, reason]);
  }
  expect(s.made()).toEqual(before);
});

test.each([
  ["not_signed_in", "Codex is not signed in."],
  ["not_installed", "Codex is not set up."],
  ["unreachable", "Codex does not start."],
  ["unknown", "monad does not know yet."],
  ["not_available", "monad does not start Codex here."],
] as const)("a start on a Codex that is %s is refused with its sentence, before anything is made, and works once it is ready", async (state, hint) => {
  const s = await setup({ state, hint, detail: "in /a/folder" });
  const before = s.made();
  for (const more of [{ projectId: s.project.id }, { projectId: s.project.id, ownCopy: true }, ...s.inPicked, {}]) {
    expect(refusal(await s.start(more, "the-same"))).toEqual([400, "backend_unavailable", hint]);
  }
  expect([s.made(), s.seen.looks]).toEqual([before, 3 + s.inPicked.length]);
  // What the list still says from before is no reason: the start had a look of its own.
  s.seen.now = READY;
  const { status, json } = await s.start({ projectId: s.project.id }, "the-same");
  expect([status, json.backend, s.store.list().length]).toEqual([200, "codex-acp", 1]);
});

test("a start on a Codex that the list still calls ready, and that is not any more, is refused too", async () => {
  const s = await setup();
  s.seen.now = { state: "not_signed_in", hint: "Codex is not signed in." };
  expect(refusal(await s.start())).toEqual([400, "backend_unavailable", "Codex is not signed in."]);
  expect(s.store.list()).toEqual([]);
});

test("where Codex is not available a start is one on an agent that does not exist", async () => {
  const s = await setup();
  s.seen.now = undefined;
  const nobody = refusal(await s.start({ backend: "nobody-acp" }));
  expect(refusal(await s.start())).toEqual(nobody);
  expect(nobody).toEqual([400, "backend_unavailable", "This computer does not offer that agent."]);
});

test("a start goes where one with Claude goes, and is trusted as far: a project, its own copy, a picked folder, a chat", async () => {
  const s = await setup();
  const places = [{ projectId: s.project.id }, { projectId: s.project.id, ownCopy: true }, ...s.inPicked, {}];
  /** What was made for each place, without what no two sessions share. */
  const made = async (backend: string) => {
    const of = [];
    for (const more of places) {
      const { id, project, folder, writable, permissions, mode } = await s.started200({ ...more, backend });
      const cwd = s.store.get(id)?.cwd as string;
      const place = [s.app, s.picked].includes(cwd) ? cwd : existsSync(join(cwd, "README.md")) ? "copy" : cwd.endsWith(join("chat", id)) && "chat";
      of.push({ project, folder, writable, permissions, mode, place, trust: s.started.at(-1)?.trust });
    }
    return of;
  };
  const codex = await made("codex-acp");
  expect(codex).toEqual(await made("claude-acp"));
  const untrusted = ["copy", ...s.inPicked.map(() => s.picked), "chat"].map((place) => [place, "untrusted"]);
  expect(codex.map(({ place, trust }) => [place, trust])).toEqual([[s.app, "trusted"], ...untrusted]);
  const { id, model, effort } = await s.started200({ projectId: s.project.id, model: "gpt-b", effort: "low" });
  expect([model, effort]).toEqual(["gpt-b", "low"]);
  await waitFor(() => s.got.some((turn) => turn.model === "gpt-b"), "the first message");
  expect(s.got.at(-1)).toEqual({ backend: "codex-acp", model: "gpt-b", effort: "low", text: "Look at the build" });
  expect(s.store.get(id)?.backend).toBe("codex-acp");
});

test("a start goes in exactly the modes that the list names, for every agent", async () => {
  const s = await setup();
  const { backends = [] } = MachineResponseSchema.parse((await s.phone.machine()).json);
  expect(backends.map(({ id, modes }) => [id, modes])).toEqual([["claude-acp", ["interactive", "fix"]], ["codex-acp", ["interactive"]], [LOCAL, ["interactive", "fix"]]]);
  for (const { id: backend, modes } of backends) {
    const answers: Array<[mode: string, answer: unknown]> = [];
    for (const mode of ["interactive", "fix", "review", "plan"]) {
      const { status, json } = await s.start({ backend, mode, projectId: s.project.id, ownCopy: true });
      answers.push([mode, status === 200 ? json.mode : json.error.code]);
    }
    expect([backend, answers]).toEqual([backend, answers.map(([mode]) => [mode, modes?.some((each) => each === mode) ? mode : "mode_refused"])]);
  }
});

test("a model that only talks takes no fix, also where only the start's own look finds it, and nothing is made", async () => {
  const s = await setup();
  const before = s.made();
  s.seen.found = [{ id: TALKS, model: "gemma", onlyTalks: true }];
  const fix = { backend: TALKS, mode: "fix", projectId: s.project.id, ownCopy: true };
  const why = "This model only talks. It cannot read files or run commands, and a fix has to. Choose a model that can use tools.";
  for (const more of [fix, fix, { ...fix, model: "gemma" }]) {
    expect(refusal(await s.start(more))).toEqual([400, "mode_refused", why]);
  }
  expect(s.made()).toEqual(before);
  const { backends = [] } = MachineResponseSchema.parse((await s.phone.machine()).json);
  expect(backends.at(-1)).toMatchObject({ id: TALKS, modes: ["interactive"], readsUnasked: false });
  expect((await s.started200({ ...fix, mode: "interactive" })).backend).toBe(TALKS);
});

test("the same start sent twice makes one session, and another one under its id is refused", async () => {
  const s = await setup();
  const [one, two] = await Promise.all([s.start({}, "twice"), s.start({}, "twice")]);
  const three = await s.start({}, "twice");
  expect([one.status, two.json.id, three.json.id, s.store.list().length, s.got.length]).toEqual([200, one.json.id, one.json.id, 1, 1]);
  expect(await s.start({ model: "gpt-b" }, "twice")).toMatchObject({ status: 409, json: { error: { code: "prompt_id_reused" } } });
});

test("what Codex cannot have is refused with a sentence, in every folder, and nothing is made", async () => {
  const s = await setup();
  const before = s.made();
  const project = { projectId: s.project.id };
  for (const more of [{ ...project, mode: "fix", ownCopy: true }, { ...project, mode: "fix" }, { ...project, mode: "review" }, { mode: "review" }]) {
    expect(refusal(await s.start(more))).toEqual([400, "mode_refused", onlyTalks("codex-acp") ?? ""]);
  }
  for (const place of [project, ...s.inPicked, { ...project, ownCopy: true }, {}]) {
    expect(refusal(await s.start({ ...place, model: "opus" }))).toEqual([400, "model_unavailable", "That model is not offered here."]);
    for (const more of [{ model: "gpt-b", effort: "high" }, { effort: "none" }, { model: null, effort: "none" }]) {
      expect(refusal(await s.start({ ...place, ...more }))).toEqual([400, "effort_unavailable", "That effort is not offered for this model."]);
    }
    expect(refusal(await s.start(place, undefined, "/review"))).toEqual([400, "command_refused", "This command works only in Codex's own terminal."]);
  }
  for (const picked of s.inPicked) {
    expect(refusal(await s.start({ ...picked, ownCopy: true }))[1]).toBe("not_registered");
  }
  s.door.devices.allow("auto", [s.phone.deviceId as string]);
  expect(refusal(await s.start(project, undefined, "go", "?permissions=skip"))[1]).toBe("permissions_refused"); // The computer does not allow it yet.
  expect(refusal(await s.start(project, undefined, "go", "?permissions=auto"))[1]).toBe("permissions_refused");
  expect(s.made()).toEqual(before);
  // Codex can take a model away after the look: that session never began, and says so each time.
  s.seen.now = { ...READY, models: [...MODELS, { id: "gpt-refused", name: "Refused" }] };
  for (const _time of ["first", "again"]) {
    expect(refusal(await s.start({ model: "gpt-refused" }, "gone"))).toEqual([400, "model_unavailable", "That model is not offered here."]);
  }
  expect(s.store.list().map(({ status }) => status)).toEqual(["closed"]);
});

test("a start whose Codex does not start says why, as the session's log does, each time that it is sent, and its session is closed", async () => {
  const s = await setup({ ...READY, models: [{ id: "gpt-dies", name: "Dies", efforts: ["low", "high"] }] });
  for (const _time of ["first", "again"]) {
    expect(refusal(await s.start({ model: "gpt-dies" }, "one"))).toEqual([502, "start_failed", "Codex did not start. The reason is there."]);
    expect(refusal(await s.start({ model: "gpt-dies", effort: "high" }, "three"))).toEqual([502, "start_failed", "Codex is not signed in. Run: monad harness login codex"]);
    // Where there is no sentence for a phone the reason stays at the computer.
    expect(refusal(await s.start({ model: "gpt-dies", effort: "low" }, "two"))).toEqual([502, "start_failed", "The session's agent could not start."]);
  }
  const sessions = s.store.list();
  expect(sessions.map(({ status }) => status)).toEqual(["closed", "closed", "closed"]);
  const logged = sessions.flatMap(({ id }) => s.store.replayKinds(id, ["error"]).map(({ payload }) => (payload as { message: string }).message));
  expect(logged).toContain("Codex did not start. The reason is there");
});

test("a start on a model of the owner's that is set up wrongly says so, and that another model would help", async () => {
  const s = await setup();
  const sentence = "monad cannot use pc as it is set up now. On the computer run: monad harness";
  for (const _time of ["first", "again"]) {
    expect(refusal(await s.start({ backend: LOCAL, model: "qwen" }, "one"))).toEqual([400, "model_unavailable", sentence]);
  }
  expect(s.store.list().map(({ status }) => status)).toEqual(["closed"]);
});

test("a start that names an effort and no model gets that effort", async () => {
  const s = await setup();
  expect(await s.started200({ effort: "high" })).toMatchObject({ model: null, effort: "high" });
});

test("no chat goes from Codex to another agent, or from another agent to Codex, and nobody gets anything of it", async () => {
  const s = await setup();
  const sessions = { "codex-acp": await s.started200(), "claude-acp": await s.started200({ backend: "claude-acp" }), [LOCAL]: await s.started200({ backend: LOCAL }) };
  const before = s.got.length;
  for (const [from, to] of [["codex-acp", "claude-acp"], ["codex-acp", LOCAL], ["claude-acp", "codex-acp"], [LOCAL, "codex-acp"]] as const) {
    const { id } = sessions[from];
    const log = s.store.replay(id).length;
    const answers = [
      await s.phone.send("PUT", `/app/v1/sessions/${id}/options`, { body: { backend: to } }),
      await s.signed("POST", `/app/v1/sessions/${id}/provider`, { backend: to, ask: "The server pc gets this whole chat.", mark: "one" }),
    ];
    expect({ from, to, answers: answers.map(refusal) }).toEqual({ from, to, answers: Array(2).fill([400, "model_unavailable", STAYS]) });
    expect([s.store.get(id)?.backend, s.store.replay(id).length]).toEqual([from, log]);
  }
  expect([s.got.length, s.seen.looks]).toEqual([before, 1]);
});

test("a session's options have the models and the efforts of all of them, before Codex named any in it", async () => {
  const s = await setup();
  const { id } = await s.started200();
  const target = `/app/v1/sessions/${id}/options`;
  expect(SessionOptionsSchema.parse((await s.phone.send("GET", target)).json)).toMatchObject({ backend: "codex-acp", models: MODELS });
  // What this session's own Codex named counts there, with the efforts that the list knows.
  s.store.writing.setCatalog(id, { models: [{ id: "gpt-b", name: "B" }] });
  expect((await s.phone.send("GET", target)).json.models).toEqual([MODELS[1]]);
  expect((await s.phone.send("PUT", target, { body: { model: "gpt-b", effort: "low" } })).json).toMatchObject({ model: "gpt-b", effort: "low" });
  expect(refusal(await s.phone.send("PUT", target, { body: { effort: "high" } }))[1]).toBe("effort_unavailable");
});
