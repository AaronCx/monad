import { createHash } from "node:crypto";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { basename, dirname } from "node:path";
import { foldLoosely } from "@aaroncx/engine";
import { CODEX_FEATURES } from "./home.ts";
import { CODEX_VERSION } from "./pair.ts";
import { TRIAL_PROVIDER, type TrialModel } from "./trial.ts";

/**
 * The gate between the adapter and Codex (decision record 0019). The adapter starts it in place of Codex, and it starts
 * Codex. Every message between the two goes through it, one JSON object on each line, and it does four things:
 *
 * 1. It lets a fixed list of requests through and refuses every other one, so that nothing runs which has no question:
 *    Codex's own reviews and goals, its shell for the user, its settings, its sign-in.
 * 2. It writes the policy into every start and every turn itself: ask before each command and each change, and ask the
 *    person. What the adapter asks for, its modes above all, counts for nothing. Only the sandbox can be off, for one turn, and
 *    only where monad has said so for that one.
 * 3. Before a conversation starts or goes on, it lets Codex show that it holds the folder for untrusted, that nothing is
 *    on that monad does not know, that the model is offered no tool that monad does not know, and that a command asks.
 * 4. It lets an answer be a yes to one action or a no, and ends Codex when Codex does something without having asked, or
 *    asks about two things in a way in which a yes to one could count for the other.
 *
 * It decides nothing about an action and keeps nothing of what is said.
 */

type Json = Record<string, any>;
export interface Message {
  id?: number | string;
  method?: string;
  params?: Json;
  result?: any;
  error?: Json;
}

/** Requests that only read, or that end something. They go through as they are. */
const READS_AND_ENDS = new Set([
  "account/rateLimits/read",
  "account/read",
  "config/read",
  "configRequirements/read",
  "experimentalFeature/list",
  "model/list",
  "permissionProfile/list",
  "skills/list",
  "thread/backgroundTerminals/list",
  "thread/backgroundTerminals/terminate",
  "thread/items/list",
  "thread/read",
  "thread/turns/list",
  "thread/unsubscribe",
  "turn/interrupt",
]);

/** The parts of a conversation that Codex may report. Any other is a tool that monad does not know. */
const ITEMS = new Set(["userMessage", "agentMessage", "reasoning", "plan", "commandExecution", "fileChange", "contextCompaction"]);

/** Every newer model has these, and nothing turns them off. They read from tool servers, of which there are none. */
const RESOURCES = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];

/**
 * The tools that a model may be offered, also those that its scripts can call. All that act are here with a question
 * (exec_command, apply_patch), or go on with a command that had one (write_stdin). `exec` runs a script that can do
 * nothing but call the others, and the rest waits, or tells the time or the person something.
 */
const TOOLS = new Set([
  "apply_patch",
  "clock__curr_time",
  "exec",
  "exec_command",
  "send_message_to_user_async",
  "wait",
  "write_stdin",
  ...RESOURCES,
]);

/** How a picture begins that is in the message itself (decision record 0024). */
const PICTURE = "data:image/jpeg;base64,";

/**
 * A part of a message that Codex may get: words, or a JPEG that is in the message. The adapter hands every address of a picture on,
 * so it is the address that counts: Codex would fetch one of the web and open one of the disk.
 */
const maySay = (part: Json | undefined): boolean => part?.type === "text" || (part?.type === "image" && typeof part.url === "string" && part.url.startsWith(PICTURE));

/** Ask before everything, and ask the person; write in the folder only, and nothing to the network, without another yes. */
const ASK = { approvalPolicy: "untrusted", approvalsReviewer: "user" };
const START = { ...ASK, sandbox: "workspace-write" };
const TURN = {
  ...ASK,
  sandboxPolicy: { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true },
};
/** The same for a turn in which nothing asks (decision record 0018): Codex asks all the same, and monad says yes. */
const FREE_TURN = { ...ASK, sandboxPolicy: { type: "dangerFullAccess" } };

export const REFUSED = "monad does not let Codex do this. Nothing was done, and the conversation goes on.";
const NO_SESSION = "So monad does not go on with it.";

/** What stands before all that a command printed, in the piece that comes with its end. A command that prints this too changes nothing: the last one counts. */
export const PRINTED_ALL = "\0monad: all that it printed\0";

/** A trial takes a tenth of a second. */
const TRIAL_LIMIT_MS = 60_000;

/** Why Codex may not start or go on, in a sentence for a person. Whoever runs the gate ends Codex at once. */
export class GateError extends Error {}

/** The sentence for a person that an error ends Codex with. */
export const sentenceOf = (error: unknown): string =>
  error instanceof GateError ? error.message : "monad's gate for Codex could not go on, so monad ended Codex.";

