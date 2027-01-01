import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { unlistedModel, vendorHasUltracode } from "@aaroncx/backends";
import {
  BackendSetupError,
  branchOf,
  chatFolder,
  commandRefusal,
  createOwnCopy,
  type DeviceRecord,
  type DeviceStore,
  discardOwnCopy,
  gatedHarness,
  hasChanges,
  isTooLarge,
  modelProvider,
  modesToStart,
  NEEDS_MODEL,
  NoCommitError,
  oneLine,
  onlyTalks,
  permissionsJudge,
  PermissionsRefusedError,
  type PickedFolder,
  type ProjectRow,
  ProjectRulesError,
  type Projects,
  type QueueEntry,
  type Receiver,
  refusesCommand,
  type RunOptions,
  type SessionManager,
  SessionOptionError,
  type SessionOrigin,
  type SessionStore,
  SessionWriteError,
  standsInHere,
  whereNothingAsks,
  whyItAsks,
  whyNotThisModel,
} from "@aaroncx/engine";
import {
  type AppErrorCode,
  CANCELS_PER_MINUTE,
  type ChangeOptions,
  FOLDER_LEVEL_MAX,
  type FolderLevel,
  type FolderRef,
  type MachineBackend,
  type ModelChoice,
  type NewPrompt,
  type NewSession,
  OPTION_CHANGES_PER_MINUTE,
  type Permissions,
  type PermissionsOffer,
  type PermissionsRefusal,
  PermissionsSchema,
  type ProjectList,
  type PromptReceipt,
  modelInId,
  parseBackendId,
  type Queue,
  type QueuedPrompt,
  type QueueQuery,
  type QueueWithSignatures,
  RECENT_FOLDERS_MAX,
  type SessionId,
  type SessionOptions,
  type SessionRecord,
  type SessionSummary,
  sha256Hex,
  type Unasked,
  ULTRACODE,
} from "@aaroncx/protocol";
import type { ListedHarness } from "../harnesses.ts";
import { SharedReadings } from "../shared-readings.ts";
import { DeviceLimiter } from "./limiter.ts";
import type { AppSessions } from "./sessions.ts";

/** What an action gives: its answer, or the app API's code for why not and what else its refusal says (AppErrorSchema). */
export type Outcome<T> = { ok: true; value: T } | Refused;
export type Refused = { ok: false; code: AppErrorCode; why?: Error; sessionId?: SessionId };

export const ok = <T>(value: T): Outcome<T> => ({ ok: true, value });
/** `why`: where the sentence of the code is not the one to say. */
export const no = (code: AppErrorCode, why?: Error): Refused => ({ ok: false, code, ...(why === undefined ? {} : { why }) });

/** Codex, opencode and every other agent keep a chat of their own, so none goes from one to the other (decision records 0020 and 0021). */
const STAYS = "A chat stays with the agent that it began with. For another agent start a new chat.";

/** Where git makes no copy. "In its own copy" is what the app calls the switch. */
const NO_COPY = 'monad could not make a copy of this folder, so nothing was started. Try again, or switch off "In its own copy".';
const NO_COMMIT = 'The branch of this folder has no commit yet, so there is nothing to make a copy of. Make one on the computer, or switch off "In its own copy".';

/** For a session that cannot have it (vendorHasUltracode), of the kinds that a phone writes to. */
const NO_ULTRACODE = "Ultracode is not there in fix mode, in a picked folder, or where Claude decides by itself.";

/** For a model whose server says that it has no tools (decision record 0017). */
const NO_FIX = "This model only talks. It cannot read files or run commands, and a fix has to. Choose a model that can use tools.";

const isGated = (backend: string): boolean => gatedHarness(backend) !== undefined;
/** Claude Code on a local model (decision record 0025), and what is said where the list does not have it. */
const NOT_THERE = "Claude Code cannot use this local model now. Its server may be off, or it holds less text than Claude Code needs.";
const isLocal = (backend: string): boolean => parseBackendId(backend)?.kind === "claude-local";

/** Rows of one device within a minute about what it may not: a request whose signature does not hold costs it nothing. */
const REFUSALS_IN_AUDIT_PER_MINUTE = 10;

export interface AppWritingOptions {
  manager: SessionManager;
  store: SessionStore;
  projects: Projects;
  devices: DeviceStore;
  sessions: AppSessions;
  /** The list of harnesses as far as it is known now. It is asked in every start, so it never waits. */
  harnesses: () => ListedHarness[];
  /** The same for models that the list does not have. */
  unlisted: (ids: string[]) => ListedHarness[];
  /** Waits, half a second at most, until the list has what the servers have now that are asked for their models. */
  catchUp: () => Promise<void>;
  /** Waits, 2 s at most, for a new look at the server of a model that somebody names and that the list does not have. */
  lookFor: (backend: string) => Promise<void>;
  /** Whose MONAD_HOME holds the copies and the chats' folders: process.env by default. */
  env?: Record<string, string | undefined>;
  /** Whether Claude Code can decide by itself as it is set up on this computer now, or why not. Absent is no. */
  canDecide?: () => true | PermissionsRefusal | undefined;
}

/** Thrown in the engine's step that writes, where the phone may not write any more (AppWriting.changeable): the refusal as it is then. */
class RefusedMeanwhile extends Error {
  constructor(readonly refused: Refused) {
    super(refused.code);
  }
}

/** The model a backend offers, in the phone's shape. */
function choices(offer: unknown): ModelChoice[] | undefined {
  const models = (offer as { models?: unknown })?.models;
  if (!Array.isArray(models)) {
    return undefined;
  }
  return models.flatMap((model: { id?: unknown; name?: unknown; description?: unknown; efforts?: unknown; seesPictures?: unknown }) =>
    typeof model?.id === "string" && typeof model.name === "string"
      ? [
          {
            id: model.id,
            name: model.name,
            ...(typeof model.description === "string" ? { description: model.description } : {}),
            ...(Array.isArray(model.efforts) && model.efforts.every((effort) => typeof effort === "string")
              ? { efforts: model.efforts as string[] }
              : {}),
            ...(typeof model.seesPictures === "boolean" ? { seesPictures: model.seesPictures } : {}),
          },
        ]
      : [],
  );
}

