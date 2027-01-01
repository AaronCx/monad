import { relayPlace } from "@aaroncx/protocol";
import { addressesOf, type Asked, askRelay, isSameHost, NOT_LET_IN, placeText } from "./relay-ask.ts";
import { type Ordered, readNote, type Saved, writeNote } from "./relay-note.ts";
import { FIRST_LINE, LAST_LINE, pastedScript, scriptFacts } from "./relay-paste.ts";
import { agreed, callsAnother, endingOf, haveItCalled, isHost, keysOf, MONADD_CALLS, openAtProvider, openToAll, ownName, publicPlace, type RelayDeps } from "./relay-reach.ts";
import { whyNot } from "./relay-way.ts";
import { isSshTarget } from "./ssh.ts";
import { isYes } from "./terminal.ts";

/**
 * `monad relay install` without a server (decision record 0023, "A server without ssh"): it leads through the order of one, whose form takes
 * monad's start script (relay-paste.ts), waits until the relay on it answers, and has monadd call it. monad never signs in there, so what it
 * says of such a server is what can be seen from here.
 */

export interface OrderFlags {
  /** For the start script: the first of them that is free on the server. */
  ports: readonly number[];
  /** Somebody named it himself. */
  port?: number;
  /** More computers for the start script. */
  allow: readonly string[];
  /** The server is there already, and this is its address. */
  address?: string;
  yes: boolean;
}

/** As a person reads them: "port 443, or 7334 where something else has that". */
export const portsText = ([first, ...rest]: readonly number[]): string => `port ${first}${rest.length === 0 ? "" : `, or ${rest.join(", or ")} where something else has that`}`;

/** What the server at one address is to this computer, by whatever name it is called now. */
interface Known {
  /** monadd calls the relay there now. */
  isCalled: boolean;
  /** What install noted of it. */
  saved?: Saved;
  /** The relay that an install put on another server, if there is one. */
  left?: Saved;
}

/** A new server is made, starts for the first time and fetches Bun before its relay answers. */
const ORDER_MS = { forMs: 10 * 60_000, pauseMs: 3_000, wordMs: 60_000 };
const EXAMPLE = "such as 203.0.113.5";

type Named = Partial<Pick<OrderFlags, "port" | "allow">>;

/** What the command was started with goes into each one that it says to run: without it the script would be another one, or the relay not found. */
const portWords = ({ port }: Named): string => (port === undefined ? "" : ` --port ${port}`);
const allWords = ({ port, allow = [] }: Named): string => [portWords({ port }), ...allow.map((name) => ` --allow ${name}`)].join("");

/** What to run where nobody can be asked. */
export const withoutTerminal = (named: Named): string => `monad relay install asks some questions, and this is no terminal. Nothing was changed. In its place, for a server that you reach with ssh:
  monad relay install root@<address>${allWords(named)} --yes
For one that you still have to order, without ssh:
  monad relay install${allWords(named)} --paste > start-script.sh      the script that goes into the form of the order
  monad relay install --address <address>${portWords(named)} --yes      once the server is there
`;

/** What to look at where the relay of such a server answers no more. Its start script did its work, so that is not the reason. */
export const ANSWERED_BEFORE =
  'It answered before. The server\'s page at the provider shows whether the server runs, and whether a firewall is in front of it. Its "Console" leads into the server, where systemctl status monad-relay says how the relay is. If that cannot be mended, monad relay install leads through the order of another one.';

/** How the relay of a server stands that was ordered, as this computer finds it now. `calls` is what monadd calls. */
export async function howOrdered({ home }: Pick<RelayDeps, "home">, { host, ports }: Ordered, calls?: string): Promise<string> {
  // With its keys this computer gets its line there for a moment. That is not to be taken from monadd.
  const keys = calls !== undefined && (await isSameHost(hostIn(calls), host)) ? undefined : keysOf(home);
  const addresses = await addressesOf(host);
  const found = (await Promise.all(ports.map(async (port) => await askRelay(addresses, port, { forMs: 0, keys })))).flat().map(({ why }) => why);
  if (found.includes(undefined)) {
    return "answers now";
  }
  return found.includes(NOT_LET_IN) ? `answers, but ${NOT_LET_IN}: it is another one than yours, or its start script was made without the name of this computer` : "does not answer yet";
}

