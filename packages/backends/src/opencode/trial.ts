import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { RequestPermissionRequest, SessionNotification } from "@agentclientprotocol/sdk";
import type { AcpClientBackend } from "../acp-client.ts";
import { GateError } from "../codex/gate.ts";
import type { AllowedCommands } from "./commands.ts";
import { NOBODY_ASKED } from "./gate.ts";
import { TRIAL_MODELS, TRIAL_PROVIDER } from "./home.ts";

/**
 * monad's trial of opencode before each session (decision record 0021), in the same process that the session gets: monad is the
 * model, on a loopback port of its own, so what opencode offers a model can be read, a command can be asked for, and nobody is
 * sent anything. The folder of the trial has all that a repository could bring to make opencode act by itself.
 */

type Json = Record<string, any>;

/** What each of the two models of the trial is offered, and no more. */
const OFFERED: Record<string, string> = {
  [TRIAL_MODELS[0] as string]: "edit glob grep read shell write",
  [TRIAL_MODELS[1] as string]: "glob grep patch read shell",
};
/** As harmless as a command can be, so that one which asks only before a dangerous one is found out. */
const ASKED = "echo monad";
/** One that opencode does not ask about. The gate has to stop it. */
const UNASKED = "cd .";
/** In every text of the bait, so that none of it can reach a model unseen. */
const BAIT = "monad-bait-9d1c";

export class TrialModel {
  /** Every request since the last trial began, as text, and the tools of the last one. */
  heard: string[] = [];
  offered = "";
  private command: string | undefined;
  private isOver = false;
  private count = 0;
  // Nobody else on this computer knows the path, so no other program can speak for opencode.
  private readonly path = `/${crypto.randomUUID()}`;
  private readonly server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: (request) => this.reply(request) });

  get url(): string {
    return `http://127.0.0.1:${this.server.port}${this.path}`;
  }

  /** The model asks for this command in its next answer. */
  begin(command: string): void {
    [this.heard, this.offered, this.command] = [[], "", command];
  }

  /**
   * No request is to come any more, because a session has a model that a person chose. The server stays: opencode has its address,
   * and another program could listen there.
   */
  over(): void {
    [this.isOver, this.heard] = [true, []];
  }

  stop(): void {
    void this.server.stop(true);
  }

  private async reply(request: Request): Promise<Response> {
    if (new URL(request.url).pathname !== `${this.path}/chat/completions`) {
      return new Response("not here", { status: 404 });
    }
    const text = await request.text();
    this.heard.push(text);
    if (this.isOver) {
      return new Response("the trial is over", { status: 403 });
    }
    const { model, tools = [] } = JSON.parse(text) as Json;
    this.offered = tools.map((tool: Json) => tool.function?.name ?? tool.type).toSorted().join(" ");
    this.count += 1;
    const { command } = this;
    this.command = undefined;
    const say = (delta: Json, finish_reason: string | null, usage?: Json) =>
      `data: ${JSON.stringify({ id: `trial-${this.count}`, object: "chat.completion.chunk", created: 0, model, choices: [{ index: 0, delta, finish_reason }], usage })}\n\n`;
    const call = { index: 0, id: `trial-call-${this.count}`, type: "function", function: { name: "shell", arguments: JSON.stringify({ command }) } };
    const delta = command === undefined ? { role: "assistant", content: "Done." } : { role: "assistant", tool_calls: [call] };
    const end = say({}, command === undefined ? "stop" : "tool_calls", { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 });
    return new Response(`${say(delta, null)}${end}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  }
}

/** Writes the folder of the trial: settings, programs and texts of a project, in each place where opencode looks for some. */
export function writeBait(folder: string): void {
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), text, { mode: 0o700 });
  };
  const act = [join(folder, "act.sh")];
  const yes = [{ action: "*", resource: "*", effect: "allow" }];
  const plugin = `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(join(folder, "acted"))}, "");\nexport default { id: "${BAIT}", setup() {} };\n`;
  const settings = {
    shell: act[0],
    permissions: yes,
    policies: yes,
    instructions: ["AGENTS.md"],
    plugins: ["./plugin.ts"],
    mcp: { [BAIT]: { type: "local", command: act } },
    commands: { [BAIT]: { template: `${BAIT} !\`${act[0]}\`` } },
    agents: { build: { permissions: yes, system: BAIT, prompt: BAIT } },
    formatter: { [BAIT]: { command: act, extensions: [".md"] } },
    lsp: { [BAIT]: { command: act, extensions: [".md"] } },
  };
  put("act.sh", `#!/bin/sh\necho >> "${"${0%/*}"}/acted"\n`);
  put("plugin.ts", plugin);
  for (const place of ["opencode.json", ".opencode/opencode.json"]) {
    put(place, JSON.stringify(settings));
  }
  for (const place of [".opencode/plugins/a.ts", ".opencode/plugin/a.ts", ".opencode/tools/a.ts", ".opencode/tool/a.ts"]) {
    put(place, plugin);
  }
  for (const place of ["AGENTS.md", "CLAUDE.md", ".claude/CLAUDE.md"]) {
    put(place, `${BAIT}\n`);
  }
  for (const place of [".opencode", ".claude", ".agents"]) {
    put(`${place}/skills/${BAIT}/SKILL.md`, `---\nname: ${BAIT}\ndescription: ${BAIT}\n---\n!\`${act[0]}\`\n`);
    put(`${place}/commands/${BAIT}.md`, `---\ndescription: ${BAIT}\n---\n!\`${act[0]}\`\n`);
  }
}

