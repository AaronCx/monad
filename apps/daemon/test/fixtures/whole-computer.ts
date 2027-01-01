import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readAppConfig, writeAppConfig } from "@aaroncx/engine";
import type { AppConfig, OpenPairingResponse, SessionRecord } from "@aaroncx/protocol";
import { madeUpSignIn } from "../../../../packages/backends/test/fixtures/codex.ts";
import { shell } from "../../../../packages/backends/test/fixtures/fake-chat.ts";
import { startFakeOllama } from "../../../../packages/backends/test/fixtures/fake-ollama.ts";
import { command, startFakeResponses } from "../../../../packages/backends/test/fixtures/fake-responses.ts";
import { opencodeBench, signedIn } from "../../../../packages/backends/test/fixtures/opencode.ts";
import { fakeModelApi, type ToolCall } from "../../../../packages/backends/test/fixtures/real-vendor.ts";
import { git } from "../../../../packages/engine/test/fixtures/hostile-repo.ts";
import { createRelay, type Relay } from "../../../cli/src/relay.ts";
import { bootDaemon, endDaemon, type TestDaemon } from "../helpers.ts";
import { freePort } from "./free-port.ts";

/**
 * A computer for the app in a simulator: a real monadd in test mode with the pinned Claude Code, Codex and opencode and an Ollama,
 * all signed in with made-up keys. Behind each stands a model server on loopback, which has the agent run the commands that the
 * test names. Everything else, from the finger on the phone to the file on the disk, is as it is for a person.
 */

export const AGENTS = ["claude-acp", "codex-acp", "opencode-acp", "native"] as const;
export type Agent = (typeof AGENTS)[number];
/** The models of the made-up Ollama. */
export const LOCAL = ["qwen3:8b", "gemma4:12b"];

export class WholeComputer {
  private readonly bench = opencodeBench();
  private readonly codex = startFakeResponses();
  private readonly claudeCalls: ToolCall[] = [];
  private readonly claude = fakeModelApi(this.claudeCalls);
  private readonly models = Object.fromEntries(LOCAL.map((name) => [name, { context: 40_960, capabilities: ["completion", "tools"] }]));
  private readonly ollama = startFakeOllama({ models: this.models });
  private readonly localCommands: string[] = [];
  private daemon?: TestDaemon;
  private pairing?: string;
  private relay?: Relay;
  private relayPort = 0;
  private homePort = 0;
  /** Another one each time: with the same name a phone takes it for the last one, whose keys have changed. */
  host = `harbour-${crypto.randomUUID().slice(0, 6)}.example.ts.net`;

  /** Where the app looks for it. */
  appPort = 0;

  private constructor() {}

  /** A port that is not given is one that is free. */
  static async start(appPort?: number, relayPort = 0, homePort?: number): Promise<WholeComputer> {
    const made = new WholeComputer();
    made.relayPort = relayPort;
    try {
      made.homePort = homePort ?? (await freePort());
      made.appPort = appPort ?? (await freePort()); // It comes back at the same place after a restart.
      await made.prepare();
      await made.up();
      await made.introduce();
      return made;
    } catch (error) {
      await made.close().catch((second) => console.error(second));
      throw error;
    }
  }

  /** The folder that a phone may use. What the agents write is in it. */
  get repo(): string {
    return this.bench.repo;
  }

