import { afterAll, afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { startFakeOllama } from "../../../packages/backends/test/fixtures/fake-ollama.ts";
import { startFakeOpenAI } from "../../../packages/backends/test/fixtures/fake-openai.ts";
import { startFakeLmStudio } from "../../../packages/backends/test/fixtures/fake-servers.ts";
// A killed command left a zombie in a container with no init, which process.kill(pid, 0) takes for alive.
import { alive } from "../../../packages/backends/test/native/helpers.ts";

/** monad exec as a benchmark harness runs it: a child process, stdout piped, a fake OpenAI-compatible server. */

const CLI_MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
/** What goes to a company's own address goes to a fake in its place. */
const COMPANIES = fileURLToPath(new URL("../../daemon/test/fixtures/companies.ts", import.meta.url));
/** The brief's eight, in its order. */
const LINE_KEYS = ["status", "steps", "input_tokens", "output_tokens", "cache_tokens", "cost_usd", "wall_ms", "scaffold_tokens"];
const fake = startFakeOpenAI();
const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await removeDir(root);
  }
});

afterAll(() => fake.stop());

/** A directory to run in, a MONAD_HOME that does not exist, and a temp directory for exec's scratch. */
function place(): { cwd: string; home: string; tmp: string } {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-exec-test-")));
  roots.push(root);
  mkdirSync(join(root, "repo"));
  mkdirSync(join(root, "tmp"));
  return { cwd: join(root, "repo"), home: join(root, "home"), tmp: join(root, "tmp") };
}

interface Run {
  code: number;
  stdout: string;
  stderr: string;
  /** The last line of stdout, parsed. */
  summary: Record<string, unknown>;
}

/** No key of the user's reaches the child, and with it no request to a provider. */
function environment(where: { home: string; tmp: string }, more: Record<string, string> = {}) {
  const { home, tmp } = where; // The scratch directory goes where afterEach removes it.
  const env: Record<string, string | undefined> = { ...process.env, MONAD_HOME: home, TMPDIR: tmp, TEMP: tmp, TMP: tmp, ...more };
  for (const name of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "MONAD_OPENAI_COMPATIBLE_API_KEY", "MONAD_SANDBOX"]) {
    env[name] = more[name];
  }
  return env;
}