/** Somebody pressed Ctrl-C at a question, or there is no more input. */
class Stopped extends Error {}

export async function orderRelay(deps: RelayDeps, flags: OrderFlags, bySsh: (server: string) => Promise<number>): Promise<number> {
  const { terminal, control, home } = deps;
  const say = (text: string): void => terminal.write(`${text}\n`);
  const now = await control.ways();
  if (!now.ok) {
    say(whyNot(now));
    return 1;
  }
  const order = new Order(deps, flags, now.ways.relay?.address);
  const { ordered } = readNote(home);
  if (flags.address !== undefined) {
    return await order.goTo(flags.address, { ordered });
  }
  if (!terminal.interactive) {
    terminal.write(withoutTerminal(flags));
    return 1;
  }
  try {
    return await order.ask(ordered, bySsh);
  } catch (error) {
    if (!(error instanceof Stopped)) {
      throw error;
    }
    say(`Stopped. Nothing was changed. To go on, run ${order.command()} again.`);
    return 130;
  }
}

class Order {
  constructor(
    private readonly deps: RelayDeps,
    private readonly flags: OrderFlags,
    /** What monadd calls now. */
    private readonly before: string | undefined,
  ) {}

  /** The same once more, or with other words behind it. */
  command(more = ""): string {
    return `monad relay install${allWords(this.flags)}${more}`;
  }

  /** What finds the relay by its address. A port goes along where nobody looks at it by himself. */
  private byAddress(host: string, ports: readonly number[]): string {
    return `monad relay install --address ${host}${portWords({ port: this.flags.port ?? ports.find((port) => !this.flags.ports.includes(port)) })}`;
  }

  private say(text: string): undefined {
    this.deps.terminal.write(`${text}\n`);
  }

  /** What the person typed, as it is taken by `accept`, which says by itself what is wrong with anything else. */
  private async typed<T>(question: string, accept: (text: string) => T | undefined | Promise<T | undefined>): Promise<T> {
    for (;;) {
      const text = await this.deps.terminal.ask(question);
      if (text === undefined) {
        throw new Stopped();
      }
      const taken = await accept(text.trim());
      if (taken !== undefined) {
        return taken;
      }
    }
  }

  /** One of the numbers, as the lines above the question have them. */
  private async number(numbers: readonly string[]): Promise<string> {
    const question = `${numbers.slice(0, -1).join(", ")} or ${numbers.at(-1)}? `;
    return await this.typed(question, (text) => (numbers.includes(text) ? text : undefined));
  }

  // -------------------------------------------------------------- the conversation

  async ask(ordered: Ordered | undefined, bySsh: (server: string) => Promise<number>): Promise<number> {
    const { home } = this.deps;
    if (ordered !== undefined) {
      const isToGoOn = await this.typed(`You ordered a server, ${ordered.host}, whose relay monadd does not call yet. Go on with it? [Y/n] `, (text) => text === "" || isYes(text));
      if (isToGoOn) {
        return await this.goTo(ordered.host, { ordered });
      }
      writeNote(home, { saved: readNote(home).saved });
      this.say("");
    }
    this.say("So that your phones reach this computer from anywhere, the two need a place to meet: a small server in the internet, which monad makes a relay.");
    if (this.before !== undefined) {
      this.say(`They have one already, at ${this.before}. How that stands: monad relay status. To renew what runs there takes ssh, so 1. With 2 or 3 another server takes its place.`);
    }
    this.say("");
    this.say("  1  I have a server, and sign in to it with ssh");
    this.say("  2  I want to order one. That needs no ssh, and monad says each step");
    this.say("  3  I have ordered one with monad's start script in it, and it has an address now");
    switch (await this.number(["1", "2", "3"])) {
      case "1":
        return await bySsh(
          await this.typed("What you write behind ssh to get there, such as root@203.0.113.5: ", (text) => {
            const server = text.replace(/^ssh\s+/, "");
            return isSshTarget(server) ? server : this.say("That is no name of a user and a server as ssh takes it.");
          }),
        );
      case "2":
        return await this.newServer();
      default:
        this.say(`\n${this.whatItMeans(this.flags.ports).join("\n")}\n`);
        return await this.goTo(await this.address(`The address of the server, as the provider shows it, ${EXAMPLE}: `));
    }
  }

