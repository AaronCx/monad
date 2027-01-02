import { z } from "zod";
import { AttachmentRefsSchema, AttachmentSchema } from "./attachments.ts";
import { NativeProviderSchema } from "./backend.ts";
import { HeldForSchema } from "./events.ts";
import { PermissionsRefusalSchema, PermissionsSchema, SessionIdSchema, SessionModeSchema } from "./session.ts";

/**
 * What a paired phone writes (decision record 0014, milestone 3b): the folders it may start in, a new
 * session, a message, the queue of messages that wait for a turn to end, a cancel and a close. Names are those of
 * the phone's own code (ios/MonadKit, API/Shapes.swift and API/MachineClient.swift). The master listener's routes
 * for the folders are at the end: only the computer registers one, or names an area to pick them in.
 */

// ---------------------------------------------------------------- limits

/** The longest text of one message, in UTF-8 bytes. Since files-v1 its text files count in it. */
export const PROMPT_TEXT_MAX_BYTES = 256 * 1024;
/** Messages that may wait for the turn of one session to end. */
export const QUEUE_MAX = 20;
/**
 * The body of a start or a message may be this large: a text of PROMPT_TEXT_MAX_BYTES in JSON, where a control
 * character takes six bytes. Every other route but that of an attachment (ATTACHMENT_MAX_BYTES) keeps the listener's 64 KiB.
 */
export const WRITE_BODY_LIMIT_BYTES = 2 * 1024 * 1024;
/** Changes of a model or an effort by one device within a minute (PUT /app/v1/sessions/:id/options); one more is refused. */
export const OPTION_CHANGES_PER_MINUTE = 10;
/** The folders of one level of an area that a phone gets, and the picked ones that it gets with its projects. */
export const FOLDER_LEVEL_MAX = 5000;
export const RECENT_FOLDERS_MAX = 10;

/** The machine stream's event when the queue of a session changed (QueueNewsSchema). */
export const MACHINE_STREAM_QUEUE = "queue";
/**
 * details-v1: the machine stream's event when a folder or an area was added, named anew or taken off its list on the
 * computer. It does not say which, and a phone loads the lists again.
 */
export const MACHINE_STREAM_FOLDERS_CHANGED = "folders-changed";
export const FoldersChangedSchema = z.strictObject({});
export type FoldersChanged = z.infer<typeof FoldersChangedSchema>;

// ---------------------------------------------------------------- ids

/**
 * A message's id, of the phone's making (a UUID in lower case from MonadKit), kept with the message in the log
 * as `_meta["monad.sh/promptId"]`. Only the characters a path segment carries as they are, because a message
 * that waits is taken back by its id in the path.
 */
export const PromptIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

/** A registered folder's id: a UUID, which the routes take in a path segment of the same kind as a session's. */
export const ProjectIdSchema = z.uuid();

/** The _meta keys of a prompt that a phone sent: its id, and the device that sent it. */
export const PROMPT_ID_META_KEY = "monad.sh/promptId";
export const PROMPT_DEVICE_META_KEY = "monad.sh/device";

// ---------------------------------------------------------------- bodies

/**
 * A folder of an area (`monad project add <folder> --area`), as a phone names it: the area's id and the names on the way
 * to it, never a path. Without a name it is the area itself.
 */
export const FolderRefSchema = z.strictObject({
  areaId: ProjectIdSchema,
  path: z.array(z.string().min(1).max(255)).max(32),
});
export type FolderRef = z.infer<typeof FolderRefSchema>;

const PromptTextSchema = z
  .string()
  .refine((text) => Buffer.byteLength(text, "utf8") <= PROMPT_TEXT_MAX_BYTES, {
    error: `a message holds at most ${PROMPT_TEXT_MAX_BYTES} bytes`,
  });

/**
 * POST /app/v1/sessions/:id/prompt, and the first message of a start. NewPrompt in the phone's code. Since photos-v1 it can have
 * pictures, since files-v1 text files, and only with one of them its text can be empty. Beside one a text of blanks is taken for empty, as
 * Claude's interface refuses it.
 */