async function exec(
  args: string[],
  options: ReturnType<typeof place> & { env?: Record<string, string>; stdin?: string; kill?: (pid: number) => Promise<void> },
): Promise<Run> {
  const proc = Bun.spawn([process.execPath, CLI_MAIN, "exec", ...args], {
    cwd: options.cwd,
    env: environment(options, options.env),
    stdin: options.stdin === undefined ? "ignore" : new TextEncoder().encode(options.stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  await options.kill?.(proc.pid);
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const last = stdout.trimEnd().split("\n").at(-1) ?? "";
  return { code, stdout, stderr, summary: last.startsWith("{") ? JSON.parse(last) : {} };
}

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting until ${what}`);
    }
    await Bun.sleep(20);
  }
}

/** Waits for the request a run sends after `before`, then sends the signal. */
const signalAfterRequest = (before: number, signal: "SIGTERM" | "SIGKILL") => async (pid: number) => {
  await until(() => fake.requests.length > before, "the run's request reaches the server");
  process.kill(pid, signal);
};

test("without MONAD_SANDBOX=1 the sandbox policy is refused, and nothing runs", async () => {
  const where = place();
  const before = fake.requests.length;
  const run = await exec(["--backend", fake.backend, "--policy", "sandbox", "perm"], where);
  expect(run).toMatchObject({ code: 2, stdout: "" });
  expect(run.stderr).toBe(
    "monad: --policy sandbox allows every tool call without asking and runs only with MONAD_SANDBOX=1, inside a disposable container\n",
  );
  expect(fake.requests.length).toBe(before);
  expect(existsSync(join(where.cwd, "held.txt"))).toBe(false);
  expect(existsSync(where.home)).toBe(false);
}, 30_000);

test("a run leaves nothing in the folder for temporary files", async () => {
  const where = place();
  expect((await exec(["--backend", fake.backend, "hello"], where)).code).toBe(0);
  expect((await exec(["--backend", fake.backend, "--policy", "sandbox", "perm"], { ...where, env: { MONAD_SANDBOX: "1" } })).code).toBe(0);
  expect(readdirSync(where.tmp).filter((name) => name.startsWith("monad"))).toEqual([]);
}, 30_000);

test("with the sandbox a write runs unasked, and the summary is the last line and the file", async () => {
  const where = place();
  const before = fake.requests.length;
  const summaryFile = join(where.cwd, "..", "summary.json");
  // A harness gives each trial a path of its own in front of /v1.
  const base = fake.url.replace(/\/v1$/, "/t/trial-1/v1");
  const backend = `native:openai-compatible/fake@${base}`;
  const args = ["--backend", backend, "--policy", "sandbox", "--summary-file", summaryFile, "perm"];
  const run = await exec(args, { ...where, env: { MONAD_SANDBOX: "1" } });
  expect(run.stdout).not.toContain("permission requested");
  expect(run.stdout).toEndWith(`permission outcome: allowed\n${JSON.stringify(run.summary)}\n`);
  expect(Object.keys(run.summary)).toEqual(LINE_KEYS);
  expect(run.summary).toEqual({
    status: "end_turn",
    steps: 2,
    input_tokens: 200,
    output_tokens: 20,
    cache_tokens: expect.any(Number),
    cost_usd: null,
    wall_ms: expect.any(Number),
    scaffold_tokens: 99, // 100 reported for the first request, less "perm" counted as one.
  });
  expect(run.stderr).toBe("monad exec: sandbox policy: every tool call is allowed without asking (MONAD_SANDBOX=1)\n");
  expect(run.code).toBe(0);
  expect(readFileSync(join(where.cwd, "held.txt"), "utf8")).toBe("held");
  expect(JSON.parse(readFileSync(summaryFile, "utf8"))).toEqual({
    ...run.summary,
    diagnostics: { scaffoldEstimated: false, cutAnswers: 0, atFirstCut: null },
  });
  expect(existsSync(`${summaryFile}.tmp`)).toBe(false);
  expect(fake.requests.slice(before).map(({ path }) => path)).toEqual([
    "/t/trial-1/v1/chat/completions",
    "/t/trial-1/v1/chat/completions",
  ]);
  expect(existsSync(where.home)).toBe(false);
}, 30_000);

test("without the sandbox a write is asked about, and with no one to answer it does not run", async () => {
  const where = place();
  const run = await exec(["--backend", fake.backend, "perm"], where);
  expect(run.stdout).toContain("permission requested: Write held.txt\n");
  expect(run.stdout).toContain("permission outcome: denied\n");
  expect([run.code, run.summary.status]).toEqual([0, "end_turn"]);
  expect(existsSync(join(where.cwd, "held.txt"))).toBe(false);
}, 30_000);

test("the instruction can come from stdin or from a file", async () => {
  const where = place();
  const piped = await exec(["--backend", fake.backend, "-"], { ...where, stdin: "hello from a pipe" });
  expect(piped.stdout).toStartWith("echo: hello from a pipe\n");
  writeFileSync(join(where.cwd, "task.md"), "hello from a file");
  const file = await exec(["--backend", fake.backend, "--instruction-file", "task.md"], where);
  expect(file.stdout).toStartWith("echo: hello from a file\n");
  expect([piped.code, file.code]).toEqual([0, 0]);
  const empty = await exec(["--backend", fake.backend, "-"], { ...where, stdin: " \n" });
  expect(empty).toMatchObject({ code: 2, stdout: "", stderr: "monad: the instruction is empty\n" });
}, 30_000);

test.skipIf(process.platform === "win32")("a signal while the instruction is read from stdin: nothing ran", async () => {
  const where = place();
  const summaryFile = join(where.cwd, "summary.json");
  const args = ["exec", "--backend", fake.backend, "--summary-file", summaryFile, "-"];
  const proc = Bun.spawn([process.execPath, CLI_MAIN, ...args], {
    cwd: where.cwd,
    env: environment(where),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  // More than a pipe holds, so once it is all written exec is reading. The end never comes.
  proc.stdin.write("x".repeat(1 << 20));
  await proc.stdin.flush();
  proc.kill("SIGTERM");
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect({ code, stdout, stderr }).toEqual({
    code: 2,
    stdout: "",
    stderr: "monad: stopped by a signal while reading the instruction; nothing ran\n",
  });
  expect(existsSync(summaryFile)).toBe(false);
}, 30_000);

test("providers.json limits apply to an id that names its base URL", async () => {
  const where = place();
  mkdirSync(where.home);
  const settings = (contextWindow: number, maxOutputTokens: number) =>
    writeFileSync(
      join(where.home, "providers.json"),
      JSON.stringify({ models: { "openai-compatible/fake": { contextWindow, maxOutputTokens } } }),
      { mode: 0o600 },
    );
  settings(100_000, 123);
  const before = fake.requests.length;
  expect((await exec(["--backend", fake.backend, "hello"], where)).code).toBe(0);
  expect(fake.requests.slice(before).map((request) => (request as { max_tokens?: number }).max_tokens)).toEqual([123]);
  // Too small for the instructions and tool definitions alone: no request is sent.
  settings(500, 100);
  const small = await exec(["--backend", fake.backend, "hello"], where);
  expect([small.code, small.summary.status, small.summary.steps]).toEqual([3, "context_exhausted", 0]);
  expect(fake.requests.length).toBe(before + 1);
}, 30_000);

test("a limit ends the run with exit code 3", async () => {
  const where = place();
  const steps = await exec(["--backend", fake.backend, "--max-steps", "1", "steps"], where);
  expect([steps.code, steps.summary.status, steps.summary.steps]).toEqual([3, "max_steps", 1]);
  const before = fake.requests.length;
  const timeout = await exec(["--backend", fake.backend, "--timeout", "2s", "stall"], where);
  expect([timeout.code, timeout.summary.status]).toEqual([3, "timeout"]);
  expect(timeout.summary.wall_ms).toBeGreaterThanOrEqual(2000);
  expect(timeout.stdout).toContain("error: the run reached its deadline\n");
  // The server sees the request end, so it stops generating.
  await until(() => fake.requests[before]?.aborted === true, "the server sees the request end");
}, 30_000);

test("an answer cut at the token limit, and a refusal, are limits too: exit code 3", async () => {
  const where = place();
  const cut = await exec(["--backend", fake.backend, "length"], where);
  const refused = await exec(["--backend", fake.backend, "refuse"], where);
  expect([cut.code, cut.summary.status, refused.code, refused.summary.status]).toEqual([3, "max_tokens", 3, "refusal"]);
}, 30_000);

test("every answer that is cut before a call has a line on stderr and counts in the summary file, whether or not the turn goes on", async () => {
  const where = place();
  const summaryFile = join(where.cwd, "summary.json");
  const args = ["--backend", fake.backend, "--summary-file", summaryFile, "length"];
  const diagnostics = () => JSON.parse(readFileSync(summaryFile, "utf8")).diagnostics;
  const line = (n: number) => `monad exec: cut answer ${n}: the output limit came before any call; tokens up to here: ${n * 100} input, ${n * 10} output\n`;
  const ends = await exec(args, where);
  expect([ends.summary.steps, ends.stderr]).toEqual([1, line(1)]);
  // The names are those that bench/compare-cut.ts reads.
  const atFirstCut = { input_tokens: 100, output_tokens: 10, wall_ms: expect.any(Number) };
  expect(diagnostics()).toEqual({ scaffoldEstimated: false, cutAnswers: 1, atFirstCut });
  mkdirSync(where.home);
  writeFileSync(join(where.home, "providers.json"), JSON.stringify({ models: { "openai-compatible/fake": { continuesAnswers: true } } }), { mode: 0o600 });
  const goesOn = await exec(args, where);
  expect([goesOn.code, goesOn.summary.status, goesOn.summary.steps, goesOn.stderr]).toEqual([3, "max_tokens", 4, [1, 2, 3, 4].map(line).join("")]);
  expect(goesOn.stdout).toStartWith(`${"cut\n".repeat(4)}(max_tokens)\n`); // Each line of the other stream begins at the start of one.
  expect(diagnostics()).toEqual({ scaffoldEstimated: false, cutAnswers: 4, atFirstCut });
}, 30_000);

test("the numbers at the first cut answer stay as they were when it came, the time too", async () => {
  const where = place();
  const summaryFile = join(where.cwd, "summary.json");
  const seen: { diagnostics: { atFirstCut: { wall_ms: number } | null }; wall_ms: number }[] = [];
  const read = () => seen.push(JSON.parse(readFileSync(summaryFile, "utf8")));
  const slow = startFakeOpenAI({ before: () => Bun.sleep(30).then(read) });
  mkdirSync(where.home);
  writeFileSync(join(where.home, "providers.json"), JSON.stringify({ models: { "openai-compatible/fake": { continuesAnswers: true } } }), { mode: 0o600 });
  await exec(["--backend", slow.backend, "--summary-file", summaryFile, "length"], where);
  slow.stop();
  read();
  const [first, ...later] = seen.map(({ diagnostics }) => diagnostics.atFirstCut);
  expect(first).toBeNull();
  expect(later).toEqual(Array(4).fill(later[0] as NonNullable<typeof first>));
  expect(later[0]?.wall_ms).toBeGreaterThan(30);
  expect(later[0]?.wall_ms).toBeLessThan((seen.at(-1)?.wall_ms ?? 0) - 90);
}, 30_000);

test("--timeout is the one clock: a shorter wall clock in providers.json does not end the run first", async () => {
  const where = place();
  mkdirSync(where.home);
  writeFileSync(join(where.home, "providers.json"), JSON.stringify({ loop: { wallClockMs: 1000 } }), { mode: 0o600 });
  const run = await exec(["--backend", fake.backend, "--timeout", "2s", "stall"], where);
  expect([run.code, run.summary.status]).toEqual([3, "timeout"]);
  expect(run.stdout).toContain("error: the run reached its deadline\n");
  expect(run.summary.wall_ms).toBeGreaterThanOrEqual(2000);
}, 30_000);

test("when the server reports no usage, scaffold_tokens is an estimate and says so", async () => {
  const where = place();
  const summaryFile = join(where.cwd, "summary.json");
  const run = await exec(["--backend", fake.backend, "--summary-file", summaryFile, "nousage"], where);
  expect(run.summary).toMatchObject({ status: "end_turn", steps: 1, input_tokens: null, output_tokens: null });
  // A quarter of the characters of the instructions and the tool definitions, which are well over 400.
  expect(run.summary.scaffold_tokens).toBeGreaterThan(100);
  expect(run.stderr).toBe("monad exec: scaffold_tokens estimated (the first answer came without a count)\n");
  expect(JSON.parse(readFileSync(summaryFile, "utf8"))).toEqual({ ...run.summary, diagnostics: { scaffoldEstimated: true, cutAnswers: 0, atFirstCut: null } });
}, 30_000);

test("a backend that cannot start is an error, with the reason on stderr", async () => {
  const where = place();
  mkdirSync(where.home);
  // Were a key found after all, it would go nowhere.
  const providers = { providers: { anthropic: { baseURL: "http://127.0.0.1:9/v1" } } };
  writeFileSync(join(where.home, "providers.json"), JSON.stringify(providers), { mode: 0o600 });
  const run = await exec(["--backend", "native:anthropic/some-model", "hi"], where);
  expect(run.stderr).toContain("monad exec: could not start the session: native:anthropic needs an API key");
  expect(run.summary).toEqual({
    status: "error",
    steps: 0,
    input_tokens: null,
    output_tokens: null,
    cache_tokens: null,
    cost_usd: null,
    wall_ms: expect.any(Number),
    scaffold_tokens: null,
  });
  expect(run.code).toBe(1);
}, 30_000);

test("410 from the server is final, and 503 is tried three times", async () => {
  const where = place();
  const seen: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const status = new URL(request.url).pathname.startsWith("/gone/") ? 410 : 503;
      seen.push(`${status}`);
      return new Response("no", { status, headers: { "retry-after-ms": "10" } });
    },
  });
  try {
    for (const [path, tries] of [["gone", 1], ["busy", 3]] as const) {
      seen.length = 0;
      const backend = `native:openai-compatible/m@http://127.0.0.1:${server.port}/${path}/v1`;
      const run = await exec(["--backend", backend, "hello"], where);
      expect([path, run.code, run.summary.status, seen.length]).toEqual([path, 1, "error", tries]);
    }
  } finally {
    server.stop(true);
  }
}, 30_000);

