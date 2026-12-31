import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MachineResponseSchema } from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { git } from "../../../packages/engine/test/fixtures/hostile-repo.ts";
import { GatedMonadd } from "./fixtures/gated-monadd.ts";

/**
 * photos-examples.json and files-examples.json, played: what a phone sends to have pictures and text files in a message and what it
 * gets, against a real monadd with the fake ACP agent as its Claude Code. The app's tests read the same files.
 */

setDefaultTimeout(60_000);

const FAKE_AGENT = fileURLToPath(new URL("../../../packages/backends/test/fixtures/fake-agent.ts", import.meta.url));
const read = (file: string) => JSON.parse(readFileSync(new URL(`../../../packages/protocol/src/${file}`, import.meta.url), "utf8"));

interface Example {
  name: string;
  method: string;
  target: string;
  signed: boolean;
  body?: object;
  bytes?: string;
  times?: number;
  status: number;
  answer?: { id?: string };
  answerBytes?: string;
}

let on: GatedMonadd<ConstructorParameters<typeof GatedMonadd>[1]>;
beforeAll(async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-app-photos-")));
  const [state, repo, HOME] = ["state", "work/app", "user"].map((name) => join(root, name)) as [string, string, string];
  for (const folder of [state, repo, HOME]) {
    mkdirSync(folder, { recursive: true });
  }
  git(repo, "init", "-q");
  const bench = { root, state, repo, model: { url: "" }, env: { HOME }, close: () => removeDir(root) };
  on = new GatedMonadd("claude-acp", bench, { MONAD_BACKEND_CMD: `${process.execPath} ${FAKE_AGENT}` });
  await on.start();
});
afterAll(() => on?.close());

/**
 * The same for two of one kind: times and numbers of events. And why Claude cannot decide by itself here, which on Windows is another
 * reason than in the example (app-permissions-monadd.test.ts has both).
 */
const alike = (value: unknown): unknown =>
  JSON.parse(
    JSON.stringify(value).replace(/"\d{4}-\d\d-\d\dT[\d:.]+Z"/g, '"a time"').replace(/"lastSeq":\d+/g, '"lastSeq":0'),
    (_key, part) => (part?.id === "auto" && part.offered === false ? { id: part.id, offered: part.offered } : part),
  );

test.each([["photos-examples.json", "photos-v1"], ["files-examples.json", "files-v1"]])("each request of %s gets the answer that the example has", async (file, capability) => {
  const examples = read(file);
  const { capabilities, backends } = MachineResponseSchema.parse((await on.phone.machine()).json);
  expect([capabilities.includes(capability), backends?.[0]?.seesPictures]).toEqual([true, true]);
  // What the example has, and what there is here. The first answer goes on until somebody ends it, so that the messages after it wait.
  const ids: Array<[string, string]> = [
    [examples.deviceId, on.phone.deviceId as string],
    [examples.projectId, on.projectId],
    [examples.text, `${examples.text} fake-agent:until-cancel`],
  ];
  const here = (text: string) => ids.reduce((so, [theirs, ours]) => so.replaceAll(theirs, ours), text);
  const there = (value: unknown) => JSON.parse(ids.reduce((so, [theirs, ours]) => so.replaceAll(ours, theirs), JSON.stringify(value)));
  const made: Example[] = [];
  for (const { name, method, target, signed, body, bytes, times = 1, answer, answerBytes } of examples.requests as Example[]) {
    const nonce = signed ? await on.phone.challenge() : undefined;
    const sent = bytes === undefined ? body && here(JSON.stringify(body)) : Buffer.concat(Array(times).fill(Buffer.from(bytes, "base64")));
    const got = await on.phone.send(method, here(target), { nonce, body: sent });
    if (got.status === 200 && target.endsWith("/sessions")) {
      ids.push([answer?.id as string, got.json.id]);
    }
    made.push({
      ...{ name, method, target, signed, ...(body && { body }), ...(bytes && { bytes }), ...(times > 1 && { times }), status: got.status },
      ...(answerBytes === undefined ? { answer: there(got.json) } : { answerBytes: got.bytes.toString("base64") }),
    });
  }
  expect(alike(made)).toEqual(alike(examples.requests.map(({ signedText: _, ...request }: Example & { signedText?: string }) => request)));
  // What the log of the session has of the message that it was started with.
  const events = await on.log(ids.at(-1)?.[1] as string);
  expect(there(events.find(({ kind }) => kind === "prompt")?.payload.prompt)).toEqual(examples.prompt);
});