/** What a phone's message says, for the engine. */
const said = ({ id, text, attachments }: NewPrompt) => ({ promptId: id, text, ...(attachments === undefined ? {} : { attachments }) });

/** What a phone can choose, by the reason why not of the two in which not a person says yes, and what is different with this backend where it can. */
function offers(backend: string, whyNot: (to: Unasked) => PermissionsRefusal | undefined): PermissionsOffer[] {
  return PermissionsSchema.options.map((id) => {
    if (id === "ask") {
      return { id, offered: true };
    }
    const reason = whyNot(id);
    if (reason !== undefined) {
      return { id, offered: false, reason, message: new PermissionsRefusedError(reason, id, backend).message };
    }
    const message = id === "skip" ? whereNothingAsks(backend) : undefined;
    return { id, offered: true, ...(message === undefined ? {} : { message }) };
  });
}

/** The app API's code for why a session's backend did not start, and with it what the session's log says, where the start has a sentence for phones. */
function startRefusal(error: unknown): Refused {
  if (error instanceof SessionWriteError) {
    return no(error.code); // Somebody closed it while it started.
  }
  if (error instanceof SessionOptionError) {
    return no(`${error.option}_unavailable`);
  }
  if (error instanceof BackendSetupError) {
    // No stop comes after a command, which somebody may copy.
    return no(error.option === undefined ? "start_failed" : `${error.option}_unavailable`, new Error(/(\.|: monad [a-z ]+)$/.test(error.shown) ? error.shown : `${error.shown}.`));
  }
  return no(error instanceof ProjectRulesError ? "project_rules_unreadable" : "start_failed");
}

/** The folder of a new session: how it goes again when the session does not come, and what is written down of it. */
interface SessionFolder {
  cwd: string;
  discard: () => Promise<void>;
  origin?: Pick<SessionOrigin, "kind" | "branch">;
}

/**
 * What a paired phone writes (decision record 0014, milestone 3b): a new session in a registered folder, a copy
 * of one, a folder picked in an area or a plain chat; a message, and the queue of those that wait; another model or
 * effort; that a session stops asking; a cancel, a close, and the way back to the AI that it began with. Every write asks
 * Projects.writable at the time it is made, says in the audit which device made it, and never says a path.
 */
export class AppWriting {
  /** Starts in progress, by device and first message id: a repeat waits for the first and gets what it made. */
  private readonly starting = new Map<string, Promise<Outcome<SessionSummary>>>();
  /** The listing of the registered folders under way: git runs once per folder. */
  private readonly listing = new SharedReadings<ProjectList>();
  /** Each level of an area that is being read, by its place: one can hold very many folders. */
  private readonly levels = new SharedReadings<FolderLevel | undefined>();
  /**
   * The number of the last choice of a session's model that was taken, in the order in which they came: one that waited for
   * a server's list undoes no later one.
   */
  private readonly chosen = new Map<SessionId, number>();
  private arrived = 0;
  private readonly cancels = new DeviceLimiter(CANCELS_PER_MINUTE);
  private readonly changes = new DeviceLimiter(OPTION_CHANGES_PER_MINUTE);
  private readonly refusals = new DeviceLimiter(REFUSALS_IN_AUDIT_PER_MINUTE);
  private readonly env: Record<string, string | undefined>;
  private readonly stopped = new AbortController();

  constructor(private readonly options: AppWritingOptions) {
    this.env = options.env ?? process.env;
    // A waiting message is judged again as it starts: its device must still be paired (or it is taken back), and
    // the phone must still be allowed to write there (or the queue holds until a person acts).
    options.manager.gateQueue((record, entry) => {
      if (entry.deviceId !== undefined && !options.devices.isActive(entry.deviceId)) {
        return "withdraw";
      }
      return options.projects.writable(record).writable ? "start" : "hold";
    });
    options.manager.judgePermissions(permissionsJudge(options.projects, options.devices, options.canDecide));
    // Who hears that the lists changed loads them again, and gets none whose reading began before.
    options.projects.observe(() => {
      this.listing.outdate();
      this.levels.outdate();
    });
  }

  /** monadd stops: the git that makes a copy, which has no session yet that ends it, does not outlive it. */
  stop(): void {
    this.stopped.abort();
  }

  /**
   * The harnesses as a phone gets them. Field by field, because the detail of an entry says paths and addresses. What
   * Claude offers of models is what it said when it started, in any folder.
   */
  backends(): MachineBackend[] {
    return this.options.harnesses().map((entry) => this.forPhone(entry));
  }

  /**
   * The same for the machine's answer to one phone: what a server got a minute ago is in it, and who can say yes in a session
   * with it, in a registered folder itself. That is read after the wait, in which the computer can have taken it from the phone.
   */
  async backendsFor(device: DeviceRecord): Promise<MachineBackend[]> {
    await this.options.catchUp();
    const { devices, canDecide } = this.options;
    const allowed = { skip: devices.may("skip", device.id), auto: devices.may("auto", device.id) };
    const best = { mode: "interactive", trust: "trusted", registered: true, canDecide: canDecide?.() } as const;
    return this.backends().map((backend) => ({
      ...backend,
      permissions: offers(backend.id, (to) => whyItAsks(to, { ...best, backend: backend.id, allowed: allowed[to] })),
    }));
  }

  private forPhone({ id, name, state, harness, hint, version, receiver, provider, models, modes, readsUnasked, seesPictures }: ListedHarness): MachineBackend {
    const known = models ?? choices(this.options.store.writing.catalog(id));
    return { id, name, state, harness, hint, version, receiver, provider, models: known, modes, readsUnasked, seesPictures };
  }

  /** GET /app/v1/projects: the registered folders that are usable now, the areas and the last picks, without their paths. */
  projectList(): Promise<ProjectList> {
    return this.listing.get("all", () => this.readProjects());
  }

  private async readProjects(): Promise<ProjectList> {
    const { projects } = this.options;
    const look = projects.look();
    const changes = await Promise.all(look.projects.map((project) => hasChanges(project.path)));
    return {
      projects: look.projects.map((project, index) => ({
        id: project.id,
        name: project.name,
        branch: branchOf(project.path) ?? null,
        hasChanges: changes[index] ?? null,
        lastSessionAt: this.options.store.writing.lastSessionAt(project) ?? null,
        folder: projects.place(project.path, look) ?? null,
      })),
      areas: look.areas.map(({ id, name }) => ({ id, name })),
      recent: projects.recent(RECENT_FOLDERS_MAX, look),
    };
  }

