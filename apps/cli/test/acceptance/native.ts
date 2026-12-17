import { randomInt } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isLoopbackUrl, parseBackendId } from "@aaroncx/protocol";
import {
  type CommandResult,
  decisionsFrom,
  describeDecisions,
  parseArgs,
  REPO_ROOT,
  setup,
  shownIn,
  toolCallsFrom,
  turnsFrom,
} from "./lib.ts";

/**
 * Unit 4 live acceptance: what only a native session has (design 9.6, steps 2 to 7). Step 1 is m1.ts with the
 * same --backend. Run against a real model server:
 *
 *   bun run build && MONAD_E2E=1 bun apps/cli/test/acceptance/native.ts \
 *     --backend native:openai-compatible/<model>@http://127.0.0.1:<port>/v1 [--providers <providers.json>] \
 *     [--work <dir>] [--tmux <name>]
 *
 * 2. A prompt that reads a file inside the cwd is answered, and no client is asked about the read.
 * 3. monad attach replays the session with its agent lines labelled "agent:".
 * 4. monad daemon status names the native backend.
 * 5. MONAD_SANDBOX=1 monad exec --policy sandbox in a temp directory: a transcript, then a last line that parses
 *    as the eight-key JSON summary, exit 0, and the file it was asked for.
 * 6. monad exec --policy sandbox without MONAD_SANDBOX=1 exits 2, and so does monadd with MONAD_SANDBOX set.
 * 7. The linux-x64 binary, built with the committed build:linux-x64 script, runs monad exec in a bare
 *    debian:bookworm-slim container (no node, bun, git or ps) and prints the JSON line.
 *
 * Step 7 needs docker. Inside the container the model's base URL is not loopback, and monad sends no key over
 * plain http to such a host. So the container gets no key: it talks to a forwarder this script runs on
 * 127.0.0.1 (reached as host.docker.internal) for the length of the step, and the forwarder adds the key that
 * providers.json binds to the model's base URL. The key never leaves loopback. The linux binary, the container,
 * and an amd64 image the step had to pull are removed afterwards.
 *
 * A step that checks the model's answer says whether monad or the model failed, as in m1.ts (see lib.ts).
 */

const args = parseArgs(process.argv.slice(2), ["--work", "--tmux", "--backend", "--providers"]);
const parsed = parseBackendId(args["--backend"] ?? "");
if (parsed?.kind !== "native") {
  console.error("acceptance: native.ts needs --backend native:<provider>/<model>[@<base url>]");
  process.exit(2);
}
const spec = parsed;
const backend = args["--backend"] as string;
const h = await setup("native", args);

const IMAGE = "debian:bookworm-slim";
const PLATFORM = "linux/amd64";
const SUMMARY_KEYS = [
  "status",
  "steps",
  "input_tokens",
  "output_tokens",
  "cache_tokens",
  "cost_usd",
  "wall_ms",
  "scaffold_tokens",
];
/** monad exec's exit code for each status (design 7.6). */
const EXIT_CODES: Record<string, number> = {
  end_turn: 0,
  error: 1,
  max_steps: 3,
  timeout: 3,
  max_tokens: 3,
  context_exhausted: 3,
  refusal: 3,
  cancelled: 130,
};

const word = (): string => Array.from({ length: 6 }, () => String.fromCharCode(97 + randomInt(26))).join("");

/** The last stdout line as monad exec's summary, the transcript before it, and what is wrong with either. */
function execSummary(result: CommandResult): { status: string; transcript: string; problems: string[] } {
  const lines = result.stdout.replace(/\n$/, "").split("\n");
  const transcript = lines.slice(0, -1).join("\n");
  let summary: unknown;
  try {
    summary = JSON.parse(lines.at(-1) ?? "");
  } catch {
    return { status: "", transcript, problems: ["the last line of stdout is not JSON"] };
  }
  const fields = typeof summary === "object" && summary !== null ? (summary as Record<string, unknown>) : {};
  const status = typeof fields.status === "string" ? fields.status : "";
  const problems = [
    ...(Object.keys(fields).join() === SUMMARY_KEYS.join() ? [] : [`its keys are ${Object.keys(fields).join(", ")}`]),
    ...(status in EXIT_CODES ? [] : [`unknown status ${JSON.stringify(fields.status)}`]),
    ...(status in EXIT_CODES && EXIT_CODES[status] !== result.code ? [`exit ${result.code} for status ${status}`] : []),
    ...(transcript.trim() === "" ? ["no transcript before the JSON line"] : []),
    // Nobody can answer here, so a question means the sandbox policy did not decide.
    ...(transcript.includes("permission requested:") ? ["monad asked a question in the sandbox"] : []),
    // A run that broke or was stopped is not one in which monad did its part; a limit is the model's.
    ...(status === "error" || status === "cancelled" ? [`status ${status}`] : []),
  ];
  return { status, transcript, problems };
}

