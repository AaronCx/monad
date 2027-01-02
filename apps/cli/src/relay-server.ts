/// <reference path="./sh.d.ts" />
import { gzipSync } from "node:zlib";
import { sha256Hex } from "@aaroncx/protocol";
import { RELAY_NAME } from "@aaroncx/protocol/relay";
import script from "./relay-server.sh" with { type: "text" };
import { relayText } from "./relay-text.ts" with { type: "macro" };

/**
 * What runs on a person's server to make it a relay (decision record 0023, "A server by one command"): one script for sh with the relay in
 * it, how ssh is told to run it there, and what its look at the server says.
 */

const RELAY = relayText();

/** The whole script, as `monad relay install --show` prints it and as it runs there. */
export function serverScript(relay = RELAY): string {
  // Not the text itself: replace would read a "$&" in it.
  return script.replace("@@RELAY@@\n", () => relay);
}

/** Of the Bun that runs the relay there. */
export const BUN_VERSION = /^bun_version=(\S+)$/m.exec(script)?.[1] ?? "";

/** What `text` of a look is when the relay there is this monad's. */
export const RELAY_SHA256 = sha256Hex(RELAY);

/** How one becomes root there: is it already, by sudo without a question, or by sudo that asks for a password at a terminal. */
export type Rights = "" | "sudo -n " | "sudo ";

/**
 * The command line for the shell on the server. The script goes along in it, so it is in no file that somebody else there could change,
 * and a terminal stays free for sudo's question. Packed, because Windows takes no command of more than 32,767 characters. Whatever shell
 * the person has there, it only sees letters, digits and what is between the two single quotes. What is behind it was compared with a
 * pattern before, and the script compares it again.
 */
export function remoteCommand(rights: Rights, args: readonly string[], text = serverScript()): string {
  for (const arg of args) {
    if (!/^(?:look|install|allow|uninstall|all|[1-9]\d{0,4})$/.test(arg) && !RELAY_NAME.test(arg)) {
      throw new Error("this is not for the server's script");
    }
  }
  const packed = gzipSync(text, { level: 9 }).toString("base64");
  return `${rights}sh -c 'text=$(printf %s "$1" | base64 -d | gzip -d) && shift && eval "$text"' monad-relay ${packed} ${args.join(" ")}`;
}

/** The server as the script's look found it. */
export interface Look {
  system: string;
  processor: string;
  /** ID and PRETTY_NAME of /etc/os-release. */
  id: string;
  name: string;
  /** 0 where another program than systemd starts the services. */
  systemd: number;
  root: "yes" | "sudo" | "password" | "no";
  /** Bun's package for the processor, or none. */
  bun?: string;
  fetches?: "curl" | "wget";
  freeMb: number;
  /** Those of the ports asked for on which somebody listens. */
  taken: number[];
  /** The port for a relay that may have any of them: the one that it has, or the first that is free. None where somebody else has all. */
  use?: number;
  firewall: "ufw" | "other" | "none" | "unknown";
  /** `foreign` is a service of that name that monad did not make, and `foreign-folder` a folder. */
  relay: "none" | "ours" | "foreign" | "foreign-folder";
  /** Of a relay of ours. */
  port?: number;
  computers: string[];
  /** What systemctl says of it, such as "active". */
  state?: string;
  /** SHA-256 of its text. */
  text?: string;
  /** Whether its Bun is the one that this monad would fetch. */
  hasBun: boolean;
}

/** What each word of a look can be. Whatever else a server says is not taken, and nothing of it reaches the terminal. */
const WORDS = new Map<string, RegExp>(
  Object.entries({
    system: /^[\w.-]{1,40}$/,
    processor: /^[\w.-]{1,40}$/,
    id: /^[a-z0-9._-]{1,40}$/,
    name: /^[\w.,:;()/+ -]{1,80}$/,
    systemd: /^\d{1,4}$/,
    root: /^(?:yes|sudo|password|no)$/,
    bun: /^bun-linux-[a-z0-9-]{1,40}$/,
    fetches: /^(?:curl|wget)$/,
    free_mb: /^\d{1,12}$/,
    taken: /^\d{1,5}$/,
    use: /^\d{1,5}$/,
    firewall: /^(?:ufw|other|none|unknown)$/,
    relay: /^(?:ours|foreign|foreign-folder)$/,
    port: /^\d{1,5}$/,
    computer: RELAY_NAME,
    state: /^[a-z-]{1,40}$/,
    text: /^[0-9a-f]{64}$/,
    has_bun: /^yes$/,
    end: /^yes$/,
  }),
);

/** Undefined where it is not the whole answer of the script, such as where the other side is no Unix. */
export function parseLook(output: string): Look | undefined {
  const said = new Map<string, string[]>();
  for (const line of output.split(/\r?\n/)) {
    const [, word = "", value = ""] = /^([a-z_]+)=(.*)$/.exec(line) ?? [];
    if (WORDS.get(word)?.test(value)) {
      said.set(word, [...(said.get(word) ?? []), value]);
    }
  }
  const one = (word: string): string | undefined => said.get(word)?.[0];
  const number = (word: string): number => Number(one(word) ?? 0);
  if (!one("end") || !one("system")) {
    return undefined;
  }
  return {
    system: one("system") ?? "",
    processor: one("processor") ?? "unknown",
    id: one("id") ?? "",
    name: one("name") ?? one("system") ?? "",
    systemd: number("systemd"),
    root: (one("root") ?? "no") as Look["root"],
    bun: one("bun"),
    fetches: one("fetches") as Look["fetches"],
    freeMb: number("free_mb"),
    taken: (said.get("taken") ?? []).map(Number),
    use: number("use") || undefined,
    firewall: (one("firewall") ?? "unknown") as Look["firewall"],
    relay: (one("relay") ?? "none") as Look["relay"],
    port: number("port") || undefined,
    computers: said.get("computer") ?? [],
    state: one("state"),
    text: one("text"),
    hasBun: one("has_bun") === "yes",
  };
}
