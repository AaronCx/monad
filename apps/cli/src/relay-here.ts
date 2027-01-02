import { isIP } from "node:net";
import { type RelayHere, relayHereFile, relayHereNote, relayHerePath, saveRelayHere } from "@aaroncx/engine";
import { type DeviceSummary, HOME_DOOR_PORT, RELAY_PORT, relayName, relayPlace, type WaysResponse } from "@aaroncx/protocol";
import { homeLine } from "./home-door.ts";
import { addressesOf, askRelay, placeText } from "./relay-ask.ts";
import type { RelayFlags } from "./relay-install.ts";
import { type Firewall, RELAY_JOB, type RelayJob, type SignIn, type ThisMac } from "./relay-mac.ts";
import { addressHere, addressOf, addressTaken, forget, hereIn, hereIsRefused, hostOf, isOnePlace, type Note, noteRelay, placeOf, readNote, type Saved, seenAt, serversBeside, serversIn } from "./relay-note.ts";
import { ASKS_ROUTER, agreed, endOf, haveItCalled, isHost, isTooOld, keysOf, movingTo, ownName, publicPlace, type RelayDeps, whatChanges } from "./relay-reach.ts";
import { allWords } from "./relay-order.ts";
import { callsOf, whyNot } from "./relay-way.ts";
import { displayText, localTime } from "./render.ts";
import { isYes } from "./terminal.ts";
import { type AtHome, kindOf, openByHand, openInBoth, type Outer, whyNoWayIn } from "./router.ts";

/**
 * `monad relay install --here` and what goes with it (decision record 0023, "The Mac at home as the relay"): the relay of a
 * person who wants no server runs on this Mac, and the router at home lets the phones in at one port. What is asked of the Mac
 * and changed on it is in relay-mac.ts, and what the router says in router.ts. Here is what the person reads before the yes, what
 * is theirs to do, and what nobody can see from here.
 */

/** On another system than macOS. */
export const NO_MAC = `monad makes only a Mac the relay by itself, so --here does nothing on this computer. Nothing was changed. These are the ways that there are:
  monad relay install                  a small server becomes the relay. It leads through all of it
  monad relay --allow <name>           runs a relay here by hand, until you end it, if your router lets its port in
  monad device expose                  Tailscale on this computer and on the phone, without a relay`;

const AGAIN = "monad relay install --here";

const notedHere = (home: string): RelayHere => relayHereNote(relayHerePath({ MONAD_HOME: home }));
/** With sudo launchd would be asked for a job of root's, and the files would still be the person's. */
const asRoot = (): string | undefined => (process.getuid?.() === 0 ? "The relay on this Mac belongs to the person who is signed in, and not to root. Run the same without sudo." : undefined);
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const AWAY = "monad relay uninstall --here";
const portOf = (address: string | undefined): number | undefined => relayPlace(address ?? "")?.port;

// ---------------------------------------------------------------- what this Mac says of itself

function firewallText(firewall: Firewall | undefined, program: string | undefined): string[] {
  const where = "System Settings, Network, Firewall";
  switch (firewall) {
    case "on":
      return [`This Mac's own firewall is on, so macOS can keep everybody from the relay until you allow it. It may ask at the screen when somebody knocks for the first time: take "Allow". Or do it now, in ${where}, Options: add ${program ?? "monad"} there, with "Allow incoming connections".`];
    case "blocks-all":
      return [`This Mac's own firewall lets nobody in at all, so no phone gets to the relay. In ${where}, Options, switch off "Block all incoming connections".`];
    default:
      return [];
  }
}

function afterRestart(signIn: SignIn | undefined): string {
  const byHand = "After a restart, also one for an update of macOS, the relay is back once you have signed in at the screen of this Mac. Until then no phone gets through.";
  switch (signIn) {
    case "by-itself":
      return "This Mac signs you in by itself after a restart, and then the relay is back without you.";
    case "file-vault":
      return `${byHand} macOS cannot sign you in by itself while FileVault is on.`;
    case "by-hand":
      return `${byHand} macOS can sign you in by itself, if you set that in System Settings, Users & Groups. Then everybody who starts this Mac is signed in as you.`;
    default:
      return byHand;
  }
}

/** The address of the router that was asked, where another one is in front of it. */
const secondOf = (outer: Outer): string | undefined => (outer.kind === "second-router" ? outer.address : undefined);
const toHere = ({ address }: AtHome): string => (address === undefined ? "this Mac" : `this Mac, ${address}`);

/** What to look at when the phone finds nobody, the most likely first. */
function ifNobody(address: string, port: number, mac: AtHome, second: string | undefined): string[] {
  const to = second === undefined ? `The port in the router: ${port} outside and inside, TCP, to ${toHere(mac)}` : `The port in both routers: ${port} outside and inside, TCP, in the first to ${second}, and in the second to ${toHere(mac)}`;
  return [
    "If the phone finds nobody, look at these, the most likely first:",
    `  1. ${to}. Some routers take it only after a restart.`,
    `  2. The address. Your phones are told ${address}, and the page of the ${second === undefined ? "" : "first "}router shows which one your home has.`,
    ...(second === undefined ? ["  3. A second router at home, such as your provider's box in front of one of your own. The port has to be open in both then."] : []),
    `  ${second === undefined ? 4 : 3}. This Mac. monad relay status says whether the relay runs. Nobody gets in while the Mac sleeps.`,
    `  ${second === undefined ? 5 : 4}. Your provider. Some let no call in from outside, or share one address among many homes. Then a small server is the way: monad relay install`,
  ];
}

