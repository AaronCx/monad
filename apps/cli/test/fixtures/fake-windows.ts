#!/usr/bin/env bun
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A stand-in for schtasks, reg and whoami, run as `<bun> fake-windows.ts --state <dir> schtasks|reg|whoami <their args>`
 * (MONAD_WINDOWS_PROGRAMS can hold that command line), for tests of what is asked and said around the task. It starts the program of
 * a task itself, as Windows would (IgnoreNew). What the real ones do with the task only Windows knows (test/autostart-on-runner.ts).
 * Two words of its own are for what happens by itself there: `time` is five minutes later, and `sign-in` is a sign-in.
 *
 * In <dir>: refuses makes schtasks take no task, late makes it take one and never say so, hangs makes it answer nothing, locked makes it
 * change and delete none; signed-out makes it start nothing, and say that it did; no-sid makes whoami fail; environment.json has what
 * Windows gives every program; the folder tasks has what it was given, run-key.json the list of what starts at a sign-in, and calls what
 * it was asked.
 */
const [flag, dir, program, ...args] = process.argv.slice(2);
if (flag !== "--state" || !dir) {
  console.error("fake-windows: --state <dir> comes first");
  process.exit(2);
}
const at = (name: string) => join(dir, name);
const has = (name: string) => existsSync(at(name));
const json = (name: string): Record<string, string> => (has(name) ? JSON.parse(readFileSync(at(name), "utf8")) : {});
function end(code: number, says = ""): never {
  if (says !== "") {
    (code === 0 ? console.log : console.error)(says);
  }
  process.exit(code);
}
const alive = (pid: number) => {
  try {
    return pid > 0 && process.kill(pid, 0);
  } catch {
    return false;
  }
};
appendFileSync(at("calls"), `${[program, ...args].join(" ")}\n`);

const home = process.env.HOME as string;
/** Windows gives a program what it has of the account, and nothing of the terminal where somebody made the task. */
function start(command: string, words: string[]): number {
  const started = Bun.spawn([command, ...words], { cwd: dir, env: { HOME: home, USERPROFILE: home, ...json("environment.json") }, stdio: ["ignore", "ignore", "ignore"], detached: true });
  started.unref();
  return started.pid;
}

const taskFile = (name: string) => at(join("tasks", `${name}.xml`));
const pidFile = (name: string) => at(join("tasks", `${name}.pid`));
const runs = (name: string) => existsSync(pidFile(name)) && alive(Number(readFileSync(pidFile(name), "utf8")));
function runTask(name: string): void {
  const xml = readFileSync(taskFile(name), "utf8");
  if (runs(name) || has("signed-out")) {
    return;
  }
  const of = (tag: string) => (xml.match(new RegExp(`<${tag}>([^<]*)</${tag}>`))?.[1] ?? "").replace(/&(lt|gt|quot|amp|#x27);/g, (_, code: string) => ({ lt: "<", gt: ">", quot: '"', amp: "&", "#x27": "'" })[code] as string);
  writeFileSync(pidFile(name), String(start(of("Command"), of("Arguments").split(" "))));
}
const isOn = (name: string) => !/<Enabled>false<\/Enabled>/.test(readFileSync(taskFile(name), "utf8").match(/<Settings>[\s\S]*<\/Settings>/)?.[0] ?? "");

if (program === "time" || program === "sign-in") {
  const names = has("tasks") ? [...new Bun.Glob("*.xml").scanSync(at("tasks"))].map((name) => name.slice(0, -4)) : [];
  names.filter(isOn).forEach(runTask);
  for (const line of program === "sign-in" ? Object.values(json("run-key.json")) : []) {
    const [, command, words] = line.match(/^"([^"]+)" (.*)$/) as RegExpMatchArray;
    start(command as string, (words as string).split(" "));
  }
  end(0);
}

if (program === "whoami") {
  end(has("no-sid") ? 1 : 0, has("no-sid") ? "ERROR: Access is denied." : '"made-up\\me","S-1-5-21-1-2-3-1001"');
}

if (program === "reg") {
  const [command, key, ...more] = args;
  const option = (name: string) => more[more.indexOf(name) + 1] as string;
  if (!key?.endsWith("\\CurrentVersion\\Run")) {
    const lines = Object.entries(json("environment.json")).map(([name, value]) => `    ${name}    REG_SZ    ${value}`);
    end(0, key?.startsWith("HKCU") ? ["", "HKEY_CURRENT_USER\\Environment", ...lines, ""].join("\r\n") : "");
  }
  const list = json("run-key.json");
  const name = option("/v");
  if (command === "add") {
    list[name] = option("/d");
  } else if (list[name] === undefined) {
    end(1, "ERROR: The system was unable to find the specified registry key or value.");
  } else if (command === "query") {
    end(0, `\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Run\r\n    ${name}    REG_SZ    ${list[name]}\r\n`);
  } else {
    delete list[name];
  }
  writeFileSync(at("run-key.json"), JSON.stringify(list));
  end(0);
}

const never = async () => await Bun.sleep(600_000);
if (has("hangs")) {
  await never();
}
const name = args[args.indexOf("/tn") + 1] as string;
if (args[0] === "/create") {
  const bytes = readFileSync(args[args.indexOf("/xml") + 1] as string);
  if (bytes[0] !== 0xff || bytes[1] !== 0xfe) {
    end(1, "ERROR: The task XML is malformed.\n(1,40)::ERROR: cannot switch encoding");
  }
  if (has("refuses")) {
    end(1, "ERROR: Access is denied.");
  }
  mkdirSync(at("tasks"), { recursive: true });
  writeFileSync(taskFile(name), bytes.subarray(2).toString("utf16le"));
  if (has("late")) {
    await never();
  }
  end(0, `SUCCESS: The scheduled task "${name}" has successfully been created.`);
}
if (!existsSync(taskFile(name))) {
  end(1, "ERROR: The system cannot find the file specified.");
}
if (has("locked") && ["/change", "/delete"].includes(args[0] as string)) {
  end(1, "ERROR: Access is denied.");
}
switch (args[0]) {
  case "/query":
    end(0, readFileSync(taskFile(name), "utf8").replaceAll("\n", "\r\n"));
    break;
  case "/change": {
    const change = (settings: string) => settings.replace(/<Enabled>\w+</, `<Enabled>${args.includes("/enable")}<`);
    writeFileSync(taskFile(name), readFileSync(taskFile(name), "utf8").replace(/<Settings>[\s\S]*<\/Settings>/, change));
    break;
  }
  case "/run":
    runTask(name);
    break;
  case "/end":
    if (runs(name)) {
      process.kill(Number(readFileSync(pidFile(name), "utf8")), "SIGKILL");
    }
    break;
  case "/delete":
    rmSync(taskFile(name));
    break;
  default:
    end(1, `ERROR: Invalid argument/option - '${args[0]}'.`);
}
end(0, "SUCCESS");