  /** POST /app/v1/folders. Why there is nothing to see is not said: that a hidden folder is there, for one. */
  async folders(ref: FolderRef): Promise<Outcome<FolderLevel>> {
    const level = await this.levels.get(JSON.stringify([ref.areaId, ref.path]), () => this.options.projects.level(ref, FOLDER_LEVEL_MAX));
    // The area can be off the list since the reading began.
    const held = this.options.projects.look().areas.some(({ id }) => id === ref.areaId);
    return level && held ? ok(level) : no("project_unavailable");
  }

  /** A phone wanted that not a person says yes, or wrote where that is so, and may not: on record, but never so often that it fills the audit. */
  private refused(device: DeviceRecord, permissions: Permissions, why: AppErrorCode | PermissionsRefusal, sessionId?: SessionId): void {
    if (this.refusals.take(device.id)) {
      const detail = { ...(sessionId === undefined ? {} : { sessionId }), permissions, why };
      this.options.devices.audit("permissions_refused", { deviceId: device.id, detail });
    }
  }

  /** What the engine refused, as the phone hears it, and on record where who says yes is why. Anything else is a failure, and thrown on. */
  private refusalOf(error: unknown, device: DeviceRecord, permissions: Permissions, sessionId: SessionId): Refused {
    if (error instanceof PermissionsRefusedError) {
      this.refused(device, permissions, error.reason, sessionId);
      return { ok: false, code: "permissions_refused", why: error };
    }
    if (error instanceof SessionWriteError) {
      if (error.code === "permissions_changed") {
        this.refused(device, permissions, error.code, sessionId);
      }
      return { ok: false, code: error.code, ...(error.code === "command_refused" ? { why: error } : {}) };
    }
    throw error;
  }

  /** On record as well: a request that got no further than its signature. Where a person is asked and stays so, it is nobody's news. */
  signatureRefused(device: DeviceRecord, why: AppErrorCode, permissions: Permissions = "ask", sessionId?: SessionId): void {
    const now = sessionId === undefined ? undefined : this.options.manager.get(sessionId)?.permissions;
    if (permissions !== "ask" || (now ?? "ask") !== "ask") {
      this.refused(device, permissions, why, sessionId);
    }
  }

  /**
   * POST /app/v1/sessions, signed. Safe to repeat: the same first message id from the same device gives the
   * session it made (or the same refusal), also after a restart; ten at once make one. `permissions` is who says yes there
   * from the start on. A repeat never chooses it again: somebody can have had the session ask since.
   */
  async start(device: DeviceRecord, body: NewSession, bodySha256: string, permissions: Permissions = "ask"): Promise<Outcome<SessionSummary>> {
    const key = `${device.id}\n${body.prompt.id}`;
    const running = this.starting.get(key);
    if (running) {
      await running.catch(() => undefined);
      return await this.start(device, body, bodySha256, permissions);
    }
    const row = this.options.store.writing.start(device.id, body.prompt.id);
    // The word is a part of what was asked for. Of a start that asks, the hash is that of its body alone, as ever.
    const asked = permissions === "ask" ? bodySha256 : sha256Hex(`${permissions}\n${bodySha256}`);
    if (row) {
      if (row.bodySha256 !== asked) {
        // The row is this phone's own, so it hears which session it made with that id, as long as it can read it.
        const its = this.options.sessions.summary(row.sessionId)?.id;
        return { ok: false, code: "prompt_id_reused", ...(its === undefined ? {} : { sessionId: its }) };
      }
      if (row.failed !== undefined) {
        const [, code, more = ""] = /^(\S+) ?(.*)$/s.exec(row.failed) ?? [];
        const why = more === "" ? undefined : code !== "permissions_refused" ? new Error(more) : permissions !== "ask" ? new PermissionsRefusedError(more as PermissionsRefusal, permissions, body.backend) : undefined;
        return no(code as AppErrorCode, why);
      }
      // Its first message is safe to send again: it is in the log already, or a crash came between. One that never
      // went in is a new write, however long after: it needs the folder to be writable, and what was shown to be so, now.
      const record = this.options.manager.get(row.sessionId);
      if (record !== undefined && this.options.store.writing.promptRow(row.sessionId, body.prompt.id) === undefined) {
        if (!this.options.projects.writable(record).writable) {
          return no(record.status === "closed" ? "session_closed" : "folder_changed");
        }
        const changed = this.changedSince({ ...body, backend: record.backend }, this.placeOf(body)); // Where it goes now.
        if (changed !== undefined) {
          return no(changed);
        }
      }
      try {
        this.options.manager.submit(row.sessionId, { ...said(body.prompt), deviceId: device.id, signed: true, first: true, permissions });
      } catch (error) {
        const refusal = this.refusalOf(error, device, permissions, row.sessionId);
        if (refusal.code === "permissions_refused" || refusal.code === "permissions_changed") {
          return refusal; // It never went in, and as it was signed it cannot.
        }
      }
      return this.summary(row.sessionId);
    }
    const work = this.firstStart(device, body, asked, permissions);
    this.starting.set(key, work);
    try {
      return await work;
    } finally {
      this.starting.delete(key);
    }
  }