/** What is to be done before a phone can come in. */
const toOpen = (port: number, mac: AtHome, outer: Outer, wall: string[]): string[] => [...openByHand(port, mac, secondOf(outer)), ...wall];

// ---------------------------------------------------------------- install

/** Where phones are to find this Mac, and what there is to say of that before the yes. */
interface Where {
  host: string;
  /** To which numbers that leads. */
  addresses: string[];
  remarks: string[];
}

/** Of a number, where the router does not say the home's, or has another one in front of it. */
const unseen = (host: string, outer: Outer, again: string): string =>
  `monad cannot see from here whether your home still has the address ${host}. The page of your ${secondOf(outer) === undefined ? "" : "first "}router shows it. If it is another one by now, run: ${again} --address <address>`;

/** Decides that, or says why there is no such place. */
async function whereItIs({ isPublic, home }: RelayDeps, outer: Outer, flags: RelayFlags, before: string | undefined, port: number): Promise<Where | { why: string[] }> {
  const note = readNote(home);
  const given = flags.address;
  const named = { port, again: `${AGAIN}${allWords(flags)}` };
  // A name stays until the person names another one, and a number until the router says another one.
  const last = given === undefined && before !== undefined && (isIP(before) === 0 || outer.kind !== "public") ? before : undefined;
  // But one that was led from here to a server is that one's, also where phones know the server by its number alone, until it leads here again. One that
  // was never here the person named himself, and he may still lead it here: then the note of this Mac has no number, or that address is only the next one.
  const leadsTo = last !== undefined && isIP(last) === 0 ? await addressesOf(last) : undefined;
  const [mine, { next }] = [hereIn(note), notedHere(home)];
  const isHomes = outer.kind === "public" ? leadsTo?.includes(outer.address) : mine?.at?.some((each) => leadsTo?.includes(each));
  const wasHere = mine === undefined ? next === undefined || hostOf({ address: next }) !== last : hostOf(mine) === last && mine.at !== undefined;
  const isServers = leadsTo !== undefined && !isHomes && serversIn(note).some((one) => hostOf(one) === last || (wasHere && isOnePlace(placeOf(one), { host: last as string, at: leadsTo })));
  const keeps = isServers ? undefined : last;
  const host = given ?? keeps;
  if (host === undefined) {
    const its = `The name ${last} is that of a server by now, so`;
    return outer.kind === "public"
      ? { host: outer.address, addresses: [outer.address], remarks: isServers ? [`${its} your phones are told the number of your home.`] : [] }
      : { why: [...(isServers ? [`${its} no phone finds this Mac by it.`] : []), ...(whyNoWayIn(outer, named) ?? [])] };
  }
  const typed = given !== undefined && isIP(given) === 4 ? kindOf(given) : undefined;
  if (outer.kind !== "public" && (typed?.kind === "shared" || typed?.kind === "second-router")) {
    // The router's page can show exactly that. So to look there once more leads nowhere.
    return { why: whyNoWayIn(typed, { ...named, isTyped: true }) ?? [] };
  }
  const instead = "Take the address that your router's page shows as the one in the internet, or a name that your router keeps for your home.";
  if (isHost(host) && (await addressesOf(host)).length === 0) {
    return { why: [`The name ${host} cannot be looked up, so no phone would find this Mac by it. ${instead}`] };
  }
  const place = isHost(host) ? await publicPlace(host, isPublic, instead) : { why: `"${host}" is no address at which a phone finds your home. ${instead}` };
  if ("why" in place) {
    return { why: [place.why] };
  }
  const remarks: string[] = [];
  if (outer.kind === "public" && isIP(outer.address) === 4 && !place.addresses.includes(outer.address)) {
    remarks.push(
      isIP(host) === 0
        ? `The name ${host} leads to ${place.addresses.join(" and ")}, and your router says that your home has the address ${outer.address}. Until the name leads there no phone finds this Mac by it. See what your router's page says of the name.`
        : `You named ${host}, and your router says that your home has the address ${outer.address}. If that is right, no phone finds this Mac by yours. Without --address monad takes the one that the router says.`,
    );
  } else if (outer.kind === "shared") {
    remarks.push(...(whyNoWayIn(outer, named) ?? []));
  } else if (outer.kind === "second-router") {
    remarks.push(openInBoth(outer.address, port));
  }
  if (outer.kind !== "public" && isIP(host) === 0 && seenHere(host, outer, place.addresses, note).length === 0) {
    remarks.push(`The name ${host} leads to ${place.addresses.join(" and ")}, where a server of yours is. If that one is not at your home, no phone finds this Mac by the name until it leads there.`);
  }
  if (keeps !== undefined && isIP(host) !== 0 && outer.kind !== "public") {
    remarks.push(unseen(host, outer, named.again));
  }
  return { host, addresses: place.addresses, remarks };
}

/**
 * Of the numbers to which the name of this home leads, those that are noted as where it led when the relay was here. Where the router says that the home
 * is elsewhere, or a server is at it, the name is still to be led here. Then there are none: later nobody is to take it for one that was led away. But
 * one that was noted with that number before only needs its time, because the home got another one, or the server is at home too.
 */
