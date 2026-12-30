import { Database } from "bun:sqlite";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DeviceStore, PermissionsRefusedError, writeAppConfig } from "@aaroncx/engine";
import {
  type AppPermissions,
  type DaemonInfo,
  type DeviceSummary,
  type NotAsking,
  parseProofPairingLink,
  type ProofPairingLink,
  type SessionRecord,
} from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { TestPhone } from "../../daemon/test/fixtures/proof-phone.ts";
import { bootDaemon, connectClient, endDaemon, initialize } from "../../daemon/test/helpers.ts";
import { daemonPairingControl } from "../src/app-control.ts";
import { daemonPermissionsControl, type PermissionsControl, permissionsUsage, runPermissions } from "../src/permissions.ts";
import { type Answer, FakeTerminal } from "./fixtures/fake-terminal.ts";

/**
 * `monad permissions` (decision record 0018): against a monadd that a test stands in for, and against a real one with a
 * state directory of its own, an older one among them.
 */

setDefaultTimeout(60_000);

const FAKE_AGENT = fileURLToPath(new URL("../../../packages/backends/test/fixtures/fake-agent.ts", import.meta.url));
const CLI_MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const MEANS =
  "A phone that you allow can then start sessions in which nothing asks, each time with the approval key that it showed when it " +
  "was paired. Such a session can do everything your account can do on this computer, and it can also change monad's own files " +
  "and its log. Codex then works without its sandbox. One message can go on for long without a question, until somebody presses " +
  "Stop.\nAllow only a phone that you know: a row that you do not can be a program on this computer that paired itself. " +
  "To remove one: monad device revoke <id>\nType ALLOW to go on.";
const MEANS_AUTO =
  "A phone that you allow can then start sessions in which Claude decides by itself, each time with the approval key that it showed " +
  "when it was paired. A judge of Anthropic's looks at what Claude wants to do there. It can be wrong, and it is no sandbox: what it lets " +
  "through can do everything your account can do on this computer. The judge does not see everything: Claude can change files " +
  "in the folder and read any file of yours without it, and what your own Claude settings allow runs without it too.\nAllow only a phone that you know: a row that you do not can be a program on this computer that paired itself. " +
  "To remove one: monad device revoke <id>\nType ALLOW to go on.";

let cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  cleanups = [];
});

const phone = (name: string): DeviceSummary => ({ id: crypto.randomUUID(), name, keyKind: "secure-enclave", pairedAt: "2026-12-23T00:00:00.000Z" });

const record = (id: string, mode: SessionRecord["mode"], status: SessionRecord["status"] = "idle") => ({ id, mode, status }) as SessionRecord;

/** A monadd with these phones and sessions; `keeps` says whether what the command writes reaches it. */
function standIn(
  paired: DeviceSummary[],
  sessions: NotAsking[] = [],
  keeps = true,
  records: SessionRecord[] = [],
  more: Partial<AppPermissions> = { autoPhones: [] },
): PermissionsControl & { calls: string[]; may: Set<string>; mayAuto: Set<string> } {
  const calls: string[] = [];
  const of = { skip: new Set<string>(), auto: new Set<string>() };
  const who = (to: "skip" | "auto") => paired.filter(({ id }) => of[to].has(id));
  const state = (): AppPermissions => ({ phones: who("skip"), ...(more.autoPhones ? { autoPhones: who("auto") } : {}), ...(more.autoRefused ? { autoRefused: more.autoRefused, autoDetail: more.autoDetail } : {}), sessions, database: "/monad.db" });
  return {
    calls,
    may: of.skip,
    mayAuto: of.auto,
    paired: async () => paired,
    list: async () => state(),
    sessions: async () => records,
    allow: async (to, ids) => {
      calls.push(`allow ${to} ${ids.map((id) => paired.find((one) => one.id === id)?.name).join(", ")}`);
      for (const id of keeps ? ids : []) {
        of[to].add(id);
      }
    },
    forbid: async (to) => {
      const phones = who(to);
      of[to].clear();
      const ended = sessions.filter(({ permissions }) => permissions === to);
      sessions.splice(0, sessions.length, ...sessions.filter((one) => !ended.includes(one)));
      return { phones, sessions: ended.length };
    },
    ask: async (id) => {
      calls.push(`ask ${id}`);
      return sessions.some((one) => one.id === id);
    },
  };
}