export const NewPromptSchema = z
  .strictObject({ id: PromptIdSchema, text: PromptTextSchema, attachments: AttachmentRefsSchema.optional() })
  .refine(({ text, attachments }) => text !== "" || attachments !== undefined, { error: "a message has words or an attachment" })
  .transform((prompt) => (prompt.attachments && prompt.text.trim() === "" ? { ...prompt, text: "" } : prompt));
export type NewPrompt = z.infer<typeof NewPromptSchema>;

export const ModelIdSchema = z.string().min(1).max(200);
const EffortSchema = z.string().min(1).max(100);
/** The id of a backend in the machine's list. Any text: one that is not in it gets a refusal that says so. */
const ListedBackendSchema = z.string().min(1).max(300);

/** The sentence and the mark of a provider, from one and the same answer with the machine's list (ModelProvider), letter for letter. */
const ReadProviderSchema = z.strictObject({ ask: z.string().min(1).max(2000), mark: z.string().min(1).max(64) });

/**
 * details-v1: what the person saw as they signed a start. Each part stands for itself, and one that is there and is not so
 * any more refuses the start before anything is made: with agreement_needed for who gets the chat, a model of monad's own
 * loop, and with folder_changed for what the folder was.
 */
const ShownSchema = z.strictObject({
  provider: ReadProviderSchema.optional(),
  folder: z.strictObject({ registered: z.boolean().optional(), repository: z.boolean().optional() }).optional(),
});

/**
 * POST /app/v1/sessions, signed. A projectId that is absent or null is a plain chat in a folder of its own. The
 * phone omits model and effort when it has none. mode is read as a string here: "review" and any mode the
 * handler does not take get a refusal of their own (mode_refused), so the phone can say why. `folder` is one of an area,
 * in place of a projectId, and never the area itself.
 */
export const NewSessionSchema = z
  .strictObject({
    projectId: z.string().max(64).nullable().optional(),
    folder: FolderRefSchema.nullable().optional(),
    backend: ListedBackendSchema,
    model: ModelIdSchema.nullable().optional(),
    effort: EffortSchema.nullable().optional(),
    mode: z.string().max(32),
    ownCopy: z.boolean().optional(),
    prompt: NewPromptSchema,
    shown: ShownSchema.optional(),
  })
  .refine(({ projectId, folder }) => !folder || (typeof projectId !== "string" && folder.path.length > 0), {
    error: "name a project or a folder in an area",
  })
  .refine(({ projectId, folder, shown }) => shown?.folder === undefined || typeof projectId === "string" || Boolean(folder), {
    error: "a plain chat has no folder that was shown",
  });
export type NewSession = z.infer<typeof NewSessionSchema>;

/**
 * PUT /app/v1/sessions/:id/options: the model, the effort or both, for the messages from the next one on. What is not
 * named stays, and null is refused, so nobody takes it for "the vendor's own". Or, since providers-v1, `backend` alone:
 * the id of a model of monad's own loop in the machine's list, at a provider that the chat is on or agreed to.
 */
export const ChangeOptionsSchema = z.union([
  z
    .strictObject({ model: ModelIdSchema.optional(), effort: EffortSchema.optional() })
    .refine(({ model, effort }) => model !== undefined || effort !== undefined, { error: "name a model or an effort" }),
  z.strictObject({ backend: ListedBackendSchema }),
]);
export type ChangeOptions = z.infer<typeof ChangeOptionsSchema>;

/**
 * POST /app/v1/sessions/:id/provider, signed: a person agrees that this provider gets the whole chat, and the chat goes on
 * there (decision record 0017).
 */
export const AgreeToProviderSchema = ReadProviderSchema.extend({ backend: ListedBackendSchema });

