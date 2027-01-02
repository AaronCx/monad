import { methods, ndJsonStream } from "@agentclientprotocol/sdk";
import { NEEDS_MODEL } from "@aaroncx/engine";
import { createHttpStream } from "@aaroncx/engine/transport";
import {
  BACKEND_META_KEY,
  type BackendId,
  BackendIdSchema,
  MODEL_META_KEY,
  ModelIdSchema,
  modelInId,
  parseBackendId,
  type SessionMode,
  type SessionRecord,
} from "@aaroncx/protocol";
import { cmdAwake } from "./awake.ts";
import { cmdBack } from "./back.ts";
import { writeRunBanner } from "./banner.ts";
import { cmdChecks } from "./checks.ts";
import { connectAcp, describeSessionStartError, InteractiveSession } from "./client.ts";
import {
  authHeaders,
  type DaemonHandle,
  ensureDaemon,
  fetchSessions,
  fetchStatus,
  findRunningDaemon,
  pidAlive,
  readDaemonInfo,
  setSessionMode,
  startDaemon,
  stopForGood,
} from "./daemon.ts";
import { cmdDevice } from "./device.ts";
import { cmdGc } from "./gc.ts";
import { cmdHarness } from "./harness.ts";
import { cmdMixed } from "./mixed.ts";
import { cmdNext } from "./next.ts";
import { cmdPermissions } from "./permissions.ts";
import { cmdProject } from "./project.ts";
import { cmdRelay } from "./relay.ts";
import { cmdRelayJob } from "./relay-job.ts";
import { exitPrinted, Renderer, replayOf } from "./render.ts";
import { cmdReview, enterFixLoop } from "./review.ts";
import { NOT_INSTALLED } from "./starter.ts";
import { starterInUse } from "./starters.ts";
import { processTerminal } from "./terminal.ts";

const VERSION = "0.1.0";

