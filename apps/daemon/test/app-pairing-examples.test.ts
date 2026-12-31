import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAppConfig, writeAppConfig } from "@aaroncx/engine";
import { type AppConfig, type OpenPairingResponse, parseProofPairingLink, type ProofPairingLink, proofPairingDoneDigits, type WaysResponse } from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { TestPhone } from "./fixtures/proof-phone.ts";
import { bootDaemon, endDaemon, type TestDaemon } from "./helpers.ts";

/**
 * pairing-examples.json, played: a phone that pairs in the network at home with a real monadd that never heard of Tailscale,
 * and what it hears once the computer has that too. The app's tests read the same file.
 */

setDefaultTimeout(60_000);

const examples = JSON.parse(readFileSync(new URL("../../../packages/protocol/src/pairing-examples.json", import.meta.url), "utf8")) as {
  links: Array<{ fields: ProofPairingLink }>;
  phone: { approvalKey: string; requestKey: string; reveal: string };
  random: string;
  nonce: string;
  deviceId: string;
  requests: Array<{ name: string; method: string; target: string; signed: boolean; body: object; status: number; answer: object }>;
  ways: Array<{ ways: Array<{ kind: string; host?: string }> }>;
};

let home: string;
let daemon: TestDaemon;

beforeAll(async () => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-app-pairing-")));
  daemon = await bootDaemon(home, { MONAD_APP_TEST: "1" }, ["--app-port", "0"]);
});

afterAll(async () => {
  if (daemon) {
    await endDaemon(daemon);
  }
  await removeDir(home);
});

async function master<T>(method: string, path: string, body?: object): Promise<T> {
  const headers = { authorization: `Bearer ${daemon.token}`, "content-type": "application/json" };
  const answer = await fetch(`http://127.0.0.1:${daemon.port}${path}`, { method, headers, ...(body && { body: JSON.stringify(body) }) });
  return (await answer.json()) as T;
}

test("each request of the pairing gets the answer that the example has, and the phone hears of the ways that it has", async () => {
  expect(await master<WaysResponse>("PUT", "/v1/app/ways", { home: true })).toMatchObject({ home: true, closed: { code: "nobody_paired" } });
  const opened = await master<OpenPairingResponse>("POST", "/v1/app/pairing");
  const link = parseProofPairingLink(opened.link) as ProofPairingLink;
  const theirs = examples.links[2]?.fields as ProofPairingLink;
  expect({ address: link.address, fields: Object.keys(link) }).toEqual({ address: theirs.address, fields: Object.keys(theirs) });

  const phone = new TestPhone({ baseUrl: "http://127.0.0.1:1", name: "Pocket" }).atHome(link.home?.port as number);
  const { commit } = phone.pairRequest(link);
  // The one of the example, and the one here.
  const ids: Array<[string, string]> = [
    [theirs.pairingId, link.pairingId],
    [theirs.secret, link.secret],
    [examples.phone.approvalKey, phone.approvalKey.publicKey],
    [examples.phone.requestKey, phone.requestKey.publicKey],
    [examples.phone.reveal, phone.reveal],
    [(examples.requests[0]?.body as { commit: string }).commit, commit],
  ];
  const here = (value: object) => JSON.parse(ids.reduce((so, [example, own]) => so.replaceAll(example, own), JSON.stringify(value)));
  const there = (value: object) => JSON.parse(ids.reduce((so, [example, own]) => so.replaceAll(own, example), JSON.stringify(value)));
  let nonce: string | undefined;
  for (const { name, method, target, signed, body, status, answer } of examples.requests) {
    const got = await phone.send(method, target, { body: here(body), ...(signed && { nonce }) });
    if (got.json.random) {
      phone.random = got.json.random;
      ids.push([examples.random, got.json.random]);
    } else if (got.json.nonce) {
      nonce = got.json.nonce;
      ids.push([examples.nonce, got.json.nonce]);
    } else if (got.json.deviceId) {
      phone.deviceId = got.json.deviceId;
      ids.push([examples.deviceId, got.json.deviceId]);
    } else {
      // The person types what stands on the phone, and gets the four that the phone then waits for.
      const confirmed = await master<{ done: string }>("POST", `/v1/app/pairing/${opened.id}/confirm`, { digits: phone.digits() });
      const { approvalKey, requestKey, reveal, random } = phone;
      expect(confirmed.done).toBe(proofPairingDoneDigits({ ...link, approvalKey: approvalKey.publicKey, requestKey: requestKey.publicKey, reveal, random: random as string }));
    }
    expect({ name, status: got.status, answer: there(got.json) }).toEqual({ name, status, answer });
  }

  const [atHome, later] = examples.ways.map(({ ways }) => ways);
  const own = { ...atHome?.[0], hosts: link.home?.hosts, port: link.home?.port };
  expect((await phone.machine()).json.ways).toEqual([own]);
  // What `monad device expose` writes.
  const path = join(home, "app.json");
  const tailnet = later?.find(({ kind }) => kind === "tailnet");
  writeAppConfig({ ...(readAppConfig(path) as AppConfig), address: `https://${tailnet?.host}:7443` }, path);
  expect((await phone.machine()).json.ways).toEqual([own, tailnet]);
  expect(later?.map(({ kind }) => kind)).toEqual(["home", "tailnet"]);
});