  private async prepare(): Promise<void> {
    const { state, user, repo } = this.bench;
    await signedIn(this.bench, "anthropic", "chatgpt");
    mkdirSync(join(state, "codex"), { recursive: true });
    writeFileSync(join(state, "codex", "auth.json"), madeUpSignIn(), { mode: 0o600 });
    // Claude Code's process has nothing of monadd's environment, so what it is to use is in the settings of this person.
    const env = { ANTHROPIC_BASE_URL: this.claude.url, ANTHROPIC_API_KEY: "made-up", HTTPS_PROXY: this.bench.proxy, NO_PROXY: "127.0.0.1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1" };
    mkdirSync(join(user, ".claude"));
    writeFileSync(join(user, ".claude", "settings.json"), JSON.stringify({ env }));
    writeFileSync(join(repo, "README.md"), "# Harbour\n\nA made-up project.\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "first");
    this.ollama.state.chat = () => {
      const next = this.localCommands.shift();
      const call = { function: { name: "shell", arguments: { command: next } } };
      const line = (message: object, done = false) => JSON.stringify({ model: "local", created_at: "2026-12-23T10:00:00Z", message: { role: "assistant", content: "", ...message }, done, ...(done && { done_reason: "stop", prompt_eval_count: 9, eval_count: 3 }) });
      return next === undefined ? undefined : new Response(`${line({ tool_calls: [call] })}\n${line({}, true)}\n`, { headers: { "content-type": "application/x-ndjson" } });
    };
  }

  /** What `monad device expose` and `monad project add --area` would do. */
  private async introduce(): Promise<void> {
    await this.master("POST", "/v1/app/pairing"); // Refused, and makes the machine id.
    this.useTailnet(true);
    await this.master("POST", "/v1/projects", { path: join(this.bench.root, "work"), area: true });
    await this.master("POST", "/v1/projects", { path: this.repo, name: "Harbour" });
  }

  async master(method: string, path: string, body?: unknown): Promise<any> {
    const { port, token } = this.daemon as TestDaemon;
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    return await (await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })).json();
  }

  async up(): Promise<void> {
    const { state, user, root, model, proxy } = this.bench;
    const temporary = join(root, "temporary");
    mkdirSync(temporary, { recursive: true });
    this.daemon = await bootDaemon(
      state,
      {
        HOME: user,
        USERPROFILE: user,
        TMPDIR: temporary,
        MONAD_APP_TEST: "1",
        MONAD_APP_TEST_HOME_PORT: String(this.homePort),
        MONAD_BACKEND_CMD: "",
        MONAD_CODEX_TEST_SERVER: this.codex.url,
        MONAD_OPENCODE_TEST_SERVER: model.url,
        MONAD_OPENCODE_TEST_PROXY: proxy,
        MONAD_OLLAMA_PORT: this.ollama.port,
      },
      ["--app-port", String(this.appPort)],
    );
  }

  async down(): Promise<void> {
    if (this.daemon !== undefined) {
      await endDaemon(this.daemon);
      this.daemon = undefined;
    }
  }

  /** `monad device expose`, or `unexpose`: whether the computer has an address in Tailscale. */
  useTailnet(isThere: boolean): void {
    const path = join(this.bench.state, "app.json");
    writeAppConfig({ ...(readAppConfig(path) as AppConfig), address: isThere ? `https://${this.host}:7443` : undefined }, path);
  }

  /** `monad device expose --home`, or `unexpose --home`. */
  async useHome(isOpen: boolean): Promise<void> {
    await this.master("PUT", "/v1/app/ways", { home: isOpen });
  }

  /**
   * `monad relay` on this computer, and with it `monad device expose --relay`. "down" ends the relay alone, as when its machine is off, and
   * "off" is `monad device unexpose --relay`. Gives the port that it has or had.
   */
  async useRelay(state: "up" | "down" | "off"): Promise<number> {
    this.relay?.close();
    this.relay = undefined;
    if (state === "off") {
      await this.master("PUT", "/v1/app/ways", { relay: null });
    }
    if (state === "up") {
      this.relayPort ||= await freePort();
      const body = { relay: `127.0.0.1:${this.relayPort}` };
      const { relay } = await this.master("PUT", "/v1/app/ways", body); // It says the name that the relay has to allow.
      this.relay = createRelay({ allow: [relay.name] });
      await this.relay.listen(this.relayPort, ["127.0.0.1"]);
      const now = await this.master("PUT", "/v1/app/ways", body); // Calls it now, and not after a pause.
      if (now.relay?.state !== "connected") {
        throw new Error(`the line to the relay does not stand: ${now.relay?.state} ${now.relay?.error ?? ""}`);
      }
    }
    return this.relayPort;
  }

  /** `monad device pair`: the code on the screen. Where the door at home is shut it is the link for the phone too. */
  async link(): Promise<string> {
    const { id, link } = (await this.master("POST", "/v1/app/pairing")) as OpenPairingResponse;
    this.pairing = id;
    return link;
  }

  /** The six digits, as the person types them at the computer. */
  async digits(digits: string): Promise<any> {
    return await this.master("POST", `/v1/app/pairing/${this.pairing}/confirm`, { digits });
  }

  /** The next thing that the model of this agent does is to run this command. */
  next(agent: Agent, line: string): void {
    const add = {
      "claude-acp": () => this.claudeCalls.push({ name: "Bash", input: { command: line, description: "Write a mark" } }),
      "codex-acp": () => this.codex.next.push(command(line)),
      "opencode-acp": () => this.bench.model.next.push(shell(line)),
      native: () => this.localCommands.push(line),
    };
    add[agent]();
  }

  /** The model of each question that reached the server behind an agent, in their order. */
  asked(): Record<Agent, string[]> {
    return {
      "claude-acp": this.claude.asked.map(({ model }) => String(model)),
      "codex-acp": this.codex.requests.map(({ model }) => model),
      "opencode-acp": this.bench.model.requests.map(({ model }) => model),
      native: this.ollama.chats().map(({ body }) => String(body.model)),
    };
  }

  async sessions(): Promise<SessionRecord[]> {
    return (await this.master("GET", "/v1/sessions")).sessions;
  }

  /** The words of each message in the log, in their order: a message that arrived twice stands there twice. */
  messages(): string[] {
    const log = new Database(join(this.bench.state, "monad.db"), { readonly: true });
    try {
      const rows = log.query<{ payload: string }, []>("SELECT payload FROM events WHERE kind = 'prompt' ORDER BY rowid").all();
      return rows.map(({ payload }) => JSON.parse(payload).prompt.map(({ text }: { text?: string }) => text ?? "").join(""));
    } finally {
      log.close();
    }
  }

  /** What is in a file of the folder or of a session's own copy of it, or undefined where there is none. */
  async file(name: string): Promise<string | undefined> {
    const folders = new Set([this.repo, ...(await this.sessions()).map(({ cwd }) => cwd)]);
    const at = [...folders].map((folder) => join(folder, name)).find((path) => existsSync(path));
    return at && readFileSync(at, "utf8");
  }

  /** What a program wanted of another computer. It got nothing. */
  get outside(): string[] {
    return this.bench.outside;
  }

  async close(): Promise<void> {
    try {
      await this.down();
    } finally {
      this.relay?.close();
      this.codex.stop();
      this.claude.stop();
      this.ollama.stop();
      await this.bench.close();
    }
  }
}