  private async firstStart(device: DeviceRecord, body: NewSession, asked: string, permissions: Permissions): Promise<Outcome<SessionSummary>> {
    const { manager, store, projects, devices } = this.options;
    const ownCopy = body.ownCopy === true;
    const chat = typeof body.projectId !== "string" && !body.folder;
    const mode = modesToStart(body.backend).find((each) => each === body.mode);
    if (mode === undefined) {
      const why = onlyTalks(body.backend);
      return no("mode_refused", why === undefined ? undefined : new Error(why));
    }
    // Fix mode only in a copy of a registered folder: there its edits need no question (D12).
    if (mode === "fix" && (!ownCopy || chat)) {
      return no("mode_refused");
    }
    if (chat && ownCopy) {
      return no("invalid_request");
    }
    await this.lookFor(body.backend, []);
    if (!devices.isActive(device.id)) {
      return no("device_revoked"); // By another monadd while this waited: nobody hears of that here.
    }
    const refused = this.offerRefusal(body, chat);
    if (refused) {
      return refused;
    }
    // As the message itself would be, but before a folder and a session are made for it.
    if (refusesCommand(body.backend, [{ type: "text", text: body.prompt.text }])) {
      return no("command_refused", new Error(commandRefusal(body.backend)));
    }
    const place = this.placeOf(body);
    if (!chat && !place) {
      return no("project_unavailable");
    }
    const changed = this.changedSince(body, place);
    if (changed !== undefined) {
      return no(changed);
    }
    const picked = place !== undefined && "kind" in place;
    // A copy and fix mode take the folder's code for the person's own, which nobody has said of a picked one.
    if (picked && ownCopy) {
      return no("not_registered");
    }
    const trust = picked ? "untrusted" : "trusted";
    if (body.effort === ULTRACODE && !vendorHasUltracode({ mode, trust, permissions, chat, copiedFrom: ownCopy ? place?.path : undefined })) {
      return no("effort_unavailable", new Error(NO_ULTRACODE));
    }
    if (permissions !== "ask") {
      const why = whyItAsks(permissions, {
        mode,
        backend: body.backend,
        trust,
        origin: chat ? "chat" : ownCopy ? "copy" : picked ? place.kind : undefined,
        registered: place !== undefined && !picked,
        allowed: devices.may(permissions, device.id),
        canDecide: this.options.manager.modelCannotDecide(body.model ?? undefined) ? "model_cannot" : this.options.canDecide?.(),
      });
      if (why !== undefined) {
        this.refused(device, permissions, why);
        return no("permissions_refused", new PermissionsRefusedError(why, permissions, body.backend));
      }
    }
    const sessionId = Bun.randomUUIDv7();
    let folder: SessionFolder;
    try {
      folder = await this.makeFolder(sessionId, place, ownCopy, body.prompt.text);
    } catch (error) {
      return no("start_failed", ownCopy ? new Error(error instanceof NoCommitError ? NO_COMMIT : NO_COPY) : undefined);
    }
    // A revocation that answered while the folder was made: nothing more happens for this device. And git can have taken
    // minutes for a copy, so what was shown is looked at again, in the step that makes the session.
    const late = devices.isActive(device.id) ? this.changedSince(body, this.placeOf(body)) : "unauthorized";
    if (late !== undefined) {
      await folder.discard().catch(() => {});
      return no(late);
    }
    store.writing.atomically(() => {
      manager.createRecord({
        id: sessionId,
        cwd: folder.cwd,
        mode,
        backend: body.backend,
        ...(body.model ? { model: body.model } : {}),
        ...(body.effort ? { effort: body.effort } : {}),
        ...(picked ? { trust: "untrusted" as const } : {}),
      });
      store.writing.recordStart({ deviceId: device.id, promptId: body.prompt.id, bodySha256: asked, sessionId });
      if (folder.origin) {
        const projectId = place && ("kind" in place ? store.writing.folderId(place.path) : place.id);
        store.writing.setOrigin({ sessionId, path: folder.cwd, ...folder.origin, ...(projectId ? { projectId } : {}) });
      }
    });
    devices.audit("session_started", {
      deviceId: device.id,
      detail: { sessionId, promptId: body.prompt.id, mode, permissions, ownCopy, chat, picked, backend: body.backend },
    });
    const activated = manager.activate(sessionId);
    if (permissions !== "ask") {
      // While the agent starts, which can take long, and never after it: every list says so from now on, and a session that
      // somebody has ask again meanwhile goes on asking.
      try {
        manager.setPermissions(sessionId, permissions, { deviceId: device.id, name: device.name });
      } catch (error) {
        activated.catch(() => {});
        return await this.failStart(device, body, sessionId, this.refusalOf(error, device, permissions, sessionId));
      }
    }
    try {
      await activated;
    } catch (error) {
      return await this.failStart(device, body, sessionId, startRefusal(error));
    }
    if (!devices.isActive(device.id)) {
      return await this.failStart(device, body, sessionId, "unauthorized");
    }
    // The first message is a write like any other: the folder must still be writable, and the session still open.
    const record = manager.get(sessionId);
    if (record === undefined || !projects.writable(record).writable) {
      return await this.failStart(device, body, sessionId, record?.status === "closed" ? "session_closed" : "folder_changed");
    }
    try {
      manager.submit(sessionId, { ...said(body.prompt), deviceId: device.id, signed: true, first: true, permissions });
    } catch (error) {
      return await this.failStart(device, body, sessionId, this.refusalOf(error, device, permissions, sessionId));
    }
    devices.audit("prompt_sent", { deviceId: device.id, detail: { sessionId, promptId: body.prompt.id } });
    return this.summary(sessionId);
  }

  /** A start that cannot go on: kept as refused for its repeats, and its session closed. */
  private async failStart(device: DeviceRecord, body: NewSession, sessionId: SessionId, why: AppErrorCode | Refused): Promise<Outcome<SessionSummary>> {
    const { manager, store } = this.options;
    const refusal: Refused = typeof why === "string" ? { ok: false, code: why } : why;
    const { code, why: kept } = refusal;
    const more = kept instanceof PermissionsRefusedError ? kept.reason : kept?.message;
    store.writing.failStart(device.id, body.prompt.id, more === undefined ? code : `${code} ${more}`);
    // "session_closed" is for the session as it was started: the computer can have opened it again since.
    if (code !== "session_closed" && manager.get(sessionId)?.status !== "closed" && !manager.isClosing(sessionId)) {
      await manager.close(sessionId, null).catch(() => {}); // Nobody closed it: it never started.
    }
    return refusal;
  }

  /** The folder that a start names, as it is now. One named by its place in an area can be a registered one, which counts then. */
  private placeOf({ projectId, folder }: NewSession): ProjectRow | PickedFolder | undefined {
    const { projects } = this.options;
    return folder ? projects.pick(folder) : typeof projectId === "string" ? projects.usableById(projectId) : undefined;
  }

