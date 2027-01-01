import { readFileSync, rmSync } from "node:fs";
import { isIPv6 } from "node:net";
import { join } from "node:path";
import { type AppKeys, appConfigPath, appKeysPath, ensureAppKeys, monadStateDir, readAppConfig, readAppKeys, replaceOwnFile } from "@aaroncx/engine";
import { RELAY_PORT, RelayAddressSchema, relayName, relayPlace, type RelayStanding } from "@aaroncx/protocol";
import { RELAY_NAME } from "@aaroncx/protocol/relay";
import { daemonPairingControl, type PairingControl } from "./app-control.ts";
import { ensureDaemon } from "./daemon.ts";
import { noWayLeft } from "./expose.ts";
import { addressesOf, type Asked, askRelay, isPublic, placeText } from "./relay-ask.ts";
import { BUN_VERSION, type Look, parseLook, RELAY_SHA256, remoteCommand, type Rights, serverScript } from "./relay-server.ts";
import { relayLine, whyNot } from "./relay-way.ts";
import { isSshTarget, Ssh } from "./ssh.ts";
import { isUsualStateDir } from "./starter.ts";
import { starterHere, starterInUse } from "./starters.ts";
import { isYes, processTerminal, type Terminal } from "./terminal.ts";

/**
 * `monad relay install me@server`, `status`, `allow` and `uninstall` (decision record 0023, "A server by one command"): a relay on a rented
 * server with the person's own ssh. What is done there is one script (relay-server.sh); here is what the person reads before it, and what is
 * true behind it. The relay itself is `monad relay --allow` (relay.ts).
 */

/** Where this computer's relay is, for the commands that come later: whom ssh calls, and what phones are told. Nothing in it is a secret. */
interface Saved {
  server: string;
  address: string;
  /** Somebody named the host in `address` with --address, because ssh goes another way. It stays until he names another one. */
  named?: true;
}

/** What the commands need. Tests stand in for all of it. */
export interface RelayDeps {
  terminal: Terminal;
  control: PairingControl;
  ssh(target: string): Ssh;
  /** Whether a phone that is out could find this address. */
  isPublic(address: string): boolean;
  /** $MONAD_HOME. */
  home: string;
  /** What starts monadd again when this computer starts again (comesBackHere). */
  comesBack: { by: "at-sign-in" | "can-install" | "by-hand"; here: "this Mac" | "this computer" };
  /** So long a relay that does not answer is asked again. */
  askForMs?: number;
}

export interface RelayFlags {
  server?: string;
  name?: string;
  address?: string;
  port?: number;
  yes: boolean;
  all: boolean;
  /** The server is there no more, so only this computer has something to take back. */
  gone?: true;
}

const USUAL_PORT = 443;
/** Bun packed and unpacked, and some room. */
const NEEDS_MB = 300;
const OLDEST_SYSTEMD = 239;
const BY_HAND = 'monad\'s README says how to do it by hand, under "A relay by hand".';
const QUESTION = "Go on? [y/N] ";

const savedPath = (home: string): string => join(home, "relay.json");

function readSaved(home: string): Saved | undefined {
  const path = savedPath(home);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  let saved: Partial<Saved> | null = null;
  try {
    saved = JSON.parse(text) as Partial<Saved> | null;
  } catch {
    // Said below.
  }
  // The file may have been edited, and `server` goes to ssh.
  if (typeof saved?.server !== "string" || !isSshTarget(saved.server) || !RelayAddressSchema.safeParse(saved.address).success) {
    throw new Error(`${path} is not what monad relay install wrote. Remove that file, and name the server in the command`);
  }
  return { server: saved.server, address: saved.address as string, ...(saved.named === true ? { named: true as const } : {}) };
}

/** What install noted of the server that ssh goes to for `target`. */
async function savedOf(home: string, ssh: Ssh): Promise<Saved | undefined> {
  const saved = readSaved(home);
  return saved && (await ssh.isAlso(saved.server)) ? saved : undefined;
}

// ---------------------------------------------------------------- what the person types

export function parseRelayServerFlags(command: string, argv: readonly string[]): RelayFlags {
  const flags: RelayFlags = { yes: false, all: false };
  const takes = (flag: string): boolean => flag === "--yes" || flag === "-y" || (command === "install" ? ["--address", "--port"] : command === "uninstall" ? ["--all", "--gone"] : []).includes(flag);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg.startsWith("-") && !takes(arg)) {
      throw new Error(`unknown flag ${arg} for monad relay ${command}`);
    }
    if (arg === "--yes" || arg === "-y") {
      flags.yes = true;
    } else if (arg === "--all") {
      flags.all = true;
    } else if (arg === "--gone") {
      flags.gone = true;
    } else if (arg === "--address") {
      const host = (argv[++i] ?? "").toLowerCase().replace(/^\[(.*)\]$/, "$1");
      if (!relayPlace(placeText(host, USUAL_PORT))) {
        throw new Error("--address needs the server's public name or IP address, without a port, such as relay.example.net or 203.0.113.5");
      }
      flags.address = host;
    } else if (arg === "--port") {
      const value = argv[++i] ?? "";
      if (!/^[1-9]\d{0,4}$/.test(value) || Number(value) > 65_535) {
        throw new Error("--port needs a port from 1 to 65535");
      }
      flags.port = Number(value);
    } else if (command === "allow" && flags.name === undefined) {
      if (!RELAY_NAME.test(arg)) {
        throw new Error("monad relay allow needs the name of a computer, as monad relay status prints it there: m- and 32 letters and digits");
      }
      flags.name = arg;
    } else if (flags.server === undefined && isSshTarget(arg)) {
      flags.server = arg;
    } else {
      throw new Error(`monad relay ${command} takes one server, such as root@203.0.113.5, the way that ssh takes it`);
    }
  }
  return flags;
}