const NO_AUTO = "No phone may choose that Claude decides by itself in a session.\nThere is no session in which Claude decides by itself.\n";

async function run(argv: string[], control: PermissionsControl, options: { interactive?: boolean; answers?: Answer[] } = {}) {
  const terminal = new FakeTerminal(options);
  const code = await runPermissions(argv, control, terminal);
  return { code, out: terminal.output, terminal };
}

describe("allow skip", () => {
  test("shows the phone, says what it means, and takes one exact word", async () => {
    const monadd = standIn([phone("Pocket")]);
    const { code, out, terminal } = await run(["allow", "skip"], monadd, { answers: ["ALLOW"] });
    expect([code, monadd.calls, terminal.questions]).toEqual([0, ["allow skip Pocket"], ["> "]]);
    expect(out).toContain(`${MEANS}\n`);
    expect(out.indexOf("Pocket")).toBeLessThan(out.indexOf(MEANS));
    expect(out).toEndWith(
      "These phones may choose it now: Pocket. A phone that you pair later may not, until you do this again. To take it back: monad permissions forbid skip\n",
    );
  });

  test("of more than one, only those that the person names by their numbers", async () => {
    // The second one is a program with the daemon's token, which paired itself under the name of a phone.
    const [mine, program, tablet] = [phone("iPhone"), phone("iPhone"), phone("Tablet")];
    for (const [numbers, allowed] of [["1", [mine]], ["3,1", [mine, tablet]], [" 1  3 ", [mine, tablet]], ["2", [program]]] as const) {
      const monadd = standIn([mine, program, tablet]);
      const { code, out } = await run(["allow", "skip"], monadd, { answers: [numbers, "ALLOW"] });
      expect([numbers, code, [...monadd.may].sort()]).toEqual([numbers, 0, allowed.map(({ id }) => id).sort()]);
      expect(out).toMatch(new RegExp(`\\n {3}1 iPhone .*${mine.id}\\n {3}2 iPhone .*${program.id}\\n {3}3 Tablet .*${tablet.id}\\n`));
      expect(out).toContain("Which phones may choose it? Their numbers, such as 1 or 1,2, or Enter for none: ");
      expect(out.indexOf("Which phones")).toBeLessThan(out.indexOf(MEANS));
    }
    for (const numbers of ["", " ", "0", "4", "1,4", "1.5", "-1", "all", "iPhone", mine.id, "1-3"]) {
      const monadd = standIn([mine, program, tablet]);
      const { code, out } = await run(["allow", "skip"], monadd, { answers: [numbers] });
      expect([numbers, code, monadd.calls]).toEqual([numbers, 1, []]);
      expect(out).toEndWith("Nothing was changed.\n");
      expect(out).not.toContain("ALLOW");
    }
    expect((await run(["allow", "skip"], standIn([mine, program]), { answers: [undefined] })).code).toBe(130);
    // One that has it already keeps it, and is named.
    const monadd = standIn([mine, program, tablet]);
    monadd.may.add(tablet.id);
    expect((await run(["allow", "skip"], monadd, { answers: ["1", "ALLOW"] })).out).toContain("These phones may choose it now: iPhone, Tablet. ");
  });

  test("another word, an empty line and Ctrl-C change nothing", async () => {
    for (const [answer, ends] of [["allow", 1], ["ALLOW ALL", 1], ["", 1], ["y", 1], [undefined, 130]] as const) {
      const monadd = standIn([phone("Pocket")]);
      const { code, out } = await run(["allow", "skip"], monadd, { answers: [answer] });
      expect([answer, code, monadd.calls]).toEqual([answer, ends, []]);
      expect(out).toEndWith("Nothing was changed.\n");
    }
  });

  test("asks nobody without a terminal, and has no flag for that", async () => {
    const monadd = standIn([phone("Pocket")]);
    const { code, out } = await run(["allow", "skip"], monadd, { interactive: false });
    expect([code, out]).toEqual([1, "monad permissions allow skip needs a terminal: a person reads what it means and types a word.\n"]);
    for (const more of ["--yes", "Pocket"]) {
      await expect(run(["allow", "skip", more], monadd)).rejects.toThrow("monad permissions allow takes one word: skip or auto");
    }
    expect(monadd.calls).toEqual([]);
  });

  test("needs a paired phone", async () => {
    const { code, out } = await run(["allow", "skip"], standIn([]));
    expect([code, out]).toEqual([1, "No phone is paired. Pair one first: monad device pair\n"]);
  });

  test("says so when monadd does not know of it afterwards", async () => {
    const { code, out } = await run(["allow", "skip"], standIn([phone("Pocket")], [], false), { answers: ["ALLOW"] });
    expect(code).toBe(1);
    expect(out).toEndWith("Nothing was changed: monadd does not say that it may. It can have been removed meanwhile, which this shows: monad device list\n");
  });

  test("takes one of two words", async () => {
    for (const sub of ["allow", "forbid"]) {
      for (const words of [[], ["all"], ["ask"], ["skip", "auto"]]) {
        await expect(run([sub, ...words], standIn([phone("Pocket")]))).rejects.toThrow(`monad permissions ${sub} takes one word: skip or auto`);
      }
    }
  });
});