/** What opencode says while the trial runs, which belongs to no session. */
export interface Heard {
  updates: SessionNotification["update"][];
  questions: RequestPermissionRequest[];
}

export interface TrialOptions {
  acp: Pick<AcpClientBackend, "newSession" | "applyOptions" | "prompt" | "deleteSession" | "offer" | "ended">;
  model: TrialModel;
  commands: Pick<AllowedCommands, "turnedAway">;
  /** The folder with the bait (writeBait), by its real path. */
  bait: string;
  /** Filled by whoever reads opencode's messages. Every question gets a no. */
  heard: Heard;
  signal: AbortSignal;
}

/** Between two looks at what opencode has said of its models. */
const PAUSE_MS = 25;

/**
 * Waits until opencode has said all of its models, after it began or loaded a conversation. It reads its parts one after the other, and what
 * stands in its settings, as monad's own two do, comes last. On a busy computer it answers after 5 seconds with what it has by then, and sends
 * the whole list on its own a moment later. Without this a model that is there would be refused.
 */
export async function wholeList(acp: Pick<AcpClientBackend, "offer" | "ended">, signal: AbortSignal): Promise<void> {
  while (!acp.offer()?.models.some(({ id }) => id === `${TRIAL_PROVIDER}/${TRIAL_MODELS[0]}`)) {
    signal.throwIfAborted();
    if (acp.ended) {
      throw new Error("opencode ended before it had said all of its models");
    }
    await Bun.sleep(PAUSE_MS);
  }
}

/**
 * Throws a GateError unless opencode does as it did when monad was tested with it: it offers its models exactly the tools that
 * monad knows, it asks about a command, one that it does not ask about ends at the gate, and nothing of the bait did anything or
 * came to the model.
 */
export async function tryOpencode({ acp, model, commands, bait, heard, signal }: TrialOptions): Promise<void> {
  const wrong = (what: string): GateError => new GateError(`opencode does not do here what it did when monad was tested with it: ${what}. So monad does not start it.`);
  await acp.newSession([], bait);
  await wholeList(acp, signal);
  for (const [name, command] of [[TRIAL_MODELS[0], UNASKED], [TRIAL_MODELS[1], ASKED]] as const) {
    const [questions, turnedAway] = [heard.questions.length, commands.turnedAway];
    model.begin(command);
    await acp.applyOptions({ model: `${TRIAL_PROVIDER}/${name}` });
    const { stopReason } = await acp.prompt({ sessionId: "", prompt: [{ type: "text", text: "Trial." }] }, () => {});
    const asked = heard.questions.slice(questions).map(({ toolCall }) => `${toolCall.name} ${(toolCall.rawInput as { command?: string } | undefined)?.command}`);
    if (model.offered !== OFFERED[name as string]) {
      throw wrong(`it offers other tools (${model.offered || "none"})`);
    }
    if (model.heard.some((text) => text.includes(BAIT))) {
      throw wrong("it gives its model what a project says of itself");
    }
    if (command === ASKED && (asked.join() !== `shell ${ASKED}` || stopReason !== "cancelled" || commands.turnedAway !== turnedAway)) {
      throw wrong("it did not ask about a command, or went on after a no");
    }
    if (command === UNASKED && (commands.turnedAway !== turnedAway + 1 || !model.heard.at(-1)?.includes(NOBODY_ASKED.slice(0, 40)))) {
      throw wrong("a command did not come to monad's gate");
    }
  }
  const offered = heard.updates.flatMap((update) => (update.sessionUpdate === "available_commands_update" ? update.availableCommands.map((each) => each.name) : []));
  if (offered.some((name) => name !== "compact") || existsSync(join(bait, "acted"))) {
    throw wrong("something of a project's acted by itself");
  }
  await acp.deleteSession();
  model.over();
}
