import { isIPv6 } from "node:net";
import { appConfigPath, monadStateDir, readAppConfig } from "@aaroncx/engine";
import { type DeviceSummary, RELAY_PORT, relayName, relayPlace, type WaysResponse } from "@aaroncx/protocol";
import { RELAY_NAME } from "@aaroncx/protocol/relay";
import { daemonPairingControl } from "./app-control.ts";
import { ensureDaemon } from "./daemon.ts";
import { noWayLeft } from "./expose.ts";
import { addressesOf, type Asked, askRelay, isPublic, isSameHost, placeText } from "./relay-ask.ts";
import { forgetSaved, hostOf, type Note, othersThan, readNote, type Saved, savedOf, savedOnes, uninstalls, writeNote } from "./relay-note.ts";
import { ANSWERED_BEFORE, howOrdered, orderRelay, portsText, withoutTerminal } from "./relay-order.ts";
import { clipboardProgram, feed, pastedScript, sayOfScript, toTerminal } from "./relay-paste.ts";
import {
  type Answering,
  agreed,
  endingOf,
  haveItCalled,
  isHost,
  keysOf,
  MONADD_CALLS,
  openAtProvider,
  openToAll,
  ownName,
  publicPlace,
  type RelayDeps,
  USUAL_PORT,
} from "./relay-reach.ts";
import { BUN_VERSION, type Look, parseLook, RELAY_SHA256, remoteCommand, type Rights, serverScript } from "./relay-server.ts";
import { callOnly, callsOf, isSilent, moveText, ONE_ONLY, type RelayMove, relayLines, relayMove, whatStays, whoHeard, whoLoses, whyNot } from "./relay-way.ts";
import { isSshTarget, Ssh } from "./ssh.ts";
import { isUsualStateDir } from "./starter.ts";
import { starterHere, starterInUse } from "./starters.ts";
import { processTerminal } from "./terminal.ts";

/**
 * `monad relay install me@server`, `status`, `allow` and `uninstall` (decision record 0023, "A server by one command"): a relay on a rented
 * server with the person's own ssh. What is done there is one script (relay-server.sh); here is what the person reads before it, and what is
 * true behind it. Without a server `install` leads through the order of one that needs no ssh (relay-order.ts). The relay itself is
 * `monad relay --allow` (relay.ts).
 */

export interface RelayFlags {
  server?: string;
  name?: string;
  address?: string;
  port?: number;
  yes: boolean;
  all: boolean;
  /** The server is there no more, so only this computer has something to take back. */
  gone?: true;
  /** Only print the start script for the order of a server. */
  paste?: true;
  /** More computers that are to have a line at the relay, besides this one. */
  allow?: string[];
}

/** The first of these that is free on the server is the relay's: most networks let the first one out. */
const PORTS = [USUAL_PORT, RELAY_PORT];
/** Bun packed and unpacked, and some room. */
const NEEDS_MB = 300;
const OLDEST_SYSTEMD = 239;
const BY_HAND = 'monad\'s README says how to do it by hand, under "A relay by hand".';
const NAME_WANTED = "the name of a computer, as monad relay status prints it there: m- and 32 letters and digits";

// ---------------------------------------------------------------- what the person types

export function parseRelayServerFlags(command: string, argv: readonly string[]): RelayFlags {
  const flags: RelayFlags = { yes: false, all: false };
  const takes = (flag: string): boolean => flag === "--yes" || flag === "-y" || (command === "install" ? ["--address", "--port", "--paste", "--allow"] : command === "uninstall" ? ["--all", "--gone"] : []).includes(flag);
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
    } else if (arg === "--paste") {
      flags.paste = true;
    } else if (arg === "--allow") {
      const name = argv[++i] ?? "";
      if (!RELAY_NAME.test(name)) {
        throw new Error(`--allow needs ${NAME_WANTED}`);
      }
      flags.allow = [...(flags.allow ?? []), name];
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
        throw new Error(`monad relay allow needs ${NAME_WANTED}`);
      }
      flags.name = arg;
    } else if (flags.server === undefined && isSshTarget(arg)) {
      flags.server = arg;
    } else {
      throw new Error(`monad relay ${command} takes one server, such as root@203.0.113.5, the way that ssh takes it`);
    }
  }
  if (flags.paste && (flags.server !== undefined || flags.address !== undefined || flags.yes)) {
    throw new Error("--paste prints a start script for a server that is still to be ordered, and does nothing else. It goes with --port and --allow alone");
  }
  if (flags.allow && flags.server === undefined && flags.address !== undefined) {
    throw new Error("--allow names another computer while a server is made the relay, and behind --address is one that is there already. A relay that runs learns one by monad relay allow <name>");
  }
  return flags;
}

