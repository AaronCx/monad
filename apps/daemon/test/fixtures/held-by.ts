/** Who keeps this computer awake, as the system itself says it. Only reads, and only for macOS and Linux. */

const textOf = (...command: string[]): string => Bun.spawnSync(command).stdout.toString();

/** The programs that hold for this process: its own children, and nobody else's. On Windows there is none. */
export function childrenNamed(parent: number): number[] {
  if (process.platform === "win32") {
    return [];
  }
  return textOf("ps", "-axo", "pid=,ppid=,comm=")
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter((found) => found !== null && Number(found[2]) === parent && /caffeinate|systemd-inhibit/.test(found[3] as string))
    .map((found) => Number(found?.[1]));
}

/** Whether the system lists this process, or one that it started for that, among those that keep it awake. */
export function isHeldBy(pid: number): boolean {
  const list = process.platform === "darwin" ? textOf("/usr/bin/pmset", "-g", "assertions") : textOf("systemd-inhibit", "--list", "--no-pager");
  const names = (line: string, each: number): boolean =>
    process.platform === "darwin"
      ? line.includes(`pid ${each}(caffeinate)`) && line.includes("PreventUserIdleSystemSleep")
      : line.includes("monad") && line.split(/\s+/).includes(String(each));
  return [pid, ...childrenNamed(pid)].some((each) => list.split("\n").some((line) => names(line, each)));
}
