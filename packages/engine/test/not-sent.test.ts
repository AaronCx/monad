import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptResponse } from "@agentclientprotocol/sdk";
import { ErrorPayloadSchema, type EventRecord, PROMPT_ID_META_KEY, TurnEndedPayloadSchema } from "@aaroncx/protocol";
import { BackendSetupError, COMPANY_MARK, type QueueVerdict, type SessionBackend, SessionManager, SessionOptionError, type SubmittedPrompt } from "../src/session.ts";
import { SessionStore } from "../src/store.ts";

/**
 * What becomes of a message that was not sent (decision record 0014, "The step in which it leaves"): every event with
 * `notSent` says it in `becomes`. Each way there is taken once, and what the event says is compared with what the queue and
 * the log have in the very step in which the event was written.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

const phone = { kind: "device", deviceId: "device-1", name: "Phone" } as const;
const [SERVER, OTHER] = ["native:anthropic/claude-x", "native:anthropic/claude-y"];
const refusedOption = (option: "model" | "effort" = "model") => new SessionOptionError(option, `the vendor does not offer that ${option}`);
const NOT_THERE = new BackendSetupError("no such file", "monad cannot read its settings");

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "monad-not-sent-"));
  const dbPath = join(dir, "monad.db");
  const store = new SessionStore({ dbPath, index: false });
  const got: string[] = [];
  const closed = Promise.withResolvers<void>();
  const world = {
    /** What the daemon says of a phone's message. */
    verdict: "start" as QueueVerdict,
    /** The phones that may have a session not ask. */
    allowed: ["device-1", "device-2"],
    mark: "a server of the owner's",
    /** What happens as the vendor starts for the message, before it sends it, and once monad kept it back. Each runs once. */
    starting: undefined as (() => unknown) | undefined,
    sending: undefined as (() => unknown) | undefined,
    kept: undefined as (() => unknown) | undefined,
    /** What a switch of the mode waits for, and fails with. */
    switching: undefined as Promise<undefined> | undefined,
    /** Ends the turn before the message was let out. */
    endsWith: undefined as PromptResponse["stopReason"] | undefined,
    closed: closed.promise,
  };
  const once = async (name: "starting" | "sending" | "kept") => {
    const act = world[name];
    world[name] = undefined;
    await act?.();
  };
  const manager = new SessionManager({
    store,
    idleEndMs: 0,
    shutdownStartWaitMs: 20,
    receiverOf: () => ({ mark: world.mark, ask: "It gets this chat." }),
    createBackend: async (): Promise<SessionBackend> => {
      await once("starting");
      return {
        setSessionMode: async () => await world.switching,
        prompt: async ({ prompt }, beforeSend) => {
          await once("sending");
          if (world.endsWith) {
            return { stopReason: world.endsWith };
          }
          try {
            beforeSend();
          } catch (error) {
            await once("kept");
            throw error;
          }
          got.push(prompt[0]?.type === "text" ? prompt[0].text : "");
          return { stopReason: "end_turn" };
        },
        cancel: async () => {},
        close: async () => closed.resolve(),
      };
    },
  });
  manager.gateQueue((_record, { deviceId }) => (deviceId === "device-1" ? world.verdict : "start"));
  manager.judgePermissions((_record, deviceId) => ({ registered: true, allowed: world.allowed.includes(deviceId ?? "") }));
  cleanups.push(() => {
    void manager.shutdown().catch(() => {});
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  /** Each event of a message that was not sent, with what the queue and the log said of that as soon as the turn was over. */
  const told: Array<{ payload: Record<string, unknown>; kind: string; is: string }> = [];
  const promptIdOf = ({ payload }: EventRecord) => (payload as { _meta?: Record<string, unknown> })._meta?.[PROMPT_ID_META_KEY];
  manager.observe((change) => {
    const event = change.kind === "event" ? change.event : undefined;
    const payload = event?.payload as Record<string, unknown> | null | undefined;
    if (event && payload?.notSent !== undefined) {
      queueMicrotask(() => {
        const prompts = store.replayKinds(event.sessionId, ["prompt"]);
        const id = promptIdOf(prompts.find(({ seq }) => seq === payload.notSent) as EventRecord);
        const { held, prompts: queue } = manager.queue(event.sessionId);
        const again = prompts.some((prompt) => prompt.seq > event.seq && id !== undefined && promptIdOf(prompt) === id);
        const is = queue.some(({ promptId }) => promptId === id) ? (held ? "waits" : "is queued and not held") : again ? "goes_on" : "dropped";
        told.push({ kind: event.kind, payload, is });
      });
    }
  });
  /** The session as after a restart: its vendor starts with the first message. */
  const session = (more: Partial<Parameters<SessionManager["createRecord"]>[0]> = {}) => manager.createRecord({ cwd: "/tmp/repo", ...more }).id;
  const say = (id: string, more: Partial<SubmittedPrompt> = {}) =>
    manager.submit(id, { promptId: "p1", text: "say p1", deviceId: "device-1", signed: false, ...more });
  const typed = (id: string) => ({ sessionId: id, prompt: [{ type: "text" as const, text: "from the computer" }] });
  const type = (id: string) => void manager.prompt(id, typed(id)).catch(() => {});
  /** A second monadd on the same database, whose vendor does not start: the turn that is typed there fails, and holds what waits. */
  const failsElsewhere = async (id: string) => {
    const its = new SessionStore({ dbPath, index: false });
    const other = new SessionManager({ store: its, idleEndMs: 0, createBackend: () => Promise.reject(new Error("no such program")) });
    cleanups.push(() => {
      void other.shutdown().catch(() => {});
      its.close();
    });
    await other.prompt(id, typed(id)).catch(() => {});
  };
  return { world, manager, store, got, told, session, say, type, failsElsewhere };
}

type Setup = ReturnType<typeof setup>;

async function until(ready: () => boolean, what: string): Promise<void> {
  for (let tries = 0; tries < 2000; tries += 1) {
    if (ready()) {
      return;
    }
    await Bun.sleep(2);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Runs one way, and gives the event, without its sentence, which other tests read. */
async function way(run: (s: Setup) => unknown) {
  const s = setup();
  await run(s);
  await until(() => s.told.length > 0, "the event of a message that was not sent");
  expect(s.told).toHaveLength(1);
  const [{ kind, payload, is }] = s.told as [Setup["told"][number]];
  const { message: _message, notSent, becomes, ...rest } = payload;
  expect(notSent).toBeNumber();
  expect((kind === "error" ? ErrorPayloadSchema : TurnEndedPayloadSchema).parse(payload)).toEqual(payload as never);
  expect({ becomes }).toEqual({ becomes: is });
  return { s, kind, becomes, rest };
}

/** A session in which nothing asks, and a message of the other phone's in it, which loses the right on the way. */
const losesIt = async ({ world, manager, session, say }: Setup, kept?: (id: string) => unknown) => {
  const id = session({ trust: "trusted" });
  manager.setPermissions(id, "skip", { deviceId: "device-1", name: "Phone" });
  world.sending = () => {
    world.allowed = ["device-1"];
  };
  world.kept = kept && (() => kept(id));
  say(id, { deviceId: "device-2", signed: true, permissions: "skip" });
};

describe("waits in the queue", () => {
  const ways: Array<[name: string, run: (s: Setup) => unknown, rest?: object]> = [
    ["a model that the vendor refuses", ({ world, session, say }) => {
      world.sending = () => Promise.reject(refusedOption());
      say(session());
    }, { refused: "model", promptId: "p1", waits: "choice" }],
    ["an effort that it refuses as it starts", ({ world, session, say }) => {
      world.starting = () => Promise.reject(refusedOption("effort"));
      say(session());
    }, { refused: "effort", promptId: "p1", waits: "choice" }],
    ["settings that cannot be read", ({ world, session, say }) => {
      world.starting = () => Promise.reject(NOT_THERE);
      say(session());
    }],
    ["a company that nobody agreed to", ({ world, session, say }) => {
      const id = session({ backend: SERVER });
      world.mark = COMPANY_MARK;
      say(id);
    }, { refused: "model", promptId: "p1", waits: "choice" }],
    ["another model chosen meanwhile, where only a signed message goes on", ({ world, manager, session, say }) => {
      const id = session({ backend: SERVER, mode: "fix" });
      world.sending = () => {
        manager.setOptions(id, { backend: OTHER }, phone);
        throw refusedOption();
      };
      say(id, { signed: true });
    }, { refused: "model", promptId: "p1", waits: "message" }],
    ["a phone that may not write there any more", ({ world, session, say }) => {
      world.sending = () => {
        world.verdict = "hold";
      };
      say(session());
    }],
    ["the same, and another model chosen meanwhile", ({ world, manager, session, say }) => {
      const id = session({ backend: SERVER });
      world.sending = () => {
        manager.setOptions(id, { backend: OTHER }, phone);
        world.verdict = "hold";
        throw refusedOption();
      };
      say(id);
    }, { refused: "model", promptId: "p1" }],
    ["fix mode, for one without a signature", ({ world, manager, session, say }) => {
      const id = session();
      world.sending = () => manager.setMode(id, "fix");
      say(id);
    }],
    ["a session in which nothing asks, for one that was not signed for it", (s) => losesIt(s)],
    ["the end of monadd", ({ world, manager, session, say }) => {
      world.sending = () => {
        void manager.shutdown();
      };
      say(session());
    }],
    ["the end of monadd, and another model chosen meanwhile", ({ world, manager, session, say }) => {
      const id = session({ backend: SERVER });
      world.sending = () => {
        manager.setOptions(id, { backend: OTHER }, phone);
        void manager.shutdown();
        throw refusedOption();
      };
      say(id);
    }, { refused: "model", promptId: "p1" }],
  ];
  test.each(ways)("%s", async (_name, run, rest = {}) => {
    const result = await way(run);
    expect([result.kind, result.becomes, result.rest]).toEqual(["error", "waits", rest]);
    expect(result.s.got).toEqual([]);
  });

  test("a switch to fix mode that is under way, also when the switch then fails and monad sends the message", async () => {
    const mode = Promise.withResolvers<undefined>();
    mode.promise.catch(() => {});
    const { s, becomes } = await way(({ world, manager, store, session, say }) => {
      const id = session();
      world.switching = mode.promise;
      world.sending = async () => {
        manager.setMode(id, "fix").catch(() => {});
        await until(() => store.get(id)?.mode === "fix", "the vendor's turn to take the mode");
      };
      say(id);
    });
    expect([becomes, s.got]).toEqual(["waits", []]);
    mode.reject(new Error("no such mode"));
    await until(() => s.got.length === 1, "the message");
  });
});

describe("would go on by itself, but another monadd holds the queue: it waits, and nothing says that it is sent", () => {
  const ways: Array<[name: string, run: (s: Setup) => unknown, rest: object, says: string]> = [
    ["another model was chosen meanwhile", ({ world, manager, session, say, failsElsewhere }) => {
      const id = session({ backend: SERVER });
      world.starting = async () => {
        say(id, { promptId: "p2" });
        manager.setOptions(id, { backend: OTHER }, phone);
        await failsElsewhere(id);
        throw refusedOption();
      };
      say(id);
    }, { refused: "model", promptId: "p1" }, "the vendor does not offer that model"],
    ["the session asks again before the message is back in the queue", (s) => losesIt(s, async (id) => {
      s.manager.askAgain(id);
      s.say(id, { promptId: "p2" });
      await s.failsElsewhere(id);
    }), {}, "It waits: send a message, and both are sent."],
  ];
  test.each(ways)("%s", async (_name, run, rest, says) => {
    const { s, kind, becomes, rest: other } = await way(run);
    expect([kind, becomes, other]).toEqual(["error", "waits", rest]);
    expect(s.told[0]?.payload.message).toEndWith(says);
    await Bun.sleep(10);
    expect(s.got).toEqual([]);
  });
});

describe("goes on by itself", () => {
  const ways: Array<[name: string, run: (s: Setup) => unknown, rest?: object]> = [
    ["another model was chosen meanwhile", ({ world, manager, session, say }) => {
      const id = session({ backend: SERVER });
      world.starting = () => {
        manager.setOptions(id, { backend: OTHER }, phone);
        throw refusedOption();
      };
      say(id);
    }, { refused: "model", promptId: "p1" }],
    ["a switch of the mode stopped its vendor, and failed", ({ world, manager, store, session, say }) => {
      const id = session();
      const mode = Promise.withResolvers<undefined>();
      world.switching = mode.promise;
      world.sending = async () => {
        manager.setMode(id, "fix").catch(() => {});
        await until(() => store.get(id)?.mode === "fix", "the vendor's turn to take the mode");
        mode.reject(new Error("no such mode"));
        await world.closed;
        world.switching = undefined;
        throw new Error("ACP connection closed");
      };
      say(id);
    }],
    ["the session asks again before the message is back in the queue", (s) => losesIt(s, (id) => s.manager.askAgain(id))],
  ];
  test.each(ways)("%s", async (_name, run, rest = {}) => {
    const { s, kind, becomes, rest: other } = await way(run);
    expect([kind, becomes, other]).toEqual(["error", "goes_on", rest]);
    await until(() => s.got.length === 1, "the message");
    expect(s.got).toEqual(["say p1"]);
  });
});

describe("is out for good", () => {
  const never = () => new Promise<never>(() => {});
  const ways: Array<[name: string, kind: "error" | "turn_ended", run: (s: Setup) => unknown, rest: object]> = [
    ["its phone was revoked as the vendor was to get it", "turn_ended", ({ world, session, say }) => {
      world.sending = () => {
        world.verdict = "withdraw";
      };
      say(session());
    }, { stopReason: "cancelled" }],
    ["its phone was revoked as its model was refused", "error", ({ world, session, say }) => {
      world.sending = () => {
        world.verdict = "withdraw";
        throw refusedOption();
      };
      say(session());
    }, { refused: "model", promptId: "p1" }],
    ["a cancel while the vendor starts", "turn_ended", ({ world, manager, session, say }) => {
      const id = session();
      world.starting = () => void manager.cancel(id);
      say(id);
    }, { stopReason: "cancelled" }],
    ["a cancel, and a vendor that then does not start", "error", ({ world, manager, session, say }) => {
      const id = session();
      world.starting = () => {
        void manager.cancel(id);
        throw refusedOption();
      };
      say(id);
    }, {}],
    ["a close", "turn_ended", ({ world, manager, session, say }) => {
      const id = session();
      world.sending = () => {
        void manager.close(id);
        return never();
      };
      say(id);
    }, { stopReason: "cancelled" }],
    ["a vendor that does not start", "error", ({ world, session, say }) => {
      world.starting = () => {
        throw new Error("no such program");
      };
      say(session());
    }, {}],
    ["a chat that is too long for its model", "turn_ended", ({ world, session, say }) => {
      world.endsWith = "max_tokens";
      say(session());
    }, { stopReason: "max_tokens" }],
    ["a prompt from the computer whose model was refused", "error", ({ world, session, type }) => {
      world.sending = () => {
        throw refusedOption();
      };
      type(session());
    }, {}],
    ["a prompt from the computer as monadd ends", "turn_ended", ({ world, manager, session, type }) => {
      world.sending = () => void manager.shutdown();
      type(session());
    }, { stopReason: "cancelled" }],
  ];
  test.each(ways)("%s", async (_name, kind, run, rest) => {
    const result = await way(run);
    expect([result.kind, result.becomes, result.rest]).toEqual([kind, "dropped", rest]);
    await Bun.sleep(10);
    expect(result.s.got).toEqual([]);
  });
});

test("a message that was sent is not named, and nothing says what becomes of it", async () => {
  const { store, session, say, manager, told } = setup();
  const id = session();
  say(id);
  await until(() => store.lastEventOfKind(id, "turn_ended") !== undefined && !manager.inTurn(id), "the end of the turn");
  expect([store.lastEventOfKind(id, "turn_ended")?.payload, told]).toEqual([{ stopReason: "end_turn" }, []]);
});