/** Codex's own no to a request of the gate's: the adapter gets it as it is. */
class CodexError extends Error {
  constructor(readonly answer: Json) {
    super(String(answer.message));
  }
}

export interface GateOptions {
  /** Codex's home and the one folder that it is started for, by their real names. */
  home: string;
  folder: string;
  trial: TrialModel;
  /** Why no conversation may start with what is on the disk now, in a sentence for a person, or undefined. */
  strange(): string | undefined;
  /** Whether nothing asks in the answer to the message that comes, as monad said before it sent that. Asked once for each message. */
  nothingAsks(): boolean;
  toCodex(message: Message): void;
  toAdapter(message: Message): void;
  /** Codex showed for this conversation that it asks. Called before the adapter hears of the conversation. */
  proved(thread: string): void;
  /** Codex gets a message of the person's in this conversation. Called before it does. */
  given(thread: string): void;
  /** The gate said no to a change of Codex's by itself, and nobody was asked. Codex takes that for a no of the person's. */
  refused(): void;
  /** Codex may not go on. Called before the adapter hears of it, and then the message fails. */
  ended(sentence: string): void;
}

/** A patch as Codex reports it before it asks: what it is, and each place that it reads, writes or takes away. */
interface Patch {
  about: string;
  paths: string[];
}

/** What something is about, short enough to keep for as long as Codex runs. */
const markOf = (about: unknown): string => createHash("sha256").update(JSON.stringify(about)).digest("base64");

/** Whether the system takes capitals and small letters for the same name. */
const FOLDS_NAMES = process.platform === "darwin" || process.platform === "win32";