test("a providers.json that is lost during a run sends nothing to the company whose name the server had", async () => {
  const where = place();
  mkdirSync(where.home, { mode: 0o700 });
  const file = join(where.home, "providers.json");
  const seen: string[] = [];
  const company = startFakeOpenAI();
  const own = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      seen.push("own");
      rmSync(file, { force: true });
      return new Response("busy", { status: 503, headers: { "retry-after-ms": "100" } });
    },
  });
  try {
    writeFileSync(file, JSON.stringify({ providers: { openrouter: { baseURL: `http://127.0.0.1:${own.port}/v1` } } }), { mode: 0o600 });
    const env = {
      OPENROUTER_API_KEY: "sk-or-test-0123456789",
      BUN_OPTIONS: `--preload=${COMPANIES}`,
      MONAD_TEST_COMPANIES: JSON.stringify({ "https://openrouter.ai": company.url }),
    };
    const run = await exec(["--backend", "native:openrouter/big", "hello"], { ...where, env });
    expect([seen, company.requests.length, run.code, run.summary.status]).toEqual([["own"], 0, 1, "error"]);
    expect(run.stderr).toContain("nobody agreed that this chat goes to openrouter itself, and that is where the name leads now");
    // Started without the file it is the company that the command line names.
    const there = await exec(["--backend", "native:openrouter/big", "hello"], { ...where, env });
    expect([seen.length, company.requests.length, there.code]).toEqual([1, 1, 0]);
  } finally {
    own.stop(true);
    company.stop();
  }
}, 30_000);

