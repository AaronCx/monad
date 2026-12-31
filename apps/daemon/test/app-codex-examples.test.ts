import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MachineResponseSchema, type Question } from "@aaroncx/protocol";
import { git } from "../../../packages/engine/test/fixtures/hostile-repo.ts";
import { command, type NextItem, patch } from "../../../packages/backends/test/fixtures/fake-responses.ts";
import { CodexMonadd } from "./fixtures/codex-monadd.ts";
import { waitFor } from "./helpers.ts";

/**
 * codex-examples.json, played: what a phone sends to start a session with Codex and what it gets, against a real monadd with the
 * pinned pair behind it. The app's tests read the same file.
 */

setDefaultTimeout(120_000);

const FAKE_AGENT = fileURLToPath(new URL("../../../packages/backends/test/fixtures/fake-agent.ts", import.meta.url));
const examples = JSON.parse(readFileSync(new URL("../../../packages/protocol/src/codex-examples.json", import.meta.url), "utf8"));

interface Example {
  name: string;
  method: string;
  target: string;
  signed: boolean;
  body?: { folder?: object };
  status: number;
  answer: { id?: string };
}

const WINDOWS = process.platform === "win32";
/** On Windows there are no areas yet, so nobody picks a folder of one. */
const requests = (examples.requests as Example[]).filter(({ body }) => !(WINDOWS && body?.folder));

let on: CodexMonadd;
let areaId: string;
beforeAll(async () => {
  on = new CodexMonadd({ MONAD_BACKEND_CMD: `${process.execPath} ${FAKE_AGENT}` }, "business");
  const { repo, root } = on.bench;
  for (const name of ["old.txt", "text.txt"]) {
    writeFileSync(join(repo, name), "one\ntwo\n");
  }
  writeFileSync(join(repo, "long.txt"), ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", ""].join("\n"));
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "first");
  await on.start();
  mkdirSync(join(root, "work", "notes"), { recursive: true });
  areaId = WINDOWS ? examples.areaId : (await on.master("POST", "/v1/projects", { path: join(root, "work"), area: true })).json.project.id;
});
afterAll(() => on?.close());

/** The same for two of one kind: times, numbers of events, and the ids by the order in which they come. */
function alike(value: unknown): unknown {
  const ids = new Map<string, string>();
  const idOf = (id: string) => ids.get(id) ?? ids.set(id, `id ${ids.size + 1}`).get(id);
  const text = JSON.stringify(value)
    .replace(/"\d{4}-\d\d-\d\dT[\d:.]+Z"/g, '"a time"')
    .replace(/"(lastSeq|seq|requestSeq)":\d+/g, '"$1":0')
    .replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}|\bcall_\w+/g, (id) => idOf(id) as string);
  return JSON.parse(text);
}

/** What the organization of the account has for all its Codex, which that asks for once an hour. */
const rulesOfAll = (bundle: Record<string, unknown>) => {
  on.bench.model.bundle = bundle;
  rmSync(join(on.bench.codexHome, "cloud-config-bundle-cache.json"), { force: true });
};
const signIn = () => [join(on.bench.codexHome, "auth.json"), join(on.bench.root, "kept.json")] as const;
const entry = async () => MachineResponseSchema.parse((await on.phone.machine()).json).backends?.find(({ id }) => id === "codex-acp");
const idle = (id: string) => waitFor(async () => (await on.phone.send("GET", `/app/v1/sessions/${id}`)).json.state === "idle", "the end of the answer", 30_000);

test("each request gets the answer that the example has", async () => {
  // The one of the example, and the one here.
  const ids: Array<[string, string]> = [
    [examples.deviceId, on.phone.deviceId as string],
    [examples.projectId, on.projectId],
    [examples.areaId, areaId],
  ];
  const [first] = requests as [Example];
  const here = (text: string) => ids.reduce((so, [theirs, ours]) => so.replaceAll(theirs, ours), text);
  const there = (value: unknown) => JSON.parse(ids.reduce((so, [theirs, ours]) => so.replaceAll(ours, theirs), JSON.stringify(value)));
  const before: Record<string, () => unknown> = {
    "the same once more, after its answer": () => idle(here(first.answer.id as string)),
    "a Codex that does not start, which no look had seen": () =>
      rulesOfAll({ requirements_toml: { enterprise_managed: [{ id: "one", name: "Everybody", contents: 'allowed_approval_policies = ["never", "untrusted", "on-request"]\n' }] } }),
    "nobody is signed in": () => {
      rulesOfAll({});
      renameSync(...signIn());
    },
    "monad does not start Codex the way the computer is set up": () => {
      const [there, kept] = signIn();
      renameSync(kept, there);
      mkdirSync(join(on.bench.codexHome, "rules"));
    },
  };
  const made: Example[] = [];
  for (const { name, method, target, signed, body, answer } of requests) {
    await before[name]?.();
    const nonce = signed ? await on.phone.challenge() : undefined;
    const { status, json } = await on.phone.send(method, here(target), { nonce, body: here(JSON.stringify(body)) });
    if (status === 200 && answer?.id !== undefined && here(answer.id) === answer.id) {
      ids.push([answer.id, json.id]);
    }
    made.push({ name, method, target, signed, ...(body === undefined ? {} : { body }), status, answer: there(json) });
  }
  expect(alike(made)).toEqual(alike(requests.map(({ signedText: _, ...request }: Example & { signedText?: string }) => request)));
  // The refusal of a start says what the list does.
  expect((await entry())?.hint).toBe(examples.requests.at(-1).answer.error.message);
  rmdirSync(join(on.bench.codexHome, "rules"));
});

