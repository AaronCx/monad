import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ModelServer, startServerCommand } from "../lib/model-server.ts";

// Real processes, process groups and kill -9: POSIX only. On Windows the guard
// ends the command's tree with taskkill, which these tests do not reach.
const posix = process.platform !== "win32";
const FAKE = join(import.meta.dir, "fake-server-cmd.ts");
const quote = (word: string): string => `'${word.replaceAll("'", "'\\''")}'`;

let dir: string;
let control: string;
let logged: string[];
let server: ModelServer | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "monad-server-cmd-"));
  control = join(dir, "control");
  logged = [];
  server = undefined;
});
afterEach(async () => {
  await server?.stop();
  rmSync(dir, { recursive: true, force: true });
});

const start = (mode = "", pausesMs?: number[]): ModelServer => {
  const command = `${quote(process.execPath)} ${quote(FAKE)} ${quote(control)} ${mode}`;
  server = startServerCommand(command, (line) => logged.push(line), undefined, pausesMs);
  return server;
};
const say = (line: object | string) => appendFileSync(control, `${typeof line === "string" ? line : JSON.stringify(line)}\n`);
const until = async (done: () => boolean, ms = 10_000) => {
  for (const end = Date.now() + ms; !done() && Date.now() < end; ) await Bun.sleep(20);
  expect(done()).toBe(true);
};
const alive = (pid: number): boolean => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
const fakePid = (): number => Number(readFileSync(`${control}.pid`, "utf8"));

