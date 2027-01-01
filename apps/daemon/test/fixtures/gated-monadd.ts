import { expect } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { methods } from "@agentclientprotocol/sdk";
import { DeviceStore, readAppConfig, writeAppConfig } from "@aaroncx/engine";
import {
  BACKEND_META_KEY,
  type DaemonInfo,
  MODEL_META_KEY,
  type OpenPairingResponse,
  parseProofPairingLink,
  type ProofPairingLink,
  type Question,
  QuestionListSchema,
  sha256Hex,
} from "@aaroncx/protocol";
import { bootDaemon, connectClient, endDaemon, initialize, type TestClient, type TestDaemon, waitFor } from "../helpers.ts";
import { TestPhone } from "./proof-phone.ts";

/** What a bench for a pinned program has: its folders, a model server on loopback, and its environment. */
interface Bench {
  root: string;
  state: string;
  repo: string;
  model: { url: string };
  env: Record<string, string | undefined>;
  close(): Promise<void>;
}

/**
 * A real monadd with a pinned program behind monad's gate, or with Claude Code on a local model, a model server on loopback, a made-up
 * sign-in and a paired phone: src/main.ts under bun with a MONAD_HOME of its own.
 */
export class GatedMonadd<B extends Bench> {
  /** Where every program of this monadd puts what it needs for a while. */
  readonly temporary: string;
  daemon!: TestDaemon;
  phone!: TestPhone;
  /** The bench's repository, registered for phones. */
  projectId!: string;
  private readonly clients: TestClient[] = [];
  /** Where it listens, in monadd's own words. */
  protected readonly ports: string[] = ["--app-port", "0"];

  /** `more`: of monadd's environment. */
  constructor(
    readonly backend: "claude-acp" | "codex-acp" | "opencode-acp" | `claude-local:${string}`,
    readonly bench: B,
    readonly more: Record<string, string>,
  ) {
    this.temporary = join(this.bench.root, "temporary");
  }

  /** One of these is killed, and leaves the folder of each start then: in the bench's, which goes at the end. */
  async boot(): Promise<void> {
    const { state, env } = this.bench;
    mkdirSync(this.temporary, { recursive: true });
    const folders = { HOME: env.HOME as string, USERPROFILE: env.HOME as string, TMPDIR: this.temporary, TEMP: this.temporary, TMP: this.temporary };
    this.daemon = await bootDaemon(state, { ...folders, MONAD_APP_TEST: "1", ...this.more }, this.ports);
  }

  async start(): Promise<this> {
    await this.boot();
    await this.master("POST", "/v1/app/pairing"); // Refused, and makes the machine id.
    const config = join(this.bench.state, "app.json");
    writeAppConfig({ machineId: readAppConfig(config)?.machineId as string, address: "https://monad-test.example.ts.net:7443" }, config);
    this.phone = await this.pair("Pocket");
    this.projectId = (await this.master("POST", "/v1/projects", { path: this.bench.repo, name: "App" })).json.project.id;
    return this;
  }

  async pair(name: string): Promise<TestPhone> {
    const opened = (await this.master("POST", "/v1/app/pairing")).json as OpenPairingResponse;
    const phone = new TestPhone({ baseUrl: `http://127.0.0.1:${opened.appPort}`, name, login: "phone-owner@example.com" });
    await phone.pair(parseProofPairingLink(opened.link) as ProofPairingLink);
    await phone.collect();
    await this.master("POST", `/v1/app/pairing/${opened.id}/confirm`, { digits: phone.digits() });
    expect((await phone.collect()).json?.status).toBe("paired");
    return phone;
  }

  /** What `monad permissions allow skip` does for the phone once ALLOW was typed: it writes into the database itself. */
  allowSkip(): void {
    const devices = new DeviceStore({ dbPath: join(this.bench.state, "monad.db") });
    try {
      devices.allow("skip", [this.phone.deviceId as string]);
    } finally {
      devices.close();
    }
  }

  /** Another monadd in the place of this one, which is gone, and the phone at its port. */
  async again(): Promise<void> {
    await this.boot();
    let port: number | undefined;
    await waitFor(() => {
      port = (JSON.parse(readFileSync(join(this.bench.state, "monadd.json"), "utf8")) as DaemonInfo).appPort;
      return port !== undefined;
    }, "the app listener");
    this.phone = this.phone.at(`http://127.0.0.1:${port}`);
  }

  async master(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
    const response = await fetch(`http://127.0.0.1:${this.daemon.port}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.daemon.token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, json: await response.json() };
  }

  /** A client as the command line is one. */
  async client(): Promise<TestClient> {
    const made = connectClient(this.daemon, "terminal");
    made.holdPermissions = true;
    this.clients.push(made);
    await initialize(made);
    return made;
  }

  /** A session as `monad run --backend codex-acp`, or with opencode and a model, opens one. */
  async open(by: TestClient, model?: string): Promise<string> {
    const _meta = { [BACKEND_META_KEY]: this.backend, ...(model === undefined ? {} : { [MODEL_META_KEY]: model }) };
    const opened = await by.connection.agent.request(methods.agent.session.new, { cwd: this.bench.repo, mcpServers: [], _meta });
    expect(opened._meta).toEqual(_meta);
    return opened.sessionId;
  }

  say(by: TestClient, sessionId: string, text: string) {
    return by.connection.agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text }] });
  }

  /** The question that waits in a session, as a phone gets it. `after` is one that was answered. */
  async question(sessionId: string, after?: Question): Promise<Question> {
    let found: Question | undefined;
    await waitFor(async () => {
      const { questions } = QuestionListSchema.parse((await this.phone.send("GET", "/app/v1/permissions")).json);
      found = questions.find((each) => each.sessionId === sessionId && each.key !== after?.key);
      return found !== undefined;
    }, "a question on the phone");
    return found as Question;
  }

  answer(asked: Question, choiceId: string, note?: string) {
    return this.phone.send("POST", `/app/v1/sessions/${asked.sessionId}/permissions/${asked.key}`, {
      body: { cardSha256: sha256Hex(asked.card), choiceId, ...(note === undefined ? {} : { note }) },
      nonce: asked.nonce,
    });
  }

  /** The end of a session's log, as a phone gets it. */
  async log(id: string): Promise<Array<{ seq: number; kind: string; payload: any }>> {
    return (await this.phone.send("GET", `/app/v1/sessions/${id}/events?before=end&limit=1000`)).json.events;
  }

  async close(): Promise<void> {
    this.clients.forEach(({ connection }) => connection.close());
    if (this.daemon) {
      await endDaemon(this.daemon);
    }
    await this.bench.close();
  }
}
