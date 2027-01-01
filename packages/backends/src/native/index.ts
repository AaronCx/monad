/// <reference path="./text-modules.d.ts" />
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { PromptRequest, PromptResponse, StopReason } from "@agentclientprotocol/sdk";
import { attachmentGone, attachmentLink, type BackendHooks, BackendSetupError, monadStateDir, NoRoomError, type RunOptions, type SessionBackend } from "@aaroncx/engine";
import { parseBackendId, type SessionMode, type SessionRecord, USAGE_PARTIAL_META_KEY } from "@aaroncx/protocol";
import { type LanguageModelMiddleware, tool, wrapLanguageModel } from "ai";
import { z } from "zod";
import { vendorGitEnv } from "../claude.ts";
import { AcpOutlet } from "./acp.ts";
import { SAID_LIMIT } from "./history.ts";
import { type Agent, type Limits, Turn, type TurnStats } from "./loop.ts";
import { UnfitServerError } from "./ollama.ts";
import { Secrets } from "./output.ts";
import prompt from "./prompt.md" with { type: "text" };
import talkPrompt from "./talk-prompt.md" with { type: "text" };
import {
  buildNativeModel,
  configuredKeys,
  isOwnAddress,
  isTooLong,
  loadProvidersConfig,
  type NativeModel,
  nativeProviderFetch,
  type ProvidersConfig,
  providerErrorDetail,
  providerErrorText,
  refusalOf,
  secretKeys,
} from "./provider.ts";
import type { ChecksCaller } from "./tools/checks.ts";
import { offeredTools } from "./tools/index.ts";
import { ProcessTable, shellEnvironment } from "./tools/shell.ts";

export type { TurnStats } from "./loop.ts";
export { createClaudeDoor, type DoorChat } from "./claude-door.ts";
export { keysOut } from "./clean.ts";
export { LEAST_FOR_CLAUDE, type SizeForClaude } from "./claude-size.ts";
export { lookAtServer, type ServerLook, type ServerModel } from "./found.ts";
export { askForModels, type Offer, type OfferedModel } from "./catalog.ts";
export { removeMember, setMember } from "./json-edit.ts";
export { FOUND_HERE, isFoundHere, nameOf, SERVER_NAMES, type ServerKind, wholeName } from "./servers.ts";
export { createMixedResolver } from "./mixed.ts";
export { GET_A_MODEL, isCloudName, OLDEST_OLLAMA } from "./ollama.ts";
export {
  addressMark,
  changeProviders,
  type Found,
  goesThroughProxy,
  idBaseUrlRefusal,
  isCompany,
  isListening,
  isOpenToRead,
  isProviderName,
  loadProvidersConfig,
  looksLikeKey,
  type NativeSetup,
  nativeSetup,
  type ProviderPlace,
  providerPlace,
  providersNotes,
  providersPath,
  refuseKey,
} from "./provider.ts";
export { type ChecksCaller, httpChecksCaller } from "./tools/checks.ts";
export { PROVIDER_KEY_VARIABLES, reapNativeLeftovers } from "./tools/shell.ts";

type ModelStream = Awaited<ReturnType<NonNullable<LanguageModelMiddleware["wrapStream"]>>>["stream"];
type StreamPart = ModelStream extends ReadableStream<infer Part> ? Part : never;
/** What a stream has before a model says anything, and an error. */
const NO_ANSWER: StreamPart["type"][] = ["stream-start", "response-metadata", "raw", "error"];
const CLOSE_WAIT_MS = 3000;
/** chunkMs is this long because some servers, Ollama for one, send nothing while a model writes a tool call. */
const LIMITS: Limits = { maxSteps: 100, wallClockMs: 3_600_000, firstChunkMs: 600_000, chunkMs: 600_000 };