function usage(): string {
  return [
    "monad: sessions that outlive the client that started them.",
    "",
    "Usage: monad <command> [options]",
    "",
    "  setup                            from here to a paired phone: asks before each step,",
    "                                   and only for what is missing",
    "  run [-p \"prompt\"] [--thoughts]   open a session in the current directory",
    "      [--backend <id>]             served by claude-acp (the default), by codex-acp",
    "      [--model <model>]            (Codex), by opencode-acp (opencode, which needs a",
    "                                   model: <provider>/<model>) or by monad's own loop:",
    "                                   native:<provider>/<model>[@<base url>]",
    "                                   claude-local:<provider>/<model> runs Claude Code on",
    "                                   a model of your own server",
    "  attach <id> [--mode review|fix]  replay a session, then follow it live",
    "  review <pr> [--full] [--post]    review a PR in its own worktree",
    "             [--fix] [--no-install] [--backend claude]",
    "             [--trust | --no-trust] [--install]",
    "  checks [--staged | --base <ref>] run the checks here, no session",
    "         [--only a,b] [--full] [--json] [--untrusted]",
    "  gc [--older-than 7d]             remove closed sessions' worktrees (a copy",
    "                                   of a folder only when it holds no work)",
    "  ls                               list sessions",
    "  harness                          what sessions can run on here, and what to",
    "                                   do where something is missing",
    "  harness login|logout codex       sign in to Codex for monad, with a link and a code",
    "  harness login|logout opencode    sign in to opencode for monad: shows with whom",
    "                                   you can and what it costs, and lets you pick",
    "  harness models opencode          every model that opencode can use then",
    "  model add <provider>             set up a paid provider: asks for its key",
    "  model add <name> --url <address> add a model server of yours, such as the Ollama",
    "                                   on another computer",
    "  model remove <name>[/<model>]    take it out again",
    "  daemon start|stop|status         manage monadd",
    "  daemon install|uninstall         whether monadd starts by itself when you sign in",
    "                                   to this computer, and again after a crash",
    "  daemon awake [always|turns|never]",
    "                                   whether monadd keeps this computer from falling",
    "                                   asleep: while it is plugged in, only while it is",
    "                                   needed (the default), or not at all. Alone it says",
    "                                   how it is now",
    "  device pair [--name <text>]      pair a phone: it scans a code, you type here",
    "                                   the six digits it shows",
    "  device list                      the paired phones",
    "  device revoke <name or id>       a phone's key stops working at once",
    "  device expose [--yes]            publish monad's door for phones in your",
    "         [--app-port N]            Tailscale network (tailscale serve, port",
    "                                   7443); asks first",
    "  device expose --home [--yes]     open monad's own door for phones in the home",
    "                                   network (port 7333): they pair and come",
    "                                   without Tailscale; asks first",
    "  device expose --relay <host:port> [--yes]",
    "                                   have monadd call a relay of yours, through which",
    "                                   paired phones come from anywhere, without",
    "                                   Tailscale (asks first)",
    "  device unexpose [--home | --relay [<host:port>]]",
    "                                   undo one of them",
    "  relay install [me@server]        make a rented server (Debian or Ubuntu) your relay,",
    "                                   through which paired phones come from anywhere, with",
    "                                   your own ssh (asks first). Without a server it leads",
    "                                   through the order of one that needs no ssh;",
    "                                   monad relay --help has its options, and status, allow",
    "                                   and uninstall",
    "  relay install --here             make this Mac the relay, without a server (asks first).",
    "                                   Your router has to let one port in, by hand",
    "  relay --allow <name> [--port N]  run a relay here, for the computers that you name",
    "                                   (port 7334); needs no monadd",
    "  project add <folder> [--name <text>] [--area]",
    "                                   let paired phones start and write to",
    "                                   sessions in this git repository, or with",
    "                                   --area pick any folder in this one",
    "  project list                     the registered folders and the areas",
    "  project remove <name or id>      phones can no longer write there",
    "  permissions                      the phones that may choose that nothing asks",
    "                                   in a session, or that Claude decides by",
    "                                   itself, and the sessions where that is so",
    "  permissions allow skip|auto      let paired phones choose the one or the other",
    "                                   (asks which ones, and for a typed word)",
    "  permissions forbid skip|auto     take that back, in every session at once",
    "  permissions ask <id>             one session asks again",
    "  next                             which AI goes on with a chat where another one has",
    "                                   reached its limit, and how each of them stands",
    "  next set <id> ...                make that list, the first one first (shows who",
    "                                   gets your chats then, and asks for a typed word)",
    "  next off                         nobody goes on: a chat stops at a limit",
    "  back <id>                        the AI that a chat began with has it again",
    "  mixed                           route explicit text and view mixed transcripts",
    "                                   see monad mixed --help",
    "  acp-stdio                        stdio<->daemon ACP bridge for editors",
    "  exec --backend native:<p>/<m>    one native session in this process, no",
    "       [--policy sandbox]          daemon; the instruction is the text, - for",
    "       [--max-steps N]             stdin, or --instruction-file <path>; prints",
    "       [--timeout 90s|15m|2h]      the transcript, then one JSON summary line",
    "       [--summary-file <path>] [--thoughts] <instruction>",
    "  --version                        print the version and exit",
    "",
    "run streams the agent's answer to stdout; each stdin line is a prompt",
    "(ctrl+D exits, ctrl+C cancels the in-flight turn, also at a question).",
    "attach prints the history with a [replay] prefix, one --- live ---",
    "divider, then follows.",
    "run and attach exit 4 when something did not run because nobody could",
    "answer the question about it, as with run -p in a script.",
    "review exits 0 when the verdict is looks_good or comment and no check",
    "failed; checks exits 1 on any failing check. A PR from a fork, or from",
    "someone without write access, is reviewed as untrusted: no install, no",
    "lint, typecheck, build or test, and its .monad.yml cannot decide what runs",
    "(--trust overrides, --no-trust forces it, decision record 0009).",
    "exec exits 0 when the turn ends, 3 at a limit, 2 when nothing ran, 130",
    "on a signal, 1 on an error. Its sandbox policy allows every tool call",
    "without asking, for disposable containers only.",
    "device pair needs a terminal, and never shows the digits: the person at",
    "this computer types what the phone shows. Ctrl-C cancels the pairing.",
    "It exits 0 when the phone is paired, 1 when the pairing failed, 130 when",
    "it was cancelled (decision record 0014).",
  ].join("\n");
}

function fail(message: string): never {
  console.error(`monad: ${message}`);
  process.exit(1);
}

interface RunFlags {
  prompt?: string;
  thoughts: boolean;
  backend?: BackendId;
  model?: string;
}

