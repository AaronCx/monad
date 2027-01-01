import { readFileSync } from "node:fs";
import { daemonInfoPath } from "@aaroncx/engine/paths";
import type { DaemonInfo } from "@aaroncx/protocol";

/** Whether another monadd serves the same state directory. Imports little, for start.ts. */

type Env = Record<string, string | undefined>;

function lastInfo(env?: Env): Partial<DaemonInfo> | "none" | undefined {
  try {
    return JSON.parse(readFileSync(daemonInfoPath(env), "utf8")) ?? undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "none" : undefined;
  }
}

/**
 * Whether the monadd that last wrote monadd.json still runs: one that crashed left the file behind. A file that
 * cannot be read names nobody ("unknown").
 */
export function otherMonadd(env?: Env): "none" | "runs" | "unknown" {
  const info = lastInfo(env);
  if (info === "none") return "none";
  if (info?.pid === undefined || !Number.isSafeInteger(info.pid) || info.pid <= 0) return "unknown";
  try {
    process.kill(info.pid, 0);
    return "runs";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? "none" : "runs";
  }
}

/** Whether a monadd answers at this port. Asked without the token, which is for nobody else: a monadd says who it is as it refuses. */
export async function isMonadd(port: number): Promise<boolean> {
  const says = await fetch(`http://127.0.0.1:${port}/v1/status`, { redirect: "manual", signal: AbortSignal.timeout(3_000) }).catch(() => undefined);
  return says?.headers.get("www-authenticate") === 'Bearer realm="monad"';
}

/** Whether the monadd of this state directory is there and answers. */
export async function isServed(env?: Env): Promise<boolean> {
  const info = lastInfo(env);
  return typeof info === "object" && Number.isSafeInteger(info.port) && otherMonadd(env) === "runs" && (await isMonadd(info.port as number));
}