/** The answer to a message: it started a turn, or waits in the queue; "withdrawn" when its id was taken back. */
export const PromptStateSchema = z.enum(["started", "queued", "withdrawn"]);
export type PromptState = z.infer<typeof PromptStateSchema>;

export const PromptReceiptSchema = z.strictObject({ id: PromptIdSchema, state: PromptStateSchema });
export type PromptReceipt = z.infer<typeof PromptReceiptSchema>;

/** The body of POST /app/v1/sessions/:id/close: nothing, as an empty object. */
export const EmptyBodySchema = z.strictObject({});

/**
 * The body of POST /app/v1/sessions/:id/cancel. `promptSeq` is the number in the log of the prompt whose turn is meant:
 * then no other turn ends, and the request is safe to repeat. Without it whatever runs ends.
 */
export const CancelTurnSchema = z.strictObject({ promptSeq: z.int().positive().optional() });
export type CancelTurn = z.infer<typeof CancelTurnSchema>;

// ---------------------------------------------------------------- who says yes (modes-v1, decision record 0018)

/**
 * The query of a start and of a message. It stands in the address, and so in the text that is signed: a monadd that does
 * not know it refuses the request, and never takes it for one that asks. Absent is ask.
 */
export const PermissionsQuerySchema = z.strictObject({ permissions: PermissionsSchema.optional() });
export type PermissionsQuery = z.infer<typeof PermissionsQuerySchema>;

/** The query of POST /app/v1/sessions/:id/asking, signed: a session stops asking. For the way back there is /ask-again. */
export const StopAskingQuerySchema = z.strictObject({ permissions: PermissionsSchema.exclude(["ask"]) });
export type StopAskingQuery = z.infer<typeof StopAskingQuerySchema>;

/**
 * One of the three that a session can have, and whether this phone can choose it. `reason` and `message`, a finished
 * sentence for the person, say why not. One that is offered can have a `message` too: what is different with this backend, for the
 * person to read before the choice. Of a backend it is said of a session in a registered folder itself; what else is in the way, a
 * chat or a copy for one, a start says.
 */
export const PermissionsOfferSchema = z.strictObject({
  id: PermissionsSchema,
  offered: z.boolean(),
  reason: PermissionsRefusalSchema.optional(),
  message: z.string().optional(),
});
export type PermissionsOffer = z.infer<typeof PermissionsOfferSchema>;

// ---------------------------------------------------------------- the queue

export const QueuedPromptSchema = z.strictObject({
  id: PromptIdSchema,
  text: z.string(),
  queuedAt: z.string(),
  /** The device that sent it; null for one that the computer queued. */
  deviceId: z.string().nullable(),
  /**
   * details-v1: it is what a person wrote as they denied a question. Its signature covered that question and never who says
   * yes, so where nothing asks it waits until the session asks again. Absent on every other message.
   */
  withDenial: z.literal(true).optional(),
  /** photos-v1: its pictures, and since files-v1 its text files. Absent on a message without one. */
  attachments: z.array(AttachmentSchema).optional(),
});
export type QueuedPrompt = z.infer<typeof QueuedPromptSchema>;

/** Only GET can opt in to signature records. */
export const QueueQuerySchema = z.strictObject({ signatures: z.literal("true").optional() });
export type QueueQuery = z.infer<typeof QueueQuerySchema>;

/** details-v1: what a held queue waits for. There exactly when `held` is true; an older monadd leaves it out. */
const heldFor = HeldForSchema.optional();

/** Plain GET .../queue and DELETE .../queue/:promptId. A held queue goes on only as `heldFor` says. */
export const QueueSchema = z.strictObject({
  sessionId: SessionIdSchema,
  held: z.boolean(),
  heldFor,
  prompts: z.array(QueuedPromptSchema),
});
export type Queue = z.infer<typeof QueueSchema>;

/**
 * GET .../queue?signatures=true. The stored flag concerns only this send. Older rows without a record
 * also read as false. Neither value explains a hold (`heldFor`) or grants permission. `permissions` (modes-v1) is who was to say yes in
 * the session by that signature: in one that asks less than that by now, the message waits for another.
 */