function parseRunFlags(argv: string[]): RunFlags {
  const flags: RunFlags = { thoughts: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-p" || arg === "--prompt") {
      const value = argv[++i];
      if (value === undefined) {
        fail(`${arg} needs a prompt string`);
      }
      flags.prompt = value;
    } else if (arg === "--thoughts") {
      flags.thoughts = true;
    } else if (arg === "--backend") {
      // monadd checks it too; here a misspelled one does not start a daemon first.
      const { data, error } = BackendIdSchema.safeParse(argv[++i] ?? "");
      if (error) {
        fail(`--backend: ${error.issues[0]?.message}`);
      }
      flags.backend = data;
    } else if (arg === "--model") {
      const { data } = ModelIdSchema.safeParse(argv[++i] ?? "");
      if (data === undefined) {
        fail("--model needs the id of a model");
      }
      flags.model = data;
    } else {
      fail(`unknown flag ${arg}`);
    }
  }
  const kind = parseBackendId(flags.backend ?? "claude-acp")?.kind;
  if (modelInId(flags.backend ?? "") !== undefined && flags.model !== undefined) {
    fail("--model: the id of this backend has its model already");
  }
  if (kind === "opencode-acp" && flags.model === undefined) {
    fail(`${NEEDS_MODEL} Name it with --model. What there is shows: monad harness models opencode`);
  }
  return flags;
}

async function cmdRun(argv: string[]): Promise<void> {
  const flags = parseRunFlags(argv);
  const handle = await ensureDaemon();
  const renderer = new Renderer({ thoughts: flags.thoughts, divider: false, backend: flags.backend });
  const interactive = new InteractiveSession(renderer, process.cwd());
  const session = await connectAcp(handle, renderer, interactive);
  let created: { sessionId: string; _meta?: Record<string, unknown> | null };
  try {
    created = await session.connection.agent.request(methods.agent.session.new, {
      cwd: process.cwd(),
      mcpServers: [],
      _meta: { ...(flags.backend && { [BACKEND_META_KEY]: flags.backend }), ...(flags.model && { [MODEL_META_KEY]: flags.model }) },
    });
  } catch (error) {
    const why = describeSessionStartError(error);
    // This monad knows the id (parseRunFlags), so a monadd that refuses the id itself is from before there was such a backend.
    const isOlder = flags.backend !== undefined && why.includes(`_meta["${BACKEND_META_KEY}"]: `);
    console.error(isOlder ? `could not start the session: the running monadd does not know the backend ${flags.backend}. It is older than this monad: run monad daemon stop, then try again.` : why);
    session.connection.close();
    process.exit(1);
  }
  // A monadd from before --backend ignores it, opens a claude-acp session and names no backend in its answer. It is the same with --model.
  const other =
    flags.backend !== undefined && (created._meta?.[BACKEND_META_KEY] ?? "claude-acp") !== flags.backend
      ? `backend than ${flags.backend}`
      : flags.model !== undefined && created._meta?.[MODEL_META_KEY] !== flags.model
        ? `model than ${flags.model}`
        : undefined;
  if (other !== undefined) {
    session.connection.close();
    fail(`the running monadd opened a session with another ${other}, so nothing was sent to it. It is older than this monad: run monad daemon stop, then try again.`);
  }
  if (flags.prompt === undefined) writeRunBanner(processTerminal());
  console.log(`session: ${created.sessionId}`);
  renderer.beginLive(0);
  interactive.bind(session, created.sessionId);
  if (flags.prompt !== undefined) {
    const stopReason = await interactive.sendPrompt(flags.prompt);
    session.connection.close();
    const code = interactive.exitCode();
    await exitPrinted(stopReason === undefined ? 1 : code);
  }
  console.log(renderer.dim("type a prompt and press enter (ctrl+D to exit)"));
  await interactive.runLoop();
  session.connection.close();
  await exitPrinted(interactive.exitCode());
}

/** Resolves a full or abbreviated session id against the daemon's list. */
async function resolveSession(handle: DaemonHandle, id: string): Promise<SessionRecord> {
  const sessions = await fetchSessions(handle);
  const matches = sessions.filter((s) => s.id === id || s.id.startsWith(id));
  if (matches.length === 0) {
    fail(`no session matches ${id} (see monad ls)`);
  }
  if (matches.length > 1) {
    fail(`ambiguous session id ${id}; matches ${matches.map((s) => s.id).join(", ")}`);
  }
  return matches[0] as SessionRecord;
}