function seenHere(host: string, outer: Outer, addresses: string[], note: Note): string[] {
  if (outer.kind === "public" && addresses.includes(outer.address)) {
    return addresses;
  }
  const last = hereIn(note);
  const wasHere = (each: string): boolean => last !== undefined && hostOf(last) === host && last.at?.includes(each) === true;
  const isServers = (each: string): boolean => serversIn(note).some((one) => isOnePlace(placeOf(one), { host: each }));
  return addresses.filter((each) => wasHere(each) || (outer.kind !== "public" && !isServers(each)));
}

interface Plan {
  address: string;
  port: number;
  /** What there is already: nothing, a relay of which no phone is told, one that monadd calls behind another one, or the present one. */
  has: "nothing" | "untold" | "second" | "all";
  /** The port at which it is, where it is to go on there until the other one is open. */
  from?: number;
  /** The computers that get a line too, as the person named them. */
  more: string[];
  opensHome: boolean;
  /** What is special about it this time. */
  remarks: string[];
}

/** What the person reads before the yes. Who has read it once reads only what is new. */
function plan({ address, port, has, from, more, opensHome, remarks }: Plan): string {
  const lines = more.length === 0 ? [] : [`  give a line at the relay to ${more.join(" and ")} too, as you named them`];
  const door = opensHome
    ? [`  switch on monad's door for the home network too, on port ${HOME_DOOR_PORT}, because at home a phone often cannot call your home's own address. It is open in every private network that this Mac joins. Who is there sees that something answers, and only phones that you paired get in`]
    : [];
  const whole = [
    "This makes this Mac the relay: the place where your phones and monad meet when you are not at home. It needs no server, and costs nothing.",
    "",
    "On this Mac monad will",
    `  have launchd run the relay as the job ${RELAY_JOB}: now, each time that you sign in, and again when it ends by itself. macOS can show a note of that`,
    "  keep it in Apple's sandbox, in which it can read none of your files, change nothing but its own log, start no program and call nobody",
    `  let everybody knock at port ${port} of this Mac: from this moment on who is in your home network, and the whole internet once your router lets the port in`,
    ...door,
    ...lines,
    `To take it back: ${AWAY}`,
    "",
    "What you should know before:",
    "  Your router has to let one port in. That is yours to do, and monad says how when the relay runs. Your phones are told of the relay after that.",
    `  Your phones are told the address of your home, ${address}. Whoever runs the network that a phone is in can see that it calls there, when, and how much. Never what.`,
    "  A stranger who knocks can keep your phones out, by taking all places there or by filling your line. He can read and change nothing of what you and monad say, and he does not get into monadd.",
    "  It works while this Mac runs and is awake and you are signed in. monad daemon awake says what keeps it awake. A small server depends on none of that: monad relay install",
  ];
  const moves = `It goes on there until you say that port ${port} is open in your router, and then it moves to that one`;
  const already = {
    untold: `The relay runs on this Mac already, and your phones are not told of it. This renews it, and has them told ${address} once you say that the port is open.`,
    second: `A relay runs on this Mac already${from === undefined ? "" : `, at port ${from}`}, and it is not the first that your phones are told of. ${from === undefined ? "This renews it, and has them told of it first" : `${moves}, and they are told of it first`}.`,
    all: from === undefined ? "This Mac is the relay already. This renews it." : `This Mac is the relay already, at port ${from}. ${moves}.`,
  };
  const known = [
    ...(has === "nothing" ? [] : [already[has]]),
    ...(has === "second" || has === "all" ? ["It starts anew for that, so the lines through it break for a few seconds."] : []),
    ...(door.length + lines.length === 0 ? [] : ["monad will also", ...door, ...lines]),
  ];
  return [...(has === "nothing" ? whole : known), ...(remarks.length === 0 ? [] : ["", ...remarks]), ""].join("\n");
}

/** What is there where the relay that was wanted does not run. Nobody knows what launchd did of it, so it is asked. */
async function whatIsThere(mac: ThisMac): Promise<string> {
  const job = mac.job();
  if (!(await mac.hasJob())) {
    return "Nothing was installed.";
  }
  if (job === undefined) {
    return "Nothing was changed.";
  }
  return (await askRelay(["127.0.0.1"], job.port, { forMs: 0 }))[0]?.why === undefined
    ? "The relay is as it was before."
    : `No relay answers on this Mac now, so no phone gets through it. ${AGAIN} starts it anew, and monad relay uninstall --here takes it away.`;
}

