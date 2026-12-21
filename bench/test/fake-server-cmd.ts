/**
 * A server command for tests of --server-cmd. It speaks the protocol of
 * lib/model-server.ts and owns no server:
 *
 *     bun bench/test/fake-server-cmd.ts <control file> [stubborn]
 *
 * It writes its process id to <control file>.pid, then prints every line that is
 * added to the control file; a line that starts with "stderr " goes to its
 * standard error instead. It never reads its standard input, as a careless
 * command would not, and when "stubborn" it also ignores SIGTERM. So only the
 * guard can end it.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const [control, mode] = process.argv.slice(2) as [string, string | undefined];
writeFileSync(`${control}.pid`, String(process.pid));
if (mode === "stubborn") process.on("SIGTERM", () => {});
let done = 0;
setInterval(() => {
  const lines = existsSync(control) ? readFileSync(control, "utf8").split("\n").slice(0, -1) : [];
  for (const line of lines.slice(done)) {
    if (line.startsWith("stderr ")) process.stderr.write(`${line.slice(7)}\n`);
    else process.stdout.write(`${line}\n`);
  }
  done = Math.max(done, lines.length);
}, 20);
