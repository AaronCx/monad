import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type CodexLookOptions, codexLooks, lookAtCodex, resolveCodexPair } from "../../src/index.ts";
import { type CodexBench, codexBench, THIS_KIND, within } from "../fixtures/codex.ts";
import { codexMonad } from "../fixtures/codex-monad.ts";

/**
 * The look at Codex for the lists (decision record 0020, "On a phone"): it is ready only where the gate held in a folder of
 * monad's own and somebody is signed in, no message goes to a model for it, and it leaves nothing behind.
 */

const WINDOWS = process.platform === "win32";
const LIMIT = 90_000;
const SIGNED_OUT = "Codex is not signed in. On the computer run: monad harness login codex (it shows a link and a code for any device)";
const STOPPED = "monad does not start Codex the way this computer is set up. For the reason run there: monad harness";
const NO_START = "Codex does not start. For the reason run on the computer: monad harness";
const CHECK = "GET /backend-api/wham/accounts/check";

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) {
    await close();
  }
}, LIMIT);

/** A bench, and in it the folder for whatever a look needs for a moment. */
function setUp(plan?: string): { bench: CodexBench; options: CodexLookOptions; left: () => string[] } {
  const bench = codexBench({ plan });
  closers.push(() => bench.close());
  const temporary = join(bench.root, "temporary");
  mkdirSync(temporary);
  const before = Object.fromEntries(["TMPDIR", "TEMP", "TMP"].map((name) => [name, process.env[name]]));
  for (const name of Object.keys(before)) {
    process.env[name] = temporary;
  }
  closers.push(() => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  });
  return {
    bench,
    options: { cwd: bench.state, env: bench.env, testServer: bench.model.url, passedOn: [THIS_KIND], signal: new AbortController().signal },
    left: () => [...readdirSync(temporary), ...programs(bench)],
  };
}

/** The programs that still run with a path of this bench in their words, and those that this one started for a look. */
function programs({ root }: CodexBench): string[] {
  if (WINDOWS) {
    return [];
  }
  const rows = Bun.spawnSync(["ps", "-axww", "-o", "ppid=,command="]).stdout.toString().split("\n");
  return rows.filter((row) => row.includes(root) || (row.trim().startsWith(`${process.pid} `) && /codex|gate-main/.test(row)));
}

test("ready: the gate held and somebody is signed in, with the models that a session has, and no message to a model", async () => {
  const { bench, options, left } = setUp();
  const { models = [], ...look } = await lookAtCodex(options);
  expect(look).toEqual({ state: "ready", version: "0.179.0" });
  expect(left()).toEqual([]);
  expect([bench.model.requests, bench.outside]).toEqual([[], []]);
  // Only monad's own folder has something new, and no conversation is among it.
  expect(existsSync(join(bench.codexHome, "sessions"))).toBe(false);
  // The names and the efforts are those that a session's own adapter gives, which names the efforts of one model at a time.
  const monad = codexMonad(bench);
  closers.push(() => monad.stop());
  const offered = (monad.store.writing.catalog(await monad.open()) as { models: typeof models }).models;
  expect(models.map(({ efforts: _efforts, ...model }) => model)).toEqual(offered.map(({ efforts: _efforts, ...model }) => model));
  expect(models[0]?.efforts).toEqual(offered[0]?.efforts as string[]);
  // A start that names an effort and no model is judged by all of them (writing.ts in the daemon): the model that Codex takes by itself, the first, has each.
  expect(models[0]?.efforts).toEqual(expect.arrayContaining(models.flatMap(({ efforts = [] }) => efforts)));
  expect(models.filter(({ efforts = [] }) => efforts.length === 0)).toEqual([]);
}, LIMIT);

test("nobody is signed in: the command that signs in, and the gate is not started for it", async () => {
  const { bench, options, left } = setUp();
  rmSync(join(bench.codexHome, "auth.json"));
  expect(await lookAtCodex(options)).toEqual({ state: "not_signed_in", hint: SIGNED_OUT, version: "0.179.0" });
  expect([bench.model.others, left()]).toEqual([[], []]);
}, LIMIT);

test("a sign-in that is there and names no account is none, as a session says", async () => {
  const { bench, options, left } = setUp();
  writeFileSync(join(bench.codexHome, "auth.json"), "{}");
  expect(await lookAtCodex(options)).toEqual({ state: "not_signed_in", hint: SIGNED_OUT, version: "0.179.0" });
  expect(left()).toEqual([]);
}, LIMIT);