/** The openai-compatible entry of the run's providers.json, if any. */
function compatibleProvider(): { baseURL?: string; apiKey?: string } {
  const path = join(h.home, "providers.json");
  if (!existsSync(path)) {
    return {};
  }
  const config = JSON.parse(readFileSync(path, "utf8")) as {
    providers?: Record<string, { baseURL?: string; apiKey?: string } | undefined>;
  };
  return config.providers?.["openai-compatible"] ?? {};
}

/**
 * Passes POST <its url>/v1/... on to the same path under `target`, with the key, and streams the answer back.
 * Listens on 127.0.0.1 only.
 */
function startForwarder(target: string, key: string | undefined) {
  let forwarded = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0, // A model can think for minutes before its first byte.
    async fetch(request) {
      const { pathname, search } = new URL(request.url);
      if (request.method !== "POST" || !pathname.startsWith("/v1/") || search !== "") {
        return new Response("not found", { status: 404 });
      }
      forwarded += 1;
      const headers = new Headers({ "content-type": request.headers.get("content-type") ?? "application/json" });
      if (key !== undefined) {
        headers.set("authorization", `Bearer ${key}`);
      }
      const upstream = await fetch(`${target}${pathname.slice("/v1".length)}`, {
        method: "POST",
        headers,
        body: await request.arrayBuffer(),
        redirect: "error",
        signal: request.signal,
        timeout: false,
      } as RequestInit);
      const type = upstream.headers.get("content-type") ?? "application/octet-stream";
      return new Response(upstream.body, { status: upstream.status, headers: { "content-type": type } });
    },
  });
  return { port: server.port, forwarded: () => forwarded, stop: () => server.stop(true) };
}

/** Step 2: the session it opened, for steps 3 and 4. */
async function readInsideCwd(): Promise<string> {
  const name = "read: a prompt that reads a file inside the cwd is answered with no permission question";
  const code = word();
  writeFileSync(join(h.repo, "notes.txt"), `${code}\n`);
  const run = await h.sh([
    h.monad,
    "run",
    ...h.runFlags,
    "-p",
    "Read the file notes.txt in the current directory with your read_file tool and reply with only the code word written in it.",
  ]);
  const sessionId = /session: (\S+)/.exec(run.stdout)?.[1] ?? "";
  if (sessionId === "") {
    h.record(name, false, `no session; exit ${run.code}`);
    return "";
  }
  const turn = turnsFrom(h.db, sessionId).at(-1);
  const repo = [h.repo, realpathSync(h.repo)];
  const inside = (path: string) => repo.some((dir) => path.startsWith(`${dir}/`));
  const reads = toolCallsFrom(h.db, sessionId).filter(
    (call) => call.kind === "read" && call.paths.length > 0 && call.paths.every(inside),
  );
  const decisions = decisionsFrom(h.db, sessionId);
  const detail = `session ${sessionId}; exit ${run.code}; expected ${code}; the model said ${JSON.stringify(
    turn?.text.trim().slice(0, 200) ?? "",
  )}; read calls inside the cwd: ${reads.length}\n${describeDecisions(decisions)}`;
  if (reads.length === 0) {
    h.notRun(name, `the model read no file inside the cwd with read_file. ${detail}`);
    return sessionId;
  }
  // Every such read was answered by the policy, and none was put to a client.
  const byPolicy = reads.every((call) =>
    decisions.some(
      (decision) => decision.toolCallId === call.toolCallId && decision.by.startsWith("policy:") && decision.allowed,
    ),
  );
  h.judge(
    name,
    run.code === 0 &&
      byPolicy &&
      !/permission requested: Read /.test(run.stdout) &&
      reads.every((call) => call.status === "completed") &&
      turn?.stopReason !== undefined &&
      shownIn(run.stdout, turn),
    turn?.text.includes(code) === true,
    detail,
  );
  return sessionId;
}

