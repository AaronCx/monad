import { afterAll, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import type { PromptResponse } from "@agentclientprotocol/sdk";
import type { SessionMode } from "@aaroncx/protocol";
import { type BackendHooks, type QueueVerdict, type SessionBackend, SessionManager } from "../src/session.ts";
import { SessionStore } from "../src/store.ts";

/**
 * Random rounds of one session that is started, sent messages, switched, closed and opened again, while its vendors
 * start, answer and end late, or not at all, or die, and the daemon's gate holds messages or takes them back. Each thing that
 * began in one opening of the session and goes on in the next one must change nothing there. Nor does a message without a
 * signature go out in fix mode, nor one of a revoked phone stay in the queue. Most steps run until nothing moves any more,
 * and a seed gives the same rounds each time: a failure names its round, and `ROUNDS_FROM=<round>` begins with that one.
 */

setDefaultTimeout(120_000);

const ROUNDS = 500;
const STEPS = 24;
const FIRST = Number(process.env.ROUNDS_FROM ?? 1);

const log = spyOn(console, "error").mockImplementation(() => {}); // A close says that it goes on without a start.
afterAll(() => log.mockRestore());

/** mulberry32: small, and the same everywhere. */
function randomOf(seed: number) {
  let state = seed * 0x9e3779b1;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
  return { chance: (part: number) => next() < part, pick: <T>(of: readonly T[]): T => of[Math.floor(next() * of.length)] as T };
}

const pass = async (turns: number) => {
  for (let turn = 0; turn < turns; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};
/** Lets everything go on that can. Only a close waits for a timer here, and that is awaited. */
const settle = () => pass(12);

async function round(seed: number): Promise<string[]> {
  const random = randomOf(seed);
  const store = new SessionStore({ dbPath: ":memory:" });
  const steps: string[] = [];
  /** How often the session was closed: the number of the opening that is there now, or comes next. */
  let opening = 0;
  /** What hangs: a start, a turn or a set_mode, of which opening, and how it ends. */
  const hanging: Array<{ what: string; opening: number; end: (well: boolean) => void }> = [];
  const hangs = (what: string, by: number) => {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    hanging.push({ what, opening: by, end: (well) => (well ? resolve() : reject(new Error(`${what} failed`))) });
    return promise;
  };
  const vendors: Array<{ opening: number; hooks: BackendHooks; running: boolean; died: boolean }> = [];
  /** The phone's messages: in which opening each was sent, whether it was signed, and what the gate said of it last. */
  const messages = new Map<string, { opening: number; signed: boolean; verdict: QueueVerdict }>();
  const sent = new Set<string>();
  /** The phone that sends now. Those before it were revoked. */
  let phone = 1;
  /** The switch to fix mode that runs in an opening, and whether it works in the end. */
  const toFix = new Map<number, Promise<boolean>>();
  const wrong: string[] = [];
  const manager = new SessionManager({
    store,
    idleEndMs: 0,
    shutdownStartWaitMs: 0,
    createBackend: async (_record, hooks, signal): Promise<SessionBackend> => {
      const vendor = { opening, hooks, running: false, died: false };
      vendors.push(vendor);
      const heeds = random.chance(0.3);
      if (random.chance(0.5)) {
        const aborted = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
        aborted.catch(() => {});
        await Promise.race([hangs("start", vendor.opening), ...(heeds ? [aborted] : [])]);
      }
      vendor.running = true;
      const reopens = random.chance(0.4);
      return {
        get ended() {
          return vendor.died;
        },
        needsReopenFor: () => reopens && random.chance(0.5),
        prompt: async ({ prompt: [first] }, beforeSend): Promise<PromptResponse> => {
          if (random.chance(0.3)) {
            await hangs("model", vendor.opening);
          }
          beforeSend();
          const text = first?.type === "text" ? first.text : "";
          const message = messages.get(text);
          if (message && sent.has(text)) {
            wrong.push(`${text} went out twice`);
          }
          sent.add(text);
          if (message && (message.verdict !== "start" || message.opening !== vendor.opening)) {
            wrong.push(`${text} of ${message.opening}, which the gate said to ${message.verdict}, went to a vendor of ${vendor.opening}`);
          }
          if (message?.signed === false) {
            const says = (when: string) => wrong.push(`${text}, which was not signed, went out ${when}`);
            store.get(id)?.mode === "fix" && says("in fix mode");
            void toFix.get(opening)?.then((works) => works && says("while the session was switched to fix mode"));
          }
          await hangs("turn", vendor.opening);
          return { stopReason: "end_turn" };
        },
        setSessionMode: async () => {
          if (random.chance(0.5)) {
            await hangs("set_mode", vendor.opening);
          }
          return undefined;
        },
        cancel: async () => {},
        close: async () => {
          await pass(random.pick([0, 0, 1, 3]));
          vendor.running = false;
        },
      };
    },
  });
  manager.gateQueue((_record, { promptId, deviceId }) => {
    const message = messages.get(promptId);
    if (message?.opening !== opening) {
      wrong.push(`${promptId} of ${message?.opening} was judged in ${opening}`);
    }
    const picked = random.pick(["start", "start", "start", "hold", "withdraw"] as const);
    const verdict = deviceId === `phone-${phone}` ? picked : "withdraw";
    messages.set(promptId, { opening, signed: message?.signed === true, verdict });
    return verdict;
  });
  const { id } = manager.createRecord({ cwd: "/tmp/repo", trust: "trusted" });
  manager.watch(id, 0, ({ kind, payload }) => {
    const { held, prompts } = manager.queue(id);
    if (kind === "error" && / waits: /.test((payload as { message: string }).message) && !(held && prompts.length > 0)) {
      wrong.push("an error says that a message waits, and none does");
    }
  });
  let mode: SessionMode = "interactive";
  const all = () => ({
    record: store.get(id),
    log: store.replay(id),
    queue: manager.queue(id),
    questions: manager.questions(),
    vendors: manager.activeBackends().length,
    inTurn: manager.inTurn(id),
  });
  const say = (by: BackendHooks): unknown =>
    random.pick([
      () => by.onUpdate({ sessionId: id, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "says" } } }),
      () => by.onError({ message: "says" }),
      () => by.setAgentSessionId(`agent-${steps.length}`),
      () => by.onVendorModeChange("auto"),
      () => void by.requestPermission({ sessionId: id, toolCall: { toolCallId: `call-${steps.length}`, kind: "execute" }, options: [{ optionId: "yes", name: "Yes", kind: "allow_once" }] }),
    ])();
  /** Ends one thing that hangs, or lets a vendor say something. Of an earlier opening it must change nothing. */
  const late = async (of: { what: string; opening: number }, act: () => unknown) => {
    await settle();
    const before = all();
    act();
    await settle();
    if (of.opening < opening) {
      expect({ [of.what]: all() }).toEqual({ [of.what]: before });
    }
  };
  const end = async (index: number, well: boolean) => {
    const [one] = hanging.splice(index, 1);
    if (one) {
      steps.push(`${one.what} of ${one.opening} ${well ? "ends" : "fails"}`);
      await late(one, () => one.end(well));
    }
  };
  /** Between two turns: the manager finds out as it needs the vendor. */
  const die = () => {
    const last = vendors.at(-1);
    if (last?.running && !manager.inTurn(id)) {
      last.died = true;
    }
  };
  const acts: Record<string, () => unknown> = {
    prompt: () => void manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "go on" }] }).catch(() => {}),
    message: () => {
      const promptId = `p${steps.length}`;
      const signed = store.get(id)?.mode === "fix" || random.chance(0.3); // The door asks for it in fix mode.
      random.chance(0.6) && die(); // Then the message needs a new one.
      messages.set(promptId, { opening, signed, verdict: "start" });
      try {
        manager.submit(id, { promptId, text: promptId, deviceId: `phone-${phone}`, signed });
      } catch {
        // Closed.
      }
    },
    revoke: () => {
      phone += 1;
      manager.withdrawDevice(`phone-${phone - 1}`);
    },
    switch: () => {
      const to = random.pick(["interactive", "fix"] as const);
      const by = opening;
      const works = manager.setMode(id, to).then(
        () => {
          mode = to;
          return true;
        },
        () => false,
      );
      if (to === "fix" && !toFix.has(by)) {
        toFix.set(by, works);
        void works.then(() => toFix.delete(by));
      }
    },
    cancel: () => void manager.cancel(id).catch(() => {}),
    answer: () => {
      const [question] = manager.questions();
      question && manager.answerQuestion(question.key, "yes", { kind: "computer" });
    },
    close: async () => {
      if (store.get(id)?.status !== "closed") {
        await manager.close(id);
        opening += 1;
      }
    },
  };
  try {
    void manager.activate(id).catch(() => {});
    for (let step = 0; step < STEPS; step += 1) {
      if (random.chance(0.35) && hanging.length > 0) {
        await end(hanging.indexOf(random.pick(hanging)), random.chance(0.7));
      } else if (random.chance(0.25) && vendors.length > 0) {
        const vendor = random.pick(vendors);
        steps.push(`a vendor of ${vendor.opening} says something`);
        await late({ what: "says", opening: vendor.opening }, () => say(vendor.hooks));
      } else {
        const next = ["prompt", "message", "message", "message", "revoke", "switch", "switch", "cancel", "answer", "close", "close"];
        const act = random.pick(steps.at(-1) === "message" ? ["switch", "switch", "switch", "revoke", ...next] : next);
        steps.push(act);
        await acts[act]?.();
        if (random.chance(0.3)) {
          await pass(1);
          continue; // The next one comes in the middle of it.
        }
        await settle();
      }
      const { record, log: events, questions, queue, vendors: live } = all();
      expect(queue.prompts.filter(({ deviceId }) => deviceId !== `phone-${phone}`)).toEqual([]);
      if (record?.status === "closed") {
        expect([events.at(-1)?.kind, questions, live]).toEqual(["closed", [], 0]);
      }
      expect(vendors.filter(({ running }) => running).map((vendor) => vendor.opening)).toEqual(live === 1 ? [opening] : []);
    }
    steps.push("all of it ends");
    await settle();
    while (hanging.length > 0) {
      await end(0, true);
    }
    const { record, log: events, queue, inTurn, vendors: live } = all();
    expect([record?.mode, inTurn, queue.held || queue.prompts.length === 0]).toEqual([mode, false, true]);
    expect(["idle", "closed", "waiting_for_permission"]).toContain(record?.status as string);
    // Each prompt has its end, before the next one and before the close.
    const beside = /^says$|^the vendor switched this session|^switching to /;
    const turns = events.filter(
      ({ kind, payload }) => ["prompt", "turn_ended", "closed"].includes(kind) || (kind === "error" && !beside.test((payload as { message: string }).message)),
    );
    turns.forEach(({ kind }, index) => {
      if (kind === "prompt") {
        expect(["turn_ended", "error"]).toContain(turns[index + 1]?.kind as string);
      }
    });
    expect(wrong).toEqual([]);
    await manager.shutdown();
    expect([live, vendors.filter(({ running }) => running)]).toEqual([live, []]);
    return [...steps, ...events.map(({ kind }) => kind)];
  } catch (error) {
    throw new Error(`round ${seed}: ${steps.join(", ")}\n${error instanceof Error ? error.message : error}`);
  } finally {
    store.close();
  }
}

test(`${ROUNDS} random rounds: nothing of a closed session does anything to the one that is opened again, and no message goes out that may not`, async () => {
  for (let seed = FIRST; seed < FIRST + ROUNDS; seed += 1) {
    await round(seed);
  }
});

test("a round is the same each time", async () => {
  for (const seed of [3, 77, 4096]) {
    expect(await round(seed)).toEqual(await round(seed));
  }
});
