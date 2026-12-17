#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A stand-in for the tailscale program, run as `<bun> fake-tailscale.ts --state <dir> <tailscale's args>`
 * (MONAD_TAILSCALE_BIN can hold that command line). No test may run the real one: `tailscale serve` publishes
 * a port, and its certificate puts the machine's name in public logs.
 *
 * In <dir>: status.json is what `status --json` prints (status-exit holds its exit code, when there is one);
 * serve.json is the serve configuration, which `serve --bg --https=<port> <target>` and
 * `serve --https=<port> off` change the way tailscale does; a file serve-fails makes every serve change fail;
 * calls.jsonl gets each call's arguments.
 */

const [flag, dir, ...args] = process.argv.slice(2);
if (flag !== "--state" || !dir) {
  console.error("fake-tailscale: --state <dir> comes first");
  process.exit(2);
}
appendFileSync(join(dir, "calls.jsonl"), `${JSON.stringify(args)}\n`);

const statusPath = join(dir, "status.json");
const servePath = join(dir, "serve.json");
const command = args.join(" ");

if (command === "status --json") {
  process.stdout.write(readFileSync(statusPath, "utf8"));
  const exit = join(dir, "status-exit");
  process.exit(existsSync(exit) ? Number(readFileSync(exit, "utf8")) : 0);
}
if (command === "serve status --json") {
  process.stdout.write(existsSync(servePath) ? readFileSync(servePath, "utf8") : "{}\n");
  process.exit(0);
}

const https = args.find((arg) => arg.startsWith("--https="));
if (args[0] === "serve" && https) {
  if (existsSync(join(dir, "serve-fails"))) {
    console.error("fake-tailscale: serve was refused");
    process.exit(1);
  }
  const port = https.slice("--https=".length);
  const dnsName = String(JSON.parse(readFileSync(statusPath, "utf8")).Self.DNSName).replace(/\.$/, "");
  const config = existsSync(servePath) ? JSON.parse(readFileSync(servePath, "utf8")) : {};
  const target = args[args.length - 1] as string;
  if (target === "off") {
    delete config.TCP?.[port];
    delete config.Web?.[`${dnsName}:${port}`];
  } else if (args.includes("--bg")) {
    config.TCP = { ...config.TCP, [port]: { HTTPS: true } };
    config.Web = { ...config.Web, [`${dnsName}:${port}`]: { Handlers: { "/": { Proxy: target } } } };
  } else {
    console.error("fake-tailscale: only --bg serves are faked");
    process.exit(2);
  }
  writeFileSync(servePath, JSON.stringify(config));
  console.log(target === "off" ? "Serve stopped." : `Available within your tailnet:\n\nhttps://${dnsName}:${port}/\n|-- proxy ${target}`);
  process.exit(0);
}

console.error(`fake-tailscale: unexpected arguments: ${command}`);
process.exit(2);