// ---------------------------------------------------------------- the server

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

// ---------------------------------------------------------------- install

const others = (count: number): string => (count === 1 ? "one other computer" : `${count} other computers`);

/** A relay that is to be put on a server, or was. */
interface Put {
  look: Look;
  /** Whom ssh calls. */
  target: string;
  /** Where phones are to find it, and the addresses that this leads to. */
  host: string;
  port: number;
  /** Other computers that the person named. */
  allow: string[];
  address: string;
  addresses: string[];
  /** Where ssh goes, when nothing says that this is the same server. */
  elsewhere?: string;
  /** What monadd calls now: the present relay, and the one from before that. */
  before?: string;
  beforeThat?: string;
  /** What becomes of these. */
  move: RelayMove;
  /** The present one was this same relay, at the port that it had until now. */
  movedFrom?: number;
  /** The same, at the same port, and only by another name. */
  isRenamed: boolean;
  /** The other servers that install was at, the last one first. What it put there stays until somebody ends it. */
  left: Saved[];
  /** Install was at this server before. */
  isKnown: boolean;
  /** The command, to run it once more. */
  again: string;
  /** Notes where the relay is, for the commands that come later. */
  keep(): void;
}

/** What the person reads before the yes. */
function plan(
  { look, host, port, allow, target, mine, before, move, isRenamed, left, isKnown, elsewhere, onlyIPv6 }: Omit<Put, "address" | "addresses" | "movedFrom" | "again" | "keep"> & {
    mine: boolean;
    onlyIPv6: boolean;
  },
  ways: WaysResponse,
  devices: readonly DeviceSummary[],
): string {
  const there = look.computers.length - (mine ? 1 : 0);
  const more = allow.filter((each) => !look.computers.includes(each));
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
    ...(more.length === 0 ? [] : [`  give a line there to ${more.join(" and ")} too, as you named them`]),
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
    MONADD_CALLS,
    ...(before === undefined || before === placeText(host, port)
      ? []
      : [
          ...(before === move.keeps
            ? moveText(ways, move, devices)
            : isRenamed
              ? [`It calls the relay at ${before} now. That is this same one by another name, so a phone that knows it by that goes on finding this computer there.`]
              : devices.length === 0
                ? [`It calls the relay at ${before} now, and will not any more. No phone is paired that could know that one.`]
                : [
                    `It calls the relay at ${before} now, and will not any more. A phone that is out at this moment does not find this computer until it is at home or in Tailscale once, because it hears of the new one only there.`,
                    ...(move.keeps === undefined ? [] : [`It goes on calling the old relay at ${move.keeps}, so a phone that has heard of no later one finds it there${isSilent(ways.relayBefore) ? " once that one answers again" : ""}.`]),
                  ]),
          ...(left.length === 0 && !isKnown ? ["If that one is on another server, it goes on running there until you stop it."] : []),
        ]),
    ...left.map((one, index) => endingOf(one, index === 0).now),
    "",
    ...openToAll(`port ${port}`),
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
    `  Your provider's: ${openAtProvider(`port ${port}`)}`,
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
function afterMove({ port, movedFrom, beforeThat }: Put): string {
  const now = `monadd still calls port ${movedFrom} of the server, and the relay is at port ${port} now.`;
  return beforeThat === undefined
    ? `${now} So no phone gets through from outside until monadd reaches it there.`
    : `${now} So no phone gets through that one until monadd reaches it there. The old relay at ${beforeThat} is called as before.`;
}

/** As `monad daemon install` has it on this computer, or could have it. */
function comesBackHere(): RelayDeps["comesBack"] {
  const starter = isUsualStateDir() ? starterHere() : undefined;
  return { by: starterInUse() ? "at-sign-in" : starter ? "can-install" : "by-hand", here: starter?.here ?? "this computer" };
}

export async function installRelay(deps: RelayDeps, flags: RelayFlags): Promise<number> {
  const { terminal, control, home } = deps;
  const say = (text: string): void => terminal.write(`${text}\n`);
  const target = flags.server;
  if (target === undefined) {
    return await orderRelay(deps, { ports: flags.port === undefined ? PORTS : [flags.port], port: flags.port, allow: flags.allow ?? [], address: flags.address, yes: flags.yes }, (server) =>
      installRelay(deps, { ...flags, server }),
    );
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
    const [note, saved] = [readNote(home), await savedOf(home, ssh)];
    const named = flags.address ?? (saved?.named ? relayPlace(saved.address)?.host : undefined);
    const host = named ?? sshHost;
    const other = `monad relay install ${target} --address <address>`;
    const where = isHost(host)
      ? await publicPlace(host, deps.isPublic, `If the server has a public address too, name it: ${other}`)
      : { why: `"${host}" is a name that your ssh knows and a phone does not. Name the server's public address: ${other}` };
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
    const look = await lookAt(deps, ssh, target, [...new Set([...PORTS, ...(flags.port === undefined ? [] : [flags.port])])]);
    if (!look) {
      return 1;
    }
    const no = whyNotThere(look, target, terminal.interactive);
    if (no !== undefined) {
      say(`${no}\nNothing was changed.`);
      return 1;
    }
    const port = flags.port === undefined || flags.port === look.port || !look.taken.includes(flags.port) ? (flags.port ?? look.use) : undefined;
    if (port === undefined) {
      say(`Another program on that server uses port ${flags.port ?? PORTS.join(" and ")} already. Name a free one with --port.\nNothing was changed.`);
      return 1;
    }
    const address = placeText(host, port);
    const sshAddresses = sshHost === host ? where.addresses : await addressesOf(sshHost);
    const keys = keysOf(home);
    const own = keys && relayName(keys.signKey);
    const allow = [...new Set(flags.allow)].filter((each) => each !== own);
    const at = look.relay === "ours" ? await addressThere(saved, ssh, look) : undefined;
    const devices = now.ways.relay === undefined ? [] : await control.devices();
    const move = relayMove(now.ways, devices, address, (other) => other === saved?.address || other === at);
    if (move.isOlder && move.keeps !== undefined) {
      say(`${ONE_ONLY}\nNothing was changed.`);
      return 1;
    }
    const before = now.ways.relay?.address;
    const elsewhere = sshAddresses.some((each) => where.addresses.includes(each)) ? undefined : sshHost;
    const others = othersThan(note, saved);
    const noted: Saved = { server: target, address, ...(named === undefined ? {} : { named: true }) };
    const put: Put = {
      look,
      target,
      host,
      port,
      allow,
      address,
      addresses: where.addresses,
      elsewhere,
      before,
      beforeThat: now.ways.relayBefore?.address,
      move,
      movedFrom: before !== undefined && before === at && look.port !== port ? look.port : undefined,
      isRenamed: before !== undefined && before === at && look.port === port && elsewhere === undefined,
      // For a server that is the present one already nothing of this is new.
      left: note.saved && others.includes(note.saved) ? others : [],
      isKnown: saved !== undefined,
      again: `monad relay install ${target}${flags.address === undefined ? "" : ` --address ${host}`}${allow.map((each) => ` --allow ${each}`).join("")}`,
      keep: () => writeNote(home, { saved: noted, before: others[0] }),
    };
    const mine = own !== undefined && look.computers.includes(own);
    say(`\n${plan({ ...put, mine, onlyIPv6: where.addresses.every(isIPv6) }, now.ways, devices)}`);
    if (!(await agreed(deps, flags.yes, "install"))) {
      return 1;
    }
    const computer = await ownName(deps);
    // The first one before the server is touched: uninstall finds its way there then, also when this breaks off. Any other one only when
    // monadd calls this relay: until then the note is of the one that it does call.
    if (note.saved === undefined) {
      writeNote(home, { ...note, saved: noted });
    }
    if (!(await change(deps, ssh, look, ["install", String(port), computer, ...allow]))) {
      say(`That did not work. Above is what the server said. The same command can be run again, and monad relay uninstall ${target} makes sure that nothing is left there.`);
      return 1;
    }
    return await tellMonadd(deps, put);
  } finally {
    await ssh.close();
  }
}

/** Behind a relay that runs: whether it is reached, and then what monadd and the person do with it. */
async function tellMonadd(deps: RelayDeps, put: Put): Promise<number> {
  const { target, host, port, allow, address, addresses, elsewhere, before, beforeThat, move, left, again, keep } = put;
  const say = (text: string): void => deps.terminal.write(`${text}\n`);
  say("Asking the relay from this computer.");
  const answers = await askRelay(addresses, port, { forMs: deps.askForMs });
  const closed = answers.filter(({ why }) => why !== undefined);
  if (closed.length === answers.length) {
    say(whereItIsClosed(put, closed));
    return 1;
  }
  const words: Answering["words"] = {
    runs:
      elsewhere === undefined
        ? [`The relay runs, and this computer reaches it at ${address}.`]
        : [
            `The relay runs on ${target}, and a relay of monad's answers this computer at ${address}.`,
            `Whether that is the same one monad cannot tell, because ssh goes to ${elsewhere}. If ${host} led to another server until now, see that it leads to this one.`,
          ],
    refused: `A relay of monad's answers at ${address}, but it does not let this computer in. So it is not the one that was just put on ${target}: ${host} leads to another server.`,
    back: before !== undefined && put.movedFrom !== undefined ? afterMove(put) : undefined,
    again: `The relay on ${target} stays there, and monad relay uninstall ${target} takes it off. To try again, run: ${again}`,
    byName: `monad relay install ${target} --address <name>`,
    left: left.map((one, index) => endingOf(one, index === 0).after),
    next: [
      ...(allow.length === 0 ? [] : [`On each computer that you named with --allow, run: monad device expose --relay ${address}`]),
      "For another computer of yours, run the same there. Or run monad relay status there, which says its name, and here monad relay allow <name>.",
    ],
  };
  return await haveItCalled(deps, { address, answers, before, beforeThat, move, keep, words });
}

// ---------------------------------------------------------------- allow, uninstall, status

/** What is behind most that cannot be done for a server whose relay came by the start script. */
const neverThere = (host: string): string => `monad never signed in to your server at ${host}, because its relay came there by the start script in the order.`;

/** What a command takes for a server that install noted. Without a name for ssh that is its address, which goes with --gone. */
const nameOf = (one: Saved): string => one.server ?? hostOf(one);

/** A server that was ordered beside those that install noted, and whose relay never answered. One of these by another name is none. */
async function openOrder(note: Note): Promise<string | undefined> {
  const [host, relays] = [note.ordered?.host, savedOnes(note)];
  if (host === undefined || relays.length === 0) {
    return undefined;
  }
  return (await Promise.all(relays.map((one) => isSameHost(hostOf(one), host)))).includes(true) ? undefined : host;
}

const forgetOrder = (host: string): string => `To have this computer forget that one: monad relay uninstall ${host} --gone`;

/** The server that a command is about: the one that it names, or the one that install used. `without` is what a person does who has no ssh to it. */
function serverFor(deps: RelayDeps, flags: RelayFlags, command: string, without: (host: string) => string): string {
  const { saved, ordered } = flags.server === undefined ? readNote(deps.home) : {};
  const server = flags.server ?? saved?.server;
  if (server !== undefined) {
    return server;
  }
  const host = saved ? hostOf(saved) : ordered?.host;
  throw new Error(host === undefined ? `monad relay ${command} needs the server, such as root@203.0.113.5: this computer has installed none` : `${neverThere(host)} ${without(host)}`);
}

/** What monadd is to call for the relay there: what install noted, or what ssh and the look say. Undefined where nothing of that is known. */
async function addressThere(saved: Saved | undefined, ssh: Ssh, look: Look): Promise<string | undefined> {
  const host = saved === undefined ? await ssh.host() : hostOf(saved);
  return host === undefined || look.port === undefined ? saved?.address : placeText(host, look.port);
}

export async function allowComputer(deps: RelayDeps, flags: RelayFlags): Promise<number> {
  const say = (text: string): void => deps.terminal.write(`${text}\n`);
  const { name } = flags;
  if (name === undefined) {
    throw new Error("monad relay allow needs the name of a computer. monad relay status prints it there");
  }
  const target = serverFor(
    deps,
    flags,
    "allow <name>",
    (host) =>
      `So it can let nobody in there. If you can sign in there with ssh: monad relay allow ${name} root@${host}. Without ssh the name has to be in the start script: monad relay install --allow ${name} leads through the order of another server that knows both computers, and then you delete this one at the provider`,
  );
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

/** What is true once monadd no longer calls the relay that `isTheOne` names, in words for the person before the yes, and what makes it so. */
async function endOf(deps: RelayDeps, ways: WaysResponse, isTheOne: (address: string) => boolean): Promise<{ text: string[]; run(): Promise<boolean> } | undefined> {
  const calls = callsOf(ways);
  if (!calls.some(isTheOne)) {
    return undefined;
  }
  const stays = calls.find((address) => !isTheOne(address));
  if (stays === undefined) {
    return { text: [CALLS_NONE_THEN], run: () => callNone(deps) };
  }
  const isOld = stays === ways.relay?.address;
  return {
    text: [`monadd then calls only the relay at ${stays}${isOld ? "" : ", the one from before, which is the present one again"}.`, ...whatStays(ways, stays), ...whoLoses(ways, await deps.control.devices(), stays)],
    run: async () => (await callOnly(deps, ways, stays)) !== undefined,
  };
}

/** For a server that is there no more: only this computer has something to take back. */
async function forgetServer(deps: RelayDeps, flags: RelayFlags): Promise<number> {
  const say = (text: string): void => deps.terminal.write(`${text}\n`);
  const note = readNote(deps.home);
  const [order, [present, before]] = [await openOrder(note), savedOnes(note)];
  if (flags.server === undefined && present && (before || order !== undefined)) {
    say(`This computer has a note of ${before && order !== undefined ? "three" : "two"} servers, so name the one that is gone. Nothing was changed.`);
    say(`For the one with the relay at ${present.address}: monad relay uninstall ${nameOf(present)} --gone`);
    if (before) {
      say(`For the one from before, with the relay at ${before.address}: monad relay uninstall ${nameOf(before)} --gone`);
    }
    if (order !== undefined) {
      say(`For the one that you ordered, whose relay monadd does not call yet: monad relay uninstall ${order} --gone`);
    }
    return 1;
  }
  const target = flags.server ?? (present ? nameOf(present) : note.ordered?.host);
  if (target === undefined) {
    throw new Error("monad relay uninstall needs the server, such as root@203.0.113.5: this computer has installed none");
  }
  const host = target.split("@").at(-1) as string;
  const relays = savedOnes(note);
  // ssh is asked only where it has to say what its name for a server means. Who has a server without ssh may have none.
  const saved = relays.find((one) => one.server === target) ?? relays.find((one) => hostOf(one) === host) ?? (host === order ? undefined : await savedAs(deps, target));
  if (saved === undefined && note.ordered?.host !== host) {
    say(`This computer has no note of ${target}, so there is nothing to forget. What monadd calls ends with monad device unexpose --relay.`);
    return 1;
  }
  const now = await deps.control.ways();
  if (!now.ok) {
    say(whyNot(now));
    return 1;
  }
  // monadd can call the relay of an order already, where somebody ended the command before that was noted.
  const end = await endOf(deps, now.ways, (address) => (saved ? address === saved.address : relayPlace(address)?.host === host));
  say(`This computer forgets ${target}, and nothing is done there. If the server still runs, the relay on it does too, open to everybody.`);
  end?.text.forEach(say);
  if (!(await agreed(deps, flags.yes, "uninstall")) || (end && !(await end.run()))) {
    return 1;
  }
  const isOrdered = note.ordered !== undefined && (await isSameHost(saved ? hostOf(saved) : host, note.ordered.host));
  const [stays, old] = saved ? othersThan(note, saved) : relays;
  writeNote(deps.home, { saved: stays, before: old, ordered: isOrdered ? undefined : note.ordered });
  return 0;
}

/** What install noted of a server, by a name that ssh has for it. */
async function savedAs(deps: RelayDeps, target: string): Promise<Saved | undefined> {
  const ssh = deps.ssh(target);
  try {
    return await savedOf(deps.home, ssh);
  } finally {
    await ssh.close();
  }
}

export async function uninstallRelay(deps: RelayDeps, flags: RelayFlags): Promise<number> {
  const { terminal, control, home } = deps;
  const say = (text: string): void => terminal.write(`${text}\n`);
  if (flags.gone) {
    return await forgetServer(deps, flags);
  }
  const note = flags.server === undefined ? readNote(home) : {};
  const order = await openOrder(note);
  const isAnother = order === undefined ? "" : `. The server that you ordered, ${order}, is another one. ${forgetOrder(order)}`;
  if (note.saved && note.before) {
    const how = [note.saved, note.before].filter(({ server }) => server === undefined).map((one) => `. ${neverThere(hostOf(one))} Delete it at the provider, and then run: ${uninstalls(one)}`);
    throw new Error(
      `monad relay uninstall needs the server, because there are two: ${nameOf(note.saved)}, where this computer's relay is now, and ${nameOf(note.before)}, where it was before${how.join("")}${isAnother}`,
    );
  }
  const target = serverFor(
    deps,
    flags,
    "uninstall",
    (host) =>
      `So it can take nothing off there. Delete that server at the provider, which ends the relay and what the server costs, and then run: monad relay uninstall ${host} --gone. If you can sign in there with ssh and want to keep the server: monad relay uninstall root@${host}${isAnother}`,
  );
  const ssh = deps.ssh(target);
  try {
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
    const saved = await savedOf(home, ssh);
    // The note can be of the port before, when the relay went to another one and was not reached there.
    const here = [saved?.address, await addressThere(saved, ssh, look)];
    const end = now.ok ? await endOf(deps, now.ways, (address) => here.includes(address)) : undefined;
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
    // Such a provider keeps the script, and where that runs is not to be seen from here.
    if (isThere && all && saved !== undefined && saved.server === undefined) {
      say("If the provider runs the start script at each start of the server, and not only at the first, take it out of the server's settings there first. Or the relay is back after the next restart.");
    }
    end?.text.forEach(say);
    if (order !== undefined) {
      say(`This is not about the server that you ordered, ${order}. ${forgetOrder(order)}`);
    }
    if ((isThere || end) && !(await agreed(deps, flags.yes, "uninstall"))) {
      return 1;
    }
    if (isThere && !(await change(deps, ssh, look, ["uninstall", all ? "all" : (name as string)]))) {
      say("That did not work. Above is what the server said. The same command can be run again.");
      return 1;
    }
    if (end) {
      if (!(await end.run())) {
        return 1;
      }
    } else if (isThere && now.ok && saved === undefined) {
      const noted = savedOnes(readNote(home)).map(({ address }) => address);
      const [other, ...more] = callsOf(now.ways).filter((address) => !noted.includes(address));
      // Where no note says whose address that is, the two can only be compared by what ssh says, and that is not always what phones are told.
      if (other !== undefined) {
        say(
          more.length === 0
            ? `monadd still calls the relay at ${other}. If that is the one that was taken off here, monad device unexpose --relay${now.ways.relayBefore ? ` ${other}` : ""} ends that.`
            : `monadd still calls the relays at ${other} and ${more[0]}. If one of them was taken off here, monad device unexpose --relay with its address ends that.`,
        );
      }
    }
    if (saved !== undefined) {
      forgetSaved(home, saved);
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
  const { saved, ordered } = readNote(home);
  const address = now.ways.relay?.address ?? saved?.address;
  let answers = false;
  if (now.ways.relay === undefined) {
    say("monadd calls no relay.");
  }
  relayLines(now.ways).forEach(say);
  // How the old one stands is said above, and it is to go: what counts here is the present one.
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
  if (now.ways.relayBefore) {
    whoHeard(now.ways, await control.devices(), home).forEach(say);
  }
  if (flags.server === undefined) {
    if (saved === undefined) {
      say("monad relay install makes a server of yours one.");
    } else if (saved.server !== undefined) {
      say(`What the server itself says: monad relay status ${saved.server}`);
    } else {
      const more = answers || address !== saved.address ? " " : `\n${ANSWERED_BEFORE}\n`;
      say(`${neverThere(hostOf(saved))} So this is all that can be seen from here.${more}If you can sign in there with ssh, it says more: monad relay status root@${hostOf(saved)}`);
    }
    if (ordered !== undefined) {
      say(`The relay of the server that you ordered, ${ordered.host}, ${await howOrdered(deps, ordered, now.ways.relay?.address)}. monad relay install goes on with it.`);
    }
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
    "  install [--allow <name>]    make a small server in the internet your relay. It asks whether you have one that",
    "                              you reach with ssh, and leads through the order of one if not, without ssh.",
    "                              With another server than before, monadd calls both relays until you uninstall one",
    "  install <me@server>         do it on a rented server with Debian or Ubuntu, with your own ssh. Run",
    "          [--port N]          once more it renews the relay, and from another computer it adds that one.",
    "          [--address <host>]  It asks first. --address is what phones are told, where ssh goes another way.",
    "          [--allow <name>]    --allow adds one more computer of yours too, by the name that status says there",
    "  install --show              print the script that it runs on the server, and do nothing",
    "  install --paste             print the start script for the order of a server that needs no ssh: the field is",
    "          [--port N]          called \"User data\", \"Startup script\" or \"Cloud-init\". Nothing in it is secret.",
    "          [--allow <name>]    --allow puts one more computer of yours into it, by the name that status says there",
    "  install --address <host>    find the relay on a server that was ordered with that script, and have monadd",
    "          [--port N]          call it. It asks first",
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

/** All of it, before this ends: a pipe takes less at once. */
const print = async (text: string): Promise<void> => {
  await new Promise<void>((resolve) => process.stdout.write(text, () => resolve()));
};

/** The script goes to where the person wants it, by a pipe or into a file, and nothing else with it: what there is to say goes to the terminal. */
async function printStartScript(home: string, { port, allow = [] }: RelayFlags): Promise<number> {
  const ports = port === undefined ? PORTS : [port];
  // Only for a computer that has no name yet somebody has to know whether a phone is paired with it.
  const keys = keysOf(home);
  const name = keys ? relayName(keys.signKey) : await ownName({ home, control: daemonPairingControl(await ensureDaemon()) });
  const script = pastedScript(ports, [...new Set([name, ...allow])]);
  await print(script);
  process.stderr.write(`${sayOfScript(script, portsText(ports))}
Once the server is there, this finds its relay and has your phones use it: monad relay install --address <address>${port === undefined ? "" : ` --port ${port}`}
`);
  return 0;
}

export async function cmdRelayServer(argv: string[]): Promise<number> {
  const [command = "", ...rest] = argv;
  if (!isCommand(command) || rest.includes("--help") || rest.includes("-h")) {
    process.stdout.write(`${relayUsage()}\n`);
    return 0;
  }
  if (command === "install" && rest.includes("--show")) {
    await print(serverScript());
    return 0;
  }
  const flags = parseRelayServerFlags(command, rest);
  const home = monadStateDir();
  if (flags.paste) {
    return await printStartScript(home, flags);
  }
  const terminal = processTerminal();
  if (command === "install" && !terminal.interactive && flags.server === undefined && flags.address === undefined) {
    terminal.write(withoutTerminal(flags));
    return 1;
  }
  const open = new Set<Ssh>();
  // The command names it, or the person does at a question.
  let { server } = flags;
  // However this is ended, the shared connection is not to outlive it: any program of this user could go on with it at the server.
  const end = (code: number): void => {
    void Promise.all([...open].map((ssh) => ssh.close())).finally(() => process.exit(code));
  };
  process.once("SIGTERM", () => end(143));
  // The window was closed, so there is nobody to tell.
  process.once("SIGHUP", () => end(129));
  // While a question is open, Ctrl-C is an answer to that.
  terminal.onInterrupt(() => {
    const undo = server === undefined ? "" : ` To have nothing left of it on the server, run monad relay uninstall ${server}.`;
    terminal.write(`\nStopped.${command === "install" ? ` To go on, run the same again.${undo}` : ""}\n`);
    end(130);
  });
  const control = daemonPairingControl(await ensureDaemon());
  const clipboard = clipboardProgram();
  return await COMMANDS[command](
    {
      terminal,
      control,
      home,
      ssh(target) {
        server = target;
        const ssh = new Ssh(target, terminal.interactive);
        open.add(ssh);
        return ssh;
      },
      // A test's server is this computer.
      isPublic: process.env.MONAD_APP_TEST === "1" ? (address) => address === "127.0.0.1" || address === "::1" : isPublic,
      comesBack: comesBackHere(),
      copyHere: clipboard && ((text) => feed(clipboard, text)),
      copyThere: (text) => toTerminal(terminal.write, text),
    },
    flags,
  );
}
