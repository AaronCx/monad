import { afterAll, afterEach, beforeAll, beforeEach, expect, mock } from "bun:test";
import type { LookupAllOptions } from "node:dns";
import * as dns from "node:dns/promises";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { relayHerePath } from "@aaroncx/engine";
import { ownPort } from "../../../daemon/test/helpers.ts";
import { pidAlive } from "../../src/daemon.ts";
import { JOB } from "../../src/launchd.ts";
import { askRelay, placeText } from "../../src/relay-ask.ts";
import { installRelay, type RelayFlags } from "../../src/relay-install.ts";
import { RELAY_JOB, type SignIn, type ThisMac, thisMac } from "../../src/relay-mac.ts";
import type { Outer } from "../../src/router.ts";
import { compile } from "./compile.ts";
import { type Answer as Typed, FakeTerminal } from "./fake-terminal.ts";
import { around, cleanUp, newHome, nothing, scripted } from "./relay-around.ts";
import { endDaemons } from "./relay-phones.ts";

/**
 * What the tests of `monad relay install --here` share (relay-here.test.ts, relay-mac.test.ts). The program is a monad that was
 * compiled here, and the sandbox around it is Apple's. launchd is made up (fake-launchctl.ts), and so is all that is said of a
 * router and of the Mac's settings: nobody here asks the router of whoever runs this. Every relay listens on 127.0.0.1 and ::1
 * alone, and ::1 stands for the address of the home whose router leads a call from inside back in.
 */

export const isMac = process.platform === "darwin";
/**
 * A name that somebody's router keeps for the home, and one whose home is not reached from inside. Every other name is looked up
 * as ever, so this can stay for other files.
 */
export const [OWN_NAME, NOT_BACK] = ["home.mine.example", "dark.mine.example"];
const { lookup } = dns;
mock.module("node:dns/promises", () => ({
  ...dns,
  lookup: async (host: string, options: LookupAllOptions) =>
    host === OWN_NAME ? [{ address: "::1", family: 6 }] : host === NOT_BACK ? Promise.reject(new Error("nobody")) : await lookup(host, options),
}));

export const GO_ON = "Go on? [y/N] ";
export const IS_OPEN = "Press Enter when the port is open in your router, or Ctrl-C to go on later: ";
export const HOME_IS: Outer = { kind: "public", address: "::1" };

const before = new Map<string, string | undefined>();
/** What a test started, and the folders of its made-up launchd. */
export const servers: Server[] = [];
export const launchctls: string[] = [];
/** The compiled monad, and the folder that it is in, which is the test's own. */
export const made = { root: "", monad: "" };

/** What stands before and behind the tests of a file. */
export function withThisMac(): void {
  beforeAll(() => {
    if (isMac) {
      made.root = realpathSync(mkdtempSync(join(tmpdir(), "monad-relay-here-")));
      made.monad = compile("cli", "monad", join(made.root, "monad"));
    }
  });

  beforeEach(() => {
    for (const name of ["MONAD_LAUNCHCTL_BIN", "MONAD_MAC_PROGRAMS", "MONAD_APP_TEST", "MONAD_HOME"]) {
      before.set(name, process.env[name]);
    }
    process.env.MONAD_APP_TEST = "1";
  });

  afterEach(async () => {
    for (const [name, value] of before) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    for (const server of servers.splice(0)) {
      server.close();
    }
    for (const dir of launchctls.splice(0)) {
      for (const pid of [pidOf(dir), pidOf(dir, JOB), servedIn(join(dir, "home", ".monad"))]) {
        if (pid !== undefined && pidAlive(pid)) {
          process.kill(pid, "SIGKILL");
        }
      }
    }
    await endDaemons();
  });

  afterAll(async () => {
    if (isMac) {
      rmSync(made.root, { recursive: true, force: true });
    }
    await cleanUp();
  });
}

/** What the made-up launchd has of a job, which is the relay's if no other one is named. */
export function pidOf(launchctl: string, job = RELAY_JOB): number | undefined {
  const path = join(launchctl, `${job}.pid`);
  return existsSync(path) ? Number(readFileSync(path, "utf8")) : undefined;
}