describe("Codex cannot be had", () => {
  test("on a kind of computer that monad has not tried: nobody can change that, so there is no next step", async () => {
    const { options } = setUp();
    const { hint, detail, ...look } = await lookAtCodex({ ...options, passedOn: [] });
    expect([look, hint]).toEqual([{ state: "not_available" }, undefined]);
    expect(detail).toStartWith("Codex is not available here: ");
  });

  test("with something in its home that monad does not know: the folder is named at the computer only", async () => {
    const { bench, options, left } = setUp();
    mkdirSync(join(bench.codexHome, "rules"));
    const { detail, ...look } = await lookAtCodex(options);
    expect(look).toEqual({ state: "not_available", hint: STOPPED });
    expect(detail).toContain(bench.codexHome);
    expect(left()).toEqual([]);
  });

  test("with rules of an organization, which nobody sees before Codex has asked for them", async () => {
    const { bench, options, left } = setUp("business");
    bench.model.bundle = { requirements_toml: { enterprise_managed: [{ id: "one", name: "Everybody", contents: 'allowed_approval_policies = ["never", "untrusted", "on-request"]\n' }] } };
    const { detail, ...look } = await lookAtCodex(options);
    expect(look).toEqual({ state: "not_available", hint: STOPPED, version: "0.179.0" });
    expect(detail).toStartWith("An organization or this computer has rules of its own for Codex.");
    expect(left()).toEqual([]);
  }, LIMIT);
});

/** A program in place of monad's gate, or of Codex behind it. */
function program(bench: CodexBench, name: string, lines: string[]): string {
  const path = join(bench.root, name);
  writeFileSync(path, ["#!/bin/sh", ...lines, ""].join("\n"), { mode: 0o755 });
  return path;
}

describe.skipIf(WINDOWS)("the gate does not hold", () => {
  test("where Codex stands without one: a request that the gate refuses gets through, and it is not ready", async () => {
    const { bench, options, left } = setUp();
    const { codex } = resolveCodexPair(bench.env);
    // With the settings that a look before it left there: without them it takes the sign-in for none.
    expect((await lookAtCodex(options)).state).toBe("ready");
    const bare = program(bench, "bare", [`CODEX_HOME="${bench.codexHome}" exec "${codex}" "$@"`]);
    const { detail, ...look } = await lookAtCodex({ ...options, program: bare });
    expect(look).toEqual({ state: "not_available", hint: STOPPED, version: "0.179.0" });
    expect(detail).toBe("monad's gate let a request of the adapter's through that it has to refuse, so monad does not start Codex.");
    expect(left()).toEqual([]);
  }, LIMIT);

  const gate = join(import.meta.dir, "../../src/codex/gate-main.ts");

  test("where the request is refused, and not by the gate", async () => {
    const { bench, options, left } = setUp();
    const script = join(bench.root, "other.ts");
    const body = `const gate = Bun.spawn([process.execPath, ${JSON.stringify(gate)}, ...process.argv.slice(2)], { stdin: "inherit", stdout: "pipe", stderr: "ignore" });
for await (const part of gate.stdout) process.stdout.write(Buffer.from(part).toString("latin1").replace("monad does not let Codex do this.", "No."), "latin1");`;
    writeFileSync(script, body);
    const { detail, ...look } = await lookAtCodex({ ...options, program: program(bench, "other", [`exec "${process.execPath}" "${script}" "$@"`]) });
    expect(look).toEqual({ state: "unreachable", hint: NO_START, version: "0.179.0" });
    expect(detail).toEndWith(" did not start Codex, or ended before it had.");
    expect(left()).toEqual([]);
  }, LIMIT);

  test("where it says nothing of a conversation in the place where monad looks", async () => {
    const { bench, options, left } = setUp();
    const elsewhere = join(bench.root, "elsewhere");
    mkdirSync(elsewhere);
    const quiet = program(bench, "quiet", [`cp "$MONAD_CODEX_GATE" "${elsewhere}/gate.json"; cd "${elsewhere}"`, `MONAD_CODEX_GATE="${elsewhere}/gate.json" exec "${process.execPath}" "${gate}" "$@"`]);
    const { detail, ...look } = await lookAtCodex({ ...options, program: quiet });
    expect(look).toEqual({ state: "not_available", hint: STOPPED, version: "0.179.0" });
    expect(detail).toBe("monad's gate for Codex did not report, so monad does not go on with this Codex.");
    // Nobody waits for a gate that did not say which process it is. It ends by itself.
    await within("the end of the gate", (async () => {
      while (left().length > 0) {
        await Bun.sleep(10);
      }
    })());
  }, LIMIT);
});

