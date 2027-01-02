import { isIPv6 } from "node:net";
import { relayHereNote, relayHerePath } from "@aaroncx/engine";
import { RELAY_PORT, relayName, relayPlace } from "@aaroncx/protocol";
import { addressesOf, type Asked, askRelay, placeText } from "./relay-ask.ts";
import { allowHere, installHere, isAboutHere, statusHere, uninstallHere } from "./relay-here.ts";
import {
  addressOf,
  addressTaken,
  allIn,
  called,
  forget,
  hereIsRefused,
  hostIn,
  hostOf,
  howToEnd,
  isOnePlace,
  isOnThisMac,
  isOtherNow,
  isPlaced,
  isSeen,
  namedFor,
  nameOf,
  namesake,
  noteRelay,
  openOrder,
  type Ordered,
  perhapsMoved,
  placeOf,
  readNote,
  type Saved,
  savedOf,
  savedOnes,
  seenAt,
  serversIn,
  whichOfTwo,
  writeNote,
} from "./relay-note.ts";
import { ANSWERED_BEFORE, howOrdered, orderRelay } from "./relay-order.ts";
import {
  type Answering,
  aNumber,
  agreed,
  endOf,
  haveItCalled,
  isHost,
  isThisHome,
  isTooOld,
  keysOf,
  MONADD_CALLS,
  type Moving,
  movingTo,
  openAtProvider,
  openToAll,
  ownName,
  publicPlace,
  type RelayDeps,
  USUAL_PORT,
  whatChanges,
} from "./relay-reach.ts";
import { BUN_VERSION, type Look, parseLook, RELAY_SHA256, remoteCommand, type Rights, serverScript } from "./relay-server.ts";
import { callsOf, isSilent, relayLines, stands, whoHeard, whyNot } from "./relay-way.ts";
import type { Ssh } from "./ssh.ts";

/**
 * `monad relay install me@server`, `status`, `allow` and `uninstall` (decision record 0023, "A server by one command"): a relay on a rented
 * server with the person's own ssh. What is done there is one script (relay-server.sh); here is what the person reads before it, and what is
 * true behind it. Without a server `install` leads through the order of one that needs no ssh (relay-order.ts). What the person types is read in
 * relay-command.ts, a relay on this Mac in place of a server is in relay-here.ts, and the relay itself is `monad relay --allow` (relay.ts).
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
  /** No server: the relay on this Mac (relay-here.ts). */
  here?: true;
  /** More computers that are to have a line at the relay, besides this one. */
  allow?: string[];
}

/** The first of these that is free on the server is the relay's: most networks let the first one out. */
export const PORTS = [USUAL_PORT, RELAY_PORT];
/** Bun packed and unpacked, and some room. */
const NEEDS_MB = 300;
const OLDEST_SYSTEMD = 239;
const BY_HAND = 'monad\'s README says how to do it by hand, under "A relay by hand".';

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
  /** What the note has of this server, where nothing but the name says that it is this one. */
  byName?: Saved;
  /** What monadd calls now, and what becomes of that. */
  moving: Moving;
  /** The present relay was this same one, at the port that it had until now. */
  movedFrom?: number;
  /** The command, to run it once more. */
  again: string;
  /** Notes where the relay is, for the commands that come later. */
  keep(): void;
}

/** What the person reads before the yes. */
function plan(
  { look, host, port, allow, target, mine, moving, elsewhere, byName, onlyIPv6 }: Omit<Put, "address" | "addresses" | "movedFrom" | "again" | "keep"> & { mine: boolean; onlyIPv6: boolean },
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
    ...(byName === undefined ? [] : [perhapsMoved(byName)]),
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
    ...whatChanges(moving, placeText(host, port)),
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
  const { look, host, port, address, moving, movedFrom, again } = put;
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
    callsOf(moving.ways).includes(address) ? "monadd goes on trying." : movedFrom === undefined ? "monadd was not told of this relay, so nothing has changed for your phones." : afterMove(put),
    `When the port is open, run the same again: ${again}`,
  ].join("\n");
}

/** When the port is another one than before and monadd got no line there. */
function afterMove({ port, movedFrom, moving }: Put): string {
  const beforeThat = moving.ways.relayBefore?.address;
  const now = `monadd still calls port ${movedFrom} of the server, and the relay is at port ${port} now.`;
  return beforeThat === undefined
    ? `${now} So no phone gets through from outside until monadd reaches it there.`
    : `${now} So no phone gets through that one until monadd reaches it there. The old relay at ${beforeThat} is called as before.`;
}