/** A question's item as an example has it. */
const wanted = ([name, ...input]: string[]): NextItem => (name === "command" ? command(input[0] as string) : patch(...input));
const plain = (value: unknown) =>
  JSON.parse(JSON.stringify(value).replaceAll(on.bench.repo, examples.folder).replace(/\/bin\/(ba|z)?sh -lc/g, "/bin/zsh -lc"));
/** A session in which the model wants these, one after the other. */
const start = async (...items: NextItem[]): Promise<string> => {
  on.bench.model.next.splice(0, Number.POSITIVE_INFINITY, ...items);
  const body = { projectId: on.projectId, backend: "codex-acp", mode: "interactive", ownCopy: false, prompt: { id: crypto.randomUUID(), text: "go" } };
  return (await on.phone.send("POST", "/app/v1/sessions", { body, nonce: await on.phone.challenge() })).json.id;
};
/** What the log has of the call that a question is about, wherever that is: on a busy computer Codex says the end of a command only after the model's next words. */
const callOf = async ({ sessionId, seq }: Question) => {
  const events = await on.log(sessionId);
  const idOf = ({ update, toolCall, toolCallId }: any): string | undefined => (update ?? toolCall)?.toolCallId ?? toolCallId;
  const id = idOf(events.find((each) => each.seq === seq)?.payload);
  return events.filter(({ payload }) => idOf(payload) === id);
};

/** On Windows another shell stands around each command. */
test.skipIf(WINDOWS)("the cards, and what a phone gets of a command while it runs, are those of the example", async () => {
  on.allowSkip();
  expect((await entry())?.permissions?.filter(({ id }) => id !== "auto")).toEqual(examples.offers.filter(({ id }: { id: string }) => id !== "auto"));
  const id = await start(...examples.cards.map(({ item }: { item: string[] }) => wanted(item)), command(examples.command));
  const cards: Array<{ name: string; item: string[]; card: object }> = [];
  let asked: Question | undefined;
  for (const { name, item } of examples.cards) {
    asked = await on.question(id, asked);
    cards.push({ name, item, card: plain(JSON.parse(asked.card)) });
    expect((await on.answer(asked, "allow_once")).status).toBe(200);
  }
  expect(cards).toEqual(examples.cards);
  // Letter by letter, as the phone reads and signs them.
  expect(cards.map(({ card }) => JSON.stringify(card))).toEqual(examples.cards.map(({ card }: { card: object }) => JSON.stringify(card)));
  asked = await on.question(id, asked);
  await on.answer(asked, "allow_once");
  await idle(id);
  expect(alike(plain(await callOf(asked)))).toEqual(alike(examples.log));
});

test.skipIf(WINDOWS)("a second question about one command, and how a no to a change ends the answer, are those of the example", async () => {
  const { again, no, noWithNote } = examples;
  const id = await start(command(again.command), wanted(no.item));
  const first = await on.question(id);
  await on.answer(first, "allow_once");
  const second = await on.question(id, first);
  await on.answer(second, "allow_once");
  const change = await on.question(id, second);
  const texts = [first, second].map(({ card }) => JSON.stringify(plain(JSON.parse(card))));
  expect(texts).toEqual(again.cards.map((card: object) => JSON.stringify(card)));

  await on.answer(change, "cancel");
  await idle(id);
  expect(alike(plain(await callOf(first)))).toEqual(alike(again.log));
  const ends = async (asked: Question) => (await on.log(id)).filter(({ seq, kind }) => seq > asked.seq && ["error", "turn_ended", "prompt"].includes(kind));
  expect(alike(plain([...(await callOf(change)), ...(await ends(change))]))).toEqual(alike(no.log));

  on.bench.model.next.push(wanted(no.item));
  await on.phone.send("POST", `/app/v1/sessions/${id}/prompt`, { body: { id: "once-more", text: "Once more" }, nonce: await on.phone.challenge() });
  const last = await on.question(id, change);
  await on.answer(last, "cancel", noWithNote.note);
  await waitFor(async () => (await on.log(id)).findLast(({ kind }) => kind === "prompt")?.payload.prompt[0].text === noWithNote.note, "the note in the log");
  await idle(id);
  expect(alike(plain((await ends(last)).slice(0, 3)))).toEqual(alike(noWithNote.log));
});