test("a model of the Ollama on this computer needs no file at all", async () => {
  const where = place();
  const ollama = startFakeOllama();
  try {
    writeFileSync(join(where.cwd, "README.md"), "a number: 4711\n");
    const run = await exec(["--backend", "native:ollama/qwen3:8b", "read it"], { ...where, env: { MONAD_OLLAMA_PORT: ollama.port } });
    expect([run.code, run.summary.status]).toEqual([0, "end_turn"]);
    expect(run.stdout).toContain("result: ");
    expect(ollama.chats()[1]?.body.messages.at(-1).content).toContain("a number: 4711");
    expect(ollama.state.cut).toBe(0);
  } finally {
    ollama.stop();
  }
}, 30_000);

test("a model that only talks says so beside its answer, which is no work done", async () => {
  const lm = startFakeLmStudio({ models: { small: { max: 8192 }, large: { max: 8192, tools: true } } });
  try {
    const run = async (model: string) => await exec(["--backend", `native:lm-studio/${model}`, "hello"], { ...place(), env: { MONAD_LM_STUDIO_PORT: lm.port } });
    const small = await run("small");
    expect([small.code, small.summary.status]).toEqual([0, "end_turn"]);
    expect(small.stderr).toContain("monad exec: this model only talks. It cannot read files or run commands.\n");
    expect((await run("large")).stderr).not.toContain("only talks");
  } finally {
    lm.stop();
  }
}, 30_000);

