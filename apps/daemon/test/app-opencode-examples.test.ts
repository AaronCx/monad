import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { signOutOpencode } from "@aaroncx/backends";
import { MachineResponseSchema, type Question } from "@aaroncx/protocol";
import { git } from "../../../packages/engine/test/fixtures/hostile-repo.ts";
import { THIS_KIND } from "../../../packages/backends/test/fixtures/codex.ts";
import { patch, shell, type ToolCall, tool } from "../../../packages/backends/test/fixtures/fake-chat.ts";
import { NOT_HERE, signedIn } from "../../../packages/backends/test/fixtures/opencode.ts";
import { OpencodeMonadd } from "./fixtures/opencode-monadd.ts";
import { waitFor } from "./helpers.ts";

/**
 * opencode-examples.json, played: what a phone sends to start a session with opencode and what it gets, against a real monadd with
 * the pinned program behind it. The app's tests read the same file.
 */

setDefaultTimeout(120_000);

const FAKE_AGENT = fileURLToPath(new URL("../../../packages/backends/test/fixtures/fake-agent.ts", import.meta.url));
const examples = JSON.parse(readFileSync(new URL("../../../packages/protocol/src/opencode-examples.json", import.meta.url), "utf8"));

interface Example {
  name: string;
  method: string;
  target: string;
  signed: boolean;
  body: object;
  signedText?: string;
  status: number;
  answer: { id?: string };
}
interface Card {
  name: string;
  model: string;
  item: [string, ...unknown[]];
  card: object;
}

/** The same for two of one kind: times, numbers of events, and the ids by the order in which they come. */
function alike(value: unknown): unknown {
  const ids = new Map<string, string>();
  const idOf = (id: string) => ids.get(id) ?? ids.set(id, `id ${ids.size + 1}`).get(id);
  const text = JSON.stringify(value)
    .replace(/"\d{4}-\d\d-\d\dT[\d:.]+Z"/g, '"a time"')
    .replace(/"(lastSeq|seq|requestSeq)":\d+/g, '"$1":0')
    // What opencode reckons of the whole conversation so far.
    .replace(/"amount":[\d.]+/g, '"amount":0')
    .replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}|\bcall-[\d-]+/g, (id) => idOf(id) as string);
  return JSON.parse(text);
}

/** What the model wanted, as an example has it. */
const called = ([name, ...input]: Card["item"]): ToolCall => (name === "patch" ? patch(...(input as string[])) : tool(name, input[0] as Record<string, unknown>));

