import { describe, expect, test } from "bun:test";
import type { SessionChange } from "@aaroncx/engine";
import type { AwakeSetting, Power } from "@aaroncx/protocol";
import { Awake } from "../src/awake.ts";
import type { Hold } from "../src/awake-hold.ts";

/** When monadd keeps its computer awake (decision record 0029), with a clock that the test moves and a holder that is made up. */

const MINUTE = 60_000;
const NOON = Date.parse("2027-01-01T12:00:00Z");
const at = (minutes: number) => new Date(NOON + minutes * MINUTE).toISOString();

/** A clock that stands still until the test lets time pass. What it shows can be set, as on any computer, and its time goes on all the same. */
class OwnClock {
  private at = 5_000;
  private ahead = NOON - this.at;
  timers: Array<{ at: number; run: () => void }> = [];
  now = () => this.at;
  date = () => this.at + this.ahead;
  setBy(minutes: number): void {
    this.ahead += minutes * MINUTE;
  }
  after = (ms: number, run: () => void) => {
    const timer = { at: this.at + ms, run };
    this.timers.push(timer);
    return () => {
      this.timers = this.timers.filter((each) => each !== timer);
    };
  };
  /** Lets so many minutes pass, and everything happen that is due in them. */
  async pass(minutes: number): Promise<void> {
    const end = this.at + minutes * MINUTE;
    for (;;) {
      await Bun.sleep(0); // What was begun goes as far as it can.
      const next = this.timers.toSorted((a, b) => a.at - b.at)[0];
      if (next === undefined || next.at > end) {
        break;
      }
      this.timers = this.timers.filter((each) => each !== next);
      this.at = Math.max(this.at, next.at);
      next.run();
    }
    this.at = end;
  }
}

