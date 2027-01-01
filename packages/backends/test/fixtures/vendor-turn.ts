import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ContentBlock, RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { git } from "../../../engine/test/fixtures/hostile-repo.ts";
import { AcpClientBackend, HARNESSES, refusingRules, resolveClaudeAgentBin, vendorSessionMeta, type VendorSessionTraits } from "../../src/index.ts";
import { fakeModelApi, type ToolCall, VENDOR, vendorEnv } from "./real-vendor.ts";
import { removeDir } from "./remove-dir.ts";

/**
 * One turn of the pinned vendor behind the pinned adapter, as monad runs it: through AcpClientBackend, with the options
 * of vendorSessionMeta, against a model on loopback that makes the calls it is told to.
 *
 * Its questions are answered late, and what is on the disk by then is kept with each: a test that answers at once cannot
 * see something that answers in monad's place, or a call that runs before the answer.
 */

/** How long a question stays open before it is answered. */
export const LATE_MS = 1_000;

export interface Place {
  root: string;
  /** The vendor's HOME, with the user's settings in `.claude`. */
  home: string;
  /** The session's folder, a git repository. */
  cwd: string;
  /** Where the programs of a test say that they ran. */
  marks: string;
  /** Starts VENDOR, and notes its process number for closeVendor before the vendor does anything. */
  vendor: string;
  put(path: string, content: unknown): void;
  /** Every file and folder in cwd and marks that the test did not put there, or that changed since. */
  made(): string[];
  remove(): Promise<void>;
}

export function makePlace(): Place {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "monad-vendor-turn-")));
  const [home, cwd, marks] = [join(root, "home"), join(root, "repo"), join(root, "marks")] as [string, string, string];
  for (const dir of [join(home, ".claude"), cwd, marks]) {
    mkdirSync(dir, { recursive: true });
  }
  const vendor = join(root, "vendor");
  writeFileSync(vendor, `#!/bin/sh\necho $$ >> '${vendor}.pids'\nexec '${VENDOR}' "$@"\n`, { mode: 0o755 });
  git(cwd, "init", "-q");
  git(cwd, "commit", "-q", "--allow-empty", "-m", "first");
  const known = new Map<string, string>();
  const list = (): Map<string, string> =>
    new Map(
      [cwd, marks].flatMap((dir) =>
        readdirSync(dir, { recursive: true })
          .map((file) => [String(file), statSync(join(dir, String(file)), { throwIfNoEntry: false })] as const)
          .filter(([file]) => !/^\.git($|[\\/])/.test(file))
          .map(([file, stat]) => [file, stat?.isFile() ? `${stat.size} ${stat.mtimeMs}` : "folder"] as const),
      ),
    );
  return {
    root,
    home,
    cwd,
    marks,
    vendor,
    put(path, content) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), typeof content === "string" ? content : JSON.stringify(content));
      for (const [file, state] of list()) {
        known.set(file, state);
      }
    },
    made: () => [...list()].filter(([file, state]) => known.get(file) !== state).map(([file]) => file),
    remove: () => removeDir(root),
  };
}