async function cmdAttach(argv: string[]): Promise<void> {
  const id = argv[0];
  if (!id || id.startsWith("-")) {
    fail("attach needs a session id (see monad ls)");
  }
  const rest = argv.slice(1);
  let mode: SessionMode | undefined;
  const modeIndex = rest.indexOf("--mode");
  if (modeIndex !== -1) {
    const value = rest[modeIndex + 1];
    if (value !== "review" && value !== "fix") {
      fail("--mode needs review or fix");
    }
    mode = value;
    rest.splice(modeIndex, 2);
  }
  const flags = parseRunFlags(rest);
  if (flags.backend !== undefined || flags.model !== undefined) {
    fail(`${flags.backend === undefined ? "--model" : "--backend"} applies to run only`);
  }
  const handle = await ensureDaemon();
  const record = await resolveSession(handle, id);

  if (mode !== undefined) {
    const updated = await setSessionMode(handle, record.id, mode);
    console.log(`mode: ${updated.mode} (${updated.cwd})`);
    if (mode === "fix") {
      // Fix mode announces itself to the agent with one user prompt, then
      // hands stdin to the interactive loop. With -p it sends that one
      // prompt after the announcement and exits instead.
      await exitPrinted(await enterFixLoop(handle, updated, { prompt: flags.prompt }));
    }
  }

  const renderer = new Renderer({ thoughts: flags.thoughts, divider: true, backend: record.backend });
  const interactive = new InteractiveSession(renderer, record.cwd);
  const session = await connectAcp(handle, renderer, interactive);
  if (session.init.agentCapabilities?.loadSession !== true) {
    fail("daemon does not advertise loadSession; cannot attach");
  }
  const loaded = await session.connection.agent.request(methods.agent.session.load, {
    sessionId: record.id,
    cwd: record.cwd,
    mcpServers: [],
  });
  renderer.beginLive(...replayOf(loaded));
  interactive.bind(session, record.id);
  if (flags.prompt !== undefined) {
    // One prompt then exit, matching monad run -p. Without this the flag
    // parses and is silently ignored, and a scripted attach exits 0 having
    // sent nothing.
    const stopReason = await interactive.sendPrompt(flags.prompt);
    session.connection.close();
    const code = interactive.exitCode();
    await exitPrinted(stopReason === undefined ? 1 : code);
  }
  await interactive.runLoop();
  session.connection.close();
  await exitPrinted(interactive.exitCode());
}

async function cmdLs(): Promise<void> {
  const handle = await ensureDaemon();
  const sessions = await fetchSessions(handle);
  if (sessions.length === 0) {
    console.log("no sessions");
    return;
  }
  for (const s of sessions) {
    const pr = s.pr ? `#${s.pr.number}` : "-";
    // An interactive session in which not a person says yes is not listed as one that asks.
    const mode = s.permissions && s.permissions !== "ask" ? s.permissions : s.mode;
    console.log(
      `${s.id}  ${s.status.padEnd(22)}  ${mode.padEnd(11)}  ${pr.padEnd(6)}  ${s.cwd}  ${s.updatedAt}`,
    );
  }
}

async function cmdDaemon(argv: string[]): Promise<void> {
  const sub = argv[0];
  switch (sub) {
    case "start": {
      const running = await findRunningDaemon();
      if (running) {
        await starterInUse()?.allow?.();
        console.log(`monadd already running (pid ${running.info.pid}, port ${running.info.port})`);
        return;
      }
      const handle = await startDaemon();
      console.log(`monadd started (pid ${handle.info.pid}, port ${handle.info.port})`);
      const starter = handle.byItself ? starterInUse() : undefined;
      if (starter !== undefined) {
        (await (await import("./autostart.ts")).leftOut(starter)).forEach((line) => console.log(line));
      }
      return;
    }
    case "stop": {
      const result = await stopForGood();
      switch (result.outcome) {
        case "stopped": {
          const until = (await starterInUse()?.words())?.stopped;
          console.log(until === undefined ? "monadd stopped" : `monadd stopped, ${until}`);
          break;
        }
        case "forced":
          console.log(
            `monadd stopped (forced): ${result.reason}, so pid ${result.pid} was signalled and its discovery files removed`,
          );
          break;
        case "not_running":
          console.log("monadd is not running");
          break;
      }
      return;
    }
    case "status": {
      const info = readDaemonInfo();
      console.log(`starts by itself: ${(await starterInUse()?.state(info && pidAlive(info.pid) ? info.pid : undefined)) ?? NOT_INSTALLED}`);
      if (!info || !pidAlive(info.pid)) {
        console.log("monadd is not running");
        return;
      }
      const handle = await findRunningDaemon();
      if (!handle) {
        console.log(`monadd process ${info.pid} exists but /v1/status is not answering`);
        process.exit(1);
      }
      const status = await fetchStatus(handle.url, handle.token);
      if (!status) {
        console.log("monadd stopped answering while checking status");
        process.exit(1);
      }
      console.log(`monadd ${status.version} (pid ${info.pid}, port ${info.port})`);
      console.log(`started: ${status.startedAt} (uptime ${Math.round(status.uptimeMs / 1000)}s)`);
      if (status.activeBackends.length === 0) {
        console.log("active backends: none");
      } else {
        for (const backend of status.activeBackends) {
          console.log(`active backend: ${backend.backend} for session ${backend.sessionId}`);
        }
      }
      return;
    }
    case "install":
    case "uninstall": {
      const autostart = await import("./autostart.ts");
      console.log((await autostart[sub]()).join("\n"));
      if (sub === "install") {
        (await autostart.afterInstall(processTerminal())).forEach((line) => console.log(line));
      }
      return;
    }
    case "awake":
      process.exit(await cmdAwake(argv.slice(1)));
      break;
    default:
      fail("daemon needs one of: start, stop, status, install, uninstall, awake");
  }
}