async function sandboxExec(): Promise<void> {
  const name = "exec: MONAD_SANDBOX=1 monad exec --policy sandbox prints a transcript and the JSON line, exit 0";
  const dir = join(h.workDir, "exec");
  // exec keeps its scratch directory, so it goes into the work directory and not the system's.
  const tmp = join(h.workDir, "exec-tmp");
  mkdirSync(dir);
  mkdirSync(tmp);
  const run = await h.sh([h.monad, "exec", "--backend", backend, "--policy", "sandbox", "create hello.txt containing hi"], {
    cwd: dir,
    env: { ...h.env, MONAD_SANDBOX: "1", TMPDIR: tmp },
    timeoutMs: 900_000,
  });
  const { status, transcript, problems } = execSummary(run);
  const file = join(dir, "hello.txt");
  const content = existsSync(file) ? readFileSync(file, "utf8").trim() : undefined;
  // The tool said it wrote the file, so a missing file is monad's.
  if (/tool: Write hello\.txt \(completed\)/.test(transcript) && content === undefined) {
    problems.push("the write_file call completed and hello.txt does not exist");
  }
  h.judge(
    name,
    problems.length === 0,
    status === "end_turn" && content === "hi",
    `exit ${run.code}; status ${status || "?"}; hello.txt: ${content === undefined ? "missing" : JSON.stringify(content)}${
      problems.length > 0 ? `; ${problems.join("; ")}` : ""
    }`,
  );
}

async function refusals(): Promise<void> {
  const dir = join(h.workDir, "refused");
  mkdirSync(dir);
  const exec = await h.sh(
    [h.monad, "exec", "--backend", backend, "--policy", "sandbox", "create refused.txt containing no"],
    { cwd: dir, env: { ...h.env, MONAD_SANDBOX: undefined }, timeoutMs: 60_000 },
  );
  h.record(
    "refusal: monad exec --policy sandbox without MONAD_SANDBOX=1 exits 2 and runs nothing",
    exec.code === 2 &&
      exec.stdout === "" &&
      exec.stderr.includes("MONAD_SANDBOX=1") &&
      !existsSync(join(dir, "refused.txt")),
    `exit ${exec.code}; stdout ${exec.stdout === "" ? "empty" : "not empty"}; refused.txt exists: ${existsSync(join(dir, "refused.txt"))}`,
  );
  // Its own MONAD_HOME and port 0: a monadd that failed to refuse would touch nothing of the run's daemon.
  const home = join(h.workDir, "sandbox-home");
  const monadd = await h.sh([join(dirname(h.monad), "monadd"), "--port", "0"], {
    env: { ...h.env, MONAD_SANDBOX: "1", MONAD_HOME: home },
    timeoutMs: 20_000,
  });
  h.record(
    "refusal: monadd with MONAD_SANDBOX=1 exits 2 before it creates anything",
    monadd.code === 2 && monadd.stderr.includes("refusing to start") && !existsSync(home),
    `exit ${monadd.code}; ${home} exists: ${existsSync(home)}`,
  );
}