  /**
   * What the person saw as they signed a start and what is not so now, as the code that says it; undefined where all of it holds. The
   * pictures and files of the first message are a part of it: they are looked for before anything is made, because a refusal later on is kept.
   */
  private changedSince({ backend, shown, prompt }: NewSession, place: ProjectRow | PickedFolder | undefined): AppErrorCode | undefined {
    const attachments = this.options.manager.attachments.take(prompt.attachments ?? []);
    if (attachments === undefined) {
      return "attachment_missing";
    }
    if (isTooLarge(prompt.text, attachments)) {
      return "message_too_large";
    }
    if (shown?.folder) {
      // monadd registers no folder but a repository.
      const now = place && ("kind" in place ? { registered: false, repository: place.kind === "repository" } : { registered: true, repository: true });
      const { registered = now?.registered, repository = now?.repository } = shown.folder;
      if (now === undefined || registered !== now.registered || repository !== now.repository) {
        return "folder_changed";
      }
    }
    if (shown?.provider) {
      // The list need not have the model at this moment: a start is repeated after a restart too, before its server was asked.
      const now = [...this.options.harnesses(), ...this.options.unlisted([backend])].find(({ id }) => id === backend)?.provider;
      if (now?.ask !== shown.provider.ask || now.mark !== shown.provider.mark) {
        return "agreement_needed";
      }
    }
    return undefined;
  }

  /**
   * A model that nobody can choose from the list as it is known: its server can have it since a moment ago, or was not asked
   * yet because monadd has just started. Codex and opencode start only where they are ready, so what the list says of them is
   * always looked at again. What holds is judged after this, since anything can have changed meanwhile.
   */
  private async lookFor(backend: string, own: ListedHarness[]): Promise<void> {
    if (isGated(backend) || ![...this.options.harnesses(), ...own].some((entry) => entry.id === backend && entry.models !== undefined)) {
      await this.options.lookFor(backend);
    }
  }

  /**
   * Why the backend, model or effort a start names is not one this monadd offers; undefined when it is. How a harness
   * stands is no reason: that can be old, the person may have signed in since, and the start itself says what is wrong.
   * Only Codex and opencode were looked at just now, and one that is not ready is refused with the sentence of the list.
   */
  private offerRefusal(body: NewSession, chat: boolean): Refused | undefined {
    const offer = this.backends().find((backend) => backend.id === body.backend);
    const spec = parseBackendId(body.backend);
    if (!offer || !spec) {
      return no("backend_unavailable", isLocal(body.backend) ? new Error(NOT_THERE) : undefined);
    }
    // An agent that takes no fix was refused before the look. That a model only talks is known after it.
    if (offer.modes?.every((mode) => mode !== body.mode)) {
      return no("mode_refused", new Error(NO_FIX));
    }
    const gated = isGated(body.backend);
    if (gated && offer.state !== "ready") {
      return no("backend_unavailable", offer.hint === undefined ? undefined : new Error(offer.hint));
    }
    const model = body.model ?? undefined;
    const effort = body.effort ?? undefined;
    if (spec.kind === "opencode-acp" && model === undefined) {
      return no("model_unavailable", new Error(NEEDS_MODEL));
    }
    if ("model" in spec) {
      if (model !== undefined && model !== spec.model) {
        return no("model_unavailable");
      }
      return effort === undefined ? undefined : no("effort_unavailable");
    }
    // Claude's: the list is for every folder, and a folder's own settings can offer others, so there its start checks
    // the choice. A chat's folder has none; what Claude never said it offers, its start checks there too. Codex and opencode
    // read no folder's settings, so their own lists hold in every one.
    if (!chat && !gated) {
      return undefined;
    }
    const known = model === undefined ? undefined : offer.models?.find((choice) => choice.id === model);
    if (model !== undefined && offer.models !== undefined && known === undefined) {
      return no("model_unavailable");
    }
    // Of Codex every model's are known, and one that a session takes when nobody chooses has all that any has.
    const efforts = known === undefined && gated ? offer.models?.flatMap((choice) => choice.efforts ?? []) : known?.efforts;
    if (effort !== undefined && efforts !== undefined && !efforts.includes(effort)) {
      return no("effort_unavailable");
    }
    return undefined;
  }

  /** The session's folder: the registered one, a copy of it, the picked one, or a new empty one for a chat. */
  private async makeFolder(
    sessionId: SessionId,
    place: ProjectRow | PickedFolder | undefined,
    ownCopy: boolean,
    text: string,
  ): Promise<SessionFolder> {
    if (!place) {
      const made = chatFolder(sessionId, this.env);
      mkdirSync(made, { recursive: true, mode: 0o700 });
      const cwd = realpathSync.native(made);
      return { cwd, origin: { kind: "chat" }, discard: async () => rmSync(cwd, { recursive: true, force: true }) };
    }
    if (!ownCopy) {
      return { cwd: place.path, discard: async () => {}, ...("kind" in place ? { origin: { kind: place.kind } } : {}) };
    }
    const { signal } = this.stopped;
    const copy = await createOwnCopy({ repoRoot: place.path, sessionId, title: oneLine(text), env: this.env, signal });
    const cwd = realpathSync.native(copy.path);
    return {
      cwd,
      origin: { kind: "copy", branch: copy.branch },
      discard: () => discardOwnCopy({ repoRoot: place.path, path: copy.path, branch: copy.branch }),
    };
  }

  /**
   * POST /app/v1/sessions/:id/prompt. A repeat of a message id it has answers what became of it, also here. `signed`
   * says whether the dispatcher verified the device's signature: where messages are signed, only a signed one lets a held
   * queue go on, and one that waits unsigned never starts. `permissions` is who was to say yes in the session by that
   * signature: where it is freer than that, the message is refused (SessionManager.submit).
   */
  prompt(device: DeviceRecord, id: SessionId, prompt: NewPrompt, signed = false, permissions: Permissions = "ask"): Outcome<PromptReceipt> {
    const { manager, store, projects, devices } = this.options;
    const record = manager.get(id);
    if (!record) {
      return no("not_found");
    }
    const known = store.writing.promptRow(id, prompt.id);
    if (!known && !projects.writable(record).writable) {
      return no(record.status === "closed" ? "session_closed" : "not_writable");
    }
    let state: PromptReceipt["state"];
    try {
      state = manager.submit(id, { ...said(prompt), deviceId: device.id, signed, permissions }).state;
    } catch (error) {
      return this.refusalOf(error, device, permissions, id);
    }
    if (!known) {
      devices.audit("prompt_sent", { deviceId: device.id, detail: { sessionId: id, promptId: prompt.id, state } });
    }
    return ok({ id: prompt.id, state });
  }

