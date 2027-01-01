import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeAppConfig } from "@aaroncx/engine";
import type { DaemonInfo } from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { bunIsTooOld, OLDEST_BUN } from "../src/bun-version.ts";
import { bootDaemon, control, DAEMON_MAIN, type TestDaemon, waitFor } from "./helpers.ts";

/** The Bun that monadd runs on: anybody who reaches a listener can hang 1.3.10 (decision record 0014). */

const CHECK_BUN = fileURLToPath(new URL("../src/check-bun.ts", import.meta.url));
const BUILD = fileURLToPath(new URL("../src/build.ts", import.meta.url));

let home: string;
let daemon: TestDaemon | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "monad-bun-"));
});
afterEach(async () => {
  daemon?.proc.kill("SIGKILL"); // One that hangs takes a whole core and hears no other signal.
  await daemon?.proc.exited;
  daemon = undefined;
  await removeDir(home);
});

/** The status of the answer to a request with neither a token nor a proof; 0 when none comes in 5 seconds. */
async function status(port: number): Promise<number> {
  const signal = AbortSignal.timeout(5_000);
  return await fetch(`http://127.0.0.1:${port}/`, { signal }).then((answer) => answer.status, () => 0);
}

test("a chunk's size line that comes in two halves hangs neither listener", async () => {
  // Over the real monadd, in a process of its own: a hang would take the tests with it.
  writeAppConfig({ machineId: crypto.randomUUID(), address: "https://monad-test.example.ts.net:7443" }, join(home, "app.json"));
  daemon = await bootDaemon(home, { MONAD_APP_TEST: "1" }, ["--app-port", "0"]);
  await control(daemon, "/v1/app/pairing", "POST");
  let app: number | undefined;
  await waitFor(() => {
    try {
      app = (JSON.parse(readFileSync(join(home, "monadd.json"), "utf8")) as DaemonInfo).appPort;
    } catch {} // Being replaced.
    return app !== undefined;
  }, "the app listener");

  for (const port of [daemon.port, app as number]) {
    const socket = connect(port, "127.0.0.1");
    let answer = "";
    socket.on("error", () => {}).on("data", (data) => {
      answer += data;
    });
    socket.write(`POST / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nTransfer-Encoding: chunked\r\n\r\n5\r`);
    // The refusal needs only the head, and says that the first half was read. On Bun 1.3.10 it is the last answer.
    await waitFor(() => answer.startsWith("HTTP/1.1 401 "), "the refusal", 5_000);
    expect(await status(port)).toBe(401);
    socket.write("\nhello\r\n0\r\n\r\n");
    expect(await status(port)).toBe(401);
    socket.destroy();
  }
}, 60_000);

test.each([
  ["1.3.10", true],
  ["1.3.13", true],
  ["1.2.99", true],
  ["0.9.99", true],
  ["1.3.13-canary.7", true],
  ["1.3.14", false],
  ["1.3.14-canary.1", false],
  ["1.3.14+0d9b296a", false],
  ["1.3.15", false],
  ["1.3.100", false],
  ["1.4.0", false],
  ["1.10.0", false], // As text it would come before 1.3.14.
  ["2.0.0", false],
  // What cannot be read.
  ["", true],
  ["canary", true],
  ["1.4", true],
  ["1.4.0.1", true],
  ["v1.4.0", true],
])("Bun %j is too old: %p", (version, tooOld) => {
  expect(bunIsTooOld(version)).toBe(tooOld);
});

/** What a program ends with whose Bun says it is `version`: --define puts that in the place of Bun.version. */
async function runOn(version: string, script: string, ...args: string[]) {
  const proc = Bun.spawn([process.execPath, "--define", `Bun.version=${JSON.stringify(version)}`, script, ...args], {
    env: { ...process.env, MONAD_HOME: home },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  const stop = setTimeout(() => proc.kill("SIGKILL"), 15_000); // A monadd that does start would never end.
  const stderr = await new Response(proc.stderr).text();
  const exitCode = await proc.exited;
  clearTimeout(stop);
  return { exitCode, stderr };
}

test("monadd does not start on an older Bun, and says what to do", async () => {
  expect(await runOn("1.3.10", DAEMON_MAIN, "--port", "0", "--app-port", "0")).toEqual({
    exitCode: 2,
    stderr: `monadd: refusing to start: this monadd runs on Bun 1.3.10, and the HTTP server of a Bun older than ${OLDEST_BUN} is not safe to use, so install Bun ${OLDEST_BUN} or later and build monad again with it (bun run build).\n`,
  });
  expect(readdirSync(home)).toEqual([]);
  expect(await runOn("1.3.10", DAEMON_MAIN, "--version")).toEqual({ exitCode: 0, stderr: "" });
  expect(await runOn("1.3.10", DAEMON_MAIN, "--help")).toEqual({ exitCode: 0, stderr: "" });
}, 60_000);

test("monad is not built with an older Bun", async () => {
  expect(await runOn("1.3.10", CHECK_BUN)).toEqual({
    exitCode: 1,
    stderr: `monad is not built with Bun 1.3.10 (${process.execPath}): the HTTP server of a Bun older than ${OLDEST_BUN} is not safe to use, so install Bun ${OLDEST_BUN} or later, put it first on your PATH, and start the build with it.\n`,
  });
  expect(await runOn(OLDEST_BUN, CHECK_BUN)).toEqual({ exitCode: 0, stderr: "" });
  // What builds monadd looks itself.
  expect(await runOn("1.3.10", BUILD, join(home, "monadd"))).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("monad is not built with Bun 1.3.10 ") });
  expect(readdirSync(home)).toEqual([]);
}, 60_000);

test("whoever reads which Bun to take is not sent to an older one", () => {
  const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
  const { packageManager, engines } = JSON.parse(read("package.json"));
  expect(engines).toEqual({ bun: `>=${OLDEST_BUN}` });
  const named = [
    packageManager.replace("bun@", ""),
    /Use Git and Bun ([\d.]+\d)/.exec(read("README.md"))?.[1],
    /bun-version: "(.+)"/.exec(read(".github/workflows/ci.yml"))?.[1],
  ];
  expect(named.map((version) => [version, bunIsTooOld(version ?? "")])).toEqual(named.map((version) => [version, false]));
});