export interface NativeBackendOptions {
  /** Holds one private directory per session for command output. */
  scratchRoot: string;
  /** What shell commands see of this process's environment (shellEnvironment). */
  shellEnv: "minimal" | "inherit";
  /** What close does with processes a call left running in the background on purpose. */
  backgroundOnClose: "kill" | "keep";
  /** Which base URLs a backend id may name (idBaseUrlRefusal). */
  idBaseUrl: "any" | "loopback-or-configured";
  /** Runs the session's monad-checks tools. Without one they are not offered. */
  checks?: (record: SessionRecord) => ChecksCaller | undefined;
  limits?: Partial<Limits>;
  /** After every model step, and when the turn ends. */
  onStats?: (stats: TurnStats) => void;
  /** Before a turn on a model whose server says that it has no tools. */
  onOnlyTalks?: () => void;
  env?: Record<string, string | undefined>;
  /** For tests: used instead of the model the id names. It makes no request, so `beforeSend` is asked as the turn begins. */
  model?: NativeModel["model"];
  /** For tests: what keepThinking knows of that one. */
  thinking?: NativeModel["thinking"];
}

/** How a turn's ending is called in ACP, where the name differs. */
const STOP_REASONS: Partial<Record<TurnStats["stop"], StopReason>> = {
  max_steps: "max_turn_requests",
  wall_clock: "max_turn_requests",
  context: "max_tokens",
};

/**
 * monad's own agent loop as a session's backend. It keeps no conversation: every turn rebuilds it from the
 * log. A mode changes nothing in it but whether a model that only talks may have a turn; the policy reads the mode per request.
 */
export class NativeBackend implements SessionBackend {
  private agent: Agent;
  private readonly secrets: Secrets;
  private readonly keys: Secrets;
  private readonly procs: ProcessTable;
  private readonly shellEnv: Record<string, string | undefined>;
  private turn: Turn | undefined;
  private running: Promise<unknown> = Promise.resolve();
  private closing: Promise<void> | undefined;
  private mode: SessionMode;
  /**
   * The message of the turn that runs: whether it may go out (SessionBackend.prompt), and whether a model can have it, as
   * a request with it is under way or one was answered. A request that failed leaves it with nobody.
   */
  private message: { ask: (outdated: boolean, nobodyHasIt?: boolean) => void; out: boolean } | undefined;
  /** The id whose model `agent` has, and what providers.json said then. */
  private backend: string;
  private configured: ProvidersConfig;

  /**
   * Throws what is wrong with the id, providers.json or the key. Sends and writes nothing. In an untrusted
   * session the shell gets the git settings the vendor gets, so that a command a human allows runs no hook of
   * the worktree's; on a git that ignores them there is no session.
   */
  static async start(
    record: SessionRecord,
    hooks: BackendHooks,
    options: NativeBackendOptions,
    signal?: AbortSignal,
  ): Promise<NativeBackend> {
    const backend = new NativeBackend(record, hooks, options);
    const { trust, cwd, pr } = record;
    Object.assign(backend.shellEnv, await vendorGitEnv(trust, cwd, backend.shellEnv, pr === undefined, signal));
    return backend;
  }

