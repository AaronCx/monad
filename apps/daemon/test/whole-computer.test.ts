import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { parseProofPairingLink, type ProofPairingLink, type Question, QuestionCardSchema, QuestionListSchema, sha256Hex } from "@aaroncx/protocol";
import { NOT_HERE } from "../../../packages/backends/test/fixtures/opencode.ts";
import { TestPhone } from "./fixtures/proof-phone.ts";
import { AGENTS, type Agent, LOCAL, WholeComputer } from "./fixtures/whole-computer.ts";
import { waitFor } from "./helpers.ts";

/** The computer that the app in a simulator is tried with (fixtures/whole-computer.ts), here with the phone of these tests. */

setDefaultTimeout(120_000);

/** monad does not offer opencode on Windows. */
const HERE = AGENTS.filter((agent) => agent !== "opencode-acp" || !NOT_HERE);

let on: WholeComputer;
let phone: TestPhone;
let projectId: string;
beforeAll(async () => {
  on = await WholeComputer.start();
  const link = parseProofPairingLink(await on.link()) as ProofPairingLink;
  phone = new TestPhone({ baseUrl: `http://127.0.0.1:${on.appPort}`, name: "Pocket", login: "phone-owner@example.com" });
  await phone.pair(link);
  await phone.collect();
  await on.digits(phone.digits());
  expect((await phone.collect()).json?.status).toBe("paired");
  projectId = (await phone.send("GET", "/app/v1/projects")).json.projects.find(({ name }: { name: string }) => name === "Harbour").id;
});
afterAll(() => on?.close());

const MODEL: Record<Agent, string | undefined> = { "claude-acp": undefined, "codex-acp": undefined, "opencode-acp": "anthropic/claude-opus-5-6", native: undefined };

async function start(agent: Agent): Promise<string> {
  const body = { backend: agent === "native" ? `native:ollama/${LOCAL[0]}` : agent, projectId, mode: "interactive", ownCopy: false, model: MODEL[agent], prompt: { id: `start-${agent}`, text: "go" } };
  const { status, json } = await phone.send("POST", "/app/v1/sessions", { body, nonce: await phone.challenge() });
  expect({ status, json }).toMatchObject({ status: 200 });
  return json.id;
}

async function question(sessionId: string): Promise<Question> {
  let found: Question | undefined;
  await waitFor(async () => {
    found = QuestionListSchema.parse((await phone.send("GET", "/app/v1/permissions")).json).questions.find((each) => each.sessionId === sessionId);
    return found !== undefined;
  }, "a question", 60_000);
  return found as Question;
}

test("every agent is ready", async () => {
  const states = async () => {
    const { backends } = (await phone.machine()).json as { backends: { id: string; state?: string }[] };
    return Object.fromEntries(backends.filter(({ id }) => id !== "opencode-acp" || !NOT_HERE).map(({ id, state }) => [id, state ?? "ready"]));
  };
  await waitFor(async () => Object.values(await states()).every((state) => state === "ready"), "the first look", 60_000).catch(async (error) => {
    throw new Error(`${error.message}: ${JSON.stringify(await states())}`);
  });
  expect(Object.keys(await states())).toEqual(expect.arrayContaining(HERE.map((agent) => (agent === "native" ? `native:ollama/${LOCAL[0]}` : agent))));
});

test.each(HERE.map((agent) => [agent]))("%s does what was allowed, and not what was refused", async (agent) => {
  const mark = `${agent}.txt`;
  on.next(agent, `echo ${agent} > ${mark}`);
  const id = await start(agent);
  const asked = await question(id);
  expect([asked.card.includes(mark), await on.file(mark)]).toEqual([true, undefined]);
  const choiceId = QuestionCardSchema.parse(JSON.parse(asked.card)).choices.find(({ kind }) => kind === "allow_once")?.id;
  const body = { cardSha256: sha256Hex(asked.card), choiceId };
  expect((await phone.send("POST", `/app/v1/sessions/${id}/permissions/${asked.key}`, { body, nonce: asked.nonce })).json).toEqual({ accepted: true, by: "this" });
  await waitFor(async () => (await on.file(mark)) !== undefined, "the file");
  expect((await on.file(mark))?.trim()).toBe(agent);
  expect(on.asked()[agent]).not.toEqual([]);
  expect(on.messages()).toHaveLength(HERE.indexOf(agent) + 1);
});

test("monadd comes back at the same place, and the phone with it", async () => {
  await on.down();
  await expect(phone.send("GET", "/app/v1/sessions").then(() => "an answer", () => "none")).resolves.toBe("none");
  await on.up();
  await waitFor(async () => (await phone.send("GET", "/app/v1/sessions").catch(() => undefined))?.status === 200, "the door");
  expect((await phone.send("GET", "/app/v1/sessions")).json.sessions).toHaveLength(HERE.length);
  expect(on.outside).toEqual([]);
});