// ---------------------------------------------------------------- the server

/** Where a phone is to find the server, or what is wrong with that. */
async function publicPlace(target: string, host: string, isPublic: RelayDeps["isPublic"]): Promise<{ addresses: string[] } | { why: string }> {
  const other = `If the server has a public address too, name it: monad relay install ${target} --address <address>`;
  if (!relayPlace(placeText(host, USUAL_PORT)) || !/[.:]/.test(host)) {
    return { why: `"${host}" is a name that your ssh knows and a phone does not. Name the server's public address: monad relay install ${target} --address <address>` };
  }
  const addresses = await addressesOf(host);
  if (addresses.length === 0) {
    return { why: `The name ${host} cannot be looked up, so no phone would find the server by it. ${other}` };
  }
  if (host.endsWith(".ts.net") || !addresses.every((address) => isPublic(address))) {
    return { why: `${host} works in one network only, such as the one at home or Tailscale's, and a phone that is out finds nobody there. ${other}` };
  }
  return { addresses };
}

/** Signs in and looks. Says by itself why it cannot. */
async function lookAt(deps: RelayDeps, ssh: Ssh, target: string, ports: readonly number[] = []): Promise<Look | undefined> {
  const say = (text: string): void => deps.terminal.write(`${text}\n`);
  const command = remoteCommand("", ["look", ...ports.map(String)]);
  let { code, out } = await ssh.ask(command);
  // Many a provider's Ubuntu lets root sign in only to hear this.
  const other = /^Please login as the user "([a-z_][a-z0-9_-]{0,31})" rather than/m.exec(out)?.[1];
  if (other !== undefined) {
    say(`That server wants you to sign in as ${other}: ${other}@${target.split("@").at(-1)} in place of ${target}. Nothing was changed.`);
    return undefined;
  }
  // Here ssh has signed in, and the server did not run it: it can want a new password first, for which it needs a terminal. It goes on wanting
  // one for as long as that connection lasts.
  if (parseLook(out) === undefined && code !== 255 && deps.terminal.interactive) {
    await ssh.signIn();
    await ssh.signOut();
    ({ code, out } = await ssh.ask(command));
  }
  const look = parseLook(out);
  if (code === 255) {
    say(`ssh did not get to ${target}. Above is what it said. Nothing was changed.`);
  } else if (!look && out.trim() === "") {
    // ssh hands over what the server complains of straight to the terminal, so it is not known here which of the two it was.
    const again = deps.terminal.interactive
      ? "run the same again, and type the new password the same way twice. One that is short or a plain word is not taken"
      : "run the same again in a terminal, where you can type a new one";
    say(
      `ssh signed in at ${target}, and the server did not do what it was asked. If it says above that the password has to be changed, that is still to do: ${again}. If it does not say that, it is no Debian and no Ubuntu, as far as monad can tell. Nothing was changed. ${BY_HAND}`,
    );
  } else if (!look) {
    say(`What answers at ${target} is no Debian and no Ubuntu, as far as monad can tell. Nothing was changed. ${BY_HAND}`);
  }
  return code === 255 ? undefined : look;
}

function whyNoRights({ root }: Look, target: string, interactive: boolean): string | undefined {
  if (root === "no") {
    return `As this user you cannot change anything there, because there is no sudo. Sign in as root: root@${target.split("@").at(-1)}`;
  }
  return root === "password" && !interactive ? "sudo asks for a password there, and here is no terminal to type it in. Run this in a terminal." : undefined;
}

/** In front of what the person is to type there. Root needs none, and a Debian that was set up with a password for root has no sudo. */
const sudoThere = ({ root }: Look): string => (root === "yes" ? "" : "sudo ");

/** Why a server cannot be the relay, in words for the person, or undefined. */
function whyNotThere(look: Look, target: string, interactive: boolean): string | undefined {
  if (look.system !== "Linux" || !["debian", "ubuntu"].includes(look.id)) {
    return `monad does this on Debian and Ubuntu only, and that server has ${look.name}. ${BY_HAND}`;
  }
  if (look.systemd < OLDEST_SYSTEMD) {
    return look.systemd === 0
      ? `Another program than systemd starts the services there, as in many containers, and monad knows only systemd. ${BY_HAND}`
      : `${look.name} is too old for this: it has systemd ${look.systemd}, and ${OLDEST_SYSTEMD} is needed. Take a newer Debian or Ubuntu. ${BY_HAND}`;
  }
  if (!look.bun) {
    return `Bun, which runs the relay, does not exist for the processor of that server (${look.processor}). One with an Intel, AMD or ARM processor of 64 bit will do.`;
  }
  const no = whyNoRights(look, target, interactive);
  if (no !== undefined) {
    return no;
  }
  const sudo = sudoThere(look);
  if (look.relay === "foreign") {
    return `A service monad-relay is there already that monad relay install did not make, for instance by hand after the README. To have this one in its place, run there first: ${sudo}systemctl disable --now monad-relay && ${sudo}rm /etc/systemd/system/monad-relay.service`;
  }
  if (look.relay === "foreign-folder") {
    return `There is a folder /opt/monad-relay already that monad relay install did not make, and monad leaves it alone. To have the relay there, give that one another name first: ${sudo}mv /opt/monad-relay /opt/monad-relay-before`;
  }
  if (!look.hasBun && !look.fetches) {
    // The lists of a fresh Debian can be empty, and then there is no curl to install.
    return `There is neither curl nor wget on that server, to fetch Bun with. Run there first: ${sudo}apt-get update && ${sudo}apt-get install -y curl`;
  }
  if (!look.hasBun && look.freeMb < NEEDS_MB) {
    return `Only ${look.freeMb} MB are free on that server, and this needs ${NEEDS_MB}.`;
  }
  return undefined;
}