  private constructor(
    record: SessionRecord,
    private readonly hooks: BackendHooks,
    private readonly options: NativeBackendOptions,
  ) {
    const { env = process.env, scratchRoot } = options;
    const { id, cwd, backend, mode } = record;
    this.mode = mode;
    const config = this.config();
    this.secrets = new Secrets();
    this.keys = new Secrets();
    const runsOn = this.modelOf(backend, config);
    this.backend = backend;
    this.configured = config;
    const scratchDir = join(scratchRoot, id);
    this.procs = new ProcessTable(scratchDir);
    this.shellEnv = shellEnvironment(options.shellEnv, env, cwd, this.secrets);
    const context = {
      cwd,
      stateDir: monadStateDir(env),
      scratchDir,
      env: this.shellEnv,
      secrets: this.secrets,
      checks: options.checks?.(record),
      procs: this.procs,
    };
    const tools = offeredTools(context.checks);
    const instructions = prompt.trim().replace("{{platform}}", process.platform).replace("{{cwd}}", () => cwd);
    const definitions = tools.map((each) => [each.modelName, each.description, z.toJSONSchema(each.inputSchema)]);
    const talk = talkPrompt.trim();
    this.agent = {
      ...runsOn,
      instructions,
      tools,
      toolSet: Object.fromEntries(
        tools.map(({ modelName, description, inputSchema }) => [modelName, tool({ description, inputSchema })]),
      ),
      scaffoldChars: instructions.length + JSON.stringify(definitions).length,
      talk: { instructions: talk, tools: [], toolSet: {}, scaffoldChars: talk.length },
      limits: { ...LIMITS, ...config.loop, ...options.limits },
      outlet: new AcpOutlet(id, hooks, this.secrets),
      secrets: this.secrets,
      keys: this.keys,
      context: (toolCallId) => ({ ...context, toolCallId }),
      onError: hooks.onError,
      picture: (picture) => {
        const [block] = hooks.withAttachments?.([attachmentLink(picture)]) ?? [];
        return block?.type === "image" ? { type: "file", mediaType: block.mimeType, data: block.data } : attachmentGone(picture);
      },
      file: (file) => {
        const [block] = hooks.withAttachments?.([attachmentLink(file)]) ?? [];
        return block?.type === "text" ? block.text : attachmentGone(file);
      },
      onStats: options.onStats ?? (() => {}),
      ownCalls: new Set(),
      elided: new Set(),
      saidLimit: SAID_LIMIT,
      oldFiles: new Map(),
      oldPictures: 0,
      refusedPictures: new Set(),
      doubtedPictures: new Set(),
      takenPictures: new Set(),
      pictureSizes: new Map(),
    };
  }

  /** What a turn asks for and how its failures read, by the backend id. Throws what is wrong with the id or its settings. */
  private modelOf(backend: string, config: ProvidersConfig): Pick<Agent, "model" | "thinking" | "settings" | "look" | "oneCallEach" | "errorText" | "refusalOf"> {
    const spec = parseBackendId(backend);
    if (spec?.kind !== "native") {
      throw new Error(`"${backend}" is not a native backend id`);
    }
    const { idBaseUrl, env = process.env, model: scripted } = this.options;
    const { model, thinking, settings, look, oneCallEach, baseURL } = orSetupError(
      () => buildNativeModel(spec, config, env, { idBaseUrl, fetch: this.request(), fetchCount: this.request(true) }),
      `monad cannot use ${spec.provider} as it is set up now. On the computer run: monad harness`,
      spec.baseURL === undefined ? "model" : undefined, // With an address of its own it keeps its model, so no choice helps.
    );
    this.learnKeys(config);
    return {
      model: scripted ?? this.watched(model),
      thinking: scripted ? this.options.thinking : thinking,
      settings,
      look: scripted === undefined && look ? (signal) => this.lookFirst(look(signal, { isForFiles: this.mode !== "interactive" }), signal) : undefined,
      oneCallEach,
      errorText: (error) => {
        console.error(`monad native: ${this.secrets.scrub(providerErrorDetail(error, baseURL)).slice(0, 1000)}`);
        return this.secrets.scrub(providerErrorText(error, backend)).slice(0, 500);
      },
      refusalOf: (error) => refusalOf(error, isOwnAddress(spec.provider, baseURL)),
    };
  }

  /**
   * The look before a turn. Where the server gets no chat, the message stays in it as one that a server did not answer, so
   * whoever sends it is asked as before a request: it can have another provider by now, or another address. And it hears that nobody
   * has the message, for which another AI may be there.
   */
  private async lookFirst(looking: ReturnType<NonNullable<NativeModel["look"]>>, signal: AbortSignal): Promise<NativeModel["settings"]> {
    try {
      const settings = await looking;
      if (settings.onlyTalks) {
        this.options.onOnlyTalks?.();
      }
      return settings;
    } catch (error) {
      if (!signal.aborted) {
        this.message?.ask(this.isOutdated(), true);
      }
      throw error;
    }
  }

