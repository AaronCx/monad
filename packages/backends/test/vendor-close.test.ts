import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { SessionManager, SessionStore } from "@aaroncx/engine";
import { createClaudeBackend, resolveClaudeAgentBin } from "../src/index.ts";
import { chat } from "./fixtures/chat.ts";
import { fakeModelApi, type ToolCall, VENDOR, vendorEnv } from "./fixtures/real-vendor.ts";
import { closeVendor, makePlace, type Place } from "./fixtures/vendor-turn.ts";
// Not process.kill(pid, 0): on Linux that finds one that has ended, too, until somebody takes it away, and for monad that one is gone.
import { alive } from "./native/helpers.ts";

/**
 * A session that is closed while the pinned Claude Code starts for a message of it, or is opened again for one: the
 * message reaches no model, nothing is written, and no process of the vendor's stays. packages/engine/test/
 * session-close.test.ts has every such moment, with a vendor that is not real. And one that is closed while a command
 * of Claude's runs, which Claude Code ends, and nobody else can.
 *
 * Not on Windows (fixtures/real-vendor.ts).
 */

setDefaultTimeout(120_000);

let place: Place;

beforeEach(() => {
  place = makePlace();
});

afterEach(async () => {
  await place.remove();
});

async function until(ready: () => boolean, what: string): Promise<void> {
  const end = Date.now() + 40_000;
  while (!ready()) {
    if (Date.now() > end) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await Bun.sleep(5);
  }
}

/** The processes of Claude Code that this test started, and those that still run. */
const started = () => (existsSync(`${place.vendor}.pids`) ? readFileSync(`${place.vendor}.pids`, "utf8").trim().split("\n").map(Number) : []);
const running = () => started().filter(alive);

const RESTART = "it starts again after a restart of monadd";
const LINK = "it is opened again for a link in place of CLAUDE.md"; // Which a fix session never reads.

for (const [mode, why] of [["fix", RESTART], ["interactive", RESTART], ["interactive", LINK]] as const) {
  test.skipIf(VENDOR === undefined)(`${mode}: closed while ${why}`, async () => {
    const calls: ToolCall[] = [];
    const api = fakeModelApi(calls);
    const monadd = () => {
      const store = new SessionStore({ dbPath: join(place.root, "monad.db") });
      const manager = new SessionManager({
        store,
        createBackend: createClaudeBackend({
          command: [process.execPath, resolveClaudeAgentBin()],
          env: { ...vendorEnv(place.home, api), CLAUDE_CODE_EXECUTABLE: place.vendor },
          stderr: "ignore",
        }),
        env: { MONAD_HOME: join(place.root, "monad-home") },
      });
      const stop = async () => {
        await closeVendor(place, () => manager.shutdown());
        store.close();
      };
      return { store, manager, stop };
    };
    let one = monadd();
    try {
      const say = (id: string, text: string) => one.manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text }] });
      const { id } = await one.manager.create({ cwd: place.cwd, mode, trust: "trusted" });
      await say(id, "first");
      if (why === RESTART) {
        await one.stop();
        one = monadd();
      } else {
        place.put("elsewhere/CLAUDE.md", "of somewhere else");
        symlinkSync("../elsewhere/CLAUDE.md", join(place.cwd, "CLAUDE.md"));
      }
      const { manager, store } = one;
      calls.push({ name: "Write", input: { file_path: join(place.cwd, "late.txt"), content: "w" } });
      const before = started().length;
      let over = false;
      void say(id, "LATE").catch(() => {}).finally(() => {
        over = true;
      });
      await until(() => started().length > before, "the start of Claude Code");
      await manager.close(id);
      expect(running()).toEqual([]);

      const kinds = () => store.replay(id).map(({ kind }) => kind);
      await until(() => over || kinds().includes("permission_requested"), "what became of the message");
      expect([api.sent.filter((sent) => sent.includes("LATE")).length, existsSync(join(place.cwd, "late.txt"))]).toEqual([0, false]);
      expect([store.get(id)?.status, manager.openQuestions(id), manager.activeBackends()]).toEqual(["closed", 0, []]);
      expect(kinds().filter((kind) => kind.startsWith("permission"))).toEqual([]);
      expect(kinds().at(-1)).toBe("closed");
    } finally {
      // Only a test that failed has left one.
      for (const pid of running()) {
        process.kill(pid, "SIGKILL");
      }
      await one.stop();
      api.stop();
    }
  });
}

/** A command that goes on until somebody ends it, and says which process it is. */
const goesOn = (more: string): ToolCall => ({
  name: "Bash",
  input: { command: `${more} echo $$ > '${place.marks}/command'; while :; do date > '${place.marks}/runs'; sleep 0.05; done`, description: "d", run_in_background: true },
});
const command = () => Number(readFileSync(join(place.marks, "command"), "utf8"));
/** Whoever started a process. */
const parentOf = (pid: number) => Number(Bun.spawnSync(["ps", "-o", "ppid=", "-p", String(pid)]).stdout.toString());

for (const [how, more] of [["", ""], [", also one that does not listen", "trap '' TERM;"]] as const) {
  for (const isKilled of [false, true]) {
    test.skipIf(VENDOR === undefined)(`${isKilled ? "its adapter was killed" : "closed"} while a command runs in the background: Claude Code has ended it by the end of the close${how}`, async () => {
      const session = await chat(place, [goesOn(more)]);
      try {
        await session.send("one");
        await until(() => existsSync(join(place.marks, "runs")), "the command");
        const [claude] = running() as [number];
        if (isKilled) {
          process.kill(parentOf(claude), "SIGKILL");
        }
        await session.manager().close(session.id);
        expect([running(), alive(command())]).toEqual([[], false]);
      } finally {
        // Only a test that failed has left one.
        for (const pid of [...running(), command()].filter(alive)) {
          process.kill(pid, "SIGKILL");
        }
        await session.close();
      }
    });
  }
}