  private async newServer(): Promise<number> {
    const { ports, allow } = this.flags;
    const changes = this.whatChanges({ isCalled: false, left: readNote(this.deps.home).saved });
    const script = pastedScript(ports, [...new Set([await ownName(this.deps), ...allow])]);
    this.say(`
You open an account at a provider and pay there, for the smallest servers some dollars a month. monad has nothing to do with that and recommends nobody. Its README has a table of what some of them take, with the day on which it was read.

${this.whatItMeans(ports, changes).join("\n")}

  1. Open an account at a provider of servers, often called VPS or cloud servers. In the form of the order there has to be a field for a script: it is called "User data", "Startup script" or "Cloud-init", and is often below "Advanced" or "Additional options".
  2. Fill in the form, and do not order yet. Choose Ubuntu, the smallest size, and a place near to you. Leave it an IPv4 address of its own, if it asks.
  3. If the form wants a password or an SSH key, give it one and keep it. monad needs neither, and does not want to know it. It is for you, should you want to sign in there one day.
  4. Paste the script into that field. This comes before the order: most servers run it at their first start and never later.
  5. Order the server, and wait until the provider shows its address.

${scriptFacts(script)}${
      allow.length > 0
        ? ""
        : `\nIt is for this computer. For another one of yours too, press Ctrl-C and run ${this.command(" --allow <name>")}, with the name that monad relay status says there. To add one later takes ssh.`
    }`);
    await this.handOver(script);
    const question = `The address, ${EXAMPLE}: `;
    this.say(`\nOnce the server has an address, type it here. Until then this can wait, and so can you: when you press Ctrl-C and run ${this.command()} again, take 3 there. For the script once more, type script.`);
    for (;;) {
      const address = await this.address(question, "script");
      if (address !== "script") {
        return await this.goTo(address, { isNew: true });
      }
      await this.handOver(script);
    }
  }

  /** Gets the script to where the form is. Only the person knows where that is: who sits at a phone with a terminal has another clipboard than this computer. */
  private async handOver(script: string): Promise<void> {
    const { terminal, copyHere, copyThere } = this.deps;
    this.say("\nWhere do you fill in the form?");
    if (copyHere) {
      this.say("  1  On this computer. monad puts the script into its clipboard");
    }
    this.say("  2  On another device, at which you see this now, such as a phone that came here by ssh. monad hands the script to the terminal there, and some terminals put it into the clipboard");
    this.say("  3  Neither, or it did not arrive. monad prints the script here, for you to mark and copy");
    const way = await this.number(copyHere ? ["1", "2", "3"] : ["2", "3"]);
    const file = `${this.command(" --paste")} > start-script.txt`;
    const look = `Paste it, and look at both ends in the form: it begins with ${FIRST_LINE} and ends with "${LAST_LINE}"`;
    if (way === "1" && (await copyHere?.(script))) {
      this.say(`It is in the clipboard of this computer. ${look}`);
    } else if (way === "1") {
      this.say("The clipboard of this computer did not take it. Type script below for another way.");
    } else if (way === "2") {
      await copyThere(script);
      this.say(`It went to your terminal, and whether that took it cannot be seen from here. Some ask you first, some allow it only after a change in their settings, and some never do. ${look}`);
      this.say(`If something else comes, or nothing: type script below for another way. Or write it into a file that the other device can open, and copy it there: ${file}. There is no secret in it, so you can also send it to yourself.`);
    } else {
      terminal.write(`\n${script}\n`);
      this.say(`Copy all of it, without the empty lines around it. In a narrow window some terminals put a break of their own into each long line when they copy. Make it wider then, or take the script from a file: ${file}`);
    }
  }

  /** An address at which a phone can find somebody. `other` is a word that is taken too. */
  private async address(question: string, other?: string): Promise<string> {
    return await this.typed(question, async (text) => {
      if (text === other) {
        return text;
      }
      const host = text.toLowerCase().replace(/^\[(.*)\]$/, "$1");
      if (!isHost(host)) {
        return this.say(`That is no address of a server. It looks like 203.0.113.5${other === undefined ? "" : `. For the start script once more type ${other}`}.`);
      }
      const place = await publicPlace(host, this.deps.isPublic, "Take the public address that the provider shows.");
      return "why" in place ? this.say(place.why) : host;
    });
  }