const rightsOf = ({ root }: Look): Rights => (root === "yes" ? "" : root === "sudo" ? "sudo -n " : "sudo ");

/** What runs there as root, in front of the person. */
async function change(deps: RelayDeps, ssh: Ssh, look: Look, args: readonly string[]): Promise<boolean> {
  const rights = rightsOf(look);
  if (rights === "sudo ") {
    deps.terminal.write("sudo asks for your password on the server now, the one of your user there.\n");
  }
  return await ssh.show(remoteCommand(rights, args));
}

/** Yes, or no with words that say why. */
async function agreed({ terminal }: RelayDeps, yes: boolean, command: string): Promise<boolean> {
  if (yes) {
    return true;
  }
  if (!terminal.interactive) {
    terminal.write(`monad relay ${command} asks before it changes anything: run it in a terminal, or pass --yes.\n`);
    return false;
  }
  if (isYes(await terminal.ask(QUESTION))) {
    return true;
  }
  terminal.write("Nothing was changed.\n");
  return false;
}

// ---------------------------------------------------------------- install

const keysOf = (home: string): AppKeys | undefined => readAppKeys(appKeysPath({ MONAD_HOME: home }));
const others = (count: number): string => (count === 1 ? "one other computer" : `${count} other computers`);

/** A relay that is to be put on a server, or was. */
interface Put {
  look: Look;
  /** Whom ssh calls. */
  target: string;
  /** Where phones are to find it, and the addresses that this leads to. */
  host: string;
  port: number;
  address: string;
  addresses: string[];
  /** Where ssh goes, when nothing says that this is the same server. */
  elsewhere?: string;
  /** What monadd calls now. */
  before?: string;
  /** That was this same relay, at the port that it had until now. */
  movedFrom?: number;
  /** The other server that install was at before. What it put there stays until somebody takes it off. */
  left?: string;
  /** Install was at this server before. */
  isKnown: boolean;
  /** The command, to run it once more. */
  again: string;
}

/** What the person reads before the yes. */
function plan(
  { look, host, port, target, mine, before, left, isKnown, elsewhere, onlyIPv6 }: Omit<Put, "address" | "addresses" | "movedFrom" | "again"> & { mine: boolean; onlyIPv6: boolean },
): string {
  const there = look.computers.length - (mine ? 1 : 0);
  const script = Math.round(serverScript().length / 1024);
  const firewall = {
    ufw: `  let everybody in at port ${port} in the server's firewall (ufw), if it does not yet`,
    unknown: `  let everybody in at port ${port} in the server's firewall, if that is ufw and is on. Another firewall stays as it is`,
    other: undefined,
    none: undefined,
  }[look.firewall];
  const notKnown = [
    ...(look.firewall === "unknown" ? ["Whether the server has another firewall of its own. monad can see that only as root."] : []),
    ...(look.firewall === "other" ? [`Whether the server's own firewall (iptables or nftables, not ufw) lets port ${port} in. monad does not change that one, and says what to do if it does not.`] : []),
    ...(elsewhere === undefined ? [] : [`Whether ${host} leads to this server. ssh goes to ${elsewhere}, and monad cannot compare the two.`]),
    `Whether your provider has a firewall in front of the server. monad cannot see one from there. If port ${port} is closed, it says so at the end.`,
    "Whether your phone reaches the server. That you try yourself at the end, in three steps.",
  ];
  return [
    `This makes the server ${host} the place where your phones and this computer meet when you are not at home.`,
    `There is ${look.name}, ${look.relay === "none" ? "and no relay yet" : there > 0 ? `and a relay of monad's already, also for ${others(there)}` : "and a relay of monad's already"}.`,
    "",
    "On the server monad will",
    ...(look.hasBun ? [] : [`  fetch Bun ${BUN_VERSION}, the program that runs the relay, from npm's registry, and compare it with the one that monad knows (93 MB on the disk)`]),
    `  put ${look.hasBun ? "the relay" : "it and the relay"} into the folder /opt/monad-relay`,
    "  start the relay as the service monad-relay, which comes back after a restart, as a user that can change nothing there",
    ...(firewall === undefined ? [] : [firewall]),
    ...(look.relay === "ours" ? ["The relay starts anew for that, so the lines through it break for a few seconds."] : []),
    ...(look.port !== undefined && look.port !== port ? [`It leaves port ${look.port}. Each other computer that uses it has to be told: monad device expose --relay ${placeText(host, port)}`] : []),
    `Nothing else there is changed. It is one script of ${script} KB: monad relay install --show prints it.`,
    `To take all of it back: monad relay uninstall ${target}`,
    "",
    `Port ${port} ${
      port === USUAL_PORT
        ? "is the one of web pages, which most hotels and offices let through. No web page can use it on that server then."
        : `is one that some hotels and offices do not let through. ${USUAL_PORT} gets through more of them${look.taken.includes(USUAL_PORT) && look.port !== USUAL_PORT ? ", but another program on that server uses it" : ""}.`
    } --port takes another one.`,
    "",
    "On this computer monadd will call the server and wait there for your phones. No port is opened here.",
    ...(before === undefined || before === placeText(host, port)
      ? []
      : [
          `It calls the relay at ${before} now, and will not any more. A phone that is out at this moment does not find this computer until it is at home or in Tailscale once, because it hears of the new one only there.`,
          ...(left === undefined && !isKnown ? ["If that one is on another server, it goes on running there until you stop it."] : []),
        ]),
    ...(left === undefined
      ? []
      : [`What monad put on ${left} is not taken off by that: a relay there goes on running and stays open to everybody, also when nobody uses it. Once your phones know the new one: monad relay uninstall ${left}`]),
    "",
    `Everybody in the internet can knock at port ${port} of the server. Only the computers that you name get a line there, and only phones that you paired get through to them.`,
    "Whoever runs the server, and whoever listens on the way to it, can see when you and this computer talk, how much, and both network addresses. Never what.",
    ...(onlyIPv6 ? ["The server has an address of IPv6 only. Some mobile networks and many hotels and offices have no IPv6, and a phone there finds nobody. One with IPv4 too works in more places."] : []),
    "",
    "Not known yet:",
    ...notKnown.map((each) => `  ${each}`),
    "",
  ].join("\n");
}