  private config(): ProvidersConfig {
    return orSetupError(
      () => loadProvidersConfig(this.options.env ?? process.env),
      "monad cannot read its providers.json, so none of its own models can run. On the computer run: monad harness",
    );
  }

  async setSessionMode(mode: SessionMode): Promise<undefined> {
    this.mode = mode;
  }

  private learnKeys(config: ProvidersConfig): void {
    const { env = process.env } = this.options;
    this.secrets.add(configuredKeys(config, env));
    this.keys.add(secretKeys(config, env));
  }

  /**
   * The next turn runs on the model that the id names, at the address and with the key that providers.json has now: an entry
   * that was taken out gets nothing more, and a key that was put right helps at once. Throws as start does, also where the
   * file cannot be read, because nobody knows then what it still allows. Another model gets the whole conversation from
   * the log, so what was shortened to fit the one before is whole again; the background commands of the session run on.
   */
  useOptions({ backend }: RunOptions): void {
    const config = this.config();
    if (backend === this.backend && isDeepStrictEqual(config, this.configured)) {
      return;
    }
    const runsOn = this.modelOf(backend, config);
    this.agent = { ...this.agent, ...runsOn, elided: new Set(), saidLimit: SAID_LIMIT, oldFiles: new Map(), oldPictures: 0, refusedPictures: new Set(), doubtedPictures: new Set(), takenPictures: new Set(), pictureSizes: new Map(), tokensPerChar: undefined };
    this.backend = backend;
    this.configured = config;
  }

  /** Whether providers.json says something else than useOptions read, or cannot be read: that says what is wrong with it. */
  private isOutdated(): boolean {
    try {
      return !isDeepStrictEqual(this.config(), this.configured);
    } catch {
      return true;
    }
  }

  /** Characters of the instructions and tool definitions, for an estimate where no usage is reported. */
  get scaffoldChars(): number {
    return this.agent.scaffoldChars;
  }

  /**
   * Every request to a model. Those of a turn's first step take the message out, so each of them asks here, behind all that
   * the loop and the SDK wait for before it: the first one, and every one that the SDK sends again, whatever failed before,
   * which can be much later. It would go to the address and with the key that providers.json had as the turn began. One that only
   * counts the text (`isCount`) takes it out too, but it may say that the chat does not fit, and then no model gets the message.
   */
  private request(isCount = false): typeof fetch {
    return (async (url: string, init?: RequestInit) => {
      if (this.message && this.turn?.inFirstStep) {
        this.message.ask(this.isOutdated(), isCount);
        this.message.out = true;
      }
      return await nativeProviderFetch(url, init);
    }) as typeof fetch;
  }

  /**
   * `model`, whose failed requests leave the message with nobody. An error can also be all that an answer with status 200
   * has, which only the stream shows, and the SDK then sends the request again too. Of a request that is stopped nobody
   * knows whether the model has it.
   */
  private watched(model: NativeModel["model"]): NativeModel["model"] {
    return wrapLanguageModel({
      model,
      middleware: {
        specificationVersion: "v4",
        wrapStream: async ({ doStream, params: { abortSignal } }) => {
          const { message } = this;
          const failed = () => {
            if (message && !abortSignal?.aborted) {
              message.out = false;
            }
          };
          try {
            const { stream, ...rest } = await doStream();
            let begun = false;
            const watch = new TransformStream<StreamPart, StreamPart>({
              transform: (part, controller) => {
                if (part.type === "error" && !begun) {
                  failed();
                }
                begun ||= !NO_ANSWER.includes(part.type);
                if (begun && message) {
                  message.out = true; // Also behind an error, such as a line that the SDK could not read.
                }
                controller.enqueue(part);
              },
            });
            return { ...rest, stream: stream.pipeThrough(watch) };
          } catch (error) {
            failed();
            if (error instanceof UnfitServerError && !abortSignal?.aborted && this.turn?.inFirstStep) {
              message?.ask(this.isOutdated(), true); // As before a turn (lookFirst): the server got no chat.
            }
            throw error;
          }
        },
      },
    });
  }