export async function installHere(deps: RelayDeps, flags: RelayFlags): Promise<number> {
  const { terminal, control, home, mac } = deps;
  const say = (text: string): void => terminal.write(`${text}\n`);
  if (mac === undefined) {
    say(NO_MAC);
    return 1;
  }
  const cannot = asRoot() ?? mac.cannot();
  if (cannot !== undefined) {
    say(`${cannot}\nNothing was changed.`);
    return 1;
  }
  const now = await control.ways();
  if (!now.ok) {
    say(whyNot(now));
    return 1;
  }
  const [path, note, job, devices] = [relayHerePath({ MONAD_HOME: home }), readNote(home), mac.job(), await control.devices()];
  const [{ note: noted, refused }, saved] = [relayHereFile(path), hereIn(note)];
  if (refused !== undefined) {
    say(`${refused}. So monad does not go by what it says of the relay on this Mac, and this command writes it anew.`);
  }
  // That monadd was told of it at a port also means that the person has said that his router has this port open: before that no phone is told.
  const told = addressHere(noted, note);
  // Where the person went away from the question for the port, this is what he had named, or what the router said then. Where its address went to a
  // server, no phone is told one.
  const last = noted.next ?? told ?? addressTaken(noted);
  const port = flags.port ?? job?.port ?? RELAY_PORT;
  say(ASKS_ROUTER);
  const outer = await mac.outer();
  const where = await whereItIs(deps, outer, flags, last && hostOf({ address: last }), port);
  if ("why" in where) {
    say(`${where.why.join("\n")}\nNothing was changed.`);
    return 1;
  }
  const address = placeText(where.host, port);
  const next: Saved = { here: true, address, ...seenAt(where.host, seenHere(where.host, outer, where.addresses, note)) };
  const moving = await movingTo(deps, now.ways, next, { isSame: (other) => other === told || other === addressOf(note, saved), saved, outer });
  if (isTooOld(deps, moving)) {
    return 1;
  }
  // Of a relay that was ended the port may be closed by now.
  const isSaid = job?.port === port && portOf(told) === port;
  // Its port in the router leads here then, whatever number the home has by now.
  const isTried = isSaid && (noted.isTried || cameThrough(devices, told as string, noted.openedAt).length > 0);
  // Whoever went back to another relay may have done so because no phone came in here.
  const isOpen = isSaid && (isTried || now.ways.relay?.address === told);
  const more = [...new Set(flags.allow)].filter((name) => name !== now.ways.relay?.name && !job?.names.includes(name));
  const calls = callsOf(now.ways);
  const has = job === undefined ? "nothing" : told === undefined || !calls.includes(told) ? "untold" : told === calls[0] ? "all" : "second";
  // Phones come in at the port of now, so the relay leaves that only for one that is open.
  const from = (has === "second" || has === "all") && portOf(told) === job?.port && job?.port !== port ? job?.port : undefined;
  say(`\n${plan({ address, port, has, from, more, opensHome: !now.ways.home, remarks: [...where.remarks, ...whatChanges(moving, address)] })}`);
  if (!(await agreed(deps, flags.yes, "install --here"))) {
    return 1;
  }

  const [name, atHome, firewall] = [await ownName(deps), await mac.atHome(), await mac.firewall()];
  const goOn = `To go on from here, run: ${AGAIN}${allWords(flags)}${flags.address === undefined ? "" : ` --address ${flags.address}`}`;
  const again = `The relay goes on running on this Mac, open to everybody. ${goOn}. To take it away: ${AWAY}`;
  const wall = (): string[] => (isTried ? [] : firewallText(firewall, mac.job()?.monad));
  /** Shows how the port is opened, and hears from the person whether it is. */
  const saysOpen = async (): Promise<boolean> => {
    const keep = from === undefined ? [] : [`Leave port ${from} open until the relay has moved.`];
    say(`\n${[...toOpen(port, atHome, outer, wall()), ...keep].join("\n")}\n`);
    if (!terminal.interactive) {
      say("Here is no terminal, so --yes counts as your word that the port is open.");
      return true;
    }
    return isSaidOpen(await terminal.ask(IS_OPEN));
  };
  if (from !== undefined) {
    const taken = await mac.whyNotFree(port);
    if (taken !== undefined) {
      say(`${taken}\nNothing was changed.`);
      return 1;
    }
    if (!(await saysOpen())) {
      say(`\nNothing was changed: the relay goes on at port ${from}. ${goOn}`);
      return 1;
    }
  }
  // To the end: where that breaks off, launchd may have let the old relay go and have no other one.
  const put = await terminal.toTheEnd(async () => {
    say("Starting the relay.");
    return await mac.put({ port, names: [name, ...(flags.allow ?? [])] });
  });
  if (!put.ok) {
    say(`${put.why}\n${await whatIsThere(mac)}`);
    return 1;
  }
  say(`The relay runs on this Mac, at port ${port}.`);
  // Until monadd is told, the address can be one of a server: its name was led here.
  const isNext: RelayHere = { ...noted, relay: told, next: address };
  const untold: RelayHere = { ...isNext, servers: serversBeside(isNext, note, { calls }) };
  saveRelayHere(untold, path);
  const asBefore = (): void => saveRelayHere(from === undefined ? untold : { ...untold, next: undefined }, path);
  /** The address can be a server's until now, as where its name was led here. */
  const wasOfServer = told !== address && calls.includes(address);
  /** Where monadd does not call it after all, what the phones are told is what it was. Where it does not say so, it may still have taken the word. */
  const notTold = async (): Promise<void> => {
    const then = await control.ways().catch(() => undefined);
    if (!then?.ok || (callsOf(then.ways).includes(address) && !wasOfServer)) {
      return;
    }
    asBefore();
    if (from !== undefined) {
      const back = await terminal.toTheEnd(() => mac.put({ port: from, names: [] }));
      say(back.ok ? `The relay on this Mac is back at port ${from}, where your phones look for it.` : `${back.why}\n${await whatIsThere(mac)}`);
    }
  };
  try {
    if (!isOpen && from === undefined && !(await saysOpen())) {
      say(`\n${has === "nothing" || has === "untold" ? "Your phones were not told of the relay" : "For your phones nothing has changed"}. ${again}`);
      return 1;
    }
    const opened = now.ways.home ? undefined : await control.setHome(true);
    // From here on monadd calls it here, and does not wait for the router.
    const servers = serversBeside({ ...untold, relay: address }, note, { calls });
    saveRelayHere({ relay: address, servers, openedAt: isOpen ? noted.openedAt : new Date().toISOString(), isTried: isTried || undefined }, path);
    if (!isTried && isIP(where.host) !== 0) {
      say(aHomesNumber(where.host, outer));
    }
    // Whatever port it had before, in the last run or in one that the person broke off.
    const left = [job?.port, portOf(told)].find((each) => each !== undefined && each !== port);
    const others = (mac.job()?.names ?? []).filter((each) => each !== name && (flags.allow?.includes(each) || told !== address));
    const code = await haveItCalled(deps, {
      address,
      answers: [{ address: "127.0.0.1" }],
      moving,
      isTried,
      keep: () => noteRelay(home, next, { at: where.addresses, known: saved, keeps: moving.move.keeps }),
      givesBack: wasOfServer ? asBefore : undefined,
      words: {
        runs: opened === undefined ? [] : opened.ok ? homeLine(opened.ways) : [`The door for the home network is not open: ${whyNot(opened)}`],
        refused: "The relay on this Mac does not let this computer in, although it was just told to.",
        again,
        restart: [afterRestart(await mac.signIn())],
        before: isOpen ? [`Port ${port} has to stay open in your router${secondOf(outer) === undefined ? "" : "s"}, to this Mac${atHome.address === undefined ? "" : `, which is at ${atHome.address} now`}.`, ...wall()] : undefined,
        next: [
          ...(isTried && told !== address && !moving.isRenamed && moving.move.keeps === undefined ? ["A phone hears of the new address the next time that somebody opens monad on it at home or with Tailscale on."] : []),
          ...(left === undefined ? [] : [`If port ${left} is open in your router, close it: nobody listens behind it any more.`]),
          ...(others.length === 0 ? [] : [onOthers(others, address), ...(await backIn(address, port, deps, others.length > 1))]),
        ],
      },
    });
    if (code !== 0) {
      await notTold();
      return code;
    }
    if (isTried) {
      return 0;
    }
    const look = ifNobody(address, port, atHome, secondOf(outer));
    if (!terminal.interactive || flags.yes || devices.length === 0) {
      say(`\n${look.join("\n")}`);
      return 0;
    }
    await waitForPhone(deps, address, look);
    return 0;
  } catch (error) {
    // Such as a monadd that ended meanwhile.
    await notTold();
    say(`\n${messageOf(error)}.\n${again}`);
    return 1;
  }
}