  /**
   * POST /app/v1/sessions/:id/asking, signed: from here on not a person says yes in a session, between two answers and where
   * it is possible (SessionManager.setPermissions). Choosing what is so already changes nothing. `stillCounts` is the request's
   * (RouteContext).
   */
  stopAsking(device: DeviceRecord, id: SessionId, permissions: Exclude<Permissions, "ask">, stillCounts: () => boolean): Outcome<SessionSummary> {
    if (!this.options.manager.get(id)) {
      return no("not_found");
    }
    try {
      this.options.manager.setPermissions(id, permissions, { deviceId: device.id, name: device.name }, stillCounts);
    } catch (error) {
      return this.refusalOf(error, device, permissions, id);
    }
    return this.summary(id);
  }

  /** GET /app/v1/sessions/:id/queue. Read the flags and messages together, oldest first. */
  queue(id: SessionId, query: QueueQuery = {}): Outcome<Queue | QueueWithSignatures> {
    if (!this.options.manager.get(id)) {
      return no("not_found");
    }
    const { prompts, ...hold } = this.options.manager.queue(id);
    const message = (entry: QueueEntry): QueuedPrompt => ({
      id: entry.promptId,
      text: entry.text,
      ...(entry.attachments === undefined ? {} : { attachments: entry.attachments }),
      queuedAt: entry.queuedAt,
      deviceId: entry.deviceId ?? null,
      ...(entry.withDenial ? { withDenial: true as const } : {}),
    });
    if (query.signatures === "true") {
      return ok<QueueWithSignatures>({
        sessionId: id,
        ...hold,
        prompts: prompts.map((entry) => ({ ...message(entry), signatureRecorded: entry.signed, permissions: entry.permissions ?? "ask" })),
      });
    }
    return ok({ sessionId: id, ...hold, prompts: prompts.map(message) });
  }

  /**
   * DELETE /app/v1/sessions/:id/queue/:promptId: a waiting message is taken back, and the rest goes on, except where
   * messages are signed: the route is not, so there it lets a held queue go on only once a signed message comes.
   */
  withdraw(device: DeviceRecord, id: SessionId, promptId: string): Outcome<Queue> {
    const record = this.options.manager.get(id);
    if (!record) {
      return no("not_found");
    }
    if (!this.options.projects.writable(record).writable) {
      return no("not_writable");
    }
    try {
      this.options.manager.withdraw(id, promptId);
    } catch (error) {
      if (error instanceof SessionWriteError) {
        return no(error.code);
      }
      throw error;
    }
    this.options.devices.audit("prompt_withdrawn", { deviceId: device.id, detail: { sessionId: id, promptId } });
    return this.queue(id);
  }

  /** GET /app/v1/sessions/:id/options: what the session can run on, what its next message runs with, and who can say yes in it. */
  sessionOptions(id: SessionId, device: DeviceRecord): Outcome<SessionOptions> {
    const { manager } = this.options;
    const record = manager.get(id);
    if (!record) {
      return no("not_found");
    }
    const permissions = record.status === "closed" ? undefined : offers(record.backend, (to) => manager.whyNot(id, to, device.id));
    return ok({ ...this.optionsOf(record), ...(permissions === undefined ? {} : { permissions }) });
  }

  private optionsOf(record: SessionRecord): SessionOptions {
    const model = modelInId(record.backend) ?? record.model;
    const own = this.ownModels(record);
    const models = this.modelsOf(record, own);
    const entry = [...own, ...this.options.harnesses()].find(({ id }) => id === record.backend);
    const seesPictures = models.find(({ id }) => id === model)?.seesPictures ?? entry?.seesPictures;
    return {
      backend: record.backend,
      models,
      ...(model === undefined ? {} : { model }),
      ...(record.effort === undefined ? {} : { effort: record.effort }),
      ...(own.length === 0 ? {} : { own: own.map((entry) => this.forPhone(entry)) }),
      ...(seesPictures === undefined ? {} : { seesPictures }),
    };
  }

  /**
   * The models of monad's own loop that the session runs or ran on and that the machine's list does not have. A person can
   * begin at the computer on a model that providers.json does not name, and has to find the way back to it. One on which the loop went
   * on for another AI is in no event of those. Where another harness has the session, none of them is a way back.
   */
  private ownModels({ id, backend }: SessionRecord): ListedHarness[] {
    if (parseBackendId(backend)?.kind !== "native") {
      return [];
    }
    const { store } = this.options;
    const listed = new Set(this.options.harnesses().map((entry) => entry.id));
    const events = store.replayKinds(id, ["session_created", "options_changed"]);
    const ran = [...events.map(({ payload }) => (payload as { backend: string }).backend), ...store.next.ofSession(id).map((ai) => ai.backend)];
    const ids = [...new Set(ran)].filter((backend) => parseBackendId(backend)?.kind === "native" && !listed.has(backend));
    return ids.length === 0 ? [] : this.options.unlisted(ids);
  }

  /** Whether the session can have the effort ULTRACODE. The vendor itself offers it in every one. */
  private hasUltracode(record: SessionRecord): boolean {
    const { writing } = this.options.store;
    return vendorHasUltracode({ ...record, copiedFrom: writing.copiedFrom(record.id), chat: writing.origin(record.id)?.kind === "chat" });
  }

