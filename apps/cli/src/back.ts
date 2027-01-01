import { endsMode, harnessName } from "@aaroncx/engine";
import { AppControlErrorSchema, GoBackResponseSchema, modelInId, type SessionRecord } from "@aaroncx/protocol";
import { call } from "./app-control.ts";
import { type DaemonHandle, ensureDaemon, fetchSessions } from "./daemon.ts";
import { displayText } from "./render.ts";
import { processTerminal, type Terminal } from "./terminal.ts";

/**
 * `monad back`: the AI that a chat began with has it again, where another one goes on with it since a limit (`monad next`). A person wants
 * that each time anew: monad never does it by itself. Nobody gets anything by it, so it asks for no word.
 */

export function backUsage(): string {
  return [
    "Usage: monad back <session>",
    "",
    "  The AI that a chat began with has it again, where another one goes on with it since a",
    "  limit. It gets your next message, and with it what it missed: your messages, the",
    "  answers, and what the tools read and wrote, files included. So its company gets that",
    "  too, also what you wrote to a model of your own. Nothing is sent by this command",
    "  itself. While an answer runs it is refused.",
    "",
    "  It works before the limit is over, too: where it holds still, one of your list goes on",
    "  again with your next message. Who is on that list shows: monad next",
    "",
    "  A review or a fix ends with it where the first one has no such mode, as Codex has none.",
    "",
    "  It exits 0 when the first one has the chat, also when it had it all along, and 1 when",
    "  it cannot have it now.",
  ].join("\n");
}

const OLDER = "the running monadd does not know this: it is older than this monad. Run monad daemon stop, then try again.";
/** What `monad back` needs of monadd; tests can stand in for it. */
export interface BackControl {
  /** False when nobody had the session in place of its first AI. */
  back(id: string): Promise<boolean>;
  sessions(): Promise<SessionRecord[]>;
}

/** monadd ends the program of the one that stood in first, which can take a while. */
const BACK_TIMEOUT_MS = 60_000;

export function daemonBackControl(handle: DaemonHandle): BackControl {
  return {
    async back(id) {
      const path = `/v1/sessions/${encodeURIComponent(id)}/back`;
      const { status, json } = await call(handle, "POST", path, {}, BACK_TIMEOUT_MS);
      const answer = GoBackResponseSchema.safeParse(json);
      if (status === 200 && answer.success) {
        return answer.data.changed;
      }
      // A refusal has a code. An older monadd answers 404 without one.
      const refused = AppControlErrorSchema.safeParse(json);
      throw new Error(refused.success ? displayText(refused.data.error) : status === 404 ? OLDER : `${path} answered HTTP ${status}`);
    },
    sessions: () => fetchSessions(handle),
  };
}

/** Gives a session back to its first AI, and says who that is. `mode` is the one that it is in before that. */
export async function runBack({ id, mode }: Pick<SessionRecord, "id" | "mode">, control: BackControl, terminal: Terminal): Promise<number> {
  const changed = await control.back(id);
  const now = (await control.sessions()).find((session) => session.id === id);
  const backend = now?.backend ?? "";
  const first = displayText(harnessName(backend) ?? modelInId(backend) ?? "The AI that it began with");
  const ended = mode !== "interactive" && now?.mode === "interactive" ? `${endsMode(first, mode)} ` : "";
  terminal.write(
    changed
      ? `${first} has session ${id} again. ${ended}It gets your next message, and with it what it missed: your messages, the answers, and what the tools read and wrote. To go on here: monad attach ${id}\n`
      : `${first} has session ${id} already: nobody stands in for it. Nothing was changed.\n`,
  );
  return 0;
}

/** `resolve` finds the session of an abbreviated id. */
export async function cmdBack(argv: string[], resolve: (handle: DaemonHandle, id: string) => Promise<SessionRecord>): Promise<number> {
  const terminal = processTerminal();
  if (argv.some((each) => ["--help", "-h", "help"].includes(each))) {
    terminal.write(`${backUsage()}\n`);
    return 0;
  }
  const [target, ...extra] = argv;
  if (target === undefined || target.startsWith("-") || extra.length > 0) {
    throw new Error("monad back needs a session id, and nothing else (see monad ls)");
  }
  const handle = await ensureDaemon();
  return await runBack(await resolve(handle, target), daemonBackControl(handle), terminal);
}
