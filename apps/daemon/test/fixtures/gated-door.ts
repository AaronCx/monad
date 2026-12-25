import { afterEach, expect } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GatedLook } from "@aaroncx/backends";
import type { NativeSetup } from "@aaroncx/backends/native";
import { type BackendFactory, Projects, type RunOptions, SessionManager, SessionStore, writeAppConfig } from "@aaroncx/engine";
import { type OpenPairingResponse, parseProofPairingLink, type ProofPairingLink, SessionSummarySchema } from "@aaroncx/protocol";
import { removeDir } from "../../../../packages/backends/test/fixtures/remove-dir.ts";
import { AppDoor } from "../../src/app/door.ts";
import { type GatedKind, harnessList } from "../../src/harnesses.ts";
import { TestPhone } from "./proof-phone.ts";

/** A phone at the door of a monadd without programs: a made-up Codex or opencode, and a look at it that the test sets. */

export const LOCAL = "native:pc/qwen";
/** One of the same server's that has no tools. It is in the list once a test has it found (`seen.found`). */
export const TALKS = "native:pc/gemma";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function repository(at: string): string {
  mkdirSync(at, { recursive: true });
  const env = { ...process.env, GIT_AUTHOR_NAME: "f", GIT_AUTHOR_EMAIL: "f@example.invalid", GIT_COMMITTER_NAME: "f", GIT_COMMITTER_EMAIL: "f@example.invalid" };
  writeFileSync(join(at, "README.md"), "read me\n");
  for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "first"]]) {
    execFileSync("git", args, { cwd: at, env });
  }
  return at;
}

export interface GatedDoorOptions {
  kind: GatedKind;
  /** What the list has of it, and what a look sees. */
  before: GatedLook | undefined;
  /** Throws where a session is not to start. */
  startsOr?: (...session: Parameters<BackendFactory>) => void;
}

export async function gatedDoor({ kind, before, startsOr }: GatedDoorOptions) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-app-gated-")));
  cleanups.push(() => removeDir(root));
  const home = join(root, "home");
  mkdirSync(home);
  mkdirSync(join(root, "somebody"));
  const env = { ...process.env, MONAD_HOME: home };
  const configPath = join(home, "app.json");
  writeAppConfig({ machineId: crypto.randomUUID(), address: "https://machine.example.ts.net:7443" }, configPath);
  const dbPath = join(home, "monad.db");
  const store = new SessionStore({ dbPath });
  /** Every message that an agent got, and what it ran on then. */
  const got: Array<{ backend: string; model?: string; effort?: string; text: string }> = [];
  const manager = new SessionManager({
    store,
    env,
    idleEndMs: 0,
    receiverOf: () => ({ mark: "one", ask: "The server pc gets this whole chat." }),
    createBackend: async (...session) => {
      startsOr?.(...session);
      const [{ backend, model, effort, trust, cwd }] = session;
      started.push({ trust, cwd });
      let on: RunOptions = { backend, model, effort };
      return {
        useOptions: (next) => {
          on = next;
        },
        prompt: async (params, beforeSend) => {
          beforeSend();
          got.push({ ...on, text: (params.prompt[0] as { text: string }).text });
          return { stopReason: "end_turn" };
        },
        cancel: async () => {},
        close: async () => {},
      };
    },
  });
  const started: Array<{ trust?: string; cwd: string }> = [];
  /** What a look sees now, what the list has, how often somebody waited for a look, and the models that the next look finds at the server. */
  const seen: { now?: GatedLook; listed?: GatedLook; looks: number; found: NativeSetup["models"] } = { now: before, listed: before, looks: 0, found: [] };
  const native: NativeSetup = { models: [{ id: LOCAL, model: "qwen" }], providers: [{ id: "pc", baseURL: "http://192.0.2.7:11434/v1", here: false, paid: false, keyed: false }] };
  const projects = new Projects(store, { env, home: join(root, "somebody") });
  const door = new AppDoor({
    manager,
    store,
    projects,
    env,
    harnesses: (machine) => harnessList({ state: "ready" }, native, { machine, secret: "" }, undefined, { [kind]: seen.listed }),
    lookFor: async (backend) => {
      if (backend === kind) {
        seen.looks += 1;
        seen.listed = seen.now;
      }
      native.models.push(...seen.found.splice(0));
    },
    canDecide: () => true,
    dbPath,
    configPath,
    port: 0,
    testMode: false,
    version: "0",
    log: () => {},
  });
  cleanups.push(async () => {
    await door.close();
    await manager.shutdown().catch(() => {});
    store.close();
  });
  const app = repository(join(root, "work", "app"));
  const picked = repository(join(root, "work", "picked"));
  const project = projects.add(app);
  // monad has no areas on Windows yet.
  const area = process.platform === "win32" ? undefined : await projects.addArea(join(root, "work"));
  /** A start in a folder that a person picked, where there are areas. */
  const inPicked = area === undefined ? [] : [{ folder: { areaId: area.id, path: ["picked"] } }];
  const opened = (await door.openPairing()).body as OpenPairingResponse;
  const phone = new TestPhone({ baseUrl: `http://127.0.0.1:${opened.appPort}`, keyKind: "secure-enclave", login: "phone-owner@example.com", host: "machine.example.ts.net:7443" });
  await phone.pair(parseProofPairingLink(opened.link) as ProofPairingLink);
  await phone.collect();
  expect(door.pairings.confirm(opened.id, phone.digits()).ok).toBe(true);
  expect((await phone.collect()).json?.status).toBe("paired");
  let count = 0;
  const signed = async (method: string, target: string, body: unknown) => await phone.send(method, target, { body, nonce: await phone.challenge() });
  const start = (more: object = {}, id = `m${++count}`, text = "Look at the build", query = "") =>
    signed("POST", `/app/v1/sessions${query}`, { backend: kind, mode: "interactive", ownCopy: false, prompt: { id, text }, ...more });
  const started200 = async (more: object = {}) => {
    const { status, json } = await start(more);
    expect({ status, json }).toMatchObject({ status: 200 });
    return SessionSummarySchema.parse(json);
  };
  /** All that a refused start may not make. */
  const made = () => ({ sessions: store.list().length, folders: existsSync(join(home, "worktrees")) ? readdirSync(join(home, "worktrees"), { recursive: true }) : [], got });
  return { root, app, picked, project, inPicked, store, manager, door, phone, seen, got, started, signed, start, started200, made };
}

export const refusal = ({ status, json }: { status: number; json: any }) => [status, json?.error?.code, json?.error?.message];