  /**
   * The models a session can change to, on the harness and the provider it has. Of Claude those that its own vendor
   * named, because the settings of the session's folder decide too. Of opencode those of the provider that has the chat, with
   * the one that it runs on where the list leaves that out. Of Claude Code on a local model that one alone. Of monad's own loop only those of the same provider
   * that providers.json names or that are its `ownOnes`: another provider would get the whole conversation, and so would
   * the server of providers.json for a session whose id names an address of its own, which keeps its model.
   */
  private modelsOf(record: SessionRecord, ownOnes: ListedHarness[]): ModelChoice[] {
    const { id, backend, model: now } = record;
    const spec = parseBackendId(backend);
    if (spec?.kind !== "native") {
      const { writing } = this.options.store;
      const listed = this.options.harnesses().find((entry) => entry.id === backend)?.models;
      const everywhere = listed ?? choices(writing.catalog(backend)) ?? [];
      if (spec?.kind === "claude-local") {
        return listed ?? [{ id: spec.model, name: spec.model, efforts: [] }];
      }
      if (spec?.kind === "opencode-acp" && now !== undefined) {
        const its = everywhere.filter((model) => modelProvider(model.id) === modelProvider(now));
        return its.some((model) => model.id === now) ? its : [unlistedModel(now), ...its];
      }
      // A vendor names the efforts of the model that runs, so those of the others are what the look at it saw or what any
      // session learned of them.
      const own = choices(writing.catalog(id))?.map((model) => {
        const efforts = model.efforts ?? everywhere.find((each) => each.id === model.id)?.efforts;
        return { ...model, ...(efforts === undefined ? {} : { efforts }) };
      });
      const models = own ?? everywhere;
      return this.hasUltracode(record) ? models : models.map((model) => (model.efforts ? { ...model, efforts: model.efforts.filter((effort) => effort !== ULTRACODE) } : model));
    }
    const own = { id: spec.model, name: spec.model };
    if (spec.baseURL !== undefined) {
      return [own];
    }
    const offered = [...ownOnes, ...this.options.harnesses()].flatMap(({ id, models }) => {
      const other = parseBackendId(id);
      return other?.kind === "native" && other.provider === spec.provider ? (models ?? []) : [];
    });
    return offered.some((model) => model.id === own.id) ? offered : [own, ...offered];
  }

