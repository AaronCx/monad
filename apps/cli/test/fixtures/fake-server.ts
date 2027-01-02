import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { removeDir } from "../../../../packages/backends/test/fixtures/remove-dir.ts";
import { waitFor } from "../../../daemon/test/helpers.ts";

/**
 * A server for the script of `monad relay install`, without one: a folder that stands for its disk, and made-up programs where the script
 * calls one that would change this computer. What they do is the least that the real ones do. The relay that gets "installed" is a real one
 * that listens on 127.0.0.1. With the real programs, as root, the script runs in CI (relay-on-runner.ts).
 */

const MARK = "FAKE_SERVER_ROOT=1";

/** Each has `$S` for the folder with the server's state, and `$WANTED` for what starts with the server. Each call is a line in $S/calls. */
const PROGRAMS: Record<string, string> = {
  sudo: `if [ "$1" = -n ]; then
  shift
  [ ! -e "$S/sudo-asks" ] || { echo "sudo: a password is required" >&2; exit 1; }
else
  echo "the password was asked for" >>"$S/calls"
fi
${MARK} exec "$@"`,
  id: `if [ -n "\${FAKE_SERVER_ROOT:-}" ] || [ -e "$S/signed-in-as-root" ]; then echo 0; else echo 1000; fi`,
  uname: `case "$1" in -s) cat "$S/system";; *) cat "$S/processor";; esac`,
  dpkg: `cat "$S/architecture"`,
  flock: `[ ! -e "$S/locked" ]`,
  sleep: "exec /bin/sleep 0.05",
  iptables: `[ "$(id)" = 0 ] && cat "$S/iptables"`,
  nft: `[ "$(id)" = 0 ] && cat "$S/nftables"`,
  // A Mac's says nothing of two names of one file.
  mv: `[ ! "$2" -ef "\${3:-}" ] || { echo "mv: '$2' and '$3' are the same file" >&2; exit 1; }
exec /bin/mv "$@"`,
  journalctl: `cat "$S/journal"`,
  // The file `curl-fails` can have a number in it: so often it fails, as where the names cannot be looked up yet.
  curl: `echo "curl $*" >>"$S/calls"
if [ -e "$S/curl-fails" ]; then
  left=$(cat "$S/curl-fails")
  case "$left" in '') ;; 1) rm "$S/curl-fails";; *) echo $((left - 1)) >"$S/curl-fails";; esac
  echo "curl: (6) Could not resolve host" >&2
  exit 6
fi
while [ "$1" != --output ]; do shift; done
cp "$S/bun.tgz" "$2"`,
  // Another one has apt's lock for the first try.
  "apt-get": `echo "apt-get $*" >>"$S/calls"
if [ -e "$S/apt-works" ]; then
  rm "$S/apt-works"
  echo "E: Could not get lock /var/lib/apt/lists/lock. It is held by process 612 (apt-get)" >&2
  exit 100
fi
[ "$1" != install ] || mv "$S/curl" "$BIN/curl"`,
  // As far as ufw 0.36 is known here, which CI has for real (relay-on-runner.ts): it has one rule for a port, so another action or another
  // comment for that port takes the place of the rule that is there, and a rule is taken away by its words without the comment.
  ufw: `[ "$1" = show ] || echo "ufw $*" >>"$S/calls"
rules="$S/ufw-rules"
case "$1 $2" in
  "show added") echo "Added user rules (see 'ufw status' for running firewall):"; sed 's/^/ufw /' "$rules";;
  "delete allow") grep -vE "^allow $3( comment .*)?$" "$rules" >"$rules.new"; mv "$rules.new" "$rules"; echo "Rule deleted";;
  "allow "*)
    new="allow $2"
    [ "\${3:-}" != comment ] || new="$new comment '$4'"
    if grep -Eq "^[a-z]+ $2( comment .*)?$" "$rules"; then
      sed -E "s|^[a-z]+ $2( comment .*)?$|$new|" "$rules" >"$rules.new"; mv "$rules.new" "$rules"; echo "Rule updated"
    else
      echo "$new" >>"$rules"; echo "Rule added"
    fi;;
esac`,
  // It starts what the file said at the last daemon-reload, as the real one does.
  systemctl: `quiet=
[ "$1" != --quiet ] || { quiet=yes; shift; }
runs() { [ -s "$S/pid" ] && kill -0 "$(cat "$S/pid")" 2>/dev/null; }
stop() {
  if runs; then kill "$(cat "$S/pid")"; while runs; do /bin/sleep 0.02; done; fi
  rm -f "$S/pid"; : >"$S/tcp"
}
case "$1" in --version | is-active) ;; *) echo "systemctl $*" >>"$S/calls";; esac
case "$1" in
  --version) echo "systemd $(cat "$S/systemd") (made up)";;
  daemon-reload) rm -f "$S/loaded"; [ ! -e "$UNIT" ] || cp "$UNIT" "$S/loaded";;
  enable) : >"$WANTED/$2";;
  disable) [ -e "$UNIT" ] || exit 1; rm -f "$WANTED/$2";;
  stop) [ -e "$S/stop-fails" ] || stop;;
  restart)
    stop
    [ ! -e "$S/restart-fails" ] || { echo "Job failed" >&2; exit 1; }
    : >"$S/journal"
    command=$(sed -n 's/^ExecStart=//p' "$S/loaded")
    asked=$(echo "$command" | sed 's/.* --port \\([0-9]*\\) .*/\\1/')
    # As with a firewall in front of the server: there it listens, and from outside nobody finds it at that port.
    [ ! -e "$S/closed" ] || command=$(echo "$command" | sed 's/ --port [0-9]* / --port 0 /')
    MONAD_APP_TEST=1 nohup $command >>"$S/journal" 2>&1 9>&- </dev/null &
    echo $! >"$S/pid"
    while runs && ! grep -q listens "$S/journal"; do /bin/sleep 0.02; done
    ! grep -q listens "$S/journal" || printf '   0: 0100007F:%04X 00000000:0000 0A 00000000:00000000\\n' "$asked" >"$S/tcp";;
  is-active) if runs; then [ -n "$quiet" ] || echo active; else [ -n "$quiet" ] || echo inactive; exit 3; fi;;
esac`,
};

