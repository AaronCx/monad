import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { NO_TAILNET_ADDRESS, parseProofPairingLink, type ProofPairingLink, type Question, QuestionCardSchema, QuestionListSchema, relayName, sha256Hex } from "@aaroncx/protocol";
import { NOT_HERE } from "../../../packages/backends/test/fixtures/opencode.ts";
import { TestPhone } from "./fixtures/proof-phone.ts";
import { AGENTS, type Agent, LOCAL, remoteControl, WholeComputer } from "./fixtures/whole-computer.ts";
import { waitFor } from "./helpers.ts";

/** The computer that the app in a simulator is tried with (fixtures/whole-computer.ts), here with the phone of these tests. */

setDefaultTimeout(120_000);

/** monad does not offer opencode on Windows. */
const HERE = AGENTS.filter((agent) => agent !== "opencode-acp" || !NOT_HERE);

let on: WholeComputer;
let phone: TestPhone;
let projectId: string;
let name: string;
beforeAll(async () => {
  on = await WholeComputer.start();
  const link = parseProofPairingLink(await on.link()) as ProofPairingLink;
  name = relayName(link.signKey);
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

/** Nothing has happened when the question for `file` comes. */
async function answer(asked: Question, file: string, wanted: "allow_once" | "reject_once"): Promise<void> {
  expect([asked.card.includes(file), await on.file(file)]).toEqual([true, undefined]);
  const choiceId = QuestionCardSchema.parse(JSON.parse(asked.card)).choices.find(({ kind }) => kind === wanted)?.id;
  const body = { cardSha256: sha256Hex(asked.card), choiceId };
  const { json } = await phone.send("POST", `/app/v1/sessions/${asked.sessionId}/permissions/${asked.key}`, { body, nonce: asked.nonce });
  expect(json).toEqual({ accepted: true, by: "this" });
}

const rest = (id: string) => waitFor(async () => (await on.sessions()).find((session) => session.id === id)?.status === "idle", "the end of the answer", 60_000);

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
  const [mark, before] = [`${agent}.txt`, on.messages().length];
  on.next(agent, `echo ${agent} > ${mark}`);
  const id = await start(agent);
  await answer(await question(id), mark, "allow_once");
  await rest(id); // The file is there a moment before what is in it.
  expect((await on.file(mark))?.trim()).toBe(agent);
  expect(on.asked()[agent]).not.toEqual([]);

  const other = `${agent}-no.txt`;
  on.next(agent, `echo ${agent} > ${other}`);
  expect((await phone.send("POST", `/app/v1/sessions/${id}/prompt`, { body: { id: `again-${agent}`, text: "again" }, nonce: await phone.challenge() })).status).toBe(200);
  await answer(await question(id), other, "reject_once");
  await rest(id);
  expect(await on.file(other)).toBeUndefined();
  expect(on.messages()).toHaveLength(before + 2);
});

test("what plays the person at the computer answers programs of this Mac, and no page in a browser", async () => {
  const control = remoteControl(on);
  const ask = async (headers: Record<string, string>) => (await fetch(`http://127.0.0.1:${control.port}/about`, { method: "POST", headers, body: "{}" })).status;
  try {
    const own = `127.0.0.1:${control.port}`;
    const asked: Record<string, string>[] = [{}, { host: own }, { origin: "https://example.com" }, { host: `rebound.example.com:${control.port}` }, { host: own, origin: `http://${own}` }];
    expect(await Promise.all(asked.map(ask))).toEqual([200, 200, 404, 404, 404]);
  } finally {
    await control.stop(true);
  }
});

test("a phone comes through the relay of this computer while that is there", async () => {
  const port = await on.useRelay("up");
  const far = phone.overRelay(port, name);
  expect((await far.machine()).json.ways).toEqual([{ kind: "relay", host: "127.0.0.1", port, name }]);
  await on.useRelay("down");
  expect(await far.machine().then(() => "an answer", () => "none")).toBe("none"); // The relay runs in this process, which `resolves` would hold.
  expect(await on.useRelay("up")).toBe(port);
  expect((await far.machine()).status).toBe(200);
  await on.useRelay("off");
  expect((await phone.machine()).json.ways).toEqual([]);
});

test("a phone is paired at home while the computer has no Tailscale, finds it there after a restart, and hears where it is later", async () => {
  on.useTailnet(false);
  await on.useHome(true);
  const link = parseProofPairingLink(await on.link()) as ProofPairingLink;
  expect(link.address).toBe(NO_TAILNET_ADDRESS);
  const port = link.home?.port as number;
  const other = new TestPhone({ baseUrl: "http://127.0.0.1:1", name: "Pouch" }).atHome(port);
  await other.pair(link);
  await other.collect();
  await on.digits(other.digits());
  expect((await other.collect()).json?.status).toBe("paired");
  const home = { kind: "home", hosts: ["127.0.0.1"], port };
  expect((await other.machine()).json.ways).toEqual([home]);

  await on.down();
  await on.up();
  await waitFor(async () => (await other.machine().catch(() => undefined))?.status === 200, "the door at home");
  on.useTailnet(true);
  expect((await other.machine()).json.ways).toEqual([home, { kind: "tailnet", host: on.host, port: 7443 }]);
  await on.useHome(false);
  expect(await other.machine().then(() => "an answer", () => "none")).toBe("none");
  const away = other.at(`http://127.0.0.1:${on.appPort}`);
  expect((await away.machine()).status).toBe(200);
});

test("monadd comes back at the same place, and the phone with it", async () => {
  await on.down();
  await expect(phone.send("GET", "/app/v1/sessions").then(() => "an answer", () => "none")).resolves.toBe("none");
  await on.up();
  await waitFor(async () => (await phone.send("GET", "/app/v1/sessions").catch(() => undefined))?.status === 200, "the door");
  expect((await phone.send("GET", "/app/v1/sessions")).json.sessions).toHaveLength(HERE.length);
  expect(on.outside).toEqual([]);
});