/** A phone that is out hears of the next number only from this computer, which has it from the router or from the person. */
function aHomesNumber(host: string, outer: Outer): string {
  const isSaid = outer.kind === "public";
  const page = `the page of your ${secondOf(outer) === undefined ? "" : "first "}router`;
  return [
    `${host} is a number from your provider, and it can change, for some with each restart of the router. Then a phone that is out finds nobody.`,
    isSaid ? `monad relay status says whether it is still right. Once it is not, run ${AGAIN}.` : `Your router does not say it, so look at ${page}. Once it is another one, run ${AGAIN} --address <address>.`,
    "Then open monad on each phone at home or with Tailscale on, so that it hears of that.",
    `Some routers keep a name for your home that always leads there ("DDNS" on their page: ASUS has a free one, FRITZ!Box one with a MyFRITZ! account, TP-Link one with a TP-Link ID). With that: ${AGAIN} --address <name>`,
  ].join(" ");
}

const onOthers = (names: string[], address: string): string => `On the computer${names.length === 1 ? "" : "s"} ${names.join(" and ")}, run: monad device expose --relay ${address}`;

/** Another computer calls the home's address also while it is at home, and monadd there knows no other one for a relay. */
async function backIn(address: string, port: number, deps: RelayDeps, areMore = false): Promise<string[]> {
  const [it, its, gets, has] = areMore ? ["those computers", "their lines", "get", "have no lines"] : ["that computer", "its line", "gets", "has no line"];
  return [
    (await leadsBackIn(address, port, deps))
      ? `From this Mac your home's own address leads back to the relay, so ${it} ${gets} ${its} at home too.`
      : `From this Mac nobody answers at ${address}. If the port is open in your router, your router does not lead a call from inside back in. Then ${it} ${has} here while at home, and your phones reach ${areMore ? "them" : "it"} from outside only when ${areMore ? "they are" : "it is"} somewhere else. For one that stays at home take a small server, which both can call: monad relay install`,
  ];
}

/** When each phone last came through the relay there, as far as that was after `since`. */
const cameThrough = (devices: readonly DeviceSummary[], address: string, since = ""): { name: string; at: string }[] =>
  devices.flatMap(({ name, relays }) => {
    const at = relays?.find((relay) => relay.address === address)?.cameAt;
    return at === undefined || at < since ? [] : [{ name: displayText(name), at }];
  });

const IS_OPEN = "Press Enter when the port is open in your router, or Ctrl-C to go on later: ";
/** Enter alone, or a yes. The question before it took a no, so somebody can type one here too, and no phone is to be told then. */
const isSaidOpen = (answer: string | undefined): boolean => answer?.trim() === "" || isYes(answer);
const PHONE_MS = { pauseMs: 2_000, wordMs: 3 * 60_000 };