function whereItIsClosed(put: Put, closed: Asked[]): string {
  const { look, host, port, address, before, movedFrom, again } = put;
  const ownFirewall = ["other", "unknown"].includes(look.firewall);
  const sudo = sudoThere(look);
  return [
    `The relay runs on the server, but this computer does not reach it at ${host}, port ${port}:`,
    ...closed.map(({ address, why }) => `  ${address}: ${why}`),
    "Most likely a firewall is in the way.",
    `  Your provider's: look on the server's page there for "Firewall", "Networking" or "Security", and let TCP port ${port} in, from everywhere (0.0.0.0/0, and ::/0 for IPv6).`,
    ...(ownFirewall
      ? [
          `  The server's own, if it ${look.firewall === "other" ? "turns this port away" : "has one that is not ufw"}. What to run there depends on which one it is:`,
          `    firewalld: ${sudo}firewall-cmd --permanent --add-port=${port}/tcp && ${sudo}firewall-cmd --reload`,
          `    iptables: ${sudo}iptables -I INPUT -p tcp --dport ${port} -j ACCEPT, and then ${sudo}netfilter-persistent save if it has that, so that it stays`,
          "    nftables with rules of its own: let the port in there, above the line that turns away the rest",
        ]
      : []),
    before === address ? "monadd goes on trying." : movedFrom === undefined ? "monadd was not told of this relay, so nothing has changed for your phones." : afterMove(put),
    `When the port is open, run the same again: ${again}`,
  ].join("\n");
}

/** When the port is another one than before and monadd got no line there. */
function afterMove({ port, movedFrom }: Put): string {
  return `monadd still calls port ${movedFrom} of the server, and the relay is at port ${port} now. So no phone gets through from outside until monadd reaches it there.`;
}

/** Why a relay that answers at the address is not shown to be the one that was just put on the server, or undefined. */
function whyNoLine(relay: RelayStanding | undefined, { target, host, address }: Put): string | undefined {
  switch (relay?.state) {
    case "connected":
    // Nobody to call it for yet, and then monadd does not.
    case "nobody_paired":
      return undefined;
    case "refused":
      return `A relay of monad's answers at ${address}, but it does not let this computer in. So it is not the one that was just put on ${target}: ${host} leads to another server.`;
    case "here":
      return `monadd found a relay on this computer only, and none at ${address}.`;
    case "unreachable":
      return `monadd gets no line to the relay at ${address}: ${relay.error}.`;
    default:
      return `monadd has no answer yet from the relay at ${address}.`;
  }
}

const RESTART = {
  "at-sign-in": "monadd calls it again once you have signed in there.",
  "can-install": "nobody calls it until monadd runs again. monad daemon install has it start when you sign in.",
  "by-hand": "nobody calls it until monadd runs again: monad daemon start.",
};

/** As `monad daemon install` has it on this computer, or could have it. */
function comesBackHere(): RelayDeps["comesBack"] {
  const starter = isUsualStateDir() ? starterHere() : undefined;
  return { by: starterInUse() ? "at-sign-in" : starter ? "can-install" : "by-hand", here: starter?.here ?? "this computer" };
}

/** Only the phone can show that the way is open from everywhere. Each step is there because without it the try would say nothing. */
const PHONE_STEPS = [
  "Your phone is still to try. monad cannot see from here whether it gets to the server.",
  "  1. At home, or with Tailscale on, open monad on the phone, open Settings, and leave it open until the line under this computer names the relay.",
  "  2. Switch off Wi-Fi on the phone, and Tailscale too if it is there.",
  "  3. Open monad again. In Settings the line under this computer now says that it comes through the relay.",
  "If it does, it works over mobile data. A hotel or an office can still have a network that lets nothing of this through.",
];