export const QueueWithSignaturesSchema = QueueSchema.extend({
  prompts: z.array(QueuedPromptSchema.extend({ signatureRecorded: z.boolean(), permissions: PermissionsSchema })),
});
export type QueueWithSignatures = z.infer<typeof QueueWithSignaturesSchema>;

/** The machine stream's "queue": that the queue of a session, or what it waits for, changed. The texts are in GET .../queue. */
export const QueueNewsSchema = z.strictObject({
  sessionId: SessionIdSchema,
  held: z.boolean(),
  heldFor,
  prompts: z.array(z.strictObject({ id: PromptIdSchema, queuedAt: z.string() })),
});
export type QueueNews = z.infer<typeof QueueNewsSchema>;

// ---------------------------------------------------------------- folders and backends

/** GET /app/v1/projects: a registered folder as a phone sees it, without its path. Project in the phone's code. */
export const ProjectSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  /** The branch checked out, null when HEAD is detached or cannot be read. */
  branch: z.string().nullable(),
  /** Whether git sees changes or untracked files; null when git did not answer in time. */
  hasChanges: z.boolean().nullable(),
  /** The newest activity of a session in it or in a copy of it; null for none. */
  lastSessionAt: z.string().nullable(),
  /** folders-v1: its place in an area; null outside every area. */
  folder: FolderRefSchema.nullable(),
});
export type Project = z.infer<typeof ProjectSchema>;

/** A folder that a phone picked and can still pick. RecentFolder in the phone's code. */
export const RecentFolderSchema = FolderRefSchema.extend({ repository: z.boolean(), lastSessionAt: z.string() });
export type RecentFolder = z.infer<typeof RecentFolderSchema>;

export const ProjectListSchema = z.strictObject({
  projects: z.array(ProjectSchema),
  /** folders-v1: the areas that the computer named; `[]` until it names one. */
  areas: z.array(z.strictObject({ id: z.string(), name: z.string() })),
  /** folders-v1: at most RECENT_FOLDERS_MAX, newest first, without the registered ones. */
  recent: z.array(RecentFolderSchema),
});
export type ProjectList = z.infer<typeof ProjectListSchema>;

/** POST /app/v1/folders: one level of an area, repositories first. FolderLevel in the phone's code. */
export const FolderLevelSchema = z.strictObject({
  /** `projectId` where the folder is a registered one. A name goes back as it came. */
  folders: z.array(z.strictObject({ name: z.string(), repository: z.boolean(), projectId: z.string().nullable() })),
  /** There are more than FOLDER_LEVEL_MAX. */
  more: z.boolean(),
});
export type FolderLevel = z.infer<typeof FolderLevelSchema>;

/** A model a backend offers, with its efforts where they are known: an empty list is none. ModelChoice in the phone's code. */
export const ModelChoiceSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  efforts: z.array(z.string()).optional(),
  /** photos-v1: whether it sees pictures, where that is not the same for every model of its backend. It counts before the backend's. */
  seesPictures: z.boolean().optional(),
});
export type ModelChoice = z.infer<typeof ModelChoiceSchema>;

/**
 * How a backend stands: signed in and able to start; its vendor's login is missing; its program, or the model it
 * needs, is not set up on the computer; its program or its model server does not answer; or monadd does not know,
 * because it has not asked yet or got no clear answer. A session may be started with a "ready" one and with an
 * "unknown" one, whose start says what is wrong. A start with Codex or opencode waits for a look at it, and only a "ready" one
 * starts (decision records 0020 and 0021).
 */
export const BackendStateSchema = z.enum(["ready", "not_signed_in", "not_installed", "unreachable", "unknown"]);
export type BackendState = z.infer<typeof BackendStateSchema>;

