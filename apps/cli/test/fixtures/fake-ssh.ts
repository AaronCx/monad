#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { onFakeServer } from "./fake-server.ts";

/**
 * A stand-in for ssh, run as `<bun> fake-ssh.ts --state <dir> <ssh's args>` (MONAD_SSH_BIN can hold that command line). It calls no other
 * computer: what ssh would run there runs here, through a shell as sshd does it. Where <dir> is the state of a made-up server
 * (fake-server.ts), the script of `monad relay install` runs in its folder and with its programs. Anywhere else it runs as it is, which is
 * for CI only, where this computer is thrown away afterwards.
 *
 * In <dir>: `host` is what `ssh -G` says for HostName, but for the targets that the file `elsewhere` names, one on a line, which lead to
 * another server, and with a file `as-typed` it is the host in the target, as for a person without settings of his own; `ssh-calls` gets a
 * line for each call, without the command; a file `ssh-fails` makes each sign-in fail; `says-only` is all that the server says to everybody;
 * `new-password` stands for a server that wants a new password first, which the first sign-in with a terminal gives it, unless the file says
 * "mistyped".
 */

const args = process.argv.slice(2);
const take = (flag: string): string | undefined => (args[0] === flag ? args.splice(0, 2)[1] : undefined);
const state = take("--state");
if (!state) {
  console.error("fake-ssh: --state <dir> comes first");
  process.exit(2);
}
const has = (name: string): boolean => existsSync(join(state, name));

const flags: string[] = [];
while (args[0]?.startsWith("-")) {
  const flag = args.shift() as string;
  flags.push(flag === "-o" || flag === "-O" ? `${flag} ${args.shift()}` : flag);
}
const [target, ...command] = args;
const shown = flags.filter((flag) => !flag.startsWith("-o ") || flag.includes("BatchMode")).concat(target ?? "");
const last = /(?:look|install|allow|uninstall)(?: [\w-]+)*$/.exec(command.join(" "))?.[0] ?? command.join(" ");
appendFileSync(join(state, "ssh-calls"), `${[...shown, last].join(" ").trim()}\n`);
if (flags.includes("-G")) {
  const elsewhere = has("elsewhere") && readFileSync(join(state, "elsewhere"), "utf8").split("\n").includes(target ?? "");
  const host = has("as-typed") ? (target ?? "").split("@").at(-1) : readFileSync(join(state, "host"), "utf8").trim();
  console.log(`user me\nhostname ${elsewhere ? "198.51.100.7" : host}\nport 22`);
  process.exit(0);
}
if (flags.some((flag) => flag.startsWith("-O "))) {
  process.exit(0);
}
if (has("ssh-fails")) {
  console.error(`ssh: connect to host ${target} port 22: Connection refused`);
  process.exit(255);
}
if (has("says-only")) {
  process.stdout.write(readFileSync(join(state, "says-only")));
  process.exit(1);
}
if (has("new-password")) {
  if (!flags.includes("-t")) {
    console.error("Password change required but no TTY available.");
    process.exit(1);
  }
  if (readFileSync(join(state, "new-password"), "utf8") === "mistyped") {
    console.error("Sorry, passwords do not match.");
    process.exit(1);
  }
  console.log("passwd: password updated successfully");
  rmSync(join(state, "new-password"));
  process.exit(0);
}
let line = command.join(" ");
const env = { ...process.env };
if (has("sha256")) {
  const root = dirname(state);
  env.PATH = `${join(root, "bin")}:${process.env.PATH}`;
  // The script, packed as monad packs it.
  line = line.replace(/[A-Za-z0-9+/=]{1000,}/, (packed) => gzipSync(onFakeServer(gunzipSync(Buffer.from(packed, "base64")).toString(), root)).toString("base64"));
}
const run = Bun.spawn(["/bin/sh", "-c", line], { env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
process.exit(await run.exited);