/** What a start script has packed, without the END behind it, which by its letters could be one more line of it. */
export const packedIn = (script: string): string => /<<'END' \| gzip -d\n([\s\S]*?\n)END\n/.exec(script)?.[1] ?? "";

/** The script with the folder `root` in the place of the disk, and the made-up server's Bun in the place of npm's. Nothing else of it is another. */
export function onFakeServer(script: string, root: string): string {
  const state = join(root, "state");
  return script
    .replace("PATH=/usr/local/sbin:/usr/local/bin:", () => `PATH=${join(root, "bin")}:`)
    .replaceAll("/opt", join(root, "opt"))
    .replaceAll("/etc/", `${join(root, "etc")}/`)
    .replaceAll("/run/systemd", join(root, "run/systemd"))
    .replaceAll("/proc/net/tcp6", "")
    .replaceAll("/proc/net/tcp", join(state, "tcp"))
    .replaceAll("/proc/cpuinfo", join(state, "cpuinfo"))
    .replace(/\b[0-9a-f]{64}\b/g, readFileSync(join(state, "sha256"), "utf8"));
}

export class FakeServer {
  /** Real, because the script compares the folder that it is in. */
  readonly root = realpathSync(mkdtempSync(join(tmpdir(), "monad-server-")));
  private readonly state = join(this.root, "state");
  private readonly bin = join(this.root, "bin");
  readonly unit = join(this.root, "etc/systemd/system/monad-relay.service");
  readonly folder = join(this.root, "opt/monad-relay");
  private readonly wanted = join(this.root, "etc/systemd/system/multi-user.target.wants");

  constructor(host = "127.0.0.1") {
    for (const dir of ["state", "bin", "etc/systemd/system/multi-user.target.wants", "etc/ufw", "opt", "run/systemd/system", "package/package/bin"]) {
      mkdirSync(join(this.root, dir), { recursive: true });
    }
    writeFileSync(join(this.root, "etc/os-release"), 'PRETTY_NAME="Ubuntu 24.04.5 LTS"\nNAME="Ubuntu"\nVERSION_ID="24.04"\nID=ubuntu\nID_LIKE=debian\n');
    this.ufw(false);
    this.set({ host, system: "Linux", processor: "x86_64", architecture: "amd64", systemd: "255", cpuinfo: "flags : sse4_2 avx avx2\n", tcp: "", iptables: "-P INPUT ACCEPT\n", nftables: "", "ufw-rules": "", journal: "", calls: "" });
    for (const [name, text] of Object.entries(PROGRAMS)) {
      const path = join(this.bin, name);
      writeFileSync(path, `#!/bin/sh\nS='${this.state}'\nBIN='${this.bin}'\nUNIT='${this.unit}'\nWANTED='${this.wanted}'\n${text}\n`);
      chmodSync(path, 0o755);
    }
    const bun = join(this.root, "package/package/bin/bun");
    writeFileSync(bun, `#!/bin/sh\n[ "$1" != --version ] || { echo 1.3.14; exit; }\nexec '${process.execPath}' "$@"\n`);
    chmodSync(bun, 0o755);
    const tgz = join(this.state, "bun.tgz");
    if (Bun.spawnSync(["tar", "-czf", tgz, "-C", join(this.root, "package"), "package/bin/bun"]).exitCode !== 0) {
      throw new Error("tar failed");
    }
    this.set({ sha256: createHash("sha256").update(readFileSync(tgz)).digest("hex") });
  }