/**
 * The editor bridge: a dumb bidirectional pipe between stdio ndjson and the
 * daemon's HTTP transport. Zero protocol logic; the editor speaks ACP to
 * monadd directly (see docs/editors.md).
 */
async function cmdAcpStdio(): Promise<void> {
  const handle = await ensureDaemon();
  const sink = Bun.stdout.writer();
  const stdoutWritable = new WritableStream<Uint8Array>({
    write(chunk) {
      sink.write(chunk);
      sink.flush();
    },
    close() {
      sink.end();
    },
  });
  const local = ndJsonStream(stdoutWritable, Bun.stdin.stream());
  const remote = createHttpStream(`${handle.url}/acp`, {
    headers: authHeaders(handle.token),
  });
  await Promise.race([
    local.readable.pipeTo(remote.writable).catch(() => {}),
    remote.readable.pipeTo(local.writable).catch(() => {}),
  ]);
  process.exit(0);
}

const [command, ...rest] = process.argv.slice(2);

if (command === "--version" || command === "-v") {
  console.log(`monad ${VERSION}`);
  process.exit(0);
}

/** These have a help of their own. */
const OWN_HELP = ["harness", "model", "permissions", "next", "back", "mixed", "relay"];
if (command !== undefined && !OWN_HELP.includes(command) && ["--help", "-h"].includes(rest.find((arg) => arg.startsWith("-")) ?? "")) {
  console.log(usage());
  process.exit(0);
}

try {
  switch (command) {
    case "run":
      await cmdRun(rest);
      break;
    case "attach":
      await cmdAttach(rest);
      break;
    case "review":
      await cmdReview(rest);
      break;
    case "checks":
      await cmdChecks(rest);
      break;
    case "gc":
      await cmdGc(rest);
      break;
    case "ls":
      await cmdLs();
      break;
    case "setup":
      // Loaded here only: what it calls for one of its steps has the model SDK behind it.
      process.exit(await (await import("./setup.ts")).cmdSetup(rest));
      break;
    case "harness":
      process.exit(await cmdHarness(rest));
      break;
    case "model":
      // Loaded here only, for the model SDK behind it.
      process.exit(await (await import("./model.ts")).cmdModel(rest));
      break;
    case "daemon":
      await cmdDaemon(rest);
      break;
    case "device":
      process.exit(await cmdDevice(rest));
      break;
    case "project":
      process.exit(await cmdProject(rest));
      break;
    case "relay":
      // The part with a server is loaded only for its own words: a relay by itself needs none of it.
      process.exit(
        /^(?:install|status|allow|uninstall|help)$/.test(rest[0] ?? "") || rest.includes("--help") || rest.includes("-h")
          ? await (await import("./relay-command.ts")).cmdRelayServer(rest)
          : rest[0] === "job"
            ? await cmdRelayJob(rest.slice(1))
            : await cmdRelay(rest),
      );
      break;
    case "permissions":
      process.exit(await cmdPermissions(rest, resolveSession));
      break;
    case "next":
      process.exit(await cmdNext(rest));
      break;
    case "back":
      process.exit(await cmdBack(rest, resolveSession));
      break;
    case "mixed":
      if (await cmdMixed(rest) === 130) process.exitCode = 130;
      break;
    case "acp-stdio":
      await cmdAcpStdio();
      break;
    case "exec":
      // Loaded here only: no other command carries the sandbox policy, or the model SDK at start.
      await (await import("./exec.ts")).cmdExec(rest);
      break;
    case "--help":
    case "-h":
    case "help":
    case undefined:
      console.log(usage());
      process.exit(command === undefined ? 1 : 0);
      break;
    default:
      console.error(`monad: unknown command ${command}\n\n${usage()}`);
      process.exit(2);
  }
} catch (error) {
  // Commands throw plain Errors for bad input and failed subprocesses; a
  // stack trace is never the right thing to show a user at the prompt.
  fail(error instanceof Error ? error.message : String(error));
}