/** Nothing here can see whether the port is open from outside. But monadd sees a phone that comes in there. */
async function waitForPhone({ terminal, control, phone: { pauseMs, wordMs } = PHONE_MS }: RelayDeps, address: string, look: string[]): Promise<void> {
  const say = (text: string): void => terminal.write(`${text}\n`);
  const before = new Map(cameThrough(await control.devices(), address).map(({ name, at }) => [name, at]));
  say("\nThis waits now until a phone comes through the relay, and says so. Ctrl-C ends the waiting, and nothing else.");
  const until = Promise.withResolvers<void>();
  let hasEnded = false;
  let hasSaid = false;
  const sayWhere = (): void => {
    if (!hasSaid) {
      look.forEach(say);
    }
    hasSaid = true;
  };
  const began = performance.now();
  const waits = async () => {
    while (!hasEnded) {
      const came = cameThrough(await control.devices().catch(() => []), address).find(({ name, at }) => before.get(name) !== at);
      if (came) {
        return came;
      }
      if (performance.now() - began > wordMs) {
        sayWhere();
      }
      await Promise.race([Bun.sleep(pauseMs), until.promise]);
    }
    return undefined;
  };
  const came = await terminal.quietly(waits());
  hasEnded = true;
  until.resolve();
  if (came) {
    say(`${came.name} came through the relay on ${localTime(came.at)}. If Wi-Fi and Tailscale were off on it, your router lets your phones in, and it works over mobile data.`);
  } else {
    say("No phone has come through the relay yet. monad relay status says when one did.");
    sayWhere();
  }
}

// ---------------------------------------------------------------- allow

/** Whether a command is about the relay on this Mac: it says so, or it names no server and the present relay is that one. */
export async function isAboutHere({ home, mac }: RelayDeps, { here, server }: RelayFlags): Promise<boolean> {
  if (here || server !== undefined) {
    return here === true;
  }
  const { saved, ordered } = readNote(home);
  return saved === undefined ? ordered === undefined && (await mac?.hasJob()) === true : saved.here === true;
}

export async function allowHere(deps: RelayDeps, flags: RelayFlags & { name: string }): Promise<number> {
  const { terminal, home, mac } = deps;
  const say = (text: string): void => terminal.write(`${text}\n`);
  const no = mac === undefined ? undefined : asRoot();
  if (no !== undefined) {
    say(`${no}\nNothing was changed.`);
    return 1;
  }
  const [job, address] = [mac?.job(), addressHere(notedHere(home), readNote(home))];
  if (mac === undefined || job === undefined) {
    say(mac === undefined ? NO_MAC : `There is no relay on this Mac that ${AGAIN} made. Nothing was changed.`);
    return 1;
  }
  if (portOf(address) !== job.port) {
    say(`Your phones are not told of the relay on this Mac yet. First go on with that: ${AGAIN}\nNothing was changed.`);
    return 1;
  }
  const next = `On that computer, run: monad device expose --relay ${address}`;
  if (job.names.includes(flags.name)) {
    say(`That computer may use the relay on this Mac already.\n${next}`);
  } else {
    say(
      `This lets the computer ${flags.name} have a line at the relay on this Mac. Only who has the key of that computer can use the name. The relay starts anew for it, so the lines through it break for a few seconds.`,
    );
    const cannot = mac.cannot();
    if (cannot !== undefined) {
      say(`${cannot}\nNothing was changed.`);
      return 1;
    }
    if (!(await agreed(deps, flags.yes, "allow"))) {
      return 1;
    }
    const put = await terminal.toTheEnd(() => mac.put({ names: [flags.name] }));
    if (!put.ok) {
      say(`${put.why}\n${await whatIsThere(mac)}`);
      return 1;
    }
    say(next);
  }
  (await backIn(address as string, job.port, deps)).forEach(say);
  return 0;
}

/** Whether the home's own address leads here from here. Nothing of that says whether who calls from outside gets in. */
async function leadsBackIn(address: string, port: number, { askForMs }: Pick<RelayDeps, "askForMs">): Promise<boolean> {
  const addresses = await addressesOf(hostOf({ address }));
  return (await askRelay(addresses, port, { forMs: askForMs ?? 0 })).some(({ why }) => why === undefined);
}

// ---------------------------------------------------------------- status