/** Sessions that work and ask as the test says. */
class MadeUpSessions {
  private readonly working = new Set<string>();
  private readonly asking = new Set<string>();
  private readonly listeners = new Set<(change: SessionChange) => void>();
  observe = (listener: (change: SessionChange) => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  turns = () => [...this.working];
  questions = () => [...this.asking].map((sessionId) => ({ sessionId }));
  private tell(change: unknown): void {
    this.listeners.forEach((listener) => listener(change as SessionChange));
  }
  begins(sessionId: string): void {
    this.working.add(sessionId);
    this.tell({ sessionId, kind: "status" });
  }
  ends(sessionId: string): void {
    this.tell({ sessionId, kind: "status" }); // As it is there: the session is idle first, and its turn is over right behind that.
    this.working.delete(sessionId);
  }
  says(sessionId: string): void {
    this.tell({ sessionId, kind: "event", event: {} });
  }
  asks(sessionId: string): void {
    this.says(sessionId);
    this.asking.add(sessionId);
    this.tell({ sessionId, kind: "status" });
  }
  isAnswered(sessionId: string): void {
    this.asking.delete(sessionId);
    this.says(sessionId);
    this.tell({ sessionId, kind: "status" });
  }
}

function setup({ setting = "turns" as AwakeSetting, power = { source: "plugged" } as Power, cannot = undefined as string | undefined } = {}) {
  const clock = new OwnClock();
  const sessions = new MadeUpSessions();
  const made = { power, cannot, mixed: 0, looks: 0, starts: 0, ends: 0, saved: [] as AwakeSetting[], cannotSave: false, stop: () => {}, gate: Promise.resolve() };
  const hold = async (): Promise<Hold | string> => {
    made.starts += 1;
    await made.gate;
    if (made.cannot !== undefined) {
      return made.cannot;
    }
    const { promise: ended, resolve } = Promise.withResolvers<void>();
    made.stop = resolve;
    return {
      ended,
      end: async () => {
        made.ends += 1;
        await made.gate;
        resolve();
      },
    };
  };
  const awake = new Awake({
    sessions,
    mixedTurns: () => made.mixed,
    setting,
    save: (next) => {
      if (made.cannotSave) {
        throw new Error("no space left");
      }
      made.saved.push(next);
    },
    hold,
    power: async () => {
      made.looks += 1;
      return made.power;
    },
    clock,
  });
  /** How many hold it now. */
  const held = () => made.starts - made.ends;
  return { awake, clock, sessions, made, held };
}

describe("by itself", () => {
  test("does nothing while nothing needs the computer, and has no timer", async () => {
    const { awake, clock, made } = setup();
    awake.start();
    await clock.pass(600);
    expect({ ...made, stop: 0, timers: clock.timers.length }).toMatchObject({ starts: 0, looks: 0, timers: 0 });
    expect(await awake.now()).toEqual({ setting: "turns", held: false, needs: [] });
  });

  test("keeps it awake while a turn runs, and a moment longer", async () => {
    const { awake, clock, sessions, made, held } = setup();
    sessions.begins("a");
    await clock.pass(0);
    expect(held()).toBe(1);
    expect(await awake.now()).toEqual({ setting: "turns", held: true, needs: [{ kind: "turns", count: 1 }], power: { source: "plugged" } });
    await clock.pass(300);
    expect(held()).toBe(1);
    sessions.ends("a");
    expect(await awake.now()).toMatchObject({ held: true, needs: [{ kind: "moment", until: at(301) }] });
    await clock.pass(0.9);
    expect(held()).toBe(1);
    await clock.pass(0.2);
    expect({ held: held(), starts: made.starts, timers: clock.timers.length }).toEqual({ held: 0, starts: 1, timers: 0 });
    expect(await awake.now()).toEqual({ setting: "turns", held: false, needs: [] });
  });

  test("has one holder through turns that follow each other, and through many at the same time", async () => {
    const { awake, clock, sessions, made, held } = setup();
    for (let round = 0; round < 20; round += 1) {
      sessions.begins("a");
      sessions.begins(`other-${round}`);
      await clock.pass(3);
      sessions.ends("a");
      await clock.pass(0.5);
      sessions.ends(`other-${round}`);
      await clock.pass(0.7);
    }
    expect({ starts: made.starts, held: held() }).toEqual({ starts: 1, held: 1 });
    sessions.begins("b");
    sessions.begins("c");
    expect((await awake.now()).needs).toEqual([{ kind: "turns", count: 2 }]);
  });

  test("counts the mixed turns too", async () => {
    const { awake, clock, made, held } = setup();
    made.mixed = 2;
    awake.begins();
    await clock.pass(0);
    expect((await awake.now()).needs).toEqual([{ kind: "turns", count: 2 }]);
    made.mixed = 0;
    await clock.pass(3);
    expect(held()).toBe(0);
  });

  test("counts a review until its turn begins, and that then as any other", async () => {
    const { awake, clock, sessions, held } = setup();
    const isInTurn = awake.reviewBegins();
    const ends = awake.reviewBegins();
    await clock.pass(40);
    expect(await awake.now()).toMatchObject({ held: true, needs: [{ kind: "reviews", count: 2 }] });
    ends();
    ends(); // Whoever began it says it at its turn and at its end.
    sessions.begins("a");
    isInTurn();
    expect((await awake.now()).needs).toEqual([{ kind: "turns", count: 1 }]);
    sessions.ends("a");
    expect((await awake.now()).needs).toEqual([{ kind: "moment", until: at(41) }]);
    await clock.pass(1.1);
    expect(held()).toBe(0);
  });

  test("counts a review that never gets to its turn for an hour: nobody can stop one from a phone", async () => {
    const { awake, clock, held } = setup();
    awake.reviewBegins();
    await clock.pass(59);
    expect(held()).toBe(1);
    await clock.pass(3);
    expect({ held: held(), timers: clock.timers.length }).toEqual({ held: 0, timers: 0 });
  });
});

describe("a request of a phone", () => {
  test("waits for nothing, and keeps the computer awake for ten minutes", async () => {
    const { awake, clock, made, held } = setup();
    awake.phoneAsked("phone");
    expect({ starts: made.starts, looks: made.looks }).toEqual({ starts: 0, looks: 0 }); // Only once it is through.
    await clock.pass(0);
    expect(await awake.now()).toMatchObject({ held: true, needs: [{ kind: "phone", until: at(10) }] });
    await clock.pass(9);
    awake.phoneAsked("phone");
    await clock.pass(9);
    expect(held()).toBe(1);
    await clock.pass(3);
    expect({ held: held(), starts: made.starts }).toEqual({ held: 0, starts: 1 });
  });

  test("counts no more once that phone is removed, and the one of another phone goes on counting", async () => {
    const { awake, clock, held } = setup();
    awake.phoneAsked("one");
    await clock.pass(2);
    awake.phoneAsked("other");
    await clock.pass(2);
    awake.phoneAsked("one");
    expect((await awake.now()).needs).toEqual([{ kind: "phone", until: at(14) }]);
    awake.phoneRemoved("one");
    expect((await awake.now()).needs).toEqual([{ kind: "phone", until: at(12) }]);
    awake.phoneRemoved("other");
    expect((await awake.now()).needs).toEqual([{ kind: "moment", until: at(5) }]);
    await clock.pass(1.1);
    expect(held()).toBe(0);
  });

  test("costs a number in memory while it is awake already, however many come, and so does what a turn says", async () => {
    const { awake, clock, sessions, made } = setup();
    awake.phoneAsked("phone");
    await clock.pass(0);
    const { looks, starts } = made;
    sessions.begins("a");
    for (let request = 0; request < 10_000; request += 1) {
      awake.phoneAsked("phone");
      sessions.says("a");
    }
    await clock.pass(0);
    expect({ looks: made.looks, starts: made.starts, timers: clock.timers.length }).toEqual({ looks, starts, timers: 1 });
  });
});

describe("a question that waits", () => {
  test("keeps it awake for half an hour, and no longer", async () => {
    const { awake, clock, sessions, held } = setup();
    sessions.begins("a");
    await clock.pass(5);
    sessions.asks("a");
    expect((await awake.now()).needs).toEqual([{ kind: "questions", count: 1, until: at(35) }]);
    await clock.pass(29);
    expect(held()).toBe(1);
    await clock.pass(3);
    expect(held()).toBe(0);
    // Somebody answers it after all, at the computer.
    sessions.isAnswered("a");
    await clock.pass(0);
    expect(await awake.now()).toMatchObject({ held: true, needs: [{ kind: "turns", count: 1 }] });
  });

  test("counts from the last thing that the session did, as when the rest of it works on", async () => {
    const { awake, clock, sessions, held } = setup();
    sessions.begins("a");
    sessions.asks("a");
    await clock.pass(25);
    sessions.says("a");
    expect((await awake.now()).needs).toEqual([{ kind: "questions", count: 1, until: at(55) }]);
    await clock.pass(28);
    expect(held()).toBe(1);
  });

  test("keeps it awake also where it came between two turns", async () => {
    const { awake, clock, sessions } = setup();
    sessions.asks("a");
    await clock.pass(0);
    expect(await awake.now()).toMatchObject({ held: true, needs: [{ kind: "questions", count: 1, until: at(30) }] });
  });
});

describe("a clock that somebody sets, or that is put right by itself", () => {
  const HOURS = 60;

  test("makes nothing last longer when it is put back: no request, no question and no moment", async () => {
    const needed = [
      { begins: ({ awake }: ReturnType<typeof setup>) => awake.phoneAsked("phone"), minutes: 10 },
      { begins: ({ sessions }: ReturnType<typeof setup>) => sessions.asks("a"), minutes: 30 },
      {
        begins: async ({ awake, sessions }: ReturnType<typeof setup>) => {
          sessions.begins("a");
          await awake.now();
          sessions.ends("a");
        },
        minutes: 0,
      },
    ];
    for (const { begins, minutes } of needed) {
      const made = setup({ power: { source: "battery", percent: 90 } });
      await begins(made);
      await made.awake.now();
      made.clock.setBy(-5 * HOURS);
      await made.clock.pass(minutes + 0.5);
      expect({ minutes, held: made.held() }).toEqual({ minutes, held: 1 });
      await made.clock.pass(2);
      expect({ minutes, held: made.held(), timers: made.clock.timers.length }).toEqual({ minutes, held: 0, timers: 0 });
    }
  });

  test("lets go of nothing when it is put ahead, and says the end as it shows it", async () => {
    const { awake, clock, held } = setup();
    awake.phoneAsked("phone");
    await clock.pass(0);
    clock.setBy(5 * HOURS);
    await clock.pass(9);
    expect(held()).toBe(1);
    expect((await awake.now()).needs).toEqual([{ kind: "phone", until: at(5 * HOURS + 10) }]);
  });
});

describe("on battery", () => {
  test("holds down to a fifth of it, lets go below that, and holds again once it is plugged in", async () => {
    const { awake, clock, sessions, made, held } = setup({ power: { source: "battery", percent: 21 } });
    sessions.begins("a");
    await clock.pass(5);
    expect(held()).toBe(1);
    made.power = { source: "battery", percent: 19 };
    await clock.pass(1);
    expect(held()).toBe(0);
    expect(await awake.now()).toEqual({ setting: "turns", held: false, needs: [{ kind: "turns", count: 1 }], power: { source: "battery", percent: 19 } });
    const { starts } = made;
    await clock.pass(30);
    expect(made.starts).toBe(starts);
    made.power = { source: "plugged", percent: 19 };
    await clock.pass(1);
    expect(held()).toBe(1);
  });

  test("holds nothing where the battery does not say what it has", async () => {
    const { clock, sessions, held } = setup({ power: { source: "battery" } });
    sessions.begins("a");
    await clock.pass(5);
    expect(held()).toBe(0);
  });

  test("does not look at the battery for each request of a phone while that is low", async () => {
    const { awake, clock, made } = setup({ power: { source: "battery", percent: 3 } });
    awake.phoneAsked("phone");
    await clock.pass(0);
    const { looks } = made;
    for (let request = 0; request < 100; request += 1) {
      awake.phoneAsked("phone");
      await clock.pass(0);
    }
    expect(made.looks).toBe(looks);
  });
});

describe("always", () => {
  test("holds for good while it is plugged in, and for nothing on battery", async () => {
    const { awake, clock, sessions, made, held } = setup({ setting: "always" });
    awake.start();
    await clock.pass(200); // Longer than anything else holds: a review that hangs has an hour.
    expect({ held: held(), starts: made.starts }).toEqual({ held: 1, starts: 1 });
    expect(await awake.now()).toEqual({ setting: "always", held: true, needs: [{ kind: "always" }], power: { source: "plugged" } });
    made.power = { source: "battery", percent: 90 };
    await clock.pass(3);
    expect(held()).toBe(0);
    expect(await awake.now()).toEqual({ setting: "always", held: false, needs: [], power: { source: "battery", percent: 90 } });
    // What holds without it holds there too, and at once.
    sessions.begins("a");
    await clock.pass(0);
    expect(held()).toBe(1);
    sessions.ends("a");
    await clock.pass(3);
    expect(held()).toBe(0);
    made.power = { source: "plugged" };
    await clock.pass(1);
    expect(held()).toBe(1);
  });

  test("does not miss a turn that begins just as it lets go", async () => {
    const { awake, clock, sessions, made, held } = setup({ setting: "always" });
    awake.start();
    await clock.pass(0);
    made.power = { source: "battery", percent: 90 };
    const { promise, resolve } = Promise.withResolvers<void>();
    made.gate = promise;
    await clock.pass(1);
    expect({ starts: made.starts, ends: made.ends }).toEqual({ starts: 1, ends: 1 });
    sessions.begins("a");
    resolve();
    await clock.pass(0);
    expect(held()).toBe(1);
  });

  test("counts for nothing where nobody can tell whether it is plugged in", async () => {
    const { awake, clock, sessions, held } = setup({ setting: "always", power: { source: "unknown" } });
    awake.start();
    await clock.pass(5);
    expect(held()).toBe(0);
    sessions.begins("a");
    await clock.pass(0);
    expect(held()).toBe(1);
  });
});

describe("the setting", () => {
  test("never lets go at once, and nothing holds any more", async () => {
    const { awake, clock, sessions, made, held } = setup();
    sessions.begins("a");
    await clock.pass(1);
    expect(await awake.set("never")).toEqual({ setting: "never", held: false, needs: [] });
    expect({ held: held(), saved: made.saved }).toEqual({ held: 0, saved: ["never"] });
    sessions.begins("b");
    awake.phoneAsked("phone");
    await clock.pass(60);
    expect({ starts: made.starts, timers: clock.timers.length }).toEqual({ starts: 1, timers: 0 });
    expect(await awake.set("turns")).toMatchObject({ held: true, needs: [{ kind: "turns", count: 2 }] });
  });

  test("holds at once when it is always now", async () => {
    const { awake, made } = setup();
    expect(await awake.set("always")).toEqual({ setting: "always", held: true, needs: [{ kind: "always" }], power: { source: "plugged" } });
    expect(made.saved).toEqual(["always"]);
  });

  test("stays as it was where it cannot be written down", async () => {
    const { awake, made, held } = setup();
    made.cannotSave = true;
    expect(await awake.set("always").then(String, String)).toBe("Error: no space left");
    expect(await awake.now()).toEqual({ setting: "turns", held: false, needs: [] });
    expect(held()).toBe(0);
  });
});

describe("the holder", () => {
  test("is tried again each minute where the system does not let monadd, and says why", async () => {
    const { awake, clock, sessions, made, held } = setup({ cannot: "systemd-inhibit is not on this computer" });
    sessions.begins("a");
    await clock.pass(0);
    expect(await awake.now()).toMatchObject({ held: false, needs: [{ kind: "turns", count: 1 }], error: "systemd-inhibit is not on this computer" });
    const { starts } = made;
    awake.phoneAsked("phone");
    await clock.pass(0.5);
    expect(made.starts).toBe(starts);
    made.cannot = undefined;
    await clock.pass(1);
    expect(held()).toBe(starts + 1);
    expect((await awake.now()).error).toBeUndefined();
  });

  test("gets another one when it ended by itself", async () => {
    const { awake, clock, sessions, made } = setup();
    sessions.begins("a");
    await clock.pass(0);
    made.stop();
    await clock.pass(0);
    sessions.says("a");
    awake.phoneAsked("phone");
    await clock.pass(0);
    expect(made.starts).toBe(1); // Not at once: one that ends each time would be started without a pause.
    await clock.pass(1);
    expect(made.starts).toBe(2);
    expect((await awake.now()).held).toBe(true);
  });

  test("ends with monadd, and nothing begins after that", async () => {
    const { awake, clock, sessions, made, held } = setup();
    sessions.begins("a");
    await clock.pass(0);
    await awake.close();
    expect(held()).toBe(0);
    sessions.begins("b");
    awake.phoneAsked("phone");
    await clock.pass(60);
    expect({ starts: made.starts, timers: clock.timers.length }).toEqual({ starts: 1, timers: 0 });
  });

  test("ends with monadd also when it is just starting", async () => {
    const { awake, clock, sessions, made, held } = setup();
    const { promise, resolve } = Promise.withResolvers<void>();
    made.gate = promise;
    sessions.begins("a");
    await clock.pass(0);
    expect({ starts: made.starts, ends: made.ends }).toEqual({ starts: 1, ends: 0 });
    const closed = awake.close();
    resolve();
    await closed;
    expect({ held: held(), timers: clock.timers.length }).toEqual({ held: 0, timers: 0 });
  });
});
