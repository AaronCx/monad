#!/usr/bin/env bun
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * A stand-in for systemctl and loginctl, run as `<bun> fake-systemd.ts --state <dir> systemctl|loginctl <their args>` (MONAD_SYSTEMD_PROGRAMS
 * can hold that command line), for tests of what is asked and said around the service. It tells no systemd anything: it reads the unit by the
 * rules in systemd.syntax(7) and systemd.service(5), which are written down here once more on purpose, and starts its program itself. It
 * starts nothing again after a crash: what systemd does then only systemd knows (test/autostart-on-runner.ts).
 *
 * In <dir>: no-bus and offline make it answer as for an account without a systemd of its own, and as on a computer without one; refuses
 * makes it start nothing; environment has what systemd gives every program; linger is there where the account lingers, and wants-root where
 * only an administrator may change that; elsewhere names the file of a unit that somebody else made; calls gets what it was asked.
 */
const [flag, dir, program, ...args] = process.argv.slice(2);
if (flag !== "--state" || !dir) {
  console.error("fake-systemd: --state <dir> comes first");
  process.exit(2);
}
const at = (name: string) => join(dir, name);
const has = (name: string) => existsSync(at(name));
const read = (name: string) => (has(name) ? readFileSync(at(name), "utf8") : undefined);
function end(code: number, says = ""): never {
  if (says !== "") {
    (code === 0 ? console.log : console.error)(says);
  }
  process.exit(code);
}
const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
appendFileSync(at("calls"), `${[program, ...args].join(" ")}\n`);

/** The words of a value. A % has to be written twice, and in a command a $ too. */
function words(value: string, isCommand: boolean): string[] {
  const found: string[] = [];
  for (let rest = value.trim(); rest !== ""; ) {
    const quote = ['"', "'"].find((each) => rest.startsWith(each));
    const word = (quote ? rest.match(quote === '"' ? /^"((?:\\.|[^"\\])*)"(?=\s|$)/ : /^'((?:\\.|[^'\\])*)'(?=\s|$)/) : rest.match(/^((?:\\.|[^\s\\"'])+)(?=\s|$)/)) as RegExpMatchArray | null;
    if (!word) {
      end(1, `fake-systemd: this is no word of systemd's: ${rest}`);
    }
    rest = rest.slice(word[0].length).trimStart();
    const plain = (word[1] as string)
      .replace(/\\(x[0-9a-f]{2}|.)/g, (_, code) => (code.length === 3 ? String.fromCharCode(Number.parseInt(code.slice(1), 16)) : { n: "\n", t: "\t", s: " " }[code as string] ?? code))
      .replace(/%(.?)/g, (all, next) => (next === "%" ? "%" : end(1, `fake-systemd: ${all} stands for something else`)));
    found.push(isCommand && found.length > 0 ? plain.replace(/\$(.?)/g, (all, next) => (next === "$" ? "$" : end(1, `fake-systemd: ${all} is a variable`))) : plain);
  }
  return found;
}

function unit(text: string) {
  const values = text.split("\n").filter((line) => line !== "" && !/^[#;[]/.test(line)).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)] as [string, string]);
  const all = (name: string) => values.filter(([key]) => key === name).map(([, value]) => value);
  const command = words(all("ExecStart")[0] as string, true);
  if (!command[0]?.startsWith("/") || /["'\\]/.test(command[0])) {
    end(1, "fake-systemd: Executable name contains special characters");
  }
  return { command, cwd: all("WorkingDirectory")[0], env: Object.fromEntries(all("Environment").flatMap((value) => words(value, false)).map((each) => [each.slice(0, each.indexOf("=")), each.slice(each.indexOf("=") + 1)])) };
}

if (program === "loginctl") {
  const command = args.find((each) => !each.startsWith("--"));
  if (command === "show-user") {
    end(has("linger") ? 0 : 1, has("linger") ? "Linger=yes" : "Failed to get user: User ID 501 is not logged in or lingering");
  }
  if (has("wants-root")) {
    end(1, "Could not enable linger: Interactive authentication required.");
  }
  if (command === "enable-linger") {
    writeFileSync(at("linger"), "");
  } else if (command === "disable-linger") {
    rmSync(at("linger"), { force: true });
  }
  end(0);
}

if (args[0] !== "--user") {
  console.log(has("offline") ? "offline" : "running");
  end(has("offline") ? 1 : 0);
}
if (has("offline") || has("no-bus")) {
  end(1, "Failed to connect to bus: No medium found");
}
const [command, name] = args.slice(1);
const home = process.env.HOME as string;
const file = join(home, ".config", "systemd", "user", "monadd.service");
/** What says that it starts at a sign-in is a link, which stays where nobody takes it away. */
const wanted = join(dirname(file), "default.target.wants", "monadd.service");
const isEnabled = lstatSync(wanted, { throwIfNoEntry: false }) !== undefined;
const pid = Number(read("pid") ?? 0);
const runs = pid > 0 && alive(pid);
switch (command) {
  case "show-environment":
    end(0, `HOME=${home}\n${read("environment") ?? ""}`);
    break;
  case "daemon-reload": // systemd goes by what it has read, and not by the file.
    if (existsSync(file)) {
      writeFileSync(at("unit"), readFileSync(file));
    } else {
      rmSync(at("unit"), { force: true });
    }
    break;
  case "show": {
    const from = read("elsewhere") ?? (has("unit") ? file : "");
    console.log(`LoadState=${from ? "loaded" : "not-found"}\nFragmentPath=${from}\nUnitFileState=${isEnabled ? "enabled" : from ? "disabled" : ""}\nActiveState=${runs ? "active" : "inactive"}\nMainPID=${runs ? pid : 0}`);
    break;
  }
  case "enable":
    if (name !== file || !existsSync(file)) {
      end(1, `Failed to enable unit: Unit file ${name} does not exist.`);
    }
    if (!isEnabled) {
      mkdirSync(dirname(wanted), { recursive: true });
      symlinkSync(file, wanted);
    }
    break;
  case "disable":
    rmSync(wanted, { force: true });
    break;
  case "start": {
    if (has("refuses") || !has("unit")) {
      end(1, "Failed to start monadd.service: made up");
    }
    if (!runs) {
      const { command: words, cwd, env } = unit(read("unit") as string);
      const given = Object.fromEntries((read("environment") ?? "").split("\n").filter(Boolean).map((line) => line.split("=", 2)));
      const monadd = Bun.spawn(words, { cwd, env: { HOME: home, ...given, ...env }, stdio: ["ignore", "ignore", "ignore"], detached: true });
      monadd.unref();
      writeFileSync(at("pid"), String(monadd.pid));
    }
    break;
  }
  case "stop":
    if (runs) {
      process.kill(pid, "SIGTERM");
      for (const start = performance.now(); alive(pid); await Bun.sleep(20)) {
        if (performance.now() - start > 2_000) {
          process.kill(pid, "SIGKILL");
        }
      }
    }
    break;
  case "reset-failed":
    break;
  default:
    end(1, `Unknown command verb ${command}.`);
}