  /** How MONAD_SSH_BIN names the made-up ssh that leads here. */
  get ssh(): string[] {
    return [process.execPath, join(import.meta.dir, "fake-ssh.ts"), "--state", this.state];
  }

  /** Files of its state: what a made-up program says, or that it fails. Undefined takes one away. */
  set(files: Record<string, string | undefined>): void {
    for (const [name, text] of Object.entries(files)) {
      const path = join(this.state, name);
      text === undefined ? rmSync(path, { force: true }) : writeFileSync(path, text);
    }
  }
  get(name: string): string {
    const path = join(this.state, name);
    return existsSync(path) ? readFileSync(path, "utf8") : "";
  }

  ufw(on: boolean): void {
    writeFileSync(join(this.root, "etc/ufw/ufw.conf"), `# a comment\nENABLED=${on ? "yes" : "no"}\nLOGLEVEL=low\n`);
  }

  /** What the programs were asked to change so far, and forgets it. */
  calls(): string[] {
    const calls = this.get("calls").split("\n").filter(Boolean);
    this.set({ calls: "" });
    return calls;
  }

  /** Runs the script there as somebody who signed in, without ssh. */
  async run(script: string, args: readonly string[], { root = true, shell = "/bin/sh" } = {}) {
    const env = { PATH: `${this.bin}:/usr/bin:/bin`, HOME: this.root, ...(root ? { FAKE_SERVER_ROOT: "1" } : {}) };
    const program = Bun.spawn([shell, "-c", onFakeServer(script, this.root), "monad-relay", ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(program.stdout).text(), new Response(program.stderr).text(), program.exited]);
    return { out, err, code };
  }

  /** Takes curl and wget away from it, until apt brings one. */
  removeFetchers(): void {
    this.set({ curl: readFileSync(join(this.bin, "curl"), "utf8") });
    chmodSync(join(this.state, "curl"), 0o755);
    rmSync(join(this.bin, "curl"));
    // Every program of this computer's but those two: the script finds no other folder then.
    const tools = join(this.root, "tools");
    mkdirSync(tools);
    // By name, and not by whether it is there: of a link that leads nowhere the disk says that it is not. GitHub's Ubuntu has one.
    const taken = new Set(["curl", "wget"]);
    for (const folder of ["/bin", "/usr/bin", "/sbin", "/usr/sbin"]) {
      for (const name of readdirSync(folder)) {
        if (!taken.has(name)) {
          taken.add(name);
          symlinkSync(join(folder, name), join(tools, name));
        }
      }
    }
  }

  /**
   * Runs a start script as a server does that starts for the first time (cloud-init): a file of root's, with nothing in its environment and
   * with no input at all. Out of the script itself comes what it has packed, and goes in again for this server.
   */
  async start(script: string, { shell = "/bin/sh" } = {}) {
    const path = join(this.root, "var/lib/cloud/instance/scripts/part-001");
    mkdirSync(join(path, ".."), { recursive: true });
    const packed = packedIn(script);
    let text = onFakeServer(gunzipSync(Buffer.from(packed, "base64")).toString(), this.root);
    const tools = join(this.root, "tools");
    if (existsSync(tools)) {
      text = text.replace(/PATH=\S+/, `PATH=${this.bin}:${tools}`);
    }
    writeFileSync(path, script.replace(packed, () => gzipSync(text).toString("base64").replace(/.{1,120}/g, "$&\n")));
    this.set({ "signed-in-as-root": "" });
    const program = Bun.spawn(["/bin/sh", "-c", 'exec <&-; exec env -i "$@"', "sh", shell, path], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(program.stdout).text(), new Response(program.stderr).text(), program.exited]);
    return { out, err, code, path };
  }

  /** What is there of monad's: files below the folder and the service, each by its name. */
  files(): string[] {
    const below = (dir: string): string[] => (statSync(dir, { throwIfNoEntry: false })?.isDirectory() ? (readdirSync(dir, { recursive: true }) as string[]).filter((name) => name !== "multi-user.target.wants").sort() : []);
    return [...(existsSync(this.folder) ? ["opt/monad-relay", ...below(this.folder)] : []), ...below(join(this.root, "etc/systemd/system"))];
  }

  async remove(): Promise<void> {
    const pid = Number(this.get("pid"));
    if (pid > 0) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // It ended by itself.
      }
      await waitFor(() => {
        try {
          return !process.kill(pid, 0);
        } catch {
          return true;
        }
      }, "the relay's end");
    }
    await removeDir(this.root);
  }
}