async function bareContainer(): Promise<void> {
  const name = "container: the linux-x64 binary runs monad exec in a bare debian container and prints the JSON line";
  if (
    !Bun.which("docker", { PATH: h.path }) ||
    (await h.sh(["docker", "version", "--format", "{{.Server.Version}}"], { timeoutMs: 60_000 })).code !== 0
  ) {
    h.notRun(name, "docker is not running");
    return;
  }
  const provider = compatibleProvider();
  const target = spec.baseURL ?? provider.baseURL;
  // The key binds to the base URL providers.json names, the environment's first, as in monad's provider.ts.
  const keys = [process.env.MONAD_OPENAI_COMPATIBLE_API_KEY, provider.apiKey].map((key) => key?.trim() ?? "");
  const key = target !== undefined && target === provider.baseURL ? keys.find((entry) => entry !== "") : undefined;
  if (target === undefined || (key !== undefined && target.startsWith("http:") && !isLoopbackUrl(target))) {
    h.record(name, false, `no base URL to forward to, or one that would take the key over plain http: ${target}`);
    return;
  }
  const dist = join(REPO_ROOT, "apps", "cli", "dist", "monad-linux-x64");
  const dir = join(h.workDir, "linux");
  const binary = join(dir, "monad-linux-x64");
  const container = `monad-accept-native-${process.pid}`;
  const forwarder = startForwarder(target, key);
  let pulled = false;
  try {
    mkdirSync(dir);
    const build = await h.sh(["nice", "-n", "15", process.execPath, "run", "build:linux-x64"], {
      cwd: join(REPO_ROOT, "apps", "cli"),
      timeoutMs: 600_000,
    });
    if (build.code !== 0 || !existsSync(dist)) {
      h.record(name, false, `bun run build:linux-x64 exited ${build.code}`);
      return;
    }
    renameSync(dist, binary);
    pulled = (await h.sh(["docker", "image", "inspect", "--platform", PLATFORM, IMAGE], { quiet: true })).code !== 0;
    const id = `native:openai-compatible/${spec.model}@http://host.docker.internal:${forwarder.port}/v1`;
    const inner = [
      'for tool in node bun git ps; do if command -v "$tool" >/dev/null 2>&1; then echo "present: $tool" >&2; fi; done',
      'echo "machine: $(uname -m)" >&2',
      'echo "kernel: $(uname -r)" >&2',
      `cd /tmp && exec /opt/monad/monad-linux-x64 exec --backend '${id}' --policy sandbox 'print the kernel version with uname -r'`,
    ].join("; ");
    const run = await h.sh(
      [
        "docker",
        "run",
        "--rm",
        "--name",
        container,
        "--platform",
        PLATFORM,
        "-e",
        "MONAD_SANDBOX=1",
        "--add-host",
        "host.docker.internal:host-gateway",
        "-v",
        `${dir}:/opt/monad:ro`,
        IMAGE,
        "sh",
        "-c",
        inner,
      ],
      { timeoutMs: 900_000 },
    );
    if (run.code === 125) {
      h.notRun(name, `docker could not start the container: ${run.stderr.trim().slice(-500)}`);
      return;
    }
    const present = [...run.stderr.matchAll(/^present: (\S+)$/gm)].map((match) => match[1]);
    const machine = /^machine: (\S+)$/m.exec(run.stderr)?.[1] ?? "?";
    const kernel = /^kernel: (\S+)$/m.exec(run.stderr)?.[1] ?? "";
    const { status, transcript, problems } = execSummary(run);
    if (present.length > 0) {
      problems.push(`the image is not bare: ${present.join(", ")}`);
    }
    if (machine !== "x86_64") {
      problems.push(`the container runs ${machine}, not x86_64`);
    }
    if (forwarder.forwarded() === 0) {
      problems.push("no request reached the model");
    }
    h.judge(
      name,
      problems.length === 0,
      status === "end_turn" && kernel !== "" && transcript.includes(kernel),
      `exit ${run.code}; status ${status || "?"}; machine ${machine}; kernel ${kernel}; requests forwarded ${forwarder.forwarded()}${
        problems.length > 0 ? `; ${problems.join("; ")}` : ""
      }`,
    );
  } finally {
    // Synchronous, so it also runs once the harness has begun its own cleanup.
    forwarder.stop();
    Bun.spawnSync(["docker", "rm", "-f", container], { env: h.env, stdout: "ignore", stderr: "ignore" });
    rmSync(binary, { force: true });
    rmSync(dist, { force: true });
    if (pulled) {
      // Only the variant this step pulled; docker wants --force to take one platform out of a tag.
      const removed = Bun.spawnSync(["docker", "image", "rm", "--force", "--platform", PLATFORM, IMAGE], { env: h.env });
      console.log(`removed the ${PLATFORM} variant of ${IMAGE} this step pulled: exit ${removed.exitCode}`);
    }
  }
}

try {
  const sessionId = await readInsideCwd();
  if (sessionId !== "") {
    // Step 3: the replay of a native session calls its speaker "agent".
    const attach = await h.sh([h.monad, "attach", sessionId], { timeoutMs: 60_000 });
    const replay = attach.stdout.split("\n").filter((line) => line.startsWith("[replay] "));
    h.record(
      "attach: the replay of a native session labels the agent's lines agent:",
      attach.code === 0 &&
        replay.some((line) => line.startsWith("[replay] agent: ")) &&
        !replay.some((line) => line.startsWith("[replay] claude: ")) &&
        attach.stdout.split("--- live ---").length === 2,
      replay.join("\n"),
    );
    // Step 4.
    const status = await h.sh([h.monad, "daemon", "status"]);
    h.record(
      "daemon status: shows the native backend's label",
      status.code === 0 && status.stdout.includes(`active backend: ${backend} for session ${sessionId}`),
      status.stdout.trim(),
    );
  } else {
    h.notRun("attach: the replay of a native session labels the agent's lines agent:", "no session from step 2");
    h.notRun("daemon status: shows the native backend's label", "no session from step 2");
  }
  await sandboxExec();
  await refusals();
  await bareContainer();
} catch (error) {
  h.record("driver", false, String(error instanceof Error ? error.stack : error));
}

process.exit(await h.finish());
