import { monadStateDir } from "@aaroncx/engine";
import { relayName, relayPlace } from "@aaroncx/protocol";
import { RELAY_NAME } from "@aaroncx/protocol/relay";
import { daemonPairingControl, noPairingControl } from "./app-control.ts";
import { ensureDaemon } from "./daemon.ts";
import { isPublic, placeText } from "./relay-ask.ts";
import { allowComputer, installRelay, PORTS, type RelayFlags, relayStatus, uninstallRelay } from "./relay-install.ts";
import { thisMac } from "./relay-mac.ts";
import { portsText, withoutTerminal } from "./relay-order.ts";
import { clipboardProgram, feed, pastedScript, sayOfScript, toTerminal } from "./relay-paste.ts";
import { keysOf, ownName, type RelayDeps, USUAL_PORT } from "./relay-reach.ts";
import { serverScript } from "./relay-server.ts";
import { isSshTarget, Ssh } from "./ssh.ts";
import { isUsualStateDir } from "./starter.ts";
import { starterHere, starterInUse } from "./starters.ts";
import { processTerminal, type Terminal } from "./terminal.ts";

/**
 * What the person types behind `monad relay` for the commands around a relay, `install`, `status`, `allow` and `uninstall`, and what those need of
 * this computer. What each of them does is in relay-install.ts.
 */

const NAME_WANTED = "the name of a computer, as monad relay status prints it there: m- and 32 letters and digits";

// ---------------------------------------------------------------- what the person types

export function parseRelayServerFlags(command: string, argv: readonly string[]): RelayFlags {
  const flags: RelayFlags = { yes: false, all: false };
  const takes = (flag: string): boolean => flag === "--yes" || flag === "-y" || (command === "install" ? ["--address", "--port", "--paste", "--allow", "--here"] : command === "uninstall" ? ["--all", "--gone", "--here"] : command === "allow" ? ["--here"] : []).includes(flag);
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
    } else if (arg === "--here") {
      flags.here = true;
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
  if (flags.here && (flags.server !== undefined || flags.paste || flags.all || flags.gone)) {
    throw new Error("--here is about the relay on this Mac, where there is no server. So it goes with no server, and with none of --paste, --all and --gone");
  }
  if (flags.paste && (flags.server !== undefined || flags.address !== undefined || flags.yes)) {
    throw new Error("--paste prints a start script for a server that is still to be ordered, and does nothing else. It goes with --port and --allow alone");
  }
  if (flags.allow && !flags.here && flags.server === undefined && flags.address !== undefined) {
    throw new Error("--allow names another computer while a server is made the relay, and behind --address is one that is there already. A relay that runs learns one by monad relay allow <name>");
  }
  return flags;
}

// ---------------------------------------------------------------- the command

const isCommand = (word: string): word is keyof typeof COMMANDS => Object.hasOwn(COMMANDS, word);

export function relayUsage(): string {
  return [
    "Usage: monad relay <command>",
    "",
    "  install [--allow <name>]    make a small server in the internet your relay. It asks whether you have one that",
    "                              you reach with ssh, and leads through the order of one if not, without ssh.",
    "                              With another relay than before, also where one is this Mac, monadd calls both until",
    "                              you uninstall one",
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
    "  install --here              make this Mac the relay, without a server. It costs nothing, and your router has to",
    "          [--port N]          let one port in, by hand. Your phones are told once you say that it does. Run once",
    "          [--address <host>]  more it renews the relay, and has them told the address that your home has now.",
    "          [--allow <name>]    --address is a name that your router keeps for your home, or its address where the",
    "                              router does not say that",
    "  status [me@server]          how the relay stands from here, and with a server named also there",
    "  allow <name> [me@server]    let one more computer use it, by the name that status says there. Without a server",
    "                              it is the present one, also on this Mac. --here is the one on this Mac",
    "  uninstall [me@server]       take it off the server again. Where other computers use it too, only this one",
    "            [--all]           goes, unless you pass --all. --gone is for a server that is there no more: then",
    "            [--gone]          only this computer forgets it",
    "  uninstall --here            end the relay on this Mac, and take its files away",
    "  --allow <name> [--port N]   run a relay here, until you end it, for the computers that you name",
    "",
    "--yes answers the question of install, allow and uninstall. Where there is no terminal it also says to",
    "install --here that the port is open in your router, and your phones are told of the relay then.",
  ].join("\n");
}

/** As `monad daemon install` has it on this computer, or could have it. */
function comesBackHere(): RelayDeps["comesBack"] {
  const starter = isUsualStateDir() ? starterHere() : undefined;
  return { by: starterInUse() ? "at-sign-in" : starter ? "can-install" : "by-hand", here: starter?.here ?? "this computer" };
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
  const own = processTerminal();
  // What is to run to its end does so also where the window is closed meanwhile, or somebody ends monad from outside.
  let atWork: Promise<unknown> = Promise.resolve();
  const terminal: Terminal = {
    ...own,
    toTheEnd(work) {
      const done = own.toTheEnd(work);
      atWork = done.catch(() => {});
      return done;
    },
  };
  if (command === "install" && !terminal.interactive && !flags.here && flags.server === undefined && flags.address === undefined) {
    terminal.write(withoutTerminal(flags, process.platform === "darwin"));
    return 1;
  }
  const open = new Set<Ssh>();
  // The command names it, or the person does at a question.
  let { server } = flags;
  // The same of this Mac, and from then on everybody can talk to the relay here.
  let startsHere = false;
  const mac = process.platform === "darwin" ? thisMac({ home }) : undefined;
  // However this is ended, the shared connection is not to outlive it: any program of this user could go on with it at the server.
  const end = (code: number): void => {
    void atWork.then(() => Promise.all([...open].map((ssh) => ssh.close()))).finally(() => process.exit(code));
  };
  process.once("SIGTERM", () => end(143));
  // The window was closed, so there is nobody to tell.
  process.once("SIGHUP", () => end(129));
  // While a question is open, Ctrl-C is an answer to that.
  terminal.onInterrupt(() => {
    const undo = server !== undefined ? ` To have nothing left of it on the server, run monad relay uninstall ${server}.` : startsHere ? " The relay runs on this Mac, open to everybody. To have nothing left of it, run monad relay uninstall --here." : "";
    terminal.write(`\nStopped.${command === "install" ? ` To go on, run the same again.${undo}` : ""}\n`);
    end(130);
  });
  const control = await ensureDaemon().then(daemonPairingControl, (error: Error) => {
    if (command === "uninstall" && flags.here) {
      // Everybody can talk to that relay, so a monad that is broken is not to keep a person from ending it.
      return noPairingControl(error.message);
    }
    throw error;
  });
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
      mac: mac && {
        ...mac,
        async put(wanted) {
          startsHere = true;
          const done = await mac.put(wanted);
          startsHere = done.ok;
          return done;
        },
      },
      copyHere: clipboard && ((text) => feed(clipboard, text)),
      copyThere: (text) => toTerminal(terminal.write, text),
    },
    flags,
  );
}