/** What there is to say of the relay on this Mac, and whether it answers here. Undefined where there is none. `own` is this computer's name at a relay. */
export async function statusHere(deps: RelayDeps, ways: WaysResponse, own: string): Promise<{ lines: string[]; answers: boolean } | undefined> {
  const { control, home, mac } = deps;
  if (mac === undefined || !(await mac.hasJob())) {
    return undefined;
  }
  const [noted, note] = [notedHere(home), readNote(home)];
  const [job, address, runs] = [mac.job(), addressHere(noted, note), await mac.runs()];
  if (job === undefined) {
    return { lines: [`On this Mac there is the job of a relay, and its file is gone or damaged, so monad cannot say where it listens. ${AGAIN} writes it anew, and ${AWAY} takes the relay away.`], answers: false };
  }
  const { port, names, monad } = job;
  const answers = (await askRelay(["127.0.0.1"], port, { forMs: deps.askForMs ?? 0 }))[0]?.why === undefined;
  deps.terminal.write(`${ASKS_ROUTER}\n`);
  const [outer, atHome] = [await mac.outer(), await mac.atHome()];
  const came = address === undefined ? undefined : cameThrough(await control.devices(), address, noted.openedAt).toSorted((a, b) => b.at.localeCompare(a.at))[0];
  const isTried = noted.isTried === true || came !== undefined;
  const firewall = await mac.firewall();
  // That this one may keep phones out is settled once one came through.
  const wall = isTried && firewall === "on" ? [] : firewallText(firewall, monad);
  const ofTheJob = [
    runs
      ? `On this Mac the relay runs as the job ${RELAY_JOB}, at port ${port}, since ${localTime(runs.since.toISOString())} (pid ${runs.pid}), for:`
      : `On this Mac the relay is to run as the job ${RELAY_JOB}, at port ${port}, and it does not run now. It is for:`,
    ...names.map((name) => `  ${name}${name === own ? "  (this computer)" : ""}`),
    ...whatIsWrong(job, runs !== undefined, answers, mac.lastWord()),
    ...(runs?.isOlder ? [`monad was renewed since then, and the relay is still the one from before. ${AGAIN} renews it too.`] : []),
  ];
  if (address === undefined && hereIsRefused(home) !== undefined) {
    return { answers, lines: [...ofTheJob, "So monad cannot say at which address your phones look for it, if they were told of it.", `To take the relay away: ${AWAY}`] };
  }
  // Of one whose address is a server's by now the phones were told, and the steps for the router are done. The note has no place for it where an older
  // server stays beside that one.
  const isLeft = address === undefined && (hereIn(note) !== undefined || (addressTaken(noted) !== undefined && noted.next === undefined));
  if (!isLeft && portOf(address) !== port) {
    return {
      answers,
      lines: [
        ...ofTheJob,
        `Your phones are not told of port ${port} yet.`,
        ...(whyShared(outer, port) ?? [...toOpen(port, atHome, outer, wall), `When it is open, run: ${AGAIN}`]),
        `To take the relay away: ${AWAY}`,
      ],
    };
  }
  if (address === undefined || !callsOf(ways).includes(address)) {
    return { answers, lines: [...ofTheJob, `monadd does not call it, so your phones do not come through it. ${AGAIN} changes that, and ${AWAY} takes the relay away.`] };
  }
  const isPresent = ways.relay?.address === address;
  return {
    answers,
    lines: [
      ...ofTheJob,
      ...(await ofTheAddress(deps, outer, address, port, { isTried, others: names.some((name) => name !== own), isPresent, isAlone: callsOf(ways).length === 1 })),
      ...wall,
      came === undefined ? `No phone has come through it at ${address} yet, as far as monadd knows.` : `${came.name} came through it last, on ${localTime(came.at)}.`,
      // Of one that does not run, and of an old one, that is not the question.
      ...(!isTried && answers && isPresent ? ifNobody(address, port, atHome, secondOf(outer)) : []),
      afterRestart(await mac.signIn()),
    ],
  };
}

function whatIsWrong({ monad, isGone, port }: RelayJob, isRunning: boolean, answers: boolean, last: string | undefined): string[] {
  if (isGone) {
    return [`The program ${monad} is not there any more, as when monad was moved, so launchd cannot start it again. Run ${AGAIN} with the monad that you use now.`];
  }
  if (isRunning && answers) {
    return [];
  }
  return [
    ...(isRunning ? [`It does not answer at port ${port}.`] : []),
    ...(last === undefined ? [] : [`The last thing that it said: ${last}`]),
    `${AGAIN} starts it anew. launchd does that by itself only while you are signed in at the screen of this Mac.`,
  ];
}

/** Where the home has no address of its own, which can also be so since yesterday. */
const whyShared = (outer: Outer, port: number): string[] | undefined => (outer.kind === "shared" ? whyNoWayIn(outer, { port, again: AGAIN }) : undefined);

/**
 * Whether what phones are told is still right, as far as one can see it from here. `isTried`: a phone came through there. `isPresent`: it is the relay
 * that they are told first, and `isAlone` that monadd calls no other one.
 */
async function ofTheAddress(
  deps: RelayDeps,
  outer: Outer,
  address: string,
  port: number,
  { isTried, others, isPresent, isAlone }: { isTried: boolean; others: boolean; isPresent: boolean; isAlone: boolean },
): Promise<string[]> {
  const host = hostOf({ address });
  const addresses = await addressesOf(host);
  const isNumber = isIP(host) !== 0;
  const shared = whyShared(outer, port);
  if (shared) {
    return shared;
  }
  if (outer.kind === "public" && !addresses.includes(outer.address)) {
    const lost = isAlone ? "So a phone that is out finds nobody." : "So a phone that is out does not find this Mac by that.";
    // To run the install again would make the old one the present one, for an address that no phone needs then.
    const old = "The present relay is another one, so that matters only to a phone that has not heard of that.";
    if (!isNumber) {
      return [
        `Your home has the address ${outer.address}, as your router says, and the name ${host} ${addresses.length === 0 ? "cannot be looked up" : `leads to ${addresses.join(" and ")}`}. ${lost} ${isPresent ? "See what your router's page says of the name." : old}`,
      ];
    }
    const next = `un on each other computer that uses it: monad device expose --relay ${placeText(outer.address, port)}`;
    return [
      `Your home has another address than before: your router says ${outer.address}, and ${isPresent ? "your phones are told" : "phones know this relay as"} ${address}. ${lost} ${isPresent ? `This has them told the new one: ${AGAIN}` : old}`,
      ...(others ? [isPresent ? `Then r${next}` : `R${next}`] : []),
    ];
  }
  const second = secondOf(outer);
  const said =
    outer.kind === "public"
      ? [`Your home has the address ${outer.address}, as your router says, and your phones are told ${address}.`]
      : [
          ...(second === undefined ? [] : [openInBoth(second, port)]),
          `Your phones are told ${address}${isNumber ? "" : `, which leads to ${addresses.join(" and ") || "nobody"}`}.`,
          ...(isNumber ? [unseen(host, outer, AGAIN)] : []),
        ];
  if (isTried) {
    return said;
  }
  return [
    ...said,
    (await leadsBackIn(address, port, deps))
      ? `From this Mac a relay answers at ${address}, so your router leads a call to that port from inside to this Mac. Whether it and your provider let in who calls from outside, only a phone without Wi-Fi can show.`
      : `From this Mac nobody answers at ${address}. That does not mean that the port is closed: many routers lead a call from inside nowhere. Only a phone without Wi-Fi can show it.`,
  ];
}