test.skipIf(process.platform === "win32")(
  "SIGTERM cancels the turn, closes the request and still prints the summary",
  async () => {
    const where = place();
    const before = fake.requests.length;
    const run = await exec(["--backend", fake.backend, "stall"], {
      ...where,
      kill: signalAfterRequest(before, "SIGTERM"),
    });
    expect([run.code, run.summary.status]).toEqual([130, "cancelled"]);
    // The turn ended through the cancel, not through the forced exit.
    expect(run.stdout).toEndWith(`(cancelled)\n${JSON.stringify(run.summary)}\n`);
    await until(() => fake.requests[before]?.aborted === true, "the server sees the request end");
  },
  30_000,
);

test.skipIf(process.platform === "win32")(
  "a second signal exits at once and kills the command that ignores the first",
  async () => {
    const where = place();
    const pidFile = join(where.cwd, "pid.txt");
    // The file comes after the trap: it tells the test that the signal can come.
    const command = `shell trap "" TERM; echo $$ > pid.txt; sleep 60`;
    const run = await exec(["--backend", fake.backend, "--policy", "sandbox", command], {
      ...where,
      env: { MONAD_SANDBOX: "1" },
      kill: async (pid) => {
        await until(() => existsSync(pidFile), "the command is running");
        process.kill(pid, "SIGTERM");
        await Bun.sleep(500); // Two signals sent together can arrive as one. The shell ignores TERM for 2 s.
        process.kill(pid, "SIGTERM");
      },
    });
    expect([run.code, run.summary.status]).toEqual([130, "cancelled"]);
    expect(run.stdout).not.toContain("(cancelled)");
    // The step whose command was running counts, with what the server reported for it.
    expect(run.summary).toMatchObject({ steps: 1, input_tokens: 100, output_tokens: 10 });
    expect(run.stderr).not.toContain("scaffold_tokens estimated");
    const shell = Number(readFileSync(pidFile, "utf8"));
    await until(() => !alive(shell), "the command is gone");
  },
  30_000,
);