/**
 * Who gets a chat that runs on a model of monad's own loop (decision record 0017). `ask` is a finished text of monad's
 * own, for the person who sends a chat there, to be shown as it is. No address, path or key is in any of it.
 */
export const ModelProviderSchema = z.strictObject({
  /** The provider's name in the backend's id. */
  id: NativeProviderSchema,
  /** To show: the company's name at its own address alone, else the same as `id`. */
  name: z.string(),
  /** Whether the server is on the computer that monadd runs on. */
  here: z.boolean(),
  /** Whether it is paid by use, as far as monad knows. */
  paid: z.boolean(),
  ask: z.string(),
  /**
   * Stands for the server's address, which `ask` does not say: another one as soon as that changes, and the word "company"
   * at a company's own. Never shown. It goes back as it is with an agreement, so that this is about the server of which
   * the person read.
   */
  mark: z.string(),
});
export type ModelProvider = z.infer<typeof ModelProviderSchema>;

/**
 * Who gets what a person sends to a session with a vendor's program, or to a model on the computer itself (decision record 0016). `ask` is a
 * finished text of monad's own, to be shown as it is, right above what sends it. No address, path or setting is in it.
 */
export const BackendReceiverSchema = z.strictObject({
  /** The company's name alone, where it is certain. Absent where another server may answer, and where no company is named: only `ask` says that. */
  name: z.string().optional(),
  ask: z.string(),
});
export type BackendReceiver = z.infer<typeof BackendReceiverSchema>;

/**
 * A backend of this monadd, in GET /app/v1/machine. MachineInfo.Backend in the phone's code. A reader takes the
 * fields of harness-v1 as optional: an older monadd sends none. machine-examples.json has whole answers.
 */
export const MachineBackendSchema = z.strictObject({
  /**
   * As a session names it: "claude-acp", "opencode-acp", "claude-local:ollama/qwen3:8b", "native:openai-compatible/qwen". Two that no session can name say what is
   * wrong with the loop's settings: "native:openai", with a provider alone, that models of it cannot run, and "native"
   * what is wrong with them as a whole, no model among them for one.
   */
  id: z.string(),
  name: z.string(),
  state: BackendStateSchema,
  /** harness-v1: what does the work: "claude-code", "codex", "opencode" or "monad" (decision record 0016). Several backends can share one. */
  harness: z.strictObject({ id: z.string(), name: z.string() }).optional(),
  /**
   * harness-v1: why it is not ready and what to do, in at most two sentences, as plain text. No path, address or account. Of a ready
   * one, which only opencode has: that a plan can lack some of its models, and that a provider has more than the list, and where they
   * are (decision record 0021).
   */
  hint: z.string().optional(),
  /** harness-v1: of the harness, where monadd starts the version it was checked against. */
  version: z.string().optional(),
  /**
   * Who gets a message to a session with it, for the line above what sends one. Of Claude Code and Codex absent is not known: while it is not `ready`, with a program that somebody
   * put in Claude Code's place, once the last look at Claude Code is more than five minutes old, and from an older monadd. An "unknown"
   * Claude Code can have one without a name, where the look before heard of a sign-in elsewhere or a setting leads there. An answer that
   * lacks it for its age begins a new look, and the first answer after that look has ended has it, if the look heard who is signed in. That
   * is not simply the next answer: the look took 0.4 to 0.9 seconds on a Mac mini, and takes longer on a busy computer.
   *
   * Of a model of an Ollama, LM Studio or llama.cpp that monadd found on this computer it names that program, without a `name`, while the entry is `ready`,
   * and stands beside its `provider`. That is what a person agrees to, and this is what is shown. Every other entry of monad's own loop, and of Claude Code on a
   * local model, has the `provider` alone, and with opencode the `description` of the chosen model says it.
   */
  receiver: BackendReceiverSchema.optional(),
  /** Of a backend of monad's own loop. Absent where the provider has no address, and from an older monadd. */
  provider: ModelProviderSchema.optional(),
  /** Absent where they are not known without starting one, and where no model can run. */
  models: z.array(ModelChoiceSchema).optional(),
  /**
   * The modes that POST /app/v1/sessions takes with it, whatever its state is. Any other is refused with mode_refused, and so is "fix"
   * anywhere but in a copy of a registered folder. A model that only talks has no "fix", and says so only once its server was asked.
   * Absent is not known, as with `readsUnasked`: an older monadd sends neither, and an entry that no session can name has none.
   */
  modes: z.array(SessionModeSchema).optional(),
  /**
   * Whether its model reads files in the session's folder without a question where everything asks, in each place where a phone can
   * start: a registered folder, a copy of it, a picked one, a chat. True where it does so in most cases and can still ask in some.
   * False means that each read asks first, or that it has nothing to read with. It says nothing of files outside the folder, nor of
   * what the agent's program reads for itself: Codex reads the skills of the folder (decision record 0019).
   */
  readsUnasked: z.boolean().optional(),
  /** modes-v1: who can say yes in a session with it. Absent from an older monadd, where every session asks. */
  permissions: z.array(PermissionsOfferSchema).optional(),
  /**
   * photos-v1: whether its models see the pictures of a message. Absent is not known, as with `readsUnasked`, and then a phone offers
   * no picture. One that comes all the same is no error: a model that cannot see it gets a sentence in its place.
   */
  seesPictures: z.boolean().optional(),
});
export type MachineBackend = z.infer<typeof MachineBackendSchema>;