export async function installRelay(deps: RelayDeps, flags: RelayFlags): Promise<number> {
  const { terminal, control, home } = deps;
  const say = (text: string): void => terminal.write(`${text}\n`);
  const target = flags.server;
  if (target === undefined) {
    throw new Error("monad relay install needs the server, the way that ssh takes it: monad relay install root@203.0.113.5. The README says how to order one, under \"From anywhere without Tailscale\"");
  }
  const now = await control.ways();
  if (!now.ok) {
    say(whyNot(now));
    return 1;
  }
  const ssh = deps.ssh(target);
  try {
    const sshHost = await ssh.host();
    if (sshHost === undefined) {
      say(`ssh does not take ${target}.`);
      return 1;
    }
    const [note, saved] = [readSaved(home), await savedOf(home, ssh)];
    const named = flags.address ?? (saved?.named ? relayPlace(saved.address)?.host : undefined);
    const host = named ?? sshHost;
    const where = await publicPlace(target, host, deps.isPublic);
    if ("why" in where) {
      say(where.why);
      return 1;
    }
    say(`monad signs in at ${target} with your own ssh. What you type there goes to ssh, and monad does not see it.`);
    if (terminal.interactive && saved === undefined) {
      say(
        "The first time, ssh says that it does not know this server and asks whether to go on: answer yes, the whole word. A password does not show while you type it. If the server wants a new password first, choose one, and sign in with it once more.",
      );
    }
    if (terminal.interactive && !ssh.signsInOnce) {
      say("ssh signs in anew for each step here, so without a key it asks for the password more than once.");
    }
    const look = await lookAt(deps, ssh, target, [...new Set([USUAL_PORT, RELAY_PORT, ...(flags.port === undefined ? [] : [flags.port])])]);
    if (!look) {
      return 1;
    }
    const no = whyNotThere(look, target, terminal.interactive);
    if (no !== undefined) {
      say(`${no}\nNothing was changed.`);
      return 1;
    }
    const wanted = flags.port === undefined ? [...(look.port === undefined ? [] : [look.port]), USUAL_PORT, RELAY_PORT] : [flags.port];
    const port = wanted.find((each) => each === look.port || !look.taken.includes(each));
    if (port === undefined) {
      say(`Another program on that server uses port ${wanted.join(" and ")} already. Name a free one with --port.\nNothing was changed.`);
      return 1;
    }
    const address = placeText(host, port);
    const sshAddresses = sshHost === host ? where.addresses : await addressesOf(sshHost);
    const put: Put = {
      look,
      target,
      host,
      port,
      address,
      addresses: where.addresses,
      elsewhere: sshAddresses.some((each) => where.addresses.includes(each)) ? undefined : sshHost,
      before: now.ways.relay?.address,
      movedFrom:
        look.relay === "ours" && look.port !== undefined && look.port !== port && now.ways.relay?.address === (await addressThere(saved, ssh, look)) ? look.port : undefined,
      left: saved === undefined ? note?.server : undefined,
      isKnown: saved !== undefined,
      again: `monad relay install ${target}${flags.address === undefined ? "" : ` --address ${host}`}`,
    };
    const keys = keysOf(home);
    const mine = keys !== undefined && look.computers.includes(relayName(keys.signKey));
    say(`\n${plan({ ...put, mine, onlyIPv6: where.addresses.every(isIPv6) })}`);
    if (!(await agreed(deps, flags.yes, "install"))) {
      return 1;
    }
    const name = await ownName(deps);
    const keep = (): void =>
      replaceOwnFile(savedPath(home), `${JSON.stringify({ server: target, address, ...(named === undefined ? {} : { named: true }) } satisfies Saved, null, 2)}\n`);
    // The first one before the server is touched: uninstall finds its way there then, also when this breaks off. Any other one only when
    // monadd calls this relay: until then the note is of the one that it does call.
    if (note === undefined) {
      keep();
    }
    if (!(await change(deps, ssh, look, ["install", String(port), name]))) {
      say(`That did not work. Above is what the server said. The same command can be run again, and monad relay uninstall ${target} makes sure that nothing is left there.`);
      return 1;
    }
    const code = await tellMonadd(deps, put);
    if (code === 0) {
      keep();
    }
    return code;
  } finally {
    await ssh.close();
  }
}

/** This computer's name at a relay. Its keys are made here where no phone is paired: monadd makes them only with the first pairing. */
async function ownName({ control, home }: RelayDeps): Promise<string> {
  const path = appKeysPath({ MONAD_HOME: home });
  const keys = keysOf(home) ?? ((await control.devices()).length === 0 ? ensureAppKeys(path) : undefined);
  if (!keys) {
    throw new Error(`${path}, which holds this computer's keys, is missing: put it back, or pair every phone again`);
  }
  return relayName(keys.signKey);
}