  /**
   * PUT /app/v1/sessions/:id/options: another model or effort from the next message on. Only what is offered now, and
   * never another harness or provider. An effort that the new model is not known to have goes back to the vendor's
   * own, so that a change of the model alone never brings the next message to a refusal. So does one that the session's
   * own model has lost, when that model is named again. No vendor is asked: one that refuses the choice says so as the
   * next message starts, which then waits for another choice. Another model of monad's own loop is a backend (setBackend).
   */
  async setOptions(device: DeviceRecord, id: SessionId, change: Exclude<ChangeOptions, { backend: string }>): Promise<Outcome<SessionOptions>> {
    const { manager, devices } = this.options;
    const choice = ++this.arrived;
    const before = this.changeable(device, id);
    if (!before.ok) {
      return before;
    }
    const was = parseBackendId(before.value.backend);
    if (was?.kind === "native" && change.model !== undefined && change.model !== was.model) {
      await this.lookFor(`native:${was.provider}/${change.model}`, this.ownModels(before.value));
    }
    const found = this.changeable(device, id);
    if (!found.ok) {
      return found;
    }
    const record = found.value;
    const spec = parseBackendId(record.backend);
    const now = this.optionsOf(record);
    if (this.isUndone(id, choice)) {
      return this.sessionOptions(id, device);
    }
    const model = change.model ?? now.model;
    const chosen = now.models.find((choice) => choice.id === model);
    if (!spec || (model !== undefined && !chosen)) {
      const why = whyNotThisModel(record.backend, record.model, model);
      return no("model_unavailable", why === undefined ? undefined : new Error(why));
    }
    // Which model the vendor runs when none was chosen is not known, so there any effort it named will do.
    const efforts = chosen ? (chosen.efforts ?? []) : now.models.flatMap((choice) => choice.efforts ?? []);
    if (change.effort !== undefined && !efforts.includes(change.effort)) {
      return no("effort_unavailable", change.effort === ULTRACODE && !this.hasUltracode(record) ? new Error(NO_ULTRACODE) : undefined);
    }
    // Where nobody knows what the model has, the session's own model keeps the effort that it runs with.
    const keeps = now.effort !== undefined && (chosen?.efforts?.includes(now.effort) ?? model === now.model);
    const effort = change.effort ?? (keeps ? now.effort : undefined);
    if (model === now.model && effort === now.effort) {
      this.chosen.set(id, choice);
      return this.sessionOptions(id, device);
    }
    if (spec.kind === "native") {
      return await this.setBackend(device, id, `native:${spec.provider}/${model}`, undefined, choice);
    }
    if (!this.changes.take(device.id)) {
      return no("too_many_changes");
    }
    const next: RunOptions = { backend: record.backend, model, effort };
    devices.audit("options_changed", {
      deviceId: device.id,
      detail: { sessionId: id, ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }) },
    });
    manager.setOptions(id, next, { kind: "device", deviceId: device.id, name: device.name });
    return this.sessionOptions(id, device);
  }

  /** Whether a choice that came after this one was taken while this one waited. */
  private isUndone(id: SessionId, choice: number): boolean {
    return (this.chosen.get(id) ?? 0) > choice;
  }

  /** The session, where a phone may choose what it runs on or who has it, and while it is paired: asked before a wait and after it. */
  private changeable(device: DeviceRecord, id: SessionId): Outcome<SessionRecord> {
    const { manager, projects, devices } = this.options;
    if (!devices.isActive(device.id)) {
      return no("device_revoked");
    }
    const record = manager.get(id);
    if (!record) {
      return no("not_found");
    }
    if (record.status === "closed" || manager.isClosing(id)) {
      return no("session_closed");
    }
    return projects.writable(record).writable ? ok(record) : no("not_writable");
  }

  /**
   * Another model of monad's own loop from the next message on, at any provider: `backend` is the id of one in the
   * machine's list, or of one that the session ran on (decision record 0017). With PUT options the chat has to be on that
   * provider or to have agreed to it; with the signed POST provider `agreement` is what a person agrees to. The engine
   * judges both, in the step that writes the change. How a server stands is no reason to refuse: the next message says
   * what is wrong. A choice that a later one overtook changes nothing, and the answer says what holds. Claude Code on a local model
   * keeps that one, and a person can agree here to where it leads now.
   */
  async setBackend(device: DeviceRecord, id: SessionId, backend: string, agreement?: Receiver, choice = ++this.arrived): Promise<Outcome<SessionOptions>> {
    const before = this.changeable(device, id);
    if (!before.ok) {
      return before;
    }
    const has = before.value.backend;
    const isSame = isLocal(has) && backend === has;
    const standsIn = parseBackendId(has)?.kind === parseBackendId(backend)?.kind ? undefined : this.options.manager.standsIn(before.value);
    if (standsIn) {
      return no("model_unavailable", new Error(standsInHere(id, standsIn.now.name, standsIn.first.name)));
    }
    if (!isSame && (isGated(has) || isGated(backend))) {
      const why = isLocal(has) ? whyNotThisModel(has, undefined, modelInId(backend)) : undefined;
      return no("model_unavailable", new Error(why ?? STAYS));
    }
    await this.lookFor(backend, this.ownModels(before.value));
    const found = this.changeable(device, id);
    if (!found.ok) {
      return found;
    }
    if (this.isUndone(id, choice)) {
      return this.sessionOptions(id, device);
    }
    const [now, next] = [parseBackendId(found.value.backend), parseBackendId(backend)];
    const all = [...this.options.harnesses(), ...this.ownModels(found.value)];
    const offered = all.some((entry) => entry.id === backend && entry.models !== undefined);
    const inLoop = now?.kind === "native" && now.baseURL === undefined && next?.kind === "native";
    if (!(inLoop || isSame) || !next || !("model" in next) || !offered) {
      return no("model_unavailable");
    }
    if (!this.changes.has(device.id)) {
      return no("too_many_changes");
    }
    try {
      const done = this.options.manager.setOptions(id, { backend }, { kind: "device", deviceId: device.id, name: device.name }, agreement);
      this.chosen.set(id, choice);
      if (done !== "same") {
        this.changes.take(device.id);
        this.options.devices.audit("options_changed", {
          deviceId: device.id,
          detail: { sessionId: id, model: next.model, provider: next.provider, agreed: done === "agreed" },
        });
      }
    } catch (error) {
      if (error instanceof SessionWriteError) {
        return no(error.code);
      }
      if (error instanceof SessionOptionError) {
        return no("model_unavailable"); // The settings changed since the list was read.
      }
      throw error;
    }
    return this.sessionOptions(id, device);
  }

  /**
   * POST /app/v1/sessions/:id/cancel: ends the running turn, a question open in it included; holds the queue. Only
   * where the phone may write, and only so often: the route needs no approval, and stopping is an act too. With
   * `promptSeq` it ends the turn of that prompt and nothing else, so a request that comes again after that turn, when
   * another one runs or none, changes nothing.
   */
  async cancel(device: DeviceRecord, id: SessionId, promptSeq?: number): Promise<Outcome<SessionSummary>> {
    const record = this.options.manager.get(id);
    if (!record) {
      return no("not_found");
    }
    if (record.status === "closed" && !this.options.manager.inTurn(id)) {
      return this.summary(id); // Nothing runs there. Another monadd can close a session whose turn runs here.
    }
    // Such a turn can be stopped where the phone could write before the close, which is no reason to let it run on.
    const open = record.status === "closed" ? { ...record, status: "running" as const } : record;
    if (!this.options.projects.writable(open).writable) {
      return no("not_writable");
    }
    if (promptSeq !== undefined && promptSeq !== this.options.manager.turnPrompt(id)) {
      return this.summary(id);
    }
    if (!this.cancels.take(device.id)) {
      return no("too_many_cancels");
    }
    this.options.devices.audit("session_cancelled", {
      deviceId: device.id,
      detail: { sessionId: id, ...(promptSeq === undefined ? {} : { promptSeq }) },
    });
    await this.options.manager.cancel(id, { kind: "device", deviceId: device.id, name: device.name });
    return this.summary(id);
  }

  /** POST /app/v1/sessions/:id/close: refused where the phone may not write; closing a closed one changes nothing. */
  async close(device: DeviceRecord, id: SessionId): Promise<Outcome<SessionSummary>> {
    const record = this.options.manager.get(id);
    if (!record) {
      return no("not_found");
    }
    if (record.status === "closed") {
      return this.summary(id);
    }
    if (!this.options.projects.writable(record).writable) {
      return no("not_writable");
    }
    this.options.devices.audit("session_closed", { deviceId: device.id, detail: { sessionId: id } });
    await this.options.manager.close(id, { kind: "device", deviceId: device.id, name: device.name });
    return this.summary(id);
  }

  /**
   * POST /app/v1/sessions/:id/back: the AI that the session began with has it again (SessionManager.goBack). Not signed, because
   * that one had the chat already and nothing is asked less than before: the return takes back every open number, of every phone,
   * so no yes that was signed for the other one comes behind it. Where nobody stands in for it nothing changes, so the same
   * request again is safe.
   *
   * What nothing asked about ends with it. So does a fix, where the first AI has none, and the session's line says so: a person is
   * then asked about each change, which was made without a question before. A mode that the first one has stays. A review a phone
   * never ends, because it writes to none. That is judged again in the step that writes: the program of the one that stood in can
   * take seconds to end, and somebody can begin a review meanwhile.
   */
  async goBack(device: DeviceRecord, id: SessionId): Promise<Outcome<SessionSummary>> {
    const { manager, devices } = this.options;
    const before = this.changeable(device, id);
    if (!before.ok) {
      return before;
    }
    try {
      const isBack = await manager.goBack(id, { kind: "device", deviceId: device.id, name: device.name }, () => {
        const now = this.changeable(device, id);
        if (!now.ok) {
          throw new RefusedMeanwhile(now);
        }
      });
      if (isBack) {
        devices.audit("session_went_back", { deviceId: device.id, detail: { sessionId: id } });
      }
      if (!devices.stillActive(device)) {
        return no("device_revoked"); // By another monadd, while this waited for a return that somebody else wanted.
      }
    } catch (error) {
      if (error instanceof RefusedMeanwhile) {
        return error.refused;
      }
      if (error instanceof SessionWriteError) {
        return no(error.code);
      }
      throw error;
    }
    return this.summary(id);
  }

  private summary(id: SessionId): Outcome<SessionSummary> {
    const summary = this.options.sessions.summary(id);
    return summary ? ok(summary) : no("not_found");
  }
}