describe("allow auto", () => {
  test("is another right than that of skip, with what it means in words of its own", async () => {
    const [mine, tablet] = [phone("Pocket"), phone("Tablet")];
    const monadd = standIn([mine, tablet]);
    const { code, out } = await run(["allow", "auto"], monadd, { answers: ["1", "ALLOW"] });
    expect([code, monadd.calls, [...monadd.mayAuto], [...monadd.may]]).toEqual([0, ["allow auto Pocket"], [mine.id], []]);
    expect(out).toContain(`${MEANS_AUTO}\n`);
    expect(out).toEndWith(
      "These phones may choose it now: Pocket. A phone that you pair later may not, until you do this again. To take it back: monad permissions forbid auto\n",
    );
    expect((await run(["allow", "skip"], monadd, { answers: ["2", "ALLOW"] })).out).toContain("These phones may choose it now: Tablet. ");
    expect((await run(["allow", "auto"], monadd, { interactive: false })).out).toBe(
      "monad permissions allow auto needs a terminal: a person reads what it means and types a word.\n",
    );
    expect((await run(["forbid", "auto"], monadd)).out).toBe("No phone may choose it any more. It was: Pocket.\n");
    expect([[...monadd.mayAuto], [...monadd.may]]).toEqual([[], [tablet.id]]);
  });

  test("where it is not possible on this computer, says why, and asks for nothing", async () => {
    const elsewhere = "This is only possible where Claude Code talks to Anthropic's own address. Here it may talk to another one.";
    for (const [autoRefused, autoDetail, says] of [
      ["not_available", undefined, "The mode in which the agent decides by itself is not available yet."],
      ["changed_address", undefined, elsewhere],
      ["changed_address", "/home/me/.claude/settings.json sets ANTHROPIC_BASE_URL.", `${elsewhere} /home/me/.claude/settings.json sets ANTHROPIC_BASE_URL.`],
      // The name of a profile comes from a file, and nothing in it does anything to the window.
      ["changed_address", "monad cannot read /home/me/.config/anthropic/configs/a\u001b[2Jb.json.", `${elsewhere} monad cannot read /home/me/.config/anthropic/configs/a\\u{1b}[2Jb.json.`],
    ] as const) {
      const monadd = standIn([phone("Pocket")], [], true, [], { autoPhones: [], autoRefused, autoDetail });
      const { code, out, terminal } = await run(["allow", "auto"], monadd, { answers: ["ALLOW"] });
      expect([code, out, monadd.calls, terminal.questions]).toEqual([1, `${says}\n`, [], []]);
      expect((await run([], monadd)).out).toEndWith(`No phone may choose that Claude decides by itself in a session.\nThere is no session in which Claude decides by itself.\nIt is not possible on this computer now. ${says}\n`);
      expect((await run(["forbid", "auto"], monadd)).code).toBe(0);
    }
  });

  test("a monadd that knows only skip is named, and is asked before a person is", async () => {
    const monadd = standIn([phone("Pocket")], [], true, [], {});
    await expect(run(["allow", "auto"], monadd, { answers: ["ALLOW"] })).rejects.toThrow("the running monadd does not know this: it is older than this monad. Run monad daemon stop, then try again.");
    expect(monadd.calls).toEqual([]);
    expect((await run([], monadd)).out).toBe("No phone may choose that nothing asks in a session.\nThere is no session in which nothing asks.\n");
  });
});