/** Behind a relay that runs: whether it is reached, and then what monadd and the person do with it. */
async function tellMonadd(deps: RelayDeps, put: Put): Promise<number> {
  const { terminal, control } = deps;
  const { target, host, port, address, addresses, elsewhere, before, left, again } = put;
  const say = (text: string): void => terminal.write(`${text}\n`);
  say("Asking the relay from this computer.");
  const answers = await askRelay(addresses, port, { forMs: deps.askForMs });
  const closed = answers.filter(({ why }) => why !== undefined);
  if (closed.length === answers.length) {
    say(whereItIsClosed(put, closed));
    return 1;
  }
  let told = await control.setRelay(address);
  // The first try can be a moment too early, and the next one comes by itself.
  for (const until = performance.now() + (deps.askForMs ?? 15_000); told.ok && performance.now() < until; told = await control.ways()) {
    if (!["trying", "unreachable"].includes(told.ways.relay?.state ?? "")) {
      break;
    }
    await Bun.sleep(1_000);
  }
  if (!told.ok) {
    say(whyNot(told));
    return 1;
  }
  const why = whyNoLine(told.ways.relay, put);
  say("");
  if (why !== undefined) {
    say(why);
    if (before === address) {
      say("monadd goes on trying.");
    } else {
      const back = await control.setRelay(before ?? null);
      say(!back.ok ? whyNot(back) : before === undefined ? "monadd calls no relay, as before." : put.movedFrom === undefined ? `monadd calls the relay at ${before} again, as before.` : afterMove(put));
    }
    say(`The relay on ${target} stays there, and monad relay uninstall ${target} takes it off. To try again, run: ${again}`);
    return 1;
  }
  if (elsewhere === undefined) {
    say(`The relay runs, and this computer reaches it at ${address}.`);
  } else {
    say(`The relay runs on ${target}, and a relay of monad's answers this computer at ${address}.`);
    say(`Whether that is the same one monad cannot tell, because ssh goes to ${elsewhere}. If ${host} led to another server until now, see that it leads to this one.`);
  }
  for (const { address: at, why } of closed) {
    say(
      `But not at ${at}, which the name leads to as well: ${why}. If this computer has no ${isIPv6(at) ? "IPv6" : "IPv4"}, that says nothing of the server. If it has, a phone can find that address closed too.`,
    );
  }
  for (const line of relayLine(told.ways)) {
    say(line);
  }
  if (/^[\d.]+$/.test(host)) {
    say(`${host} is a number and no name. Some mobile networks have trouble with that. With a name of your own that leads to it, run this again with --address <name>.`);
  }
  say(`After a restart of ${deps.comesBack.here} ${RESTART[deps.comesBack.by]}`);
  say("");
  if (told.ways.relay?.state === "nobody_paired") {
    say("No phone is paired with this computer yet, and none pairs through a relay. Run monad device expose --home, then monad device pair, with the phone in the same network.");
  }
  say(PHONE_STEPS.join("\n"));
  say("");
  if (left !== undefined) {
    say(`What monad put on ${left} is still there, and a relay there is open to everybody. Once your phones have heard of this one, take it off: monad relay uninstall ${left}`);
  }
  say("For another computer of yours, run the same there. Or run monad relay status there, which says its name, and here monad relay allow <name>.");
  return 0;
}

// ---------------------------------------------------------------- allow, uninstall, status

/** The server that a command is about: the one that it names, or the one that install used. */
function serverFor(deps: RelayDeps, flags: RelayFlags, command: string): string {
  const server = flags.server ?? readSaved(deps.home)?.server;
  if (server === undefined) {
    throw new Error(`monad relay ${command} needs the server, such as root@203.0.113.5: this computer has installed none`);
  }
  return server;
}

/** What monadd is to call for the relay there: what install noted, or what ssh and the look say. Undefined where nothing of that is known. */
async function addressThere(saved: Saved | undefined, ssh: Ssh, look: Look): Promise<string | undefined> {
  const host = saved === undefined ? await ssh.host() : relayPlace(saved.address)?.host;
  return host === undefined || look.port === undefined ? saved?.address : placeText(host, look.port);
}

export async function allowComputer(deps: RelayDeps, flags: RelayFlags): Promise<number> {
  const say = (text: string): void => deps.terminal.write(`${text}\n`);
  const { name } = flags;
  if (name === undefined) {
    throw new Error("monad relay allow needs the name of a computer. monad relay status prints it there");
  }
  const target = serverFor(deps, flags, "allow <name>");
  const ssh = deps.ssh(target);
  try {
    const look = await lookAt(deps, ssh, target);
    if (!look) {
      return 1;
    }
    if (look.relay !== "ours") {
      say(`There is no relay at ${target} that monad relay install made. Nothing was changed.`);
      return 1;
    }
    const address = await addressThere(await savedOf(deps.home, ssh), ssh, look);
    const next = `On that computer, run: monad device expose --relay ${address ?? "<host>:<port>"}`;
    if (look.computers.includes(name)) {
      say(`That computer may use the relay at ${target} already.\n${next}`);
      return 0;
    }
    say(
      `This lets the computer ${name} have a line at the relay at ${target}. Only who has the key of that computer can use the name. The relay starts anew for it, so the lines through it break for a few seconds.`,
    );
    const no = whyNoRights(look, target, deps.terminal.interactive);
    if (no !== undefined) {
      say(`${no}\nNothing was changed.`);
      return 1;
    }
    if (!(await agreed(deps, flags.yes, "allow"))) {
      return 1;
    }
    if (!(await change(deps, ssh, look, ["allow", name]))) {
      say("That did not work. Above is what the server said.");
      return 1;
    }
    say(next);
    return 0;
  } finally {
    await ssh.close();
  }
}