function alive(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

/**
 * Closes a session, and waits for the vendor's own process as well: it ends a moment after the adapter that started it,
 * and writes logs into its HOME as it does.
 */
export async function closeVendor({ vendor }: Place, close: () => Promise<void>): Promise<void> {
  await close();
  const file = `${vendor}.pids`;
  const pids = existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map(Number) : [];
  while (pids.some(alive)) {
    await Bun.sleep(20);
  }
}

export interface Asked {
  tool: string | null | undefined;
  request: RequestPermissionRequest;
  /** What was made by the time of the question, and by the time of its answer. */
  madeBefore: string[];
  madeMeanwhile: string[];
  /** The vendor took the question back: something else answered it. */
  withdrawn: boolean;
}

export interface Turn {
  asked: Asked[];
  /** The text of every tool result the model got. */
  results: string[];
  /** The name of every tool the model was offered. */
  offered: Set<string>;
  /** Everything the vendor sent a model, and the same by request. */
  sent: string;
  requests: string[];
  /** The vendor's id of the session, to load it again. */
  sessionId: string;
  /** The commands the adapter says a message can begin with. */
  commands: string[];
}

export async function vendorTurn(
  place: Place,
  session: VendorSessionTraits,
  turn: {
    calls?: ToolCall[];
    prompt?: string;
    /** Several messages, each sent once the one before has ended, in place of `prompt`. */
    prompts?: Array<string | ContentBlock[]>;
    /** "never" leaves a question open until the vendor takes it back. */
    answer?: "yes" | "no" | "never";
    lateMs?: number;
    /** What the adapter runs under in place of the Bun that runs the tests: monadd takes a node (resolveBackendCommand). */
    under?: string;
    env?: Record<string, string | undefined>;
    /** Loads this session of an earlier turn in place of a new one. */
    load?: string;
    /** Changes the options, for a test that shows what one of them is for. */
    without?: (settings: Record<string, unknown>, options: Record<string, unknown>) => void;
    /** Waits for this after the turn, for work that goes on behind it. */
    until?: () => boolean;
  },
): Promise<Turn> {
  const { answer = "no", lateMs = LATE_MS } = turn;
  const api = fakeModelApi(turn.calls);
  const meta = vendorSessionMeta(session, refusingRules(session, place.cwd, { HOME: place.home })) as { claudeCode: { options: { settings: Record<string, unknown> } } };
  turn.without?.(meta.claudeCode.options.settings, meta.claudeCode.options);
  const asked: Asked[] = [];
  let commands: string[] = [];
  let sessionId = turn.load;
  const backend = await AcpClientBackend.start({
    harness: HARNESSES["claude-acp"],
    command: [turn.under ?? process.execPath, resolveClaudeAgentBin()],
    cwd: place.cwd,
    monadSessionId: "vendor-turn",
    sessionMeta: meta,
    stderr: "ignore",
    env: { ...vendorEnv(place.home, api), CLAUDE_CODE_EXECUTABLE: place.vendor, ...turn.env },
    hooks: {
      onUpdate({ update }) {
        if (update.sessionUpdate === "available_commands_update") {
          commands = update.availableCommands.map(({ name }) => name);
        }
      },
      onError() {},
      setAgentSessionId(id) {
        sessionId = id;
      },
      onVendorModeChange() {},
      replayLog: () => [],
      async requestPermission(request, signal) {
        const question: Asked = { tool: request.toolCall.name, request, madeBefore: place.made(), madeMeanwhile: [], withdrawn: false };
        asked.push(question);
        await new Promise<void>((resolve) => {
          signal?.addEventListener("abort", () => resolve(), { once: true });
          if (answer !== "never") {
            setTimeout(resolve, lateMs);
          }
        });
        question.withdrawn = signal?.aborted === true;
        question.madeMeanwhile = place.made();
        const option = request.options.find(({ kind }) => kind === (answer === "yes" ? "allow_once" : "reject_once"));
        return { outcome: { outcome: "selected", optionId: option?.optionId as string } };
      },
    },
  });
  try {
    await (turn.load === undefined ? backend.newSession() : backend.loadSession(turn.load));
    await backend.setSessionMode(session.mode);
    for (const prompt of turn.prompts ?? [turn.prompt ?? "go"]) {
      await backend.prompt({ sessionId: "vendor-turn", prompt: typeof prompt === "string" ? [{ type: "text", text: prompt }] : prompt }, () => {});
    }
    while (turn.until?.() === false) {
      await Bun.sleep(50);
    }
  } finally {
    await closeVendor(place, () => backend.close());
    api.stop();
  }
  return { asked, results: api.results, offered: api.offered, sent: api.sent.join("\n"), requests: api.sent, sessionId: sessionId as string, commands };
}