test("a session in which Claude decides is in a list of its own, and that it asks again stops what Claude does", async () => {
  const session: NotAsking = { id: "0193f0c0-0000-7000-8000-00000000a72e", title: "Build", permissions: "auto", by: "Pocket" };
  const monadd = standIn([phone("Pocket")], [session], true, [{ ...record(session.id, "interactive", "running"), permissions: "auto" }]);
  await monadd.allow("auto", (await monadd.paired()).map(({ id }) => id));
  const { out } = await run([], monadd);
  expect(out).toStartWith("No phone may choose that nothing asks in a session.\nThere is no session in which nothing asks.\nPhones that may choose that Claude decides by itself in a session:\n  NAME    KEY");
  expect(out).toMatch(/Sessions in which Claude decides by itself:\n {2}ID .*\n {2}0193f0c0-0000-7000-8000-00000000a72e {2}Pocket {2}an hour after its answer {2}Build\n$/);
  expect((await run(["ask", session.id], monadd)).out).toBe(
    `Session ${session.id} asks again. If Claude was doing something there, that is stopped. What it changed stays, and commands that it started can go on.\n`,
  );
  expect((await run(["forbid", "auto"], monadd)).out).toBe(
    "No phone may choose it any more. It was: Pocket. 1 session asks again. If Claude was doing something there, that is stopped. What it changed stays, and commands that it started can go on.\n",
  );
});

test("the list, forbidding it, and one session that asks again", async () => {
  const session: NotAsking = { id: "0193f0c0-0000-7000-8000-00000000a71e", title: "Fix the \u001b[31mbuild", permissions: "skip", by: "Pocket", until: "2026-12-23T12:00:00.000Z" };
  const monadd = standIn([phone("Pocket")], [session, { ...session, id: "0193f0c0-0000-7000-8000-00000000a71f", title: null, until: undefined }]);
  const nobody = "No phone may choose that nothing asks in a session.\n";
  expect((await run([], standIn([]))).out).toBe(`${nobody}There is no session in which nothing asks.\n${NO_AUTO}`);
  await monadd.allow("skip", (await monadd.paired()).map(({ id }) => id));
  const { code, out } = await run([], monadd);
  expect(code).toBe(0);
  expect(out).toContain("Phones that may choose that nothing asks in a session:\n  NAME    KEY");
  expect(out).toContain("Sessions in which nothing asks:\n  ID");
  expect(out).toMatch(/0193f0c0-0000-7000-8000-00000000a71e {2}Pocket {2}2026-12-2\d \d\d:\d\d {10}Fix the /);
  expect(out).toMatch(/0193f0c0-0000-7000-8000-00000000a71f {2}Pocket {2}an hour after its answer {2}-\n/);
  expect(out).not.toContain("\u001b");

  expect((await run(["ask", session.id], monadd)).out).toBe(
    `Session ${session.id} asks again from the next question on. What it changed stays, and commands that it started can go on.\n`,
  );
  expect((await run(["ask", "another"], monadd)).out).toBe("Session another asks already.\n");
  await expect(run(["ask"], monadd)).rejects.toThrow("needs a session id (see monad ls)");
  expect((await run(["forbid", "skip"], monadd)).out).toBe(
    "No phone may choose it any more. It was: Pocket. 2 sessions ask again. What they changed stays, and commands that they started can go on.\n",
  );
  expect((await run(["forbid", "skip"], monadd)).out).toBe("No phone could choose it.\n");
  await expect(run(["raise"], monadd)).rejects.toThrow("unknown permissions command raise");
  expect((await run(["--help"], monadd)).out).toContain("Usage: monad permissions");
});