const CALLS_NONE_THEN = "monadd then calls no relay, and your phones reach this computer only at home or through Tailscale, where that is set up.";

/** Has monadd call no relay, and says so, or why not. */
async function callNone({ terminal, control, home }: RelayDeps): Promise<boolean> {
  const ended = await control.setRelay(null);
  if (!ended.ok) {
    terminal.write(`${whyNot(ended)}\n`);
    return false;
  }
  terminal.write("monadd calls no relay any more.\n");
  terminal.write(noWayLeft(readAppConfig(appConfigPath({ MONAD_HOME: home })) ?? null));
  return true;
}

/** For a server that is there no more: only this computer has something to take back. */
async function forgetServer(deps: RelayDeps, flags: RelayFlags, target: string, saved: Saved | undefined): Promise<number> {
  const say = (text: string): void => deps.terminal.write(`${text}\n`);
  if (saved === undefined) {
    say(`This computer has no note of ${target}, so there is nothing to forget. What monadd calls ends with monad device unexpose --relay.`);
    return 1;
  }
  const now = await deps.control.ways();
  if (!now.ok) {
    say(whyNot(now));
    return 1;
  }
  const isTheOne = now.ways.relay?.address === saved.address;
  say(`This computer forgets ${target}, and nothing is done there. If the server still runs, the relay on it does too, open to everybody.`);
  if (isTheOne) {
    say(CALLS_NONE_THEN);
  }
  if (!(await agreed(deps, flags.yes, "uninstall")) || (isTheOne && !(await callNone(deps)))) {
    return 1;
  }
  rmSync(savedPath(deps.home), { force: true });
  return 0;
}

export async function uninstallRelay(deps: RelayDeps, flags: RelayFlags): Promise<number> {
  const { terminal, control, home } = deps;
  const say = (text: string): void => terminal.write(`${text}\n`);
  const target = serverFor(deps, flags, "uninstall");
  const ssh = deps.ssh(target);
  try {
    if (flags.gone) {
      return await forgetServer(deps, flags, target, await savedOf(home, ssh));
    }
    const look = await lookAt(deps, ssh, target);
    if (!look) {
      say(
        (await savedOf(home, ssh))
          ? `If that server is gone for good: monad relay uninstall ${target} --gone has this computer forget it.`
          : "If that server is gone for good, monad device unexpose --relay is all that is left to do.",
      );
      return 1;
    }
    if (look.relay === "foreign" || look.relay === "foreign-folder") {
      say(`The ${look.relay === "foreign" ? "service monad-relay" : "folder /opt/monad-relay"} there was not made by monad relay install, so it stays as it is. Nothing was changed.`);
      return 1;
    }
    const keys = keysOf(home);
    const name = keys && relayName(keys.signKey);
    const rest = look.computers.filter((each) => each !== name);
    const isHere = name !== undefined && look.computers.includes(name);
    if (rest.length > 0 && !isHere && !flags.all) {
      say(`The relay at ${target} is not for this computer but for ${others(rest.length)}. --all takes it away for them too. Nothing was changed.`);
      return 1;
    }
    const now = await control.ways();
    const calls = now.ok ? now.ways.relay?.address : undefined;
    const saved = await savedOf(home, ssh);
    // The note can be of the port before, when the relay went to another one and was not reached there.
    const isTheOne = calls !== undefined && [saved?.address, await addressThere(saved, ssh, look)].includes(calls);
    const isThere = look.relay === "ours";
    const all = rest.length === 0 || flags.all;
    const no = isThere ? whyNoRights(look, target, terminal.interactive) : undefined;
    if (no !== undefined) {
      say(`${no}\nNothing was changed.`);
      return 1;
    }
    if (!isThere) {
      say(`There is no relay at ${target}.`);
    } else if (all) {
      say(
        `This takes the relay off ${target}: the service, the folder /opt/monad-relay with Bun in it, and the rule in ufw if monad made one.${rest.length > 0 ? ` It is there for ${others(rest.length)} too, which lose it.` : ""} The server itself stays, and goes on to cost what it costs: you end it at the provider.`,
      );
    } else {
      say(`This takes this computer off the relay at ${target}. It goes on for ${others(rest.length)}. --all takes it away for all of them.`);
    }
    if (isTheOne) {
      say(CALLS_NONE_THEN);
    }
    if ((isThere || isTheOne) && !(await agreed(deps, flags.yes, "uninstall"))) {
      return 1;
    }
    if (isThere && !(await change(deps, ssh, look, ["uninstall", all ? "all" : (name as string)]))) {
      say("That did not work. Above is what the server said. The same command can be run again.");
      return 1;
    }
    if (isTheOne) {
      if (!(await callNone(deps))) {
        return 1;
      }
    } else if (isThere && calls !== undefined && saved === undefined && readSaved(home)?.address !== calls) {
      // Where no note says whose address that is, the two can only be compared by what ssh says, and that is not always what phones are told.
      say(`monadd still calls the relay at ${calls}. If that is the one that was taken off here, monad device unexpose --relay ends that.`);
    }
    if (saved !== undefined) {
      rmSync(savedPath(home), { force: true });
    }
    return 0;
  } finally {
    await ssh.close();
  }
}