  /** What it is for the person that his phones come through a server, at one of these ports. */
  private whatItMeans(ports: readonly number[], changes: string[] = []): string[] {
    return [MONADD_CALLS, ...changes, ...openToAll(`port ${ports.join(" or ")}`)];
  }

  /** What becomes of the relay that monadd calls now. Only with an address it is known whether that is another one: a new server always is. */
  private whatChanges({ isCalled, left }: Known, host?: string): string[] {
    const { before } = this;
    if (before === undefined) {
      return [];
    }
    const ending = left && endingOf(left).now;
    if (!isCalled) {
      return callsAnother(before, ending ? [ending] : []);
    }
    return [
      hostIn(before) === host
        ? `${host} is the server whose relay monadd calls already.`
        : `${host} leads to the server that your phones know as ${before}, and they hear of the new name the next time that they reach this computer.`,
      ending ?? "Nothing is left behind by this, so keep that server.",
    ];
  }

  private async known(host: string): Promise<Known> {
    const { saved } = readNote(this.deps.home);
    const isIt = async (address: string | undefined): Promise<boolean> => address !== undefined && (await isSameHost(hostIn(address), host));
    return { isCalled: await isIt(this.before), ...((await isIt(saved?.address)) ? { saved } : { left: saved }) };
  }

  // -------------------------------------------------------------- the server is there

  /**
   * Waits until the relay there answers, and has monadd call it. The address is noted first, so that nothing is lost when somebody ends this.
   * With `isNew` the person was led through the order of that server, and has read what becomes of the one before.
   */
  async goTo(host: string, { ordered, isNew = false }: { ordered?: Ordered; isNew?: boolean } = {}): Promise<number> {
    const { home, isPublic, terminal } = this.deps;
    const isOrdered = ordered?.host === host;
    const place = isHost(host) ? await publicPlace(host, isPublic, "Name the public address that the provider shows.") : { why: `"${host}" is no address at which a phone finds a server.` };
    if ("why" in place) {
      this.say(place.why);
      return 1;
    }
    const known = await this.known(host);
    // Where nobody named a port: those in the script of the order, or first the one at which the relay was found before.
    const noted = relayPlace(known.saved?.address ?? "")?.port;
    let { ports } = this.flags;
    if (this.flags.port === undefined && isOrdered) {
      ports = ordered.ports;
    } else if (this.flags.port === undefined && noted !== undefined) {
      ports = [...new Set([noted, ...ports])];
    }
    const changes = this.whatChanges(known, host);
    if (this.flags.address !== undefined) {
      // Who runs the same once more has read all of this.
      if (!(isOrdered && terminal.interactive)) {
        this.say(`This has your phones and this computer meet at the server ${host}${known.saved?.server === undefined ? ", on which monad's start script made a relay" : ""}.`);
        this.say(`${this.whatItMeans(ports, changes).join("\n")}\n`);
        if (!(await agreed(this.deps, this.flags.yes, "install"))) {
          return 1;
        }
      }
    } else if (!isOrdered && changes.length > 0 && !(isNew && !known.isCalled)) {
      // In the conversation the address comes last, and only now it is known what is still to say.
      this.say(changes.join("\n"));
      if (!known.isCalled && !(await agreed(this.deps, this.flags.yes, "install"))) {
        return 1;
      }
    }
    const name = await ownName(this.deps);
    writeNote(home, { ...readNote(home), ordered: { host, ports: [...ports] } });

    const { forMs, pauseMs, wordMs } = this.deps.order ?? ORDER_MS;
    this.say(`Looking for the relay at ${host}, ${portsText(ports)}. A new server often takes some minutes until it answers, and this waits ${minutesText(forMs)} at most. Ctrl-C loses nothing: monad relay install goes on with this address.`);
    const began = performance.now();
    for (let said = 0; ; await Bun.sleep(pauseMs)) {
      const asked = await Promise.all(ports.map(async (port) => ({ port, answers: await askRelay(place.addresses, port, { forMs: 0 }) })));
      const found = asked.find(({ answers }) => answers.some(({ why }) => why === undefined));
      if (found) {
        return await this.call(host, found, known, name);
      }
      const waited = performance.now() - began;
      if (waited >= forMs) {
        this.say(this.whereToLook(host, asked, known, minutesText(forMs)));
        return 1;
      }
      if (Math.floor(waited / wordMs) > said) {
        said = Math.floor(waited / wordMs);
        this.say(`Nothing yet, after ${minutesText(waited)}.`);
      }
    }
  }