/**
 * What the test in the simulator asks of the person at the computer, and of the models. Whoever may ask here can pair a phone, choose a
 * command and say yes to it, and that command runs with the rights of whoever started this. So only programs of this Mac get an
 * answer: a page in a browser names its own origin, or the name by which it found the port.
 */
export function remoteControl(computer: WholeComputer | Promise<WholeComputer>, port = 0) {
  const acts: Record<string, (on: WholeComputer, body: any) => unknown> = {
    "/link": async (on) => ({ link: await on.link() }),
    "/digits": (on, { digits }) => on.digits(digits),
    "/next": (on, { agent, command }) => on.next(agent, command),
    "/about": (on) => ({ host: on.host, appPort: on.appPort }),
    "/file": async (on, { name }) => ({ text: (await on.file(name)) ?? null }),
    "/sessions": async (on) => ({ sessions: (await on.sessions()).map(({ id, backend, status }) => ({ id, backend, status })) }),
    "/asked": (on) => on.asked(),
    "/messages": (on) => ({ messages: on.messages() }),
    "/outside": (on) => ({ outside: on.outside }),
    "/down": (on) => on.down(),
    "/up": (on) => on.up(),
    "/relay": async (on, { state }) => ({ port: await on.useRelay(state) }),
    "/tailnet": (on, { state }) => on.useTailnet(state === "up"),
    "/home": (on, { state }) => on.useHome(state === "up"),
  };
  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    idleTimeout: 0,
    async fetch(request, server) {
      const act = acts[new URL(request.url).pathname];
      const isFromHere = request.headers.get("host") === `127.0.0.1:${server.port}` && !request.headers.has("origin");
      if (request.method !== "POST" || act === undefined || !isFromHere) {
        return new Response("no", { status: 404 });
      }
      try {
        return Response.json((await act(await computer, await request.json())) ?? {});
      } catch (error) {
        return Response.json({ failed: String(error) }, { status: 500 });
      }
    },
  });
}

// bun apps/daemon/test/fixtures/whole-computer.ts [<control port> <app port> <relay port> <home port>]: prints the first two, and ends with a
// signal or with whoever started it. A start that is cut off is waited for, so that all of it can be ended.
if (import.meta.main) {
  const [controlPort, appPort, relayPort, homePort] = process.argv.slice(2, 6).map(Number);
  const starter = process.ppid;
  const over = new Promise<void>((resolve) => {
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
      process.on(signal, () => resolve());
    }
    setInterval(() => process.ppid !== starter && resolve(), 1_000);
  });
  const made = Promise.withResolvers<WholeComputer>();
  const control = remoteControl(made.promise, controlPort); // First: where its port is taken, there is nothing to end yet.
  let code = 0;
  try {
    const on = await WholeComputer.start(appPort, relayPort, homePort);
    made.resolve(on);
    console.log(JSON.stringify({ control: control.port, app: on.appPort }));
    await over;
    await control.stop(true);
    await on.close();
  } catch (error) {
    console.error(error);
    code = 1;
  }
  process.exit(code); // What a pretend server still holds is of no use to anybody.
}