/** Whether something is at a path: also a link that leads nowhere, through which a program can still write. */
export function isThere(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * The same for every name of one file: through a link, by a second name of it, in capitals where those do not count. Undefined
 * where that is not to be known.
 */
function placeOf(path: string): string | undefined {
  try {
    const { dev, ino } = statSync(path, { bigint: true });
    return `${dev}:${ino}`;
  } catch {
    const [folder, name] = [dirname(path), basename(path).normalize("NFC")];
    const place = folder === path || name === ".." || isThere(path) ? undefined : placeOf(folder);
    return place && `${place}/${FOLDS_NAMES ? foldLoosely(name) : name}`;
  }
}

/** Whether a patch names one place twice, or could: what is there after it then depends on the order in which Codex goes through it. */
function namesOneTwice({ paths }: Patch): boolean {
  const places = paths.map(placeOf);
  return places.length > 1 && (places.includes(undefined) || new Set(places).size < places.length);
}

export class Gate {
  /** The conversations that Codex was shown to ask in, with the model that each goes on with. */
  private threads = new Map<string, string>();
  /** The models that a trial went well for. */
  private tried = new Set<string>();
  /** The commands and changes that the person said yes to. */
  private allowed = new Set<string>();
  /** The questions that wait for the person, with the command or change each is about. */
  private questions = new Map<number | string, string>();
  /** What Codex has asked about under each name of a command or change (markOf). */
  private asked = new Map<string, string>();
  private patches = new Map<string, Patch>();
  /** The commands that run and of which the adapter has a piece of what they print. */
  private printed = new Set<string>();
  /** The conversation whose last turn the gate wrote without the sandbox. */
  private free: string | undefined;
  /** The gate's own requests that wait for Codex. */
  private own = new Map<string, (message: Message) => void>();
  private ownCount = 0;
  /** Gets what Codex says while a trial runs and that belongs to no conversation of the adapter's. */
  private watch: ((message: Message) => void) | undefined;
  private lastTrial: Promise<unknown> = Promise.resolve();

  constructor(private options: GateOptions) {}

  /** A message from the adapter. Fails with a GateError when Codex may not go on. */
  async fromAdapter(message: Message): Promise<void> {
    const { id, method, params = {} } = message;
    if (method === undefined) {
      return this.answerQuestion(message);
    }
    if (id === undefined) {
      if (method === "initialized") {
        this.options.toCodex({ method });
      }
      return;
    }
    if (READS_AND_ENDS.has(method)) {
      return this.options.toCodex({ id, method, params });
    }
    try {
      switch (method) {
        case "initialize":
          return this.options.toAdapter({ id, result: await this.initialize(params) });
        case "thread/start":
        case "thread/resume":
          return await this.open(id, method, params);
        case "turn/start":
          return await this.turn(id, params);
        default:
          return this.refuse(id);
      }
    } catch (error) {
      if (error instanceof CodexError) {
        return this.options.toAdapter({ id, error: error.answer });
      }
      this.options.ended(sentenceOf(error));
      this.options.toAdapter({ id, error: { code: -32000, message: sentenceOf(error) } });
      throw error;
    }
  }

  private refuse(id: number | string): void {
    this.options.toAdapter({ id, error: { code: -32000, message: REFUSED } });
  }

  private async initialize(params: Json): Promise<Json> {
    const answer = await this.ask("initialize", params);
    const [, version] = /^[^/]*\/(\S+)/.exec(String(answer.userAgent)) ?? [];
    if (version !== CODEX_VERSION) {
      throw new GateError(`monad starts only Codex ${CODEX_VERSION}, and this is ${version ?? "another program"}.`);
    }
    if (answer.codexHome !== this.options.home) {
      throw new GateError(`Codex does not use the folder that monad made for it. ${NO_SESSION}`);
    }
    return answer;
  }

  /** Starts a conversation or goes on with one, once Codex has shown that it asks in this folder. */
  private async open(id: number | string, method: string, params: Json): Promise<void> {
    const cwd = this.options.folder;
    // In a conversation that is not kept the adapter asks a model for a title. monad has titles of its own.
    if (params.ephemeral === true || typeof params.cwd !== "string" || realpathSync.native(params.cwd) !== cwd) {
      return this.refuse(id);
    }
    const model = typeof params.model === "string" ? params.model : undefined;
    await this.try(model);
    const which = method === "thread/resume" ? { threadId: params.threadId, excludeTurns: true } : {};
    const answer = await this.converse(method, { ...which, cwd, model, ...START });
    this.checkPolicy(answer, answer.sandbox);
    if (!this.tried.has(answer.model)) {
      // A conversation goes on with the model that it had.
      await this.try(answer.model);
    }
    // What came in just before Codex read its settings counts in this conversation.
    await this.checkSettings();
    this.threads.set(answer.thread.id, answer.model);
    this.options.proved(answer.thread.id);
    this.options.toAdapter({ id, result: answer });
  }

  private async turn(id: number | string, params: Json): Promise<void> {
    const isFree = this.options.nothingAsks(); // First: the word is for this message, whatever becomes of it.
    const { threadId, input, clientUserMessageId, effort, summary, serviceTier } = params;
    const itsModel = this.threads.get(threadId);
    if (itsModel === undefined || !Array.isArray(input) || !input.every(maySay)) {
      return this.refuse(id);
    }
    const model = typeof params.model === "string" ? params.model : itsModel;
    if (!this.tried.has(model)) {
      await this.try(model);
    }
    this.threads.set(threadId, model);
    const kept = { threadId, input, clientUserMessageId, effort, summary, serviceTier, model };
    // A Codex that is gone does not answer, and the message counts as one that it never had.
    await this.ask("configRequirements/read", {});
    this.options.given(threadId);
    this.free = isFree ? threadId : undefined;
    this.options.toCodex({ id, method: "turn/start", params: { ...kept, ...(isFree ? FREE_TURN : TURN) } });
  }

  /** The person's answer: a yes to this one action, or a no. Every other yes would last, and is a no. */
  private answerQuestion({ id, result }: Message): void {
    const item = this.questions.get(id as number | string);
    if (id === undefined || item === undefined) {
      return;
    }
    this.questions.delete(id);
    const decision = result?.decision === "accept" || result?.decision === "cancel" ? result.decision : "decline";
    if (decision === "accept") {
      this.allowed.add(item);
    }
    this.options.toCodex({ id, result: { decision } });
  }

  /** A message from Codex. Throws a GateError when Codex may not go on. */
  fromCodex(message: Message): void {
    const { id, method, params = {} } = message;
    const own = method === undefined && typeof id === "string" ? this.own.get(id) : undefined;
    if (own !== undefined) {
      this.own.delete(id as string);
      own(message);
    } else if (method === undefined) {
      this.options.toAdapter(message);
    } else if (id !== undefined) {
      this.question(id, method, params);
    } else {
      this.checkReport(method, params);
      const thread = params.threadId ?? params.thread?.id;
      if (thread == null || this.threads.has(thread)) {
        this.completePrinted(method, params);
        this.options.toAdapter(message);
      } else {
        this.watch?.(message);
      }
    }
  }

  /**
   * Codex 0.179.0 leaves out of its pieces what a command prints in its first moment, where the command goes on after that, and what
   * it prints after ten thousand of them. Only the end has it, where the adapter does not look once it had a piece. So the adapter
   * gets what the end has as one more piece, before the end.
   */
  private completePrinted(method: string, params: Json): void {
    const { itemId, item, ...rest } = params;
    if (method === "item/commandExecution/outputDelta") {
      this.printed.add(itemId);
    } else if (method === "item/completed" && this.printed.delete(item.id) && typeof item.aggregatedOutput === "string") {
      this.options.toAdapter({ method: "item/commandExecution/outputDelta", params: { ...rest, itemId: item.id, delta: PRINTED_ALL + item.aggregatedOutput } });
    }
  }

  /** Hands a question about one action on, without the choices that would last. Every other question gets no. */
  private question(id: number | string, method: string, params: Json): void {
    const isCommand = method === "item/commandExecution/requestApproval";
    if (!isCommand && method !== "item/fileChange/requestApproval") {
      this.options.toCodex({ id, error: { code: -32601, message: REFUSED } });
      return;
    }
    const { proposedExecpolicyAmendment: _, proposedNetworkPolicyAmendments: _too, ...rest } = params;
    // A command can ask for rights that stay, or be input for one that runs.
    const more = params.additionalPermissions ?? params.networkApprovalContext ?? params.grantRoot;
    const isOneAction = more == null && (params.kind ?? "command") === "command";
    if (!isOneAction || !this.threads.has(params.threadId)) {
      this.watch?.({ id, method, params });
      this.options.toCodex({ id, result: { decision: "decline" } });
      return;
    }
    const { itemId, command, cwd } = params;
    const patch = isCommand ? undefined : this.patches.get(itemId);
    // Codex keeps one waiting question for each name, so of two a yes to the first runs the second.
    const about = markOf([method, command, cwd, patch?.about]);
    if ([...this.questions.values()].includes(itemId) || (this.asked.get(itemId) ?? about) !== about) {
      throw new GateError("Codex asked about two things under one name, and a yes to one could count for the other. So monad ended it.");
    }
    // One that moves onto itself is gone, and of two that move to one place the first is.
    if (patch !== undefined && namesOneTwice(patch)) {
      this.options.refused();
      this.options.toCodex({ id, result: { decision: "decline" } });
      return;
    }
    this.asked.set(itemId, about);
    this.questions.set(id, itemId);
    const choices = isCommand ? { availableDecisions: ["accept", "decline"] } : {};
    this.options.toAdapter({ id, method, params: { ...rest, ...choices } });
  }

  /** Looks whether what Codex reports is what monad let it do. */
  private checkReport(method: string, params: Json): void {
    if (method === "thread/settings/updated" && this.threads.has(params.threadId)) {
      this.checkPolicy(params.threadSettings, params.threadSettings.sandboxPolicy, params.threadId === this.free);
    }
    const { type, id, tool, status, exitCode, changes } = params.item ?? {};
    if (method === "item/started") {
      this.allowed.delete(id); // The yes was to another one with this name.
    }
    if (method === "item/started" && type === "fileChange") {
      const paths = (changes as Json[]).flatMap(({ path, kind }) => [path, ...(kind.move_path == null ? [] : [kind.move_path])]);
      this.patches.set(id, { about: markOf(changes), paths });
    }
    const isKnown = ITEMS.has(type) || (type === "mcpToolCall" && RESOURCES.includes(tool));
    if (params.item !== undefined && !isKnown) {
      throw new GateError(`Codex used something that monad does not know (${type}), so monad ended it.`);
    }
    // A command says what it prints before it is over.
    const prints = method === "item/commandExecution/outputDelta" ? params.itemId : undefined;
    const isDone = (type === "commandExecution" || type === "fileChange") && (exitCode != null || status === "completed");
    const did = prints ?? (isDone ? id : undefined);
    if (did !== undefined && !this.allowed.has(did)) {
      throw new GateError("Codex did something without asking, so monad ended it.");
    }
  }

  /**
   * That Codex itself says what the gate wrote, or less: on Windows, without a sandbox, it says "readOnly". `isFree`: it says so of a
   * turn that the gate wrote without the sandbox.
   */
  private checkPolicy(said: Json, sandbox: Json | undefined, isFree = false): void {
    const asks = said.approvalPolicy === ASK.approvalPolicy && said.approvalsReviewer === ASK.approvalsReviewer;
    const isHeld = (sandbox?.type === "workspaceWrite" || sandbox?.type === "readOnly") && sandbox.networkAccess === false;
    const isWritten = isHeld || (isFree && sandbox?.type === FREE_TURN.sandboxPolicy.type);
    if (!asks || !isWritten || said.cwd !== this.options.folder) {
      throw new GateError(`Codex does not say that it asks before everything it does here. ${NO_SESSION}`);
    }
  }

  /**
   * Has Codex start a conversation or go on with one, the adapter's or the trial's. Codex reads its settings and rules
   * anew for each, and can start a program that they name at once. So they are looked at directly before.
   */
  private async converse(method: string, params: Json): Promise<Json> {
    await this.checkSettings();
    return this.ask(method, params);
  }

  /** That no settings count but monad's own, and no feature is on that monad does not know. */
  private async checkSettings(): Promise<void> {
    // Codex says nothing of its rules, and calls its own settings the same whatever is in them.
    const onDisk = this.options.strange();
    if (onDisk !== undefined) {
      throw new GateError(onDisk);
    }
    const [{ layers }, { requirements }, { data: features }] = await Promise.all([
      this.ask("config/read", { includeLayers: true, cwd: this.options.folder }),
      this.ask("configRequirements/read", {}),
      this.ask("experimentalFeature/list", { limit: 1000 }),
    ]);
    for (const { name, config, disabledReason } of layers as Json[]) {
      const isOurs = name.type === "sessionFlags" || (name.type === "user" && name.profile == null);
      const isOff = name.type === "project" && disabledReason != null;
      // The computer's settings are always there, and empty where it has none.
      const isEmpty = name.type === "system" && Object.keys(config ?? {}).length === 0;
      if (!isOurs && !isOff && !isEmpty) {
        throw new GateError(`Codex takes settings that are not monad's (${name.type}). They could let it act without a question. ${NO_SESSION}`);
      }
    }
    if (requirements != null) {
      throw new GateError(`An organization or this computer has rules of its own for Codex. They could let it act without a question. ${NO_SESSION}`);
    }
    const strange = (features as Json[]).filter(({ name, enabled }) => enabled && !CODEX_FEATURES.includes(name));
    if (strange.length > 0) {
      throw new GateError(`Codex has something on that monad does not know: ${strange.map(({ name }) => name).join(", ")}. ${NO_SESSION}`);
    }
  }

  /**
   * Lets Codex answer one message in the folder, in a conversation that is not kept and with the gate for its model.
   * That shows what Codex says nowhere:
   *
   * - That it holds the folder for untrusted, under the name that Codex has for it. A start that names no policy gets
   *   "untrusted" in such a folder only. In any other it gets "on-request", and there a rule in the folder would count.
   * - Which tools the model is offered, and which its scripts can call.
   * - That a command asks.
   */
  private try(model: string | undefined): Promise<void> {
    // One after the other: what Codex says in a trial is known only by not being in a conversation of the adapter's.
    const trial = this.lastTrial.then(() => this.tryNow(model));
    this.lastTrial = trial.catch(() => {});
    return trial;
  }

  private async tryNow(model: string | undefined): Promise<void> {
    const { folder: cwd, trial } = this.options;
    const start = { cwd, model, modelProvider: TRIAL_PROVIDER, ephemeral: true, sandbox: "read-only" };
    const { approvalPolicy, thread, ...started } = await this.converse("thread/start", start);
    if (approvalPolicy !== "untrusted" || started.cwd !== cwd) {
      throw new GateError(`Codex does not hold this folder for one where it has to ask. ${NO_SESSION}`);
    }
    trial.begin();
    let asked = false;
    const over = new Promise<void>((resolve) => {
      this.watch = ({ method, params }) => {
        asked ||= method === "item/commandExecution/requestApproval" && params?.threadId === thread.id;
        if (method === "turn/completed" && params?.threadId === thread.id) {
          resolve();
        }
      };
    });
    const input = [{ type: "text", text: "monad looks whether Codex asks." }];
    await this.ask("turn/start", { threadId: thread.id, input });
    await Promise.race([over, Bun.sleep(TRIAL_LIMIT_MS)]);
    this.watch = undefined;
    await this.ask("thread/unsubscribe", { threadId: thread.id });
    const strange = trial.tools?.filter((name) => !TOOLS.has(name)) ?? [];
    if (strange.length > 0) {
      throw new GateError(`Codex gives its model something that monad does not know: ${strange.join(", ")}. ${NO_SESSION}`);
    }
    if (!asked || trial.tools === undefined) {
      throw new GateError(`Codex did not ask before a command that monad tried. ${NO_SESSION}`);
    }
    this.tried.add(started.model);
  }

  /** A request of the gate's own to Codex. */
  private ask(method: string, params: Json): Promise<Json> {
    this.ownCount += 1;
    const id = `monad-${this.ownCount}`;
    return new Promise((resolve, reject) => {
      this.own.set(id, ({ result, error }) => (error ? reject(new CodexError(error)) : resolve(result)));
      this.options.toCodex({ id, method, params });
    });
  }
}
