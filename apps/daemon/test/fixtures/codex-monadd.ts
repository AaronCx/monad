import { expect } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { methods } from "@agentclientprotocol/sdk";
import { readAppConfig, writeAppConfig } from "@aaroncx/engine";
import {
  BACKEND_META_KEY,
  type DaemonInfo,
  type OpenPairingResponse,
  parseProofPairingLink,
  type ProofPairingLink,
  type Question,
  QuestionListSchema,
  sha256Hex,
} from "@aaroncx/protocol";
import { type CodexBench, codexBench } from "../../../../packages/backends/test/fixtures/codex.ts";
import { bootDaemon, connectClient, endDaemon, initialize, type TestClient, type TestDaemon, waitFor } from "../helpers.ts";
import { TestPhone } from "./proof-phone.ts";

/**
 * A real monadd with the pinned Codex behind the gate, a model server on loopback, a made-up sign-in and a paired phone:
 * src/main.ts under bun with a MONAD_HOME of its own.
 */
export class CodexMonadd {
  readonly bench: CodexBench;
  /** Where every program of this monadd puts what it needs for a while. */
  readonly temporary: string;
  daemon!: TestDaemon;
  phone!: TestPhone;
  /** The bench's repository, registered for phones. */
  projectId!: string;
  private readonly clients: TestClient[] = [];

  /** `more`: of monadd's environment. `plan`: of the made-up account. */
  constructor(readonly more: Record<string, string> = {}, plan?: string) {
    this.bench = codexBench({ plan });
    this.temporary = join(this.bench.root, "temporary");
  }

  /** One of these is killed, and leaves the folder of each start then: in the bench's, which goes at the end. */
  async boot(): Promise<void> {
    const { state, env, model } = this.bench;
    mkdirSync(this.temporary, { recursive: true });
    const folders = { HOME: env.HOME as string, USERPROFILE: env.HOME as string, TMPDIR: this.temporary, TEMP: this.temporary, TMP: this.temporary };
    this.daemon = await bootDaemon(state, { ...folders, MONAD_APP_TEST: "1", MONAD_CODEX_TEST_SERVER: model.url, ...this.more }, ["--app-port", "0"]);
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

  /** A session with Codex, as `monad run --backend codex-acp` opens one. */
  async open(by: TestClient): Promise<string> {
    const opened = await by.connection.agent.request(methods.agent.session.new, { cwd: this.bench.repo, mcpServers: [], _meta: { [BACKEND_META_KEY]: "codex-acp" } });
    expect(opened._meta?.[BACKEND_META_KEY]).toBe("codex-acp");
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