test("fix mode changes files with no question, so nothing here says that every session asks", async () => {
  const [fix, review] = [record("0193f0c0-0000-7000-8000-00000000a7f1", "fix"), record("0193f0c0-0000-7000-8000-00000000a7e1", "review")];
  const none = `There is no session in which nothing asks.\n${NO_AUTO}`;
  const list = async (...records: SessionRecord[]) => (await run([], standIn([phone("Pocket")], [], true, records))).out;
  expect(await list(record("a", "interactive"), review, record("b", "fix", "closed"))).toEndWith(none);
  expect(await list(fix)).toEndWith(`${none}1 session is in fix mode, which has rules of its own for what it does without a question: monad ls\n`);
  expect(await list(fix, record("c", "fix", "running"))).toEndWith(
    `${none}2 sessions are in fix mode, which has rules of its own for what it does without a question: monad ls\n`,
  );
  const monadd = standIn([], [], true, [fix, review]);
  expect(await run(["ask", fix.id], monadd)).toMatchObject({ code: 1, out: "Fix mode has rules of its own for what it does without a question.\n" });
  expect(await run(["ask", review.id], monadd)).toMatchObject({ code: 1, out: "A review asks for nothing and changes nothing. It stays that way.\n" });
  expect(permissionsUsage()).not.toContain("every session");
});

