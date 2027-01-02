import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { closeSync, openSync, readFileSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ownPort, waitFor } from "../../daemon/test/helpers.ts";
import { askRelay } from "../src/relay-ask.ts";
import { LOG_MOST } from "../src/relay-job.ts";
import { cleanUp, newHome } from "./fixtures/relay-around.ts";
import { computerAt, newKey } from "./fixtures/relay-ends.ts";

/**
 * What launchd starts on a Mac that is its person's relay: what stands in its log, and how large that gets. The sandbox around it
 * is in relay-mac.test.ts.
 */

setDefaultTimeout(30_000);

const MAIN = join(import.meta.dir, "..", "src", "main.ts");
const started: ReturnType<typeof Bun.spawn>[] = [];

afterEach(async () => {
  for (const proc of started.splice(0)) {
    proc.kill();
    await proc.exited;
  }
  await cleanUp();
});

/** The relay of a job whose words go to `log`, as launchd has it: what is in there stays. */
function job(log: string, port: number, name: string) {
  const file = openSync(log, "a");
  const proc = Bun.spawn([process.execPath, MAIN, "relay", "job", "--port", String(port), "--allow", name], { env: { HOME: newHome(), MONAD_APP_TEST: "1" }, stdio: ["ignore", file, file] });
  closeSync(file);
  started.push(proc);
  return proc;
}

describe.skipIf(process.platform === "win32")("the log of a relay that launchd starts", () => {
  const TIME = /^\d{4}-\d\d-\d\d \d\d:\d\d {2}/;
  const said = (log: string): string[] => readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => line.replace(TIME, "TIME "));

  test("says when a computer came and went, and no address of anybody", async () => {
    const [log, port, key] = [join(newHome(), "relay.log"), ownPort(), newKey()];
    const proc = job(log, port, key.name);
    expect((await askRelay(["127.0.0.1"], port, { forMs: 10_000 }))[0]?.why).toBeUndefined();
    const { line } = await computerAt(port, key);
    await waitFor(() => said(log).length === 2, "that it is here");
    line.socket.destroy();
    await waitFor(() => said(log).length === 3, "that it is gone");
    proc.kill();
    expect(await proc.exited).toBe(0);
    expect(said(log)).toEqual([`TIME The relay listens on port ${port}, for ${key.name}.`, `TIME ${key.name} is here.`, `TIME ${key.name} is gone.`, "TIME The relay ended."]);
  });

  test("says why it cannot run, where another program has its port", async () => {
    const [log, port] = [join(newHome(), "relay.log"), ownPort()];
    const other = Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } });
    try {
      expect(await job(log, port, newKey().name).exited).toBe(1);
      expect(said(log)).toEqual([`TIME The relay cannot run: port ${port} is in use by another program. launchd tries again every ten seconds.`]);
    } finally {
      other.stop(true);
    }
  });

  test("begins anew once it is too large, also where it only ever fails", async () => {
    const [log, port] = [join(newHome(), "relay.log"), ownPort()];
    writeFileSync(log, "an old line\n");
    truncateSync(log, LOG_MOST);
    const proc = job(log, port, newKey().name);
    await askRelay(["127.0.0.1"], port, { forMs: 10_000 });
    // At the limit it is not over it yet.
    await waitFor(() => statSync(log).size > LOG_MOST, "its first line");
    proc.kill();
    await proc.exited;
    expect(said(log)).toEqual(["TIME The relay ended."]);
  });
});
