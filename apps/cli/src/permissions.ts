import { DeviceStore, JUDGE_DOES_NOT_SEE, PermissionsRefusedError } from "@aaroncx/engine";
import {
  type AppPermissions,
  AppPermissionsSchema,
  type DeviceSummary,
  type ForbidResponse,
  ForbidResponseSchema,
  type NotAsking,
  type SessionRecord,
  SetPermissionsResponseSchema,
  type Unasked,
} from "@aaroncx/protocol";
import { call, daemonPairingControl } from "./app-control.ts";
import { type DaemonHandle, ensureDaemon, fetchSessions } from "./daemon.ts";
import { aligned, deviceTable } from "./device.ts";
import { displayText, localTime } from "./render.ts";
import { processTerminal, type Terminal } from "./terminal.ts";

/**
 * `monad permissions`: which phones may choose that nothing asks in a session, or that Claude decides by itself in it, and
 * where that is so now (decision record 0018). Such a session is made on a phone only. Here a person allows it, each of the two
 * by itself, for phones that are paired at that moment and that they name, takes it back, and has one session ask again.
 */

export function permissionsUsage(): string {
  return [
    "Usage: monad permissions [<command>]",
    "",
    "  (none)               the phones that may choose that nothing asks in a session, or that Claude",
    "                       decides by itself in it, and the sessions in which that is so now",
    "  allow skip           lets paired phones choose that nothing asks, each time with a fingerprint.",
    "                       Asks which ones, and for a typed word",
    "  allow auto           the same for Claude deciding by itself, with a judge of Anthropic's",
    "  forbid skip          takes it from every phone, and the sessions in which nothing asks ask",
    "                       again at once",
    "  forbid auto          the same for Claude deciding by itself",
    "  ask <session>        one session asks again",
  ].join("\n");
}

/** What each of the two words says of a session, as a sentence goes on after "that" or "in which". */
const IS: Record<Unasked, string> = { skip: "nothing asks", auto: "Claude decides by itself" };

/** Any program with the daemon's token can pair itself, and says of its key and its name what it likes. */
const ONLY_KNOWN =
  "Allow only a phone that you know: a row that you do not can be a program on this computer that paired itself. " +
  "To remove one: monad device revoke <id>\nType ALLOW to go on.";
const MEANS: Record<Unasked, string> = {
  skip:
    "A phone that you allow can then start sessions in which nothing asks, each time with the approval key that it showed when it " +
    "was paired. Such a session can do everything your account can do on this computer, and it can also change monad's own files " +
    "and its log. Codex then works without its sandbox. One message can go on for long without a question, until somebody presses Stop.",
  auto: `A phone that you allow can then start sessions in which Claude decides by itself, each time with the approval key that it showed when it was paired. A judge of Anthropic's looks at what Claude wants to do there. It can be wrong, and it is no sandbox: what it lets through can do everything your account can do on this computer. ${JUDGE_DOES_NOT_SEE}`,
};
/** The answer of such a session cannot go on and ask: it was begun without what makes Claude ask. */
const STOPPED = "If Claude was doing something there, that is stopped.";
const OLDER = "the running monadd does not know this: it is older than this monad. Run monad daemon stop, then try again.";
const STAYS = (one: boolean) => `What ${one ? "it" : "they"} changed stays, and commands that ${one ? "it" : "they"} started can go on.`;
const NOTHING = "Nothing was changed";

/** What `monad permissions` needs of monadd and of its database; tests can stand in for it. */
export interface PermissionsControl {
  paired(): Promise<DeviceSummary[]>;
  list(): Promise<AppPermissions>;
  sessions(): Promise<SessionRecord[]>;
  /** Writes into monadd's database itself: monadd has no request for it, because every program can read its token. */
  allow(to: Unasked, ids: string[]): Promise<void>;
  forbid(to: Unasked): Promise<ForbidResponse>;
  /** False when the session asked already. */
  ask(id: string): Promise<boolean>;
}