describe.skipIf(NOT_HERE)("opencode-examples.json", () => {
  let on: OpencodeMonadd;
  let areaId: string;
  beforeAll(async () => {
    on = await OpencodeMonadd.signedIn(["anthropic", "chatgpt"], { MONAD_BACKEND_CMD: `${process.execPath} ${FAKE_AGENT}` });
    const { repo, root } = on.bench;
    for (const name of ["old.txt", "text.txt"]) {
      writeFileSync(join(repo, name), "one\ntwo\n");
    }
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "first");
    on.bench.put("work/notes/list.txt", "milk\n");
    await on.start();
    mkdirSync(join(root, "area", "notes"), { recursive: true });
    areaId = (await on.master("POST", "/v1/projects", { path: join(root, "area"), area: true })).json.project.id;
  });
  afterAll(() => on?.close());

  const entry = async () => MachineResponseSchema.parse((await on.phone.machine()).json).backends?.find(({ id }) => id === "opencode-acp");
  const stands = (state: string) => waitFor(async () => (await entry())?.state === state, `opencode to be ${state}`, 30_000);
  const idle = (id: string) => waitFor(async () => (await on.phone.send("GET", `/app/v1/sessions/${id}`)).json.state === "idle", "the end of the answer", 30_000);

  test("each request gets the answer that the example has", async () => {
    const requests: Example[] = examples.requests;
    // The one of the example, and the one here.
    const ids: Array<[string, string]> = [
      [examples.deviceId, on.phone.deviceId as string],
      [examples.projectId, on.projectId],
      [examples.areaId, areaId],
    ];
    const here = (text: string) => ids.reduce((so, [theirs, ours]) => so.replaceAll(theirs, ours), text);
    const there = (value: unknown) => JSON.parse(ids.reduce((so, [theirs, ours]) => so.replaceAll(ours, theirs), JSON.stringify(value)));
    /** Where opencode has its conversations and its sign-ins. */
    const data = join(on.bench.state, "opencode/data/opencode");
    const kept = join(on.bench.root, "kept");
    const before: Record<string, () => unknown> = {
      "the same once more, after its answer": () => idle(here(requests[0]?.answer.id as string)),
      "an opencode that does not start, which no look had seen": () => {
        renameSync(data, kept);
        writeFileSync(data, "");
      },
      "the next start, once a look has seen it": () => stands("unreachable"),
      "nobody is signed in": async () => {
        rmSync(data);
        renameSync(kept, data);
        await signOutOpencode(undefined, { env: on.bench.env, passedOn: [THIS_KIND], machine: [] });
      },
    };
    await stands("ready");
    const made: Example[] = [];
    for (const { name, method, target, signed, body, answer } of requests) {
      await before[name]?.();
      const nonce = signed ? await on.phone.challenge() : undefined;
      const { status, json } = await on.phone.send(method, here(target), { nonce, body: here(JSON.stringify(body)) });
      if (status === 200 && answer.id !== undefined && here(answer.id) === answer.id) {
        ids.push([answer.id, json.id]);
      }
      made.push({ name, method, target, signed, body, status, answer: there(json) });
    }
    expect(alike(made)).toEqual(alike(requests.map(({ signedText: _, ...request }) => request)));
    // The refusal of a start says what the list does.
    expect((await entry())?.hint).toBe(examples.requests.at(-1).answer.error.message);
    await signedIn(on.bench, "anthropic", "chatgpt");
  });

  test("the cards, what a phone gets of a command, and how a no ends the answer, are those of the example", async () => {
    const plain = (value: unknown) => JSON.parse(JSON.stringify(value).replaceAll(on.bench.repo, examples.folder).replaceAll(join(on.bench.root, "work"), "/Users/somebody"));
    const start = async (model: string, items: ToolCall[]): Promise<string> => {
      on.bench.model.next.splice(0, Number.POSITIVE_INFINITY, ...items);
      const body = { projectId: on.projectId, backend: "opencode-acp", model, mode: "interactive", ownCopy: false, prompt: { id: crypto.randomUUID(), text: "go" } };
      const { status, json } = await on.phone.send("POST", "/app/v1/sessions", { body, nonce: await on.phone.challenge() });
      expect({ status, json }).toMatchObject({ status: 200 });
      return json.id;
    };
    const cards: Card[] = [];
    /** Says yes to the question of each card of the examples that is about this model, and gives the last one. */
    const through = async (id: string, model: string): Promise<Question | undefined> => {
      let asked: Question | undefined;
      for (const { name, item } of examples.cards.filter((each: Card) => each.model === model)) {
        asked = await on.question(id, asked);
        cards.push({ name, model, item, card: plain(JSON.parse(asked.card)) });
        expect((await on.answer(asked, "once")).status).toBe(200);
      }
      return asked;
    };
    const [one, two] = [...new Set((examples.cards as Card[]).map(({ model }) => model))] as [string, string];
    const itemsOf = (model: string) => (examples.cards as Card[]).filter((each) => each.model === model).map(({ item }) => called(item));

    const first = await start(one, [...itemsOf(one), shell(examples.command), shell("touch never.txt")]);
    const yes = await on.question(first, await through(first, one));
    await on.answer(yes, "once");
    await on.answer(await on.question(first, yes), "reject");
    await idle(first);
    const second = await start(two, itemsOf(two));
    await through(second, two);
    await idle(second);
    expect(cards).toEqual(examples.cards);
    // Letter by letter, as the phone reads and signs them.
    expect(cards.map(({ card }) => JSON.stringify(card))).toEqual(examples.cards.map(({ card }: { card: object }) => JSON.stringify(card)));
    on.allowSkip();
    expect((await entry())?.permissions?.filter(({ id }) => id !== "auto")).toEqual(examples.offers.filter(({ id }: { id: string }) => id !== "auto"));

    const events = await on.log(first);
    const callOf = (payload: any): string | undefined => payload.update?.toolCallId ?? payload.toolCall?.toolCallId ?? payload.toolCallId;
    const ofCall = (title: string) => {
      const id = events.find(({ payload }) => payload.update?.title === title)?.payload.update.toolCallId;
      return events.filter(({ payload }) => callOf(payload) === id);
    };
    expect(alike(plain(ofCall(examples.command)))).toEqual(alike(examples.log));
    const from = ofCall("touch never.txt")[0]?.seq ?? 0;
    expect(alike(plain(events.filter(({ seq }) => seq >= from)))).toEqual(alike(examples.no));
  });
});
