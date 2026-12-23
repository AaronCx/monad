import { DeviceStore, PermissionsRefusedError } from "@aaroncx/engine";
import {
  type AppPermissions,
  AppPermissionsSchema,
  type DeviceSummary,
  type ForbidSkipResponse,
  ForbidSkipResponseSchema,
  type NotAsking,
  type SessionRecord,
  SetPermissionsResponseSchema,
} from "@aaroncx/protocol";
import { call, daemonPairingControl } from "./app-control.ts";
import { type DaemonHandle, ensureDaemon, fetchSessions } from "./daemon.ts";
import { aligned, deviceTable } from "./device.ts";
import { displayText, localTime } from "./render.ts";
import { processTerminal, type Terminal } from "./terminal.ts";

/**
 * `monad permissions`: which phones may choose that nothing asks in a session, and where nothing asks now (decision record
 * 0018). Such a session is made on a phone only. Here a person allows it, for phones that are paired at that moment and that
 * they name, takes it back, and has one session ask again.
 */

export function permissionsUsage(): string {
  return [
    "Usage: monad permissions [<command>]",
    "",
    "  (none)               the phones that may choose that nothing asks in a session, and the",
    "                       sessions in which nothing asks now",
    "  allow skip           lets paired phones choose it, each time with a fingerprint. Asks which",
    "                       ones, and for a typed word",
    "  forbid skip          takes it from every phone, and the sessions in which nothing asks ask",
    "                       again at once",
    "  ask <session>        one session asks again",
  ].join("\n");
}

/** Any program with the daemon's token can pair itself, and says of its key and its name what it likes. */
const MEANS =
  "A phone that you allow can then start sessions in which nothing asks, each time with the approval key that it showed when it " +
  "was paired. Such a session can do everything your account can do on this computer, and it can also change monad's own files " +
  "and its log.\nAllow only a phone that you know: a row that you do not can be a program on this computer that paired itself. " +
  "To remove one: monad device revoke <id>\nType ALLOW to go on.";
const STAYS = (one: boolean) => `What ${one ? "it" : "they"} changed stays, and commands that ${one ? "it" : "they"} started can go on.`;
const NOTHING = "Nothing was changed";

/** What `monad permissions` needs of monadd and of its database; tests can stand in for it. */
export interface PermissionsControl {
  paired(): Promise<DeviceSummary[]>;
  list(): Promise<AppPermissions>;
  sessions(): Promise<SessionRecord[]>;
  /** Writes into monadd's database itself: monadd has no request for it, because every program can read its token. */
  allow(ids: string[]): Promise<void>;
  forbid(): Promise<ForbidSkipResponse>;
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
        ? "the running monadd does not know this: it is older than this monad. Run monad daemon stop, then try again."
        : `${path} answered HTTP ${status}`,
    );
  };
  const list = () => request(AppPermissionsSchema, "GET", "/v1/app/permissions");
  return {
    paired: () => daemonPairingControl(handle).devices(),
    list,
    sessions: () => fetchSessions(handle),
    async allow(ids) {
      const devices = new DeviceStore({ dbPath: (await list()).database });
      try {
        devices.allowSkip(ids);
      } finally {
        devices.close();
      }
    },
    forbid: () => request(ForbidSkipResponseSchema, "DELETE", "/v1/app/permissions/skip"),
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

async function allowSkip(control: PermissionsControl, terminal: Terminal): Promise<number> {
  await control.list(); // An older monadd says here that it is one, before anybody reads on.
  if (!terminal.interactive) {
    terminal.write("monad permissions allow skip needs a terminal: a person reads what it means and types a word.\n");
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
  terminal.write(`${MEANS}\n`);
  const word = await terminal.ask("> ");
  if (word !== "ALLOW") {
    terminal.write(`${NOTHING}.\n`);
    return word === undefined ? 130 : 1;
  }
  const ids = chosen.map(({ id }) => id);
  await control.allow(ids);
  // As monadd has it, which decides.
  const allowed = (await control.list()).phones;
  if (!allowed.some(({ id }) => ids.includes(id))) {
    terminal.write(`${NOTHING}: monadd does not say that it may. It can have been removed meanwhile, which this shows: monad device list\n`);
    return 1;
  }
  terminal.write(
    `These phones may choose it now: ${names(allowed)}. A phone that you pair later may not, until you do this again. To take it back: monad permissions forbid skip\n`,
  );
  return 0;
}

export async function runPermissions(argv: string[], control: PermissionsControl, terminal: Terminal): Promise<number> {
  const [sub, ...rest] = argv;
  switch (sub) {
    case undefined: {
      const { phones, sessions } = await control.list();
      const indented = (lines: string[]) => lines.map((line) => `  ${line}\n`).join("");
      terminal.write(
        phones.length === 0
          ? "No phone may choose that nothing asks in a session.\n"
          : `Phones that may choose that nothing asks in a session:\n${indented(deviceTable(phones))}`,
      );
      terminal.write(
        sessions.length === 0 ? "There is no session in which nothing asks.\n" : `Sessions in which nothing asks:\n${indented(sessionTable(sessions))}`,
      );
      const fixing = (await control.sessions()).filter(({ mode, status }) => mode === "fix" && status !== "closed").length;
      if (fixing > 0) {
        const are = fixing === 1 ? "1 session is" : `${fixing} sessions are`;
        terminal.write(`${are} in fix mode, which has rules of its own for what it does without a question: monad ls\n`);
      }
      return 0;
    }
    case "allow":
    case "forbid": {
      if (rest.length === 1 && rest[0] === "auto") {
        terminal.write(`${new PermissionsRefusedError("not_available").message}\n`);
        return 1;
      }
      if (rest.length !== 1 || rest[0] !== "skip") {
        throw new Error(`monad permissions ${sub} takes one word: skip`);
      }
      if (sub === "allow") {
        return await allowSkip(control, terminal);
      }
      const { phones, sessions } = await control.forbid();
      const again = sessions === 0 ? "" : ` ${sessions} session${sessions === 1 ? " asks" : "s ask"} again. ${STAYS(sessions === 1)}`;
      terminal.write(phones.length === 0 ? `No phone could choose it.${again}\n` : `No phone may choose it any more. It was: ${names(phones)}.${again}\n`);
      return 0;
    }
    case "ask": {
      const [id, ...extra] = rest;
      if (id === undefined || id.startsWith("-") || extra.length > 0) {
        throw new Error("monad permissions ask needs a session id (see monad ls)");
      }
      if (await control.ask(id)) {
        terminal.write(`Session ${id} asks again from the next question on. ${STAYS(true)}\n`);
        return 0;
      }
      const mode = (await control.sessions()).find((session) => session.id === id)?.mode ?? "interactive";
      if (mode !== "interactive") {
        terminal.write(`${new PermissionsRefusedError(mode).message}\n`);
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
