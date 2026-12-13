/**
 * The only way this repo starts Harbor. Harbor phones home unless told not to,
 * and its agents read API keys and login files from the environment, so the
 * environment is built here from nothing instead of being inherited.
 *
 * Switches, with the place in Harbor 0.28.0 (src/harbor/) that reads them:
 * - Telemetry is ON by default: telemetry.py posts every command and job to
 *   PostHog. HARBOR_TELEMETRY=0 stops it (telemetry.py, `_telemetry_disabled`).
 * - Uploads are off unless asked for: `--upload` and `--launch` (cli/jobs.py),
 *   and the `upload`, `publish`, `hub` and `auth` commands (cli/main.py).
 *   ALLOWED_COMMANDS and FORBIDDEN_FLAGS below refuse them. Leaderboard entries
 *   are made from uploaded jobs (hub/), so they need an upload first.
 * - Login: nothing here needs one, the dataset downloads without. A key would
 *   come from HARBOR_API_KEY, which is not passed on, or from a file that only
 *   `harbor auth login` writes (auth/credentials.py).
 * - Prompts: `harbor run` asks before it reads host variables that a task names
 *   (cli/jobs.py, `_confirm_host_env_access`). The runner passes `--yes`, which
 *   is safe because this environment holds nothing to leak.
 * - LiteLLM, which Harbor imports, fetches a price map and header lists from
 *   GitHub at import. LITELLM_OFFLINE_MODE keeps it on the bundled copies
 *   (litellm/litellm_core_utils/get_model_cost_map.py).
 */
import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { join } from "node:path";
import { BENCH_DIR } from "./suites.ts";

type Env = Record<string, string | undefined>;

/**
 * Every harness is told to take its API key from this variable. The endpoint is
 * local and checks no key, but several clients refuse to start without one.
 */
export const API_KEY_ENV = "MONAD_BENCH_LOCAL_KEY";
// Harbor replaces this text wherever it appears in trial output, so it has to
// be something no transcript contains by chance.
const DUMMY_KEY = "monad-bench-dummy-key";

/** What Harbor, uv and the docker client need from the host, and nothing more. */
const INHERITED = [
  "PATH",
  "HOME",
  "USER",
  "TMPDIR",
  "LANG",
  "DOCKER_HOST",
  "DOCKER_CONTEXT",
  "DOCKER_CONFIG",
  "UV_CACHE_DIR",
];

export function harborEnv(host: Env = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of INHERITED) {
    const value = host[name];
    if (value !== undefined) env[name] = value;
  }
  return {
    ...env,
    HARBOR_TELEMETRY: "0",
    LITELLM_OFFLINE_MODE: "True",
    // Harbor imports harness adapters by module name; this is where ours is.
    PYTHONPATH: BENCH_DIR,
    PYTHONWARNINGS: "ignore::SyntaxWarning",
    [API_KEY_ENV]: DUMMY_KEY,
  };
}

const ALLOWED_COMMANDS = ["run", "download", "agent", "--version"];
const FORBIDDEN_FLAGS = ["--upload", "--launch", "--public", "--private", "--share", "--org", "--server", "--env-file"];

/** The full argv for a Harbor command, or an error for one that could publish something. */
export function harborCommand(args: string[]): string[] {
  if (!ALLOWED_COMMANDS.includes(args[0] ?? "")) {
    throw new Error(`harbor ${args[0] ?? ""}: only ${ALLOWED_COMMANDS.join(", ")} may run from bench/`);
  }
  const bad = args.find((arg) => FORBIDDEN_FLAGS.some((flag) => arg.startsWith(flag)));
  if (bad) throw new Error(`harbor ${bad}: bench/ never uploads, shares or forwards host secrets`);
  return ["uv", "run", "--project", BENCH_DIR, "--frozen", "harbor", ...args];
}

export interface HarborJob {
  /** Settles when Harbor is gone, however it ended. */
  exited: Promise<void>;
  /** Asks Harbor to stop its trial and clean up, and kills it when it takes too long. */
  stop(): Promise<void>;
}

const STOP_GRACE_MS = 60_000;

/**
 * Ends every Harbor that an earlier runner started for a job in `workDir`. Harbor
 * has its own process group and outlives a runner that was killed. It would start
 * its container next to the next trial, or write to a directory that is being
 * cleaned up. Found by its command line, which names the job file: a process id
 * that was written down could belong to anyone by now.
 */
export async function endOrphans(workDir: string, graceMs = STOP_GRACE_MS): Promise<void> {
  const { stdout } = Bun.spawnSync(["ps", "-axww", "-o", "pgid=,command="], { stdio: ["ignore", "pipe", "ignore"] });
  const ours = ` -c ${join(workDir, "/")}`;
  const lines = stdout.toString().split("\n").filter((line) => line.includes(ours) && line.includes(".config.json"));
  /** Says whether the group was still there to get the signal. 0 only asks. */
  const send = (group: number, signal: NodeJS.Signals | 0): boolean => {
    try {
      return process.kill(-group, signal);
    } catch {
      return false;
    }
  };
  const alive = (group: number): boolean => send(group, 0);
  let groups = [...new Set(lines.map((line) => Number.parseInt(line, 10)))].filter((group) => group > 1);
  for (const [name, waitMs] of [["SIGTERM", graceMs], ["SIGKILL", 10_000]] as const) {
    for (const group of groups) send(group, name);
    for (const giveUp = Date.now() + waitMs; groups.some(alive) && Date.now() < giveUp; ) await Bun.sleep(100);
    groups = groups.filter(alive);
  }
  if (groups.length > 0) throw new Error(`a Harbor of an earlier run does not end (process group ${groups.join(", ")})`);
}

/** Starts `harbor run` for one job. Its output goes to `logPath`, never to a terminal: it can name tasks. */
export function startHarborJob(configPath: string, logPath: string): HarborJob {
  const [command, ...args] = harborCommand(["run", "-c", configPath, "--yes", "--quiet"]);
  const log = openSync(logPath, "w");
  // Its own process group, because there are three layers (uv, Harbor, docker)
  // and a signal to the first one alone may leave the others running.
  const child = spawn(command!, args, { env: harborEnv(), stdio: ["ignore", log, log], detached: true });
  closeSync(log);
  const exited = new Promise<void>((resolve) => {
    child.on("exit", () => resolve());
    child.on("error", () => resolve());
  });
  const signal = (name: NodeJS.Signals): void => {
    try {
      process.kill(-child.pid!, name);
    } catch {
      // The group is gone already.
    }
  };
  return {
    exited,
    stop: async () => {
      signal("SIGTERM");
      const timer = setTimeout(() => signal("SIGKILL"), STOP_GRACE_MS);
      await exited;
      clearTimeout(timer);
    },
  };
}