/**
 * GET and PUT /app/v1/sessions/:id/options: what the session can run on, and what its next message runs with.
 * SessionOptions in the phone's code. An absent model or effort is the vendor's own. The model can be missing in the
 * list, when the vendor offers it no more.
 */
export const SessionOptionsSchema = z.strictObject({
  /** details-v1: what it runs on from its next message on, as `backend` in its summary. Always there since then. */
  backend: z.string().optional(),
  models: z.array(ModelChoiceSchema),
  model: z.string().optional(),
  effort: z.string().optional(),
  /**
   * providers-v1: models of monad's own loop that this session runs or ran on and that the machine's list does not have,
   * because the computer's settings do not name them. They are chosen like those of the list. Absent where there is none.
   */
  own: z.array(MachineBackendSchema).optional(),
  /** modes-v1: who can say yes in this session, by the choice of this phone. Absent once it is closed. */
  permissions: z.array(PermissionsOfferSchema).optional(),
  /** photos-v1: whether what its next message runs on sees pictures, where that is known. */
  seesPictures: z.boolean().optional(),
});
export type SessionOptions = z.infer<typeof SessionOptionsSchema>;

// ---------------------------------------------------------------- the master listener's /v1/projects

/** POST /v1/projects: an absolute path, which monadd takes by its real path. With `area` it names an area. */
export const AddProjectRequestSchema = z.strictObject({
  path: z.string().min(1).max(4096),
  name: z.string().trim().min(1).max(80).optional(),
  area: z.literal(true).optional(),
});
export type AddProjectRequest = z.infer<typeof AddProjectRequestSchema>;

/** A registered folder, or an area, as the computer sees it: with its path. */
export const ProjectRecordSchema = z.object({
  id: z.string(),
  name: z.string(),
  path: z.string(),
  addedAt: z.string(),
  /** Whether it still is what it was, in every answer of monadd's. */
  usable: z.boolean().optional(),
});
export type ProjectRecord = z.infer<typeof ProjectRecordSchema>;

export const AddProjectResponseSchema = z.object({ project: ProjectRecordSchema });
/** The areas are apart, so that an older command line takes none for a registered folder. An older monadd sends no `areas`. */
export const ListProjectsResponseSchema = z.object({
  projects: z.array(ProjectRecordSchema),
  areas: z.array(ProjectRecordSchema).optional(),
});
export const RemoveProjectResponseSchema = z.object({ removed: z.literal(true), project: ProjectRecordSchema });