/** What can be seen from here, and with a server named also there. Only what answers now counts for 0. */
export async function relayStatus(deps: RelayDeps, flags: RelayFlags): Promise<number> {
  const { terminal, control, home } = deps;
  const say = (text: string): void => terminal.write(`${text}\n`);
  const now = await control.ways();
  if (!now.ok) {
    say(whyNot(now));
    return 1;
  }
  // Made here where there is none: whoever wants to let this computer in asks for it with this.
  const name = await ownName(deps);
  say(`This computer's name at a relay: ${name}`);
  const saved = readSaved(home);
  const address = now.ways.relay?.address ?? saved?.address;
  let answers = false;
  if (now.ways.relay === undefined) {
    say("monadd calls no relay.");
  }
  for (const line of relayLine(now.ways)) {
    say(line);
  }
  const place = address === undefined ? undefined : relayPlace(address);
  if (place) {
    const asked = await askRelay(await addressesOf(place.host), place.port, { forMs: deps.askForMs ?? 0 });
    answers = asked.some(({ why }) => why === undefined);
    for (const { address: at, why } of asked) {
      say(why === undefined ? `From this computer a relay of monad's answers at ${placeText(at, place.port)}.` : `From this computer no relay answers at ${placeText(at, place.port)}: ${why}.`);
    }
    if (asked.length === 0) {
      say(`The name ${place.host} cannot be looked up.`);
    }
  }
  if (flags.server === undefined) {
    say(saved ? `What the server itself says: monad relay status ${saved.server}` : "monad relay install me@server makes a server of yours one.");
    return answers ? 0 : 1;
  }
  const ssh = deps.ssh(flags.server);
  try {
    const look = await lookAt(deps, ssh, flags.server);
    if (!look) {
      return 1;
    }
    if (look.relay !== "ours") {
      say(`At ${flags.server} (${look.name}) there is no relay that monad relay install made.`);
      return 1;
    }
    say(`At ${flags.server} (${look.name}) the service monad-relay is ${look.state ?? "not known"}, on port ${look.port ?? "none"}, for:`);
    for (const each of look.computers) {
      say(`  ${each}${each === name ? "  (this computer)" : ""}`);
    }
    if (look.text !== RELAY_SHA256 || !look.hasBun) {
      say(`It is not the relay that this monad would put there. To renew it: monad relay install ${flags.server}`);
    }
    return answers && look.state === "active" ? 0 : 1;
  } finally {
    await ssh.close();
  }
}

// ---------------------------------------------------------------- the command

const isCommand = (word: string): word is keyof typeof COMMANDS => Object.hasOwn(COMMANDS, word);

export function relayUsage(): string {
  return [
    "Usage: monad relay <command>",
    "",
    "  install <me@server>         make a rented server with Debian or Ubuntu your relay, with your own ssh. Run",
    "          [--port N]          once more it renews the relay, and from another computer it adds that one.",
    "          [--address <host>]  It asks first. --address is what phones are told, where ssh goes another way",
    "  install --show              print the script that it runs on the server, and do nothing",
    "  status [me@server]          how the relay stands from here, and with a server named also there",
    "  allow <name> [me@server]    let one more computer use it, by the name that status says there",
    "  uninstall [me@server]       take it off the server again. Where other computers use it too, only this one",
    "            [--all]           goes, unless you pass --all. --gone is for a server that is there no more: then",
    "            [--gone]          only this computer forgets it",
    "  --allow <name> [--port N]   run a relay here, until you end it, for the computers that you name",
    "",
    "--yes answers the question of install, allow and uninstall.",
  ].join("\n");
}

const COMMANDS = { install: installRelay, status: relayStatus, allow: allowComputer, uninstall: uninstallRelay };

export async function cmdRelayServer(argv: string[]): Promise<number> {
  const [command = "", ...rest] = argv;
  if (!isCommand(command) || rest.includes("--help") || rest.includes("-h")) {
    process.stdout.write(`${relayUsage()}\n`);
    return 0;
  }
  if (command === "install" && rest.includes("--show")) {
    // All of it, before this ends: a pipe takes less at once.
    await new Promise<void>((resolve) => process.stdout.write(serverScript(), () => resolve()));
    return 0;
  }
  const flags = parseRelayServerFlags(command, rest);
  const terminal = processTerminal();
  const open = new Set<Ssh>();
  const home = monadStateDir();
  // However this is ended, the shared connection is not to outlive it: any program of this user could go on with it at the server.
  const end = (code: number): void => {
    void Promise.all([...open].map((ssh) => ssh.close())).finally(() => process.exit(code));
  };
  process.once("SIGTERM", () => end(143));
  // The window was closed, so there is nobody to tell.
  process.once("SIGHUP", () => end(129));
  // While a question is open, Ctrl-C is an answer to that.
  terminal.onInterrupt(() => {
    terminal.write(`\nStopped.${command === "install" ? ` To go on, run the same again. To have nothing left of it on the server, run monad relay uninstall ${flags.server}.` : ""}\n`);
    end(130);
  });
  const control = daemonPairingControl(await ensureDaemon());
  return await COMMANDS[command](
    {
      terminal,
      control,
      home,
      ssh(target) {
        const ssh = new Ssh(target, terminal.interactive);
        open.add(ssh);
        return ssh;
      },
      // A test's server is this computer.
      isPublic: process.env.MONAD_APP_TEST === "1" ? (address) => address === "127.0.0.1" || address === "::1" : isPublic,
      comesBack: comesBackHere(),
    },
    flags,
  );
}