// ---------------------------------------------------------------- uninstall

/** The note of the relays, or what is wrong with it. */
function noteOrNot(home: string): { note: Note; damaged?: string } {
  try {
    return { note: readNote(home) };
  } catch (error) {
    return { note: {}, damaged: `${messageOf(error)}.` };
  }
}

/** This computer's name at a relay, where its keys can be read. */
function nameHere(home: string): string | undefined {
  try {
    const keys = keysOf(home);
    return keys && relayName(keys.signKey);
  } catch {
    return undefined;
  }
}

/** Everybody can talk to it, so nothing that is wrong with the rest of monad keeps a person from ending it. */
export async function uninstallHere(deps: RelayDeps, flags: RelayFlags): Promise<number> {
  const { terminal, control, home, mac } = deps;
  const say = (text: string): void => terminal.write(`${text}\n`);
  if (mac === undefined) {
    say(NO_MAC);
    return 1;
  }
  const no = asRoot();
  if (no !== undefined) {
    say(`${no}\nNothing was changed.`);
    return 1;
  }
  const [path, hasJob, job, { note, damaged }] = [relayHerePath({ MONAD_HOME: home }), await mac.hasJob(), mac.job(), noteOrNot(home)];
  const [{ note: noted, refused }, saved] = [relayHereFile(path), hereIn(note)];
  const address = addressHere(noted, note);
  const lastAt = noted.next ?? addressTaken(noted);
  if (!hasJob && address === undefined && lastAt === undefined && refused === undefined) {
    say("There is no relay on this Mac that monad made. Nothing was changed.");
    return 1;
  }
  const now = await control.ways().catch((error) => ({ ok: false, error: messageOf(error) }) as const);
  const end = now.ok ? await endOf(deps, now.ways, (each) => each === address) : undefined;
  const own = nameHere(home);
  const others = own === undefined ? 0 : (job?.names.filter((name) => name !== own).length ?? 0);
  say(
    hasJob
      ? `This ends the relay on this Mac and takes its files away: the job ${RELAY_JOB}, the rules of its sandbox and its log. monad and monadd stay.`
      : "The job of the relay on this Mac is gone already. This takes away what is left of it, and has monadd call it no more.",
  );
  if (!now.ok && address !== undefined) {
    say(`monadd does not answer (${now.error}), so it hears of this later. The relay ends without it.`);
  }
  if (others > 0) {
    say(`It is there for ${others === 1 ? "one other computer" : `${others} other computers`} too, which ${others === 1 ? "loses" : "lose"} it.`);
  }
  end?.text.forEach(say);
  if (!(await agreed(deps, flags.yes, "uninstall --here"))) {
    return 1;
  }
  const ports = [...new Set([job?.port, portOf(address), portOf(lastAt)])].filter((port) => port !== undefined);
  const at = ports.length === 0 ? "its port" : `port ${ports.join(" and port ")}`;
  const removed = await terminal.toTheEnd(() => mac.remove(ports));
  if (!removed.ok) {
    say(`${removed.why} So everybody can still knock at ${at}. Nothing was taken away. Run the same again.`);
    say(`If that does not help: close ${at} in your router, delete ~/Library/LaunchAgents/${RELAY_JOB}.plist, and restart this Mac. Without that file launchd starts no relay.`);
    return 1;
  }
  if (hasJob) {
    say("The relay on this Mac has ended, and nobody can knock there any more.");
    say(`If ${at} is open in your router, close it there. Nobody listens behind it any more.`);
  }
  if (damaged !== undefined) {
    say(damaged);
  }
  // Of one of which no phone was told monadd never heard.
  const isTold = address === undefined || (now.ok && (end === undefined || (await end.run().catch((error) => say(`${messageOf(error)}.`))) === true));
  if (!isTold) {
    // By what is noted of the relay the next run finds monadd's line to it.
    say(`monadd was not told, so it goes on calling the relay at ${address}, where nobody is. Once monadd runs again, run the same again: ${AWAY}`);
    return 1;
  }
  if (refused !== undefined) {
    say(`${refused}. So monad did not go by what it said of that relay, and it is deleted now.`);
  }
  // Where nothing says what monadd was told of it, the line to it can be one that nobody knows.
  const isKnown = address !== undefined || noted.next !== undefined || noted.servers !== undefined;
  const unknown = isKnown || !now.ok ? [] : callsOf(now.ways).filter((at) => (job === undefined || portOf(at) === job.port) && !serversIn(note).some((one) => one.address === at));
  unknown.forEach((at) => say(`monadd goes on calling the relay at ${at}. If that was the one on this Mac, this ends the line to it: monad device unexpose --relay ${at}`));
  saveRelayHere(undefined, path);
  if (saved !== undefined) {
    forget(home, saved);
  }
  if (now.ok && now.ways.home) {
    say("The door for the home network stays as it is. monad device unexpose --home closes it.");
  }
  return 0;
}