test("against a real monadd: the phones of now and not a later one, what the other commands say of such a session, and the way back", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-cli-permissions-")));
  cleanups.push(() => removeDir(root));
  const [home, folder] = [join(root, "home"), join(root, "app")];
  mkdirSync(join(folder, ".git"), { recursive: true });
  mkdirSync(home);
  writeAppConfig({ machineId: crypto.randomUUID(), address: "https://monad-test.example.ts.net:7443" }, join(home, "app.json"));
  // In another place than the one that this command would take by itself.
  const database = join(root, "elsewhere", "kept.db");
  const daemon = await bootDaemon(home, { MONAD_APP_TEST: "1", MONAD_BACKEND_CMD: `${process.execPath} ${FAKE_AGENT}` }, ["--app-port", "0", "--db", database]);
  cleanups.push(() => endDaemon(daemon));
  const info = JSON.parse(readFileSync(join(home, "monadd.json"), "utf8")) as DaemonInfo;
  const handle = { url: `http://127.0.0.1:${daemon.port}`, token: daemon.token, info };
  const pairing = daemonPairingControl(handle);
  const pair = async (name: string) => {
    const opened = await pairing.openPairing();
    if (!opened.ok) {
      throw new Error(opened.error);
    }
    const one = new TestPhone({ baseUrl: `http://127.0.0.1:${opened.pairing.appPort}`, name, login: "phone-owner@example.com" });
    await one.pair(parseProofPairingLink(opened.pairing.link) as ProofPairingLink);
    await one.collect();
    expect((await pairing.confirm(opened.pairing.id, one.digits())).ok).toBe(true);
    await one.collect();
    return one.deviceId as string;
  };
  const pocket = await pair("Pocket");
  const control = daemonPermissionsControl(handle);
  expect((await run(["allow", "skip"], control, { answers: ["ALLOW"] })).code).toBe(0);
  await pair("Later");
  expect((await control.list()).phones.map(({ name }) => name)).toEqual(["Pocket"]);
  await control.forbid("skip");
  // The other one, by itself. The agent of this monadd is not Claude Code of a version that monad knows, and on Windows none can.
  const refused = process.platform === "win32" ? "not_available" : "version_too_old";
  await control.allow("auto", [pocket]);
  const auto = await control.list();
  expect([auto.phones, auto.autoPhones?.map(({ name }) => name), auto.autoRefused]).toEqual([[], ["Pocket"], refused]);
  expect((await run(["allow", "auto"], control, { answers: ["1", "ALLOW"] })).out).toBe(`${new PermissionsRefusedError(refused, "auto").message}\n`);
  expect((await run(["forbid", "auto"], control)).out).toBe("No phone may choose it any more. It was: Pocket.\n");
  expect(existsSync(join(home, "monad.db"))).toBe(false);

  const client = connectClient(daemon, "computer");
  await initialize(client);
  await fetch(`${handle.url}/v1/projects`, { method: "POST", headers: { authorization: `Bearer ${daemon.token}` }, body: JSON.stringify({ path: folder }) });
  const { sessionId } = await client.connection.agent.request("session/new", { cwd: folder, mcpServers: [] });
  client.connection.close();
  await run(["allow", "skip"], control, { answers: ["1", "ALLOW"] });
  // As a signed request of the phone leaves it behind.
  const db = new Database(database);
  db.query("UPDATE sessions SET permissions = 'skip', permissions_by = ?, permissions_pid = ? WHERE id = ?").run(pocket, daemon.proc.pid, sessionId);
  db.close();

  const monad = async (...args: string[]) => {
    const proc = Bun.spawn([process.execPath, CLI_MAIN, ...args], {
      cwd: folder,
      env: { ...process.env, MONAD_HOME: home, HOME: home, USERPROFILE: home },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code, out: stdout + stderr };
  };
  expect((await monad("ls")).out).toMatch(new RegExp(`^${sessionId}  idle +skip `));
  expect((await monad("permissions")).out).toContain(`  ${sessionId}  Pocket  `);
  const message = await monad("attach", sessionId, "-p", "hello");
  expect(message.code).toBe(1);
  expect(message.out).toContain(`Nothing asks in this session, so it takes messages only from the phone. To go on here: monad permissions ask ${sessionId}`);
  expect(await monad("permissions", "ask", sessionId.slice(0, 13))).toEqual({
    code: 0,
    out: `Session ${sessionId} asks again from the next question on. What it changed stays, and commands that it started can go on.\n`,
  });
  expect((await monad("ls")).out).toMatch(new RegExp(`^${sessionId}  idle +interactive `));
  const again = await monad("attach", sessionId, "-p", "hello");
  expect(again).toMatchObject({ code: 0, out: expect.stringContaining("\nFrom now on this session asks. What it has already started goes on.\n") });
  expect((await monad("permissions", "allow", "skip")).out).toContain("needs a terminal");
  const devices = new DeviceStore({ dbPath: database });
  expect(devices.mayNow("skip").map(({ name }) => name)).toEqual(["Pocket"]);
  devices.close();
});

test("an older monadd is named, and is asked before a person is", async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ error: "not found", code: "not_found" }, { status: 404 }) });
  cleanups.push(() => server.stop(true));
  const info = { pid: process.pid, port: server.port as number, startedAt: new Date().toISOString() };
  const control = daemonPermissionsControl({ url: `http://127.0.0.1:${server.port}`, token: "t", info });
  const older = "the running monadd does not know this: it is older than this monad. Run monad daemon stop, then try again.";
  for (const argv of [[], ["allow", "skip"], ["allow", "auto"], ["forbid", "skip"], ["forbid", "auto"], ["ask", "0193f0c0-0000-7000-8000-00000000a71e"]]) {
    const failed = await run(argv, control).then(
      () => undefined,
      (error: Error) => error.message,
    );
    expect([argv, failed]).toEqual([argv, older]);
  }
});