/** The monadd that serves with its files there. */
function servedIn(state: string): number | undefined {
  try {
    return JSON.parse(readFileSync(join(state, "monadd.json"), "utf8")).pid;
  } catch {
    return undefined;
  }
}

/** The command line of a made-up launchctl with its files in this folder. */
export const launchctlIn = (folder: string): string => `${process.execPath} ${join(import.meta.dir, "fake-launchctl.ts")} --state ${folder}`;

/** A Mac with a made-up launchd, a router that says what `said` has, and the commands of its person. */
export function macWith(control: Parameters<typeof around>[0], home: string, outer: Outer = HOME_IS) {
  const launchctl = newHome("monad-launchctl-");
  launchctls.push(launchctl);
  process.env.MONAD_LAUNCHCTL_BIN = launchctlIn(launchctl);
  const jobs = join(launchctl, "LaunchAgents");
  const own = thisMac({ home, monad: made.monad, jobs, startMs: 8_000, letGoMs: 1_000 });
  const said: { outer: Outer; signIn: SignIn; firewall: "off" | "on" | "blocks-all" } = { outer, signIn: "by-hand", firewall: "off" };
  const mac: ThisMac = {
    ...own,
    outer: async () => said.outer,
    atHome: async () => ({ address: "192.168.50.20", name: "studio.local" }),
    firewall: async () => said.firewall,
    signIn: async () => said.signIn,
  };
  const all = around(control, { home });
  const port = ownPort();
  const run = async (command: typeof installRelay, answers: Typed[] = [], flags: Partial<RelayFlags> = {}, terminal = new FakeTerminal({ answers })) => {
    const isPublic = (address: string): boolean => address === "::1" || address === "127.0.0.1";
    const code = await command({ ...all.deps(terminal), mac, isPublic, phone: { pauseMs: 50, wordMs: 60_000 } }, { ...nothing, ...flags });
    return { code, text: terminal.output, asked: terminal.questions };
  };
  /** Without a terminal, so nobody is asked whether the port is open, and nobody waits for a phone. */
  const install = (flags: Partial<RelayFlags> = {}) => run(installRelay, [], { here: true, port, yes: true, ...flags }, new FakeTerminal({ interactive: false }));
  const notePath = join(home, "relay.json");
  const left = () => [join(jobs, `${RELAY_JOB}.plist`), join(home, "relay.sb"), join(home, "relay.log"), relayHerePath({ MONAD_HOME: home }), notePath].filter((path) => existsSync(path)).map((path) => path.split("/").at(-1));
  const note = () => (existsSync(notePath) ? JSON.parse(readFileSync(notePath, "utf8")) : undefined);
  const answers = async (at = port): Promise<boolean> => (await askRelay(["127.0.0.1"], at, { forMs: 0 }))[0]?.why === undefined;
  return { ...all, mac, own, said, port, run, install, left, note, answers, launchctl, jobs, pid: () => pidOf(launchctl), address: placeText("::1", port) };
}

/** The same where monadd is scripted, and calls its relay here. */
export function alone(outer?: Outer, home = newHome()) {
  const monadd = scripted(undefined, { stands: { state: "here" } });
  return { ...monadd, ...macWith({ ...monadd.control, setHome: async () => await monadd.control.ways() } as typeof monadd.control, home, outer) };
}

/** In this order, and none of them missing. */
export function inOrder(text: string, ...parts: string[]): void {
  let at = 0;
  for (const part of parts) {
    const next = text.indexOf(part, at);
    expect({ part, found: next >= 0 }).toEqual({ part, found: true });
    at = next + part.length;
  }
}

/** Another program of this Mac, or a relay that somebody started by hand. */
export async function listensAt(port: number, says: string): Promise<void> {
  const server = createServer((socket) => void socket.on("error", () => {}).on("data", () => socket.end(says)));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
}

/** What is there of a relay on this Mac. */
export const ALL = [`${RELAY_JOB}.plist`, "relay.sb", "relay.log", "relay-here.json", "relay.json"];