describe.skipIf(WINDOWS)("Codex", () => {
  test("ends before it has answered: it does not start, and its words stay here", async () => {
    const { bench, options, left } = setUp();
    const { adapter, codex } = resolveCodexPair(bench.env);
    // The gate asks it for its models and features first, and gets them.
    const ends = program(bench, "ends", [`case "$1" in app-server) echo "nobody@example.com" >&2; exit 3;; esac`, `exec "${codex}" "$@"`]);
    const { detail, ...look } = await lookAtCodex({ ...options, pair: { adapter, codex: ends } });
    expect(look).toEqual({ state: "unreachable", hint: NO_START, version: "0.179.0" });
    expect(detail).toEndWith(`${adapter} did not start Codex, or ended before it had.`);
    expect(left()).toEqual([]);
  }, LIMIT);

  test("has an adapter that is not whole: every session fails, and so does the look", async () => {
    const { bench, options, left } = setUp();
    const { adapter, codex } = resolveCodexPair(bench.env);
    const half = join(bench.root, "half.js");
    writeFileSync(half, readFileSync(adapter, "utf8").slice(0, 1_000_000));
    const { detail, ...look } = await lookAtCodex({ ...options, pair: { adapter: half, codex } });
    expect(look).toEqual({ state: "unreachable", hint: NO_START, version: "0.179.0" });
    expect(detail).toContain(half);
    expect(left()).toEqual([]);
  }, LIMIT);

  test("does not answer in time, or monadd stops: the look ends, and its programs and folders are gone", async () => {
    const { bench, options, left } = setUp();
    const { adapter, codex } = resolveCodexPair(bench.env);
    const mark = join(bench.root, "began");
    const hangs = program(bench, "hangs", [`case "$1" in app-server) touch "${mark}"; exec sleep 600;; esac`, `exec "${codex}" "$@"`]);
    const pair = { adapter, codex: hangs };
    // A session could not start either, so this is no state in which somebody shall try one.
    expect(await lookAtCodex({ ...options, pair, limitMs: 3000 })).toEqual({ state: "unreachable", hint: NO_START, version: "0.179.0", detail: "it did not answer within 3 seconds." });
    expect([existsSync(mark), left()]).toEqual([true, []]);
    rmSync(mark);
    const stop = new AbortController();
    const looking = lookAtCodex({ ...options, pair, signal: stop.signal });
    while (!existsSync(mark)) {
      await Bun.sleep(10);
    }
    stop.abort();
    expect((await looking).state).toBe("unknown");
    expect(left()).toEqual([]);
  }, LIMIT);
});

describe("one look after the other", () => {
  test("asks each time who is signed in, and tries the gate again after an hour, for another sign-in, or after a no", async () => {
    const { bench, options, left } = setUp();
    let now = 0;
    const look = codexLooks(options, () => now);
    /** Codex asks the account's server when it starts, and so a try of the gate is seen there. */
    const tried = async (again?: boolean) => {
      bench.model.others.length = 0;
      const { state } = await look(options.signal, again);
      return [state, bench.model.others.includes(CHECK)];
    };
    expect(await tried()).toEqual(["ready", true]);
    now = 3_599_000;
    expect(await tried()).toEqual(["ready", false]);
    expect((await look(options.signal)).models?.[0]?.efforts).toContain("high");
    now = 3_600_000;
    expect(await tried()).toEqual(["ready", true]);
    const signIn = join(bench.codexHome, "auth.json");
    const kept = readFileSync(signIn);
    rmSync(signIn);
    expect(await tried()).toEqual(["not_signed_in", false]);
    writeFileSync(signIn, kept, { mode: 0o600 });
    utimesSync(signIn, 1, 1);
    expect(await tried()).toEqual(["ready", true]);
    mkdirSync(join(bench.codexHome, "rules"));
    expect(await tried()).toEqual(["not_available", false]);
    rmSync(join(bench.codexHome, "rules"), { recursive: true });
    expect(await tried()).toEqual(["ready", true]);
    expect(await tried()).toEqual(["ready", false]);
    // Somebody wants to know it now.
    expect(await tried(true)).toEqual(["ready", true]);
    expect(await tried()).toEqual(["ready", false]);
    // Another sign-in took the place of the last one, and no look saw anything between the two.
    utimesSync(signIn, 2, 2);
    expect(await tried()).toEqual(["ready", true]);
    expect(left()).toEqual([]);
  }, LIMIT);
});