  /** The prompt itself is already in the log. Rejects when the model or monad fails, or `ask` kept it back. */
  async prompt(_params: PromptRequest, ask: (outdated?: boolean, nobodyHasIt?: boolean) => void): Promise<PromptResponse> {
    if (this.closing !== undefined) {
      throw new Error("backend closed");
    }
    try {
      if (this.options.model) {
        ask();
      } else {
        this.message = { ask, out: false };
      }
      const turn = new Turn(this.agent, this.hooks.isNext?.());
      this.turn = turn;
      const run = turn.run(this.hooks.replayLog());
      this.running = run.catch(() => {});
      const { stop, ...tokens } = await run;
      if (stop === "cancelled" && turn.inFirstStep && this.message?.out === false) {
        ask(false, true); // Stopped while no model had the message: whoever keeps it back says what becomes of it.
      }
      const stopReason = STOP_REASONS[stop] ?? (stop as StopReason);
      const { inputTokens, outputTokens, cacheTokens, cacheWriteTokens } = tokens;
      if (inputTokens === null) {
        return { stopReason };
      }
      // ACP's unstable PromptResponse.usage, which a vendor session has too.
      const cached = { cachedReadTokens: cacheTokens ?? 0, cachedWriteTokens: cacheWriteTokens ?? 0 };
      const totalTokens = inputTokens + (outputTokens ?? 0);
      const response = {
        stopReason,
        usage: { inputTokens, outputTokens: outputTokens ?? 0, ...cached, totalTokens },
        ...(turn.isCounted ? {} : { _meta: { [USAGE_PARTIAL_META_KEY]: true } }),
      };
      return response;
    } catch (error) {
      const isUnread = this.turn?.inFirstStep && this.message?.out === false && isTooLong(error); // No model has the message.
      throw new (isUnread ? NoRoomError : Error)(this.agent.errorText(error));
    } finally {
      this.turn = undefined;
      this.message = undefined;
    }
  }

  /** A running command gets SIGTERM before this returns; background processes keep running. */
  async cancel(): Promise<void> {
    this.turn?.abort("cancelled");
  }

  close(): Promise<void> {
    this.closing ??= this.stop();
    return this.closing;
  }

  /** The turn gets a moment to log how its calls ended, before the daemon closes the store. */
  private async stop(): Promise<void> {
    this.turn?.abort("cancelled");
    await Promise.race([this.running, Bun.sleep(CLOSE_WAIT_MS)]);
    await this.procs.close(this.options.backgroundOnClose);
  }

  /** For a process that is about to exit and cannot wait. */
  killProcessesSync(options: { background: boolean }): void {
    this.procs.killSync(options);
  }
}

/** What `read` gives. What it throws names files and addresses, so the session's log says `shown` in its place. */
function orSetupError<Value>(read: () => Value, shown: string, option?: "model"): Value {
  try {
    return read();
  } catch (error) {
    throw new BackendSetupError((error as Error).message, shown, option);
  }
}

/** Serves sessions whose backend id is native:<provider>/<model>. */
export function createNativeBackend(
  options: NativeBackendOptions,
): (record: SessionRecord, hooks: BackendHooks, signal?: AbortSignal) => Promise<NativeBackend> {
  // monad passes model instances, never ids, which the SDK would resolve through its vendor's gateway.
  const languageModel = () => {
    throw new Error("monad never resolves model ids through a gateway");
  };
  globalThis.AI_SDK_DEFAULT_PROVIDER = { languageModel } as unknown as typeof globalThis.AI_SDK_DEFAULT_PROVIDER;
  return (record, hooks, signal) => NativeBackend.start(record, hooks, options, signal);
}