test.skipIf(process.platform === "win32")(
  "the summary file has a step as soon as its answer is in, while its call runs, and SIGINT cancels",
  async () => {
    const where = place();
    const summaryFile = join(where.cwd, "..", "summary.json");
    const read = () => (existsSync(summaryFile) ? JSON.parse(readFileSync(summaryFile, "utf8")) : {});
    const command = "shell sleep 30";
    // 100 reported for the first request, less the instruction counted as ceil(14 / 4).
    const first = { steps: 1, input_tokens: 100, output_tokens: 10, scaffold_tokens: 96 };
    const run = await exec(["--backend", fake.backend, "--policy", "sandbox", "--summary-file", summaryFile, command], {
      ...where,
      env: { MONAD_SANDBOX: "1" },
      kill: async (pid) => {
        await until(() => read().steps === 1, "the first step is in the summary file");
        expect(read()).toMatchObject({ status: "running", ...first });
        process.kill(pid, "SIGINT");
      },
    });
    expect([run.code, run.summary]).toEqual([130, { ...run.summary, status: "cancelled", ...first }]);
    expect(run.stdout).toEndWith(`(cancelled)\n${JSON.stringify(run.summary)}\n`);
  },
  30_000,
);

test.skipIf(process.platform === "win32")(
  "a sandbox command sees the environment, less the provider keys",
  async () => {
    const where = place();
    const env = { MONAD_SANDBOX: "1", ANTHROPIC_API_KEY: "not-a-real-key-0123456789", MONAD_PROBE: "seen" };
    const command = `shell echo "[$MONAD_PROBE][$ANTHROPIC_API_KEY]"`;
    const run = await exec(["--backend", fake.backend, "--policy", "sandbox", command], { ...where, env });
    expect(run.stdout).toContain("result: [seen][]\n");
    expect(run.code).toBe(0);
  },
  30_000,
);

test.skipIf(process.platform === "win32")(
  "a sandbox session is trusted even where monad's state directory cannot be read",
  async () => {
    const where = place();
    const file = join(where.cwd, "..", "a-file");
    writeFileSync(file, "");
    // Where the worktrees root cannot be placed, an interactive session's default is untrusted.
    const env = { MONAD_SANDBOX: "1", MONAD_HOME: join(file, "home") };
    const command = `shell echo "[$GIT_CONFIG_COUNT]"`;
    const run = await exec(["--backend", fake.backend, "--policy", "sandbox", command], { ...where, env });
    expect(run.stdout).toContain("result: []\n");
    expect([run.code, run.summary.status]).toEqual([0, "end_turn"]);
  },
  30_000,
);

test("a run killed outright leaves the summary it wrote at the start", async () => {
  const where = place();
  const summaryFile = join(where.cwd, "summary.json");
  const before = fake.requests.length;
  const run = await exec(["--backend", fake.backend, "--summary-file", summaryFile, "stall"], {
    ...where,
    kill: signalAfterRequest(before, "SIGKILL"),
  });
  expect(run.stdout).not.toContain("{");
  const summary = JSON.parse(readFileSync(summaryFile, "utf8"));
  expect(Object.keys(summary)).toEqual([...LINE_KEYS, "diagnostics"]);
  expect(summary).toMatchObject({ status: "running", steps: 0, input_tokens: null, output_tokens: null });
  expect([summary.cache_tokens, summary.scaffold_tokens]).toEqual([null, null]);
}, 30_000);