export function daemonPermissionsControl(handle: DaemonHandle): PermissionsControl {
  const request = async <T>(
    schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> => {
    const { status, json } = await call(handle, method, path, body);
    const answer = schema.safeParse(json);
    if (status === 200 && answer.success) {
      return answer.data;
    }
    throw new Error(
      status === 404
        ? OLDER
        : `${path} answered HTTP ${status}`,
    );
  };
  const list = () => request(AppPermissionsSchema, "GET", "/v1/app/permissions");
  return {
    paired: () => daemonPairingControl(handle).devices(),
    list,
    sessions: () => fetchSessions(handle),
    async allow(to, ids) {
      const devices = new DeviceStore({ dbPath: (await list()).database });
      try {
        devices.allow(to, ids);
      } finally {
        devices.close();
      }
    },
    forbid: (to) => request(ForbidResponseSchema, "DELETE", `/v1/app/permissions/${to}`),
    ask: async (id) =>
      (await request(SetPermissionsResponseSchema, "POST", `/v1/sessions/${encodeURIComponent(id)}/permissions`, { permissions: "ask" })).changed,
  };
}

const names = (devices: readonly DeviceSummary[]): string => devices.map(({ name }) => displayText(name)).join(", ");

function sessionTable(sessions: readonly NotAsking[]): string[] {
  return aligned([
    ["ID", "PHONE", "ASKS AGAIN", "TITLE"],
    ...sessions.map(({ id, by, until, title }) => [id, displayText(by), until === undefined ? "an hour after its answer" : localTime(until), displayText(title ?? "-")]),
  ]);
}

/** Which of the phones the person means: undefined for none, or for what is no list of their numbers. */
async function choosePhones(phones: DeviceSummary[], terminal: Terminal): Promise<DeviceSummary[] | undefined | "cancelled"> {
  const [head, ...rows] = deviceTable(phones);
  if (phones.length === 1) {
    terminal.write(`${head}\n${rows[0]}\n\n`);
    return phones;
  }
  const lines = rows.map((row, at) => `  ${String(at + 1).padStart(2)} ${row}\n`);
  terminal.write(`     ${head}\n${lines.join("")}\n`);
  const answer = await terminal.ask("Which phones may choose it? Their numbers, such as 1 or 1,2, or Enter for none: ");
  if (answer === undefined) {
    return "cancelled";
  }
  const chosen = answer.split(/[\s,]+/).filter((each) => each !== "").map((each) => (/^\d+$/.test(each) ? phones[Number(each) - 1] : undefined));
  return chosen.length > 0 && chosen.every((each) => each !== undefined) ? chosen : undefined;
}

/** The phones that may choose it. An older monadd says here that it is one. */
function phonesOf(to: Unasked, { phones, autoPhones }: AppPermissions): DeviceSummary[] {
  if (to === "skip") {
    return phones;
  }
  if (autoPhones === undefined) {
    throw new Error(OLDER);
  }
  return autoPhones;
}

/** Why Claude cannot decide on this computer now, and what it is there. Undefined where it can. */
function whyNoAuto({ autoRefused, autoDetail }: AppPermissions): string | undefined {
  const why = autoRefused && new PermissionsRefusedError(autoRefused, "auto").message;
  return why && autoDetail ? `${why} ${displayText(autoDetail)}` : why;
}

async function allow(to: Unasked, control: PermissionsControl, terminal: Terminal): Promise<number> {
  const before = await control.list();
  phonesOf(to, before); // Before anybody reads on.
  const notHere = to === "auto" ? whyNoAuto(before) : undefined;
  if (notHere !== undefined) {
    terminal.write(`${notHere}\n`);
    return 1;
  }
  if (!terminal.interactive) {
    terminal.write(`monad permissions allow ${to} needs a terminal: a person reads what it means and types a word.\n`);
    return 1;
  }
  const phones = await control.paired();
  if (phones.length === 0) {
    terminal.write("No phone is paired. Pair one first: monad device pair\n");
    return 1;
  }
  const chosen = await choosePhones(phones, terminal);
  if (chosen === undefined || chosen === "cancelled") {
    terminal.write(`${NOTHING}.\n`);
    return chosen === undefined ? 1 : 130;
  }
  terminal.write(`${MEANS[to]}\n${ONLY_KNOWN}\n`);
  const word = await terminal.ask("> ");
  if (word !== "ALLOW") {
    terminal.write(`${NOTHING}.\n`);
    return word === undefined ? 130 : 1;
  }
  const ids = chosen.map(({ id }) => id);
  await control.allow(to, ids);
  // As monadd has it, which decides.
  const allowed = phonesOf(to, await control.list());
  if (!allowed.some(({ id }) => ids.includes(id))) {
    terminal.write(`${NOTHING}: monadd does not say that it may. It can have been removed meanwhile, which this shows: monad device list\n`);
    return 1;
  }
  terminal.write(
    `These phones may choose it now: ${names(allowed)}. A phone that you pair later may not, until you do this again. To take it back: monad permissions forbid ${to}\n`,
  );
  return 0;
}

/** Which phones may choose it, and where it is so now. */
function writeList(to: Unasked, list: AppPermissions, terminal: Terminal): void {
  const indented = (lines: string[]) => lines.map((line) => `  ${line}\n`).join("");
  const phones = phonesOf(to, list);
  const sessions = list.sessions.filter(({ permissions }) => permissions === to);
  terminal.write(
    phones.length === 0
      ? `No phone may choose that ${IS[to]} in a session.\n`
      : `Phones that may choose that ${IS[to]} in a session:\n${indented(deviceTable(phones))}`,
  );
  terminal.write(
    sessions.length === 0 ? `There is no session in which ${IS[to]}.\n` : `Sessions in which ${IS[to]}:\n${indented(sessionTable(sessions))}`,
  );
  const notHere = to === "auto" ? whyNoAuto(list) : undefined;
  if (notHere !== undefined) {
    terminal.write(`It is not possible on this computer now. ${notHere}\n`);
  }
}

export async function runPermissions(argv: string[], control: PermissionsControl, terminal: Terminal): Promise<number> {
  const [sub, ...rest] = argv;
  switch (sub) {
    case undefined: {
      const list = await control.list();
      writeList("skip", list, terminal);
      if (list.autoPhones !== undefined) {
        writeList("auto", list, terminal);
      }
      const fixing = (await control.sessions()).filter(({ mode, status }) => mode === "fix" && status !== "closed").length;
      if (fixing > 0) {
        const are = fixing === 1 ? "1 session is" : `${fixing} sessions are`;
        terminal.write(`${are} in fix mode, which has rules of its own for what it does without a question: monad ls\n`);
      }
      return 0;
    }
    case "allow":
    case "forbid": {
      const [to] = rest;
      if (rest.length !== 1 || (to !== "skip" && to !== "auto")) {
        throw new Error(`monad permissions ${sub} takes one word: skip or auto`);
      }
      if (sub === "allow") {
        return await allow(to, control, terminal);
      }
      const { phones, sessions } = await control.forbid(to);
      const ended = `${sessions} session${sessions === 1 ? " asks" : "s ask"} again.${to === "auto" ? ` ${STOPPED}` : ""}`;
      const again = sessions === 0 ? "" : ` ${ended} ${STAYS(sessions === 1)}`;
      terminal.write(phones.length === 0 ? `No phone could choose it.${again}\n` : `No phone may choose it any more. It was: ${names(phones)}.${again}\n`);
      return 0;
    }
    case "ask": {
      const [id, ...extra] = rest;
      if (id === undefined || id.startsWith("-") || extra.length > 0) {
        throw new Error("monad permissions ask needs a session id (see monad ls)");
      }
      const was = (await control.list()).sessions.find((session) => session.id === id)?.permissions;
      if (await control.ask(id)) {
        terminal.write(`Session ${id} asks again${was === "auto" ? `. ${STOPPED}` : " from the next question on."} ${STAYS(true)}\n`);
        return 0;
      }
      const mode = (await control.sessions()).find((session) => session.id === id)?.mode ?? "interactive";
      if (mode !== "interactive") {
        terminal.write(`${new PermissionsRefusedError(mode, "skip").message}\n`);
        return 1;
      }
      terminal.write(`Session ${id} asks already.\n`);
      return 0;
    }
    case "--help":
    case "-h":
    case "help":
      terminal.write(`${permissionsUsage()}\n`);
      return 0;
    default:
      throw new Error(`unknown permissions command ${sub}\n\n${permissionsUsage()}`);
  }
}

/** `resolve` finds the session of an abbreviated id. */
export async function cmdPermissions(argv: string[], resolve: (handle: DaemonHandle, id: string) => Promise<SessionRecord>): Promise<number> {
  const terminal = processTerminal();
  const [sub, target, ...extra] = argv;
  if (sub === "--help" || sub === "-h" || sub === "help") {
    terminal.write(`${permissionsUsage()}\n`);
    return 0;
  }
  const handle = await ensureDaemon();
  const named = sub === "ask" && target !== undefined && !target.startsWith("-") ? [sub, (await resolve(handle, target)).id, ...extra] : argv;
  return await runPermissions(named, daemonPermissionsControl(handle), terminal);
}