  private async call(host: string, { port, answers }: { port: number; answers: Asked[] }, { saved, left }: Known, name: string): Promise<number> {
    const address = placeText(host, port);
    const again = this.byAddress(host, [port]);
    const server = saved?.server;
    this.say(`A relay answers at port ${port}. Now monadd calls it.`);
    const code = await haveItCalled(this.deps, {
      address,
      answers,
      before: this.before,
      words: {
        runs: [`The relay runs, and this computer reaches it at ${address}.`],
        refused: `A relay of monad's answers at ${address}, but it does not let this computer in. Either that is another one than yours, or the start script of that server was made without the name of this computer: ${name}.`,
        again: `To try again, run: ${again}`,
        byName: this.byAddress("<name>", [port]),
        left: left && endingOf(left).after,
        next:
          server === undefined
            ? [
                `For another computer of yours whose name stood in the start script too, run there: ${again}`,
                `monad never signed in to that server, so it can look at nothing there and change nothing. To end the relay, delete the server at the provider, and then run monad relay uninstall ${host} --gone here.`,
                `If you can sign in there with ssh after all, all other commands work with that, such as monad relay status root@${host}.`,
              ]
            : [`For another computer of yours that uses this relay too, run there: ${again}`, `All other commands go to that server by ssh, such as monad relay status ${server}.`],
      },
    });
    if (code === 0) {
      writeNote(this.deps.home, { saved: { ...(server === undefined ? {} : { server }), address, named: true } });
    }
    return code;
  }

  /** What to look at where nobody answered, the most likely first. */
  private whereToLook(host: string, asked: { port: number; answers: Asked[] }[], { isCalled, saved }: Known, minutes: string): string {
    const numbers = asked.map(({ port }) => port);
    const ports = numbers.join(" and ");
    const none = `No relay answered at ${host} in ${minutes}:
${asked.flatMap(({ port, answers }) => answers.map(({ address, why }) => `  ${placeText(address, port)}: ${why}`)).join("\n")}`;
    const end = `${isCalled ? "monadd goes on trying." : "monadd was not told of this server, so nothing has changed for your phones."}
To wait again, or when something has changed: ${this.byAddress(host, numbers)}`;
    if (saved) {
      return `${none}\n${saved.server === undefined ? ANSWERED_BEFORE : `monad signed in to that server before, so it can say more: monad relay status ${saved.server}`}\n${end}`;
    }
    return `${none}
What to look at, the most likely first:
  1. The script. It has to be in the form before the order, because most servers run it at their first start and never later. If it was not, or not all of it, delete the server and order one anew.
  2. A firewall of the provider's: ${openAtProvider(`ports ${ports}`)} The server can have one of its own too, which some providers put into their Ubuntu. monad opens only ufw. Where there is another one, the log below says so, with what to run.
  3. The address. Compare ${host} with the one on the server's page.
  4. The system. The script is for Ubuntu 20.04 and later and for Debian 10 and later, on a processor of 64 bit.
What the script did is written on the server, in /var/log/cloud-init-output.log. Without ssh the server's page has a "Console" for that, in which you sign in as root with the password of the server. If you gave it a key, ssh goes there as well: tail -n 30 /var/log/cloud-init-output.log
Where that file has nothing of monad's, look into the system's log: journalctl -b --no-pager | grep -A 20 "this server is to be a relay"
${end}`;
  }
}

const hostIn = (address: string): string => relayPlace(address)?.host ?? "";

const minutesText = (ms: number): string => {
  const minutes = Math.round(ms / 60_000);
  return minutes === 1 ? "1 minute" : `${minutes} minutes`;
};