export async function installRelay(deps: RelayDeps, flags: RelayFlags): Promise<number> {
  const { terminal, control, home } = deps;
  const say = (text: string): void => terminal.write(`${text}\n`);
  const target = flags.server;
  if (flags.here) {
    return await installHere(deps, flags);
  }
  if (target === undefined) {
    return await orderRelay(
      deps,
      { ports: flags.port === undefined ? PORTS : [flags.port], port: flags.port, allow: flags.allow ?? [], address: flags.address, yes: flags.yes },
      (server) => installRelay(deps, { ...flags, server }),
      deps.mac && (() => installHere(deps, { ...flags, here: true })),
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
    const [noted, note] = [await savedOf(home, ssh), readNote(home)];
    const known = addressOf(note, noted);
    const kept = noted === undefined ? await namedFor(note, ssh, sshHost) : noted.named && relayPlace(known ?? "")?.host;
    const named = flags.address ?? kept;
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
    if (terminal.interactive && noted === undefined) {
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
    // The router leads one port to one place, so only at another one a server can stand in this home too, beside this Mac.
    const noteHere = relayHereNote(relayHerePath({ MONAD_HOME: home }));
    const hasPort = [noteHere.relay, noteHere.next, addressTaken(noteHere)].some((each) => relayPlace(each ?? "")?.port === port);
    const { no: isHome, doubt, outer } = hasPort ? await isThisHome(deps, host, where.addresses) : {};
    if (isHome !== undefined) {
      say(isHome);
      return 1;
    }
    const sshAddresses = sshHost === host ? where.addresses : await addressesOf(sshHost);
    const keys = keysOf(home);
    const own = keys && relayName(keys.signKey);
    const allow = [...new Set(flags.allow)].filter((each) => each !== own);
    const its = look.relay === "ours" ? await addressThere(known, ssh, look) : undefined;
    // A name that was led here from the home still has the relay on this Mac for monadd.
    const at = its !== undefined && isOnThisMac(home, its) ? undefined : its;
    const { relay } = now.ways;
    const isHere = relay !== undefined && relay.address === at;
    const elsewhere = sshAddresses.some((each) => where.addresses.includes(each)) ? undefined : sshHost;
    const mine = own !== undefined && look.computers.includes(own);
    // Where the note has a relay here only by its name and none here knows this computer, it can be on the server to which the name led before. One
    // without ssh stays in the note then. Of any other the note has nothing but that name, and it leads here now.
    const isPerhapsIt = noted !== undefined && !isPlaced(noted) && !mine;
    const saved = isPerhapsIt && noted.server === undefined ? undefined : noted;
    const next: Saved = { server: target, address, ...(named === undefined ? {} : { named: true }), ...(elsewhere === undefined ? seenAt(host, where.addresses) : {}) };
    const moving = await movingTo(deps, now.ways, next, {
      isSame: (other) => other === known || other === at,
      // Where the server got another address, the one from before leads nowhere. Its relay does not answer then, and no phone finds it there.
      isRenamed: isHere && look.port === port && elsewhere === undefined && !isSilent(relay),
      saved,
      outer,
    });
    if (isTooOld(deps, moving)) {
      return 1;
    }
    const put: Put = {
      look,
      target,
      host,
      port,
      allow,
      address,
      addresses: where.addresses,
      elsewhere,
      byName: isPerhapsIt ? saved : undefined,
      moving,
      movedFrom: isHere && look.port !== port ? look.port : undefined,
      again: `monad relay install ${target}${flags.address === undefined ? "" : ` --address ${host}`}${allow.map((each) => ` --allow ${each}`).join("")}`,
      keep: () => noteRelay(home, next, { at: where.addresses, known: saved, keeps: moving.move.keeps }),
    };
    say(`\n${doubt === undefined ? "" : `${doubt}\n\n`}${plan({ ...put, mine, onlyIPv6: where.addresses.every(isIPv6) })}`);
    if (!(await agreed(deps, flags.yes, "install"))) {
      return 1;
    }
    const computer = await ownName(deps);
    // The first one before the server is touched: uninstall finds its way there then, also when this breaks off. Any other one only when
    // monadd calls this relay: until then the note is of the one that it does call. What another command noted since the question is such a one.
    const late = readNote(home);
    if (late.saved === undefined) {
      writeNote(home, { ...late, saved: next });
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
  const { target, host, port, allow, address, addresses, elsewhere, moving, again, keep } = put;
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
    back: put.movedFrom === undefined ? undefined : afterMove(put),
    again: `The relay on ${target} stays there, and monad relay uninstall ${target} takes it off. To try again, run: ${again}`,
    number: aNumber(address, `monad relay install ${target} --address <name>`),
    next: [
      ...(allow.length === 0 ? [] : [`On each computer that you named with --allow, run: monad device expose --relay ${address}`]),
      "For another computer of yours, run the same there. Or run monad relay status there, which says its name, and here monad relay allow <name>.",
    ],
  };
  return await haveItCalled(deps, { address, answers, moving, keep, words });
}

// ---------------------------------------------------------------- allow, uninstall, status

/** What is behind most that cannot be done for a server whose relay came by the start script. */
const neverThere = (host: string): string => `monad never signed in to your server at ${host}, because its relay came there by the start script in the order.`;

const forgetOrder = (host: string): string => `To have this computer forget that one: monad relay uninstall ${host} --gone`;

/** The server that a command is about: the one that it names, or the one that install used. `without` is what a person does who has no ssh to it. */
async function serverFor(deps: RelayDeps, flags: RelayFlags, command: string, without: (host: string) => string): Promise<string> {
  const note = flags.server === undefined ? readNote(deps.home) : {};
  const server = flags.server ?? note.saved?.server;
  if (server !== undefined) {
    return server;
  }
  const one = note.saved ?? note.ordered;
  const host = one && (await nameOf(one, allIn(note)));
  throw new Error(host === undefined ? `monad relay ${command} needs the server, such as root@203.0.113.5: this computer has installed none` : `${neverThere(host)} ${without(host)}`);
}

/** What monadd is to call for the relay there: what install noted (`known`), or what ssh and the look say. Undefined where nothing of that is known. */
async function addressThere(known: string | undefined, ssh: Ssh, look: Look): Promise<string | undefined> {
  const host = known === undefined ? await ssh.host() : hostOf({ address: known });
  return host === undefined || look.port === undefined ? known : placeText(host, look.port);
}

export async function allowComputer(deps: RelayDeps, flags: RelayFlags): Promise<number> {
  const say = (text: string): void => deps.terminal.write(`${text}\n`);
  const { name } = flags;
  if (name === undefined) {
    throw new Error("monad relay allow needs the name of a computer. monad relay status prints it there");
  }
  if (await isAboutHere(deps, flags)) {
    return await allowHere(deps, { ...flags, name });
  }
  const target = await serverFor(
    deps,
    flags,
    "allow <name>",
    (host) =>
      `So it can let nobody in there. If you can sign in there with ssh: monad relay allow ${name} root@${host}. Without ssh the name has to be in the start script: monad relay install --allow ${name} leads through the order of another server that knows both computers, and once your phones know that one, you delete this one at the provider`,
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
    const address = await addressThere(addressOf(readNote(deps.home), await savedOf(deps.home, ssh)), ssh, look);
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

/** For a server that is there no more: only this computer has something to take back. */
async function forgetServer(deps: RelayDeps, flags: RelayFlags): Promise<number> {
  const { control, home } = deps;
  const say = (text: string): void => deps.terminal.write(`${text}\n`);
  const note = readNote(home);
  // The relay on this Mac has no server that could be gone.
  const all = [...serversIn(note), openOrder(note)].filter((one) => one !== undefined);
  const names = await Promise.all(all.map((one) => nameOf(one, allIn(note))));
  const named = (one: Saved | Ordered): string => names[all.indexOf(one)] as string;
  const sayWhich = (why: string): number => {
    say(`This computer has a note of ${why}. Nothing was changed.`);
    for (const one of all) {
      const which = one === note.saved ? `one with the relay at ${one.address}` : one === note.before ? `one from before, with the relay at ${one.address}` : "one that you ordered, whose relay monadd does not call yet";
      say(`For the ${which}: monad relay uninstall ${named(one)} --gone`);
    }
    return 1;
  };
  if (flags.server === undefined && all.length > 1) {
    return sayWhich(`${all.length > 2 ? "three" : "two"} servers, so name the one that is gone`);
  }
  const target = flags.server ?? (all[0] && named(all[0]));
  if (target === undefined) {
    throw new Error("monad relay uninstall needs the server, such as root@203.0.113.5: this computer has installed none");
  }
  const host = hostIn(target);
  // First what monad itself calls it. ssh is asked only where it has to say what its name for a server means: who has a server without ssh may have none.
  const found = [
    (one: Saved | Ordered) => named(one) === target,
    (one: Saved | Ordered) => hostOf(one) === host,
    (one: Saved | Ordered) => isOnePlace(placeOf(one), { host }),
  ]
    .map((isIt) => all.filter(isIt))
    .find((some) => some.length > 0);
  if (found && found.length > 1) {
    return sayWhich(`more than one server at ${host}, so name the one that is gone`);
  }
  const one = found?.[0] ?? (await savedAs(deps, target));
  if (one === undefined) {
    say(`This computer has no note of ${target}, so there is nothing to forget. What monadd calls ends with monad device unexpose --relay.`);
    return 1;
  }
  const now = await control.ways();
  if (!now.ok) {
    say(whyNot(now));
    return 1;
  }
  // monadd can call the relay of an order already, where somebody ended the command before that was noted.
  const isTheOne = (address: string): boolean =>
    !isOnThisMac(home, address) && ("host" in one ? hostOf({ address }) === one.host && !savedOnes(note).some((each) => each.address === address) : address === addressOf(note, one));
  const end = await endOf(deps, now.ways, isTheOne);
  say(`This computer forgets ${named(one)}, and nothing is done there. If the server still runs, the relay on it does too, open to everybody.`);
  end?.text.forEach(say);
  // One of the same name, where nobody can say whether it is the same server.
  if (note.ordered && !("host" in one) && !isPlaced(one) && openOrder(note) === undefined) {
    say(`The server that you ordered, ${note.ordered.host}, stays noted. ${forgetOrder(note.ordered.host)}`);
  }
  if (!(await agreed(deps, flags.yes, "uninstall"))) {
    return 1;
  }
  // An order can have come to its relay since, and then there is more to end than the person was asked about.
  const late = end ? now : await control.ways();
  if (isOtherNow(readNote(home), one) || (late.ok && end === undefined && callsOf(late.ways).some(isTheOne))) {
    say(`What this computer has noted of ${named(one)} is something else by now than when this command began, so nothing was changed. Run it again.`);
    return 1;
  }
  if (end && !(await end.run())) {
    return 1;
  }
  forget(home, one, true);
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
  if (flags.here) {
    return await uninstallHere(deps, flags);
  }
  if (flags.gone) {
    return await forgetServer(deps, flags);
  }
  const note = flags.server === undefined ? readNote(home) : {};
  const open = note.saved && openOrder(note);
  const order = open && (await nameOf(open, allIn(note)));
  const isAnother = order === undefined ? "" : `The server that you ordered, ${order}, is another one. ${forgetOrder(order)}`;
  const calls = async (): Promise<string[] | undefined> => {
    const now = await control.ways().catch(() => undefined);
    return now?.ok ? callsOf(now.ways) : undefined;
  };
  if (note.saved && note.before) {
    const called = await calls();
    say("monad relay uninstall needs the server, because there are two. Nothing was changed.");
    say(`To end the old one, at ${note.before.address}: ${await howToEnd(note, note.before, false, called)}`);
    say(`To end the present one, at ${note.saved.address}: ${await howToEnd(note, note.saved, true, called)}`);
    say("monad relay status says whether a phone still needs the old one.");
    if (isAnother !== "") {
      say(isAnother);
    }
    return 1;
  }
  if (await isAboutHere(deps, flags)) {
    return await uninstallHere(deps, flags);
  }
  const target = await serverFor(
    deps,
    flags,
    "uninstall",
    (host) =>
      `So it can take nothing off there. Delete that server at the provider, which ends the relay and what the server costs, and then run: monad relay uninstall ${host} --gone. If you can sign in there with ssh and want to keep the server: monad relay uninstall root@${host}${isAnother && `. ${isAnother}`}`,
  );
  const ssh = deps.ssh(target);
  try {
    const which = await whichOfTwo(home, target, await savedOf(home, ssh), await calls());
    if (which !== undefined) {
      say(which);
      return 1;
    }
    const look = await lookAt(deps, ssh, target);
    if (!look) {
      say(
        savedOnes(readNote(home)).some(({ server }) => server === target) || (await savedOf(home, ssh))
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
    const known = addressOf(readNote(home), saved);
    // The note can be of the port before, when the relay went to another one and was not reached there.
    const here = [known, await addressThere(known, ssh, look)].filter((each) => each !== undefined && !isOnThisMac(home, each));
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
    if (saved !== undefined && known === undefined && !isSeen(saved) && now.ok && callsOf(now.ways).includes(saved.address) && !isOnThisMac(home, saved.address)) {
      say(`monad cannot tell whether that is the relay at ${saved.address} too, which monadd calls. If it is, no phone gets through that one then.`);
    }
    // As with install: where nothing but the name says that it is this server, one that only the person can end stays in the note.
    const isPerhapsIt = saved !== undefined && !isPlaced(saved) && !isHere;
    const stays = isPerhapsIt && saved.server === undefined;
    if (isPerhapsIt) {
      say(`${perhapsMoved(saved)}${stays ? `\nThat one stays noted. To have this computer forget it: monad relay uninstall ${hostOf(saved)} --gone` : ""}`);
    }
    const other = await namesake(readNote(home), target, saved);
    if (other !== undefined) {
      say(`This computer has a note of another server by that name, which was at ${other.number}, and it stays. To end that one: ${other.ends}`);
    }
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
      const [other, ...more] = callsOf(now.ways).filter((address) => !noted.includes(address) && !isOnThisMac(home, address));
      // Where no note says whose address that is, the two can only be compared by what ssh says, and that is not always what phones are told.
      if (other !== undefined) {
        say(
          more.length === 0
            ? `monadd still calls the relay at ${other}. If that is the one that was taken off here, monad device unexpose --relay${now.ways.relayBefore ? ` ${other}` : ""} ends that.`
            : `monadd still calls the relays at ${other} and ${more[0]}. If one of them was taken off here, monad device unexpose --relay with its address ends that.`,
        );
      }
    }
    if (saved !== undefined && !stays) {
      forget(home, saved);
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
  const note = readNote(home);
  const { saved, before, ordered } = note;
  const address = now.ways.relay?.address ?? saved?.address;
  let answers = false;
  if (now.ways.relay === undefined) {
    say("monadd calls no relay.");
  }
  const refused = hereIsRefused(home);
  if (refused !== undefined) {
    say(`${refused}. So neither monadd nor monad goes by what it says of the relay on this Mac. monad relay install --here writes it anew.`);
  }
  relayLines(now.ways, home).forEach(say);
  // How the old one stands is said above, and it is to go: what counts here is the present one.
  const isHere = address !== undefined && (isOnThisMac(home, address) || (now.ways.relay === undefined && saved?.here === true));
  const place = address === undefined || isHere ? undefined : relayPlace(address);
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
    (await whoHeard(now.ways, await control.devices(), home)).forEach(say);
  }
  const onMac = flags.server === undefined ? await statusHere(deps, now.ways, name) : undefined;
  onMac?.lines.forEach(say);
  // With a server named, what runs here was not looked at, and monadd's line says how it stands.
  const runsHere = flags.server === undefined ? onMac?.answers === true : stands(now.ways.relay);
  answers = isHere ? runsHere : answers;
  if (flags.server === undefined) {
    // monadd can call the one from before in the first place, or one that nobody noted.
    const one = savedOnes(note).find((each) => each.address === address) ?? saved;
    const isPresent = one?.address === address;
    if (one === undefined) {
      if (!onMac) {
        say("monad relay install makes a server of yours one.");
      }
    } else if (one.here) {
      // All of that is said above, but where the job itself is gone.
      if (!onMac) {
        say("The relay on this Mac is gone, although there is a note of it here. monad relay install --here makes it anew, and monad relay uninstall --here has it forgotten.");
      }
    } else {
      const name = await nameOf(one, allIn(note));
      const more = answers || !isPresent ? " " : `\n${ANSWERED_BEFORE}\n`;
      say(
        one.server === undefined
          ? `${neverThere(name)} So this is all that can be seen from here.${more}If you can sign in there with ssh, it says more: monad relay status root@${name}`
          : `What the server ${isPresent ? "itself says" : `of the relay at ${one.address} says itself`}: monad relay status ${name}`,
      );
    }
    // While monadd calls it too, it is said above how that ends.
    const isSame = before !== undefined && before.address === saved?.address;
    if (before !== undefined && !before.here && (isSame || !callsOf(now.ways).includes(before.address))) {
      const { name, was, unless, unlessToo, ends } = await called(before, allIn(note), callsOf(now.ways));
      const where = isSame ? `on ${name}, which had the same address` : `at ${before.address}${was === undefined ? "" : ` when that led to ${was}`}, and monadd does not call that one`;
      const takes = `This takes it off its server${unlessToo}`;
      say(`There is a note here of the relay from before too, ${where}. ${before.server === undefined ? `If the server still runs, delete it at the provider, ${unless}. Then this computer forgets it with` : takes}: ${ends()}`);
    }
    if (ordered !== undefined) {
      say(`The relay of the server that you ordered, ${ordered.host}, ${await howOrdered(deps, ordered, callsOf(now.ways))}. monad relay install goes on with it.`);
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