describe.skipIf(!posix)("a server command", () => {
  test("says when the server is ready, taken away and back at another address, and the key stays out of the log", async () => {
    const own = start();
    expect(own.current()).toBeUndefined();
    expect(own.why()).toBe("is not ready yet");
    say({ state: "ready", url: "http://127.0.0.1:8081/v1/", key: "key-one-secret" });
    await until(() => own.current() !== undefined);
    expect(own.current()).toEqual({ url: new URL("http://127.0.0.1:8081/v1"), key: "key-one-secret" });
    const first = own.generation();
    expect(own.yields()).toBe(0);
    say({ state: "yielded", why: "someone needs the machine; key-one-secret" });
    await until(() => own.current() === undefined);
    expect(own.generation()).toBe(first + 1);
    expect(own.yields()).toBe(1);
    expect(own.why()).toBe("was taken down for someone else: someone needs the machine; <key>");
    say({ state: "ready", url: "http://100.64.0.9:9000/v1", key: "key-two-secret" });
    await until(() => own.current()?.key === "key-two-secret");
    say({ state: "gone", why: "the tunnel broke" });
    await until(() => own.current() === undefined);
    expect(own.why()).toBe("was lost: the tunnel broke");
    // A loss is no yield: it may come from the trial itself.
    expect(own.yields()).toBe(1);
    expect(logged).toEqual([
      "the model server is ready",
      "the model server was taken down for someone else: someone needs the machine; <key>",
      "the model server is ready",
      "the model server was lost: the tunnel broke",
    ]);
  }, 20_000);

  test("a ready line that says again what is true already changes nothing", async () => {
    const own = start();
    say({ state: "ready", url: "http://127.0.0.1:8081/v1", key: "key-one" });
    await until(() => own.current() !== undefined);
    const first = own.generation();
    // The same, also with a slash at the end, as a command that checks its server every minute might print it.
    say({ state: "ready", url: "http://127.0.0.1:8081/v1", key: "key-one" });
    say({ state: "ready", url: "http://127.0.0.1:8081/v1/", key: "key-one" });
    say({ state: "ready", url: "http://127.0.0.1:8081/v1", key: "key-two" });
    await until(() => own.current()?.key === "key-two");
    expect(own.generation()).toBe(first + 1);
    expect(logged).toEqual(["the model server is ready", "the model server is ready"]);
  }, 20_000);

  test("never prints what the command writes to its standard error, where a key may come before any ready line", async () => {
    const own = start();
    // As a shell script with set -x would print it.
    say("stderr + llama-server --api-key s3cr3t-key-777");
    say({ state: "ready", url: "http://127.0.0.1:8081/v1", key: "s3cr3t-key-777" });
    say("stderr + curl -H 'Authorization: Bearer s3cr3t-key-777' http://127.0.0.1:8081/health");
    say({ state: "gone", why: "the health check failed" });
    await until(() => own.current() === undefined && own.generation() === 2);
    // The other pipe has had time to arrive too.
    await Bun.sleep(300);
    expect(logged).toEqual(["the model server is ready", "the model server was lost: the health check failed"]);
  }, 20_000);

  test("refuses a url that could send a bill, and never prints a line it does not understand", async () => {
    const own = start();
    say({ state: "ready", url: "https://api.example.com/v1", key: "k" });
    await until(() => logged.length === 1);
    expect(own.current()).toBeUndefined();
    expect(own.why()).toStartWith("gave a url that cannot be used: only a loopback, private or tailnet address");
    say('{"state":"ready","url":"http://127.0.0.1:1/v1","key":"half-a-secret"');
    say({ state: "ready", url: "http://127.0.0.1:1/v1", key: 7 });
    await until(() => logged.length === 3);
    expect(logged.slice(1)).toEqual([
      "the server command printed a line that is not part of the protocol; it is ignored",
      "the server command printed a line that is not part of the protocol; it is ignored",
    ]);
    expect(own.current()).toBeUndefined();
  }, 20_000);

  test("a command that ends is started again after a pause that grows, and ends the server for good at its third end in an hour", async () => {
    const pauses = [150, 400, 5000];
    const own = start("", pauses);
    say({ state: "ready", url: "http://127.0.0.1:8081/v1" });
    await until(() => own.current() !== undefined);
    for (const pause of pauses.slice(0, 2)) {
      const pid = fakePid();
      const changed = own.changed();
      const killed = Date.now();
      process.kill(pid, "SIGKILL");
      await changed;
      expect(own.ended()).toBeUndefined();
      expect(own.current()).toBeUndefined();
      expect(own.why()).toMatch(/^is gone with its command, which is started again at \d{4}-\d\d-\d\d \d\d:\d\d$/);
      // Started again, the fake prints its lines again, the ready line too.
      await until(() => own.current() !== undefined);
      expect(Date.now() - killed).toBeGreaterThanOrEqual(pause - 5);
      expect(fakePid()).not.toBe(pid);
    }
    const changed = own.changed();
    process.kill(fakePid(), "SIGKILL");
    await changed;
    expect(own.ended()).toMatch(/^the server command ended 3 times within an hour, the last time with exit code \d+$/);
    expect(own.current()).toBeUndefined();
    // Each end is said once, and the third is told to the runner through ended().
    expect(logged.filter((line) => line.startsWith("the server command ended"))).toEqual([
      expect.stringMatching(/^the server command ended \(exit code \d+\); it is started again at /),
      expect.stringMatching(/^the server command ended \(exit code \d+\); it is started again at /),
    ]);
  }, 30_000);

  test("stop ends the command, also one that ignores SIGTERM", async () => {
    const own = start("stubborn");
    await until(() => existsSync(`${control}.pid`));
    const pid = fakePid();
    expect(alive(pid)).toBe(true);
    await own.stop();
    // Killed, it can still be exiting for a moment after the guard has gone.
    await until(() => !alive(pid), 2000);
  }, 30_000);

  test("the command ends with the runner, also after kill -9 of the runner", async () => {
    // A runner that starts the command and then waits for ever.
    const runner = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { startServerCommand } from ${JSON.stringify(join(import.meta.dir, "..", "lib", "model-server.ts"))};
         startServerCommand(${JSON.stringify(`${quote(process.execPath)} ${quote(FAKE)} ${quote(control)}`)}, () => {});
         setInterval(() => {}, 1000);`,
      ],
      { stdio: ["ignore", "ignore", "ignore"] },
    );
    await until(() => existsSync(`${control}.pid`));
    const pid = fakePid();
    expect(alive(pid)).toBe(true);
    runner.kill("SIGKILL");
    await runner.exited;
    // The command does not read its input, so this is the guard's doing.
    await until(() => !alive(pid));
  }, 30_000);
});
