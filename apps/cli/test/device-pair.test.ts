import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAppConfig, writeAppConfig } from "@aaroncx/engine";
import {
  type AppConfig,
  type DaemonInfo,
  type DeviceSummary,
  type OpenPairingResponse,
  type PairingStatus,
  parseProofPairingLink,
  type ProofPairingLink,
  proofPairingDoneDigits,
  proofPairingLink,
} from "@aaroncx/protocol";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { TestPhone } from "../../daemon/test/fixtures/proof-phone.ts";
import { bootDaemon, type TestDaemon, waitFor } from "../../daemon/test/helpers.ts";
import { type Answer as ControlAnswer, daemonPairingControl, type PairingControl, type Refusal } from "../src/app-control.ts";
import type { DaemonHandle } from "../src/daemon.ts";
import { deviceTable, listDevices, matchDevices, revokeDevice } from "../src/device.ts";
import { PAIR_CANCELLED, PAIR_FAILED, PAIRED, pairDevice } from "../src/pair.ts";
import { encodeQr } from "../src/qr.ts";
import { drawQr } from "../src/qr-terminal.ts";
import { localTime } from "../src/render.ts";
import { type Answer, FakeTerminal, never } from "./fixtures/fake-terminal.ts";

/**
 * `monad device pair`, `list` and `revoke` against a real monadd (src/main.ts under bun, a MONAD_HOME of its
 * own, --app-port 0, MONAD_APP_TEST=1) with test phones, and the pairing's endings on a scripted monadd.
 */

setDefaultTimeout(60_000);

const ADDRESS = "https://monad-test.example.ts.net:7443";
const LOGIN = "phone-owner@example.com";
const MACHINE = "0b0e2d4c-1a2b-4c3d-8e4f-5a6b7c8d9e0f";
const CLI_MAIN = join(import.meta.dir, "..", "src", "main.ts");

let home: string;
let daemon: TestDaemon;
let control: PairingControl;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "monad-device-"));
  daemon = await bootDaemon(home, { MONAD_APP_TEST: "1" }, ["--app-port", "0"]);
  const info = JSON.parse(readFileSync(join(home, "monadd.json"), "utf8")) as DaemonInfo;
  const handle: DaemonHandle = { url: `http://127.0.0.1:${daemon.port}`, token: daemon.token, info };
  control = daemonPairingControl(handle);
});

afterAll(async () => {
  if (daemon && daemon.proc.exitCode === null) {
    daemon.proc.kill("SIGKILL");
    await daemon.proc.exited;
  }
  await removeDir(home);
});

function appPort(): number {
  const port = (JSON.parse(readFileSync(join(home, "monadd.json"), "utf8")) as DaemonInfo).appPort;
  if (port === undefined) {
    throw new Error("the app listener is not running");
  }
  return port;
}

function phone(name: string): TestPhone {
  return new TestPhone({ baseUrl: `http://127.0.0.1:${appPort()}`, name, login: LOGIN });
}

/** The link `monad device pair` printed. */
function printedLink(output: string): ProofPairingLink {
  const line = output.split("\n").find((l) => l.startsWith("monad-pair://"));
  const link = line && parseProofPairingLink(line);
  if (!link) {
    throw new Error(`no pairing link in: ${output}`);
  }
  return link;
}

/** The four digits that the phone would take, made from what it has itself. */
function doneDigits(p: TestPhone): string {
  const { secret, signKey, agreeKey } = p.link as ProofPairingLink;
  const { reveal, approvalKey, requestKey, random } = p;
  return proofPairingDoneDigits({
    secret,
    approvalKey: approvalKey.publicKey,
    requestKey: requestKey.publicKey,
    signKey,
    agreeKey,
    reveal,
    random: random as string,
  });
}

/** What the program wrote without the link, whose letters and digits are any. */
const withoutLink = (output: string) => output.replace(/^monad-pair:\/\/.*$/m, "");

/** Six digits that are not `digits`. */
function wrong(digits: string): string {
  return String((Number(digits) + 1) % 1_000_000).padStart(6, "0");
}

async function stateOf(id: string): Promise<PairingStatus["state"]> {
  const answer = await control.pairing(id);
  if (!answer.ok) {
    throw new Error(answer.error);
  }
  return answer.status.state;
}

/** Pairs a test phone through the master routes, as the command would. */
async function pairDirectly(name: string): Promise<TestPhone> {
  const opened = await control.openPairing();
  if (!opened.ok) {
    throw new Error(opened.error);
  }
  const p = phone(name);
  expect((await p.pair(parseProofPairingLink(opened.pairing.link) as ProofPairingLink)).status).toBe(200);
  expect((await p.collect()).json).toEqual({ status: "waiting" });
  expect((await control.confirm(opened.pairing.id, p.digits())).ok).toBe(true);
  expect((await p.collect()).json.status).toBe("paired");
  return p;
}

/** The command until it waits for the phone, and what monadd gave it. */
async function waiting(terminal: FakeTerminal) {
  let opened: OpenPairingResponse | undefined;
  const openPairing = async () => {
    const answer = await control.openPairing();
    opened = answer.ok ? answer.pairing : undefined;
    return answer;
  };
  const running = pairDevice({ control: { ...control, openPairing }, terminal, pollMs: 25 });
  await waitFor(() => terminal.output.includes("Waiting for the phone"), "the code");
  return { running, opened: opened as unknown as OpenPairingResponse };
}

const drawn = (link: string) => drawQr(encodeQr(link), 4).join("\n");

/** All up to the line for the minutes, in a window with so many rows. */
async function shownIn(rows: number): Promise<string> {
  const terminal = new FakeTerminal({ columns: 80, rows });
  const { running } = await waiting(terminal);
  terminal.pressCtrlC();
  await running;
  // That one stays one line.
  return terminal.output.slice(0, terminal.output.indexOf("Waiting for the phone"));
}

/** Each line as often as 80 columns break it, and the one that counts the minutes. */
const rowsOf = (text: string) =>
  Bun.stripANSI(text).replaceAll("\r", "").split("\n").slice(0, -1).reduce((rows, line) => rows + Math.max(1, Math.ceil(Array.from(line).length / 80)), 1);

/** Whoever makes the window as tall as the hint says sees all of it. */
async function hintIsRight(hint: RegExp): Promise<void> {
  const low = await shownIn(24);
  const needed = Number(hint.exec(low)?.[1]);
  expect(rowsOf(low)).toBe(needed);
  const fits = await shownIn(needed);
  expect(fits).not.toContain("does not fit");
  expect(await shownIn(rowsOf(fits))).not.toContain("does not fit");
  expect(await shownIn(rowsOf(fits) - 1)).toContain(`it needs ${needed} rows, and there are ${rowsOf(fits) - 1}.`);
}

describe("monad device pair on a computer without Tailscale", () => {
  test("whose door for the home network is shut names both ways", async () => {
    const terminal = new FakeTerminal();
    expect(await pairDevice({ control, terminal, pollMs: 25 })).toBe(PAIR_FAILED);
    expect(terminal.output).toEndWith(
      [
        "No phone can reach this computer yet. Open one of these ways, then run monad device pair again:",
        "  monad device expose --home   for a phone in the same network as this computer, such as your Wi-Fi at home. It needs no account.",
        "  monad device expose          for a phone anywhere. It needs Tailscale, here and on the phone.\n",
      ].join("\n"),
    );
    expect((await control.setHome(true)).ok).toBe(true);
  });

  test("shows a code for the camera and no link, says what it needs, and pairs a phone there", async () => {
    const asked = Promise.withResolvers<TestPhone>();
    const terminal = new FakeTerminal({ answers: [async () => (await asked.promise).digits()] });
    const { running, opened } = await waiting(terminal);
    expect(opened.link).toStartWith("monad-pair://v3?u=https://monad.invalid:7443&");
    expect(terminal.output).toContain(`${drawn(opened.link)}\n\nScan the code with the camera in the monad app. The phone then shows six digits.\n`);
    expect(terminal.output).toContain("The phone has to be in the same network as this computer, which is at 127.0.0.1 there.");
    expect(terminal.output).toContain("needs a monad app that can pair without Tailscale. An older one says that it is not a code of monad");
    expect(terminal.output).not.toContain("monad-pair://");
    const link = parseProofPairingLink(opened.link) as ProofPairingLink;
    const p = new TestPhone({ baseUrl: "http://127.0.0.1:1", name: "Homely" }).atHome(link.home?.port as number);
    expect((await p.pair(link)).status).toBe(200);
    expect((await p.collect()).json).toEqual({ status: "waiting" });
    asked.resolve(p);
    await waitFor(() => terminal.output.includes("Confirmed."), "the confirmation");
    expect(terminal.output).toContain(`\n\n    ${doneDigits(p)}\n\n`);
    expect((await p.collect()).json.status).toBe("paired");
    expect(await running).toBe(PAIRED);
    expect((await p.machine()).status).toBe(200);
    expect((await control.revoke(p.deviceId as string)).ok).toBe(true);
  });

  test("in a window too narrow for the code ends the pairing, because there is nothing to copy", async () => {
    const terminal = new FakeTerminal({ columns: 40 });
    expect(await pairDevice({ control, terminal, pollMs: 25 })).toBe(PAIR_FAILED);
    expect(terminal.output).toMatch(/This window is too narrow for the code \(it needs \d+ columns\)\. Make it wider, then run monad device pair again\.\n$/);
    expect(terminal.output).not.toContain("monad-pair://");
    // Nothing is left open that would stand in the way of the next one.
    const next = await control.openPairing();
    expect(next.ok && (await control.cancel(next.pairing.id)).ok).toBe(true);
  });

  test("in a window too low says how many rows it needs, and nothing of a link", async () => {
    await hintIsRight(/it needs (\d+) rows, and there are 24\. Make the window taller\.\n/);
  });

  test("once Tailscale is there too shows the same code with its address, and as text the link that every app takes", async () => {
    const { machineId } = readAppConfig(join(home, "app.json")) as AppConfig;
    writeAppConfig({ machineId, address: ADDRESS, home: true }, join(home, "app.json"));
    const terminal = new FakeTerminal();
    const { running, opened } = await waiting(terminal);
    terminal.pressCtrlC();
    await running;
    const [shown, copied] = [parseProofPairingLink(opened.link), printedLink(terminal.output)];
    expect(terminal.output).toContain(`${drawn(opened.link)}\n\n${opened.pasteLink}\n\nScan the code with the monad app, or copy the link into it.`);
    expect(shown).toEqual({ ...copied, home: { hosts: ["127.0.0.1"], port: expect.any(Number) } });
    expect(copied.address).toBe(ADDRESS);
    expect(terminal.output).toContain("An older one says that it is not a code of monad: copy the link into it instead.");
    await hintIsRight(/it needs (\d+) rows, and there are 24\. Make the window taller, or copy the link\.\n/);
    const narrow = new FakeTerminal({ columns: 40 });
    const { running: ends } = await waiting(narrow);
    narrow.pressCtrlC();
    await ends;
    expect(narrow.output).toContain("paste the link below into the monad app instead.");
    expect(narrow.output).not.toContain("network at home");
    expect(printedLink(narrow.output).home).toBeUndefined();
    // From here on Tailscale's way alone.
    expect((await control.setHome(false)).ok).toBe(true);
  });
});

describe("monad device pair against monadd", () => {

  test("the code, the link and the minutes, then the digits typed, a wrong try, the four digits, and the phone paired", async () => {
    // The phone exists once the code is out, and it shows its digits once monadd answered its first request.
    const asked = Promise.withResolvers<TestPhone>();
    const terminal = new FakeTerminal({
      columns: 80,
      answers: [
        "12 34",
        // The right ones, but the phone did not hear yet that it can send its number.
        async () => (await asked.promise).digits(),
        async () => {
          const p = await asked.promise;
          expect((await p.collect()).json).toEqual({ status: "waiting" });
          return wrong(p.digits());
        },
        async () => (await asked.promise).digits(),
      ],
    });
    const running = pairDevice({ control, terminal, pollMs: 25 });
    await waitFor(() => terminal.output.includes("Waiting for the phone"), "the code");
    const link = printedLink(terminal.output);
    const p = phone("Pocket");
    expect((await p.pair(link)).status).toBe(200);
    asked.resolve(p);
    await waitFor(() => terminal.output.includes("Confirmed."), "the confirmation");
    // The phone compares the four digits before it asks for the finger.
    expect(terminal.output).toContain(`Confirmed. Now type these four digits on "Pocket":\n\n    ${doneDigits(p)}\n\nThen approve there`);
    expect(terminal.output).toContain("If the phone does not take them, Ctrl-C ends the pairing.");
    expect((await p.collect()).json.status).toBe("paired");
    expect(await running).toBe(PAIRED);

    const out = terminal.output;
    // The code: black on white half blocks, as wide as the terminal allows, above the link.
    const codeLines = out.split("\n").filter((line) => line.startsWith("\x1b[38;5;16;48;5;231m"));
    expect(codeLines.length).toBeGreaterThan(20);
    expect(out.indexOf(codeLines[0] as string)).toBeLessThan(out.indexOf("monad-pair://"));
    expect(out).toContain("Waiting for the phone: 5 minutes left. Ctrl-C cancels.");
    expect(out).toContain('A phone asked to pair: "Pocket" (its key is in software).');
    expect(out).toContain("That is not six digits.");
    expect(out).toContain("The phone is not ready yet. Open monad on it.");
    expect(out).toContain("Those are not the digits your phone shows. 2 tries left.");
    expect(out).toContain(`Paired: "Pocket" can reach this computer now.`);
    expect(out).toContain(`monad device revoke ${p.deviceId}`);
    expect(out).not.toContain("Another phone called");
    // It never shows the six digits; the person types them.
    expect(withoutLink(out)).not.toContain(p.digits());
    expect(terminal.typed).toContain(p.digits());
    expect((await p.machine()).status).toBe(200);
  });

  test("a phone paired anew: the older entry with its name is told, with the command that takes it off", async () => {
    const before = await control.devices();
    const [older] = before.filter((device) => device.name === "Pocket");
    expect(older).toBeDefined();
    const asked = Promise.withResolvers<TestPhone>();
    const terminal = new FakeTerminal({ answers: [async () => (await asked.promise).digits()] });
    const running = pairDevice({ control, terminal, pollMs: 25 });
    await waitFor(() => terminal.output.includes("Waiting for the phone"), "the code");
    const p = phone("pocket");
    expect((await p.pair(printedLink(terminal.output))).status).toBe(200);
    expect((await p.collect()).json).toEqual({ status: "waiting" });
    asked.resolve(p);
    await waitFor(() => terminal.output.includes("Confirmed."), "the confirmation");
    expect((await p.collect()).json.status).toBe("paired");
    expect(await running).toBe(PAIRED);
    expect(terminal.output).toContain(
      `Another phone called "Pocket" is on the list, paired ${localTime(older?.pairedAt)}. If it is this one from before, take it off: monad device revoke ${older?.id}`,
    );
    expect(terminal.output.split("Another phone called").length).toBe(2);
    expect((await control.devices()).length).toBe(before.length + 1); // monadd takes nothing off by itself.
    expect((await control.revoke(p.deviceId as string)).ok).toBe(true);
  });

  test("Ctrl-C while it waits for a phone cancels the pairing", async () => {
    const terminal = new FakeTerminal();
    const running = pairDevice({ control, terminal, pollMs: 25 });
    await waitFor(() => terminal.output.includes("Waiting for the phone"), "the code");
    terminal.pressCtrlC();
    expect(await running).toBe(PAIR_CANCELLED);
    expect(terminal.output).toContain("Cancelled: the code no longer works.");
    expect(await stateOf(printedLink(terminal.output).pairingId)).toBe("cancelled");
  });

  test("Ctrl-C at the digits cancels it too, and the phone hears that the pairing failed", async () => {
    const terminal = new FakeTerminal({ answers: [undefined] });
    const running = pairDevice({ control, terminal, pollMs: 25 });
    await waitFor(() => terminal.output.includes("Waiting for the phone"), "the code");
    const link = printedLink(terminal.output);
    const p = phone("Pocket two");
    expect((await p.pair(link)).status).toBe(200);
    expect(await running).toBe(PAIR_CANCELLED);
    expect(await stateOf(link.pairingId)).toBe("cancelled");
    expect(terminal.output).toContain(`Cancelled: the code no longer works. ${PHONE_NOTE}`);
    const over = await p.collect();
    expect({ status: over.status, code: over.json.error.code, signed: over.signed }).toEqual({ status: 410, code: "pairing_failed", signed: true });
  });

  test("Ctrl-C when the phone does not take the four digits ends the pairing, and its approval then makes no device", async () => {
    const asked = Promise.withResolvers<TestPhone>();
    const answers = [
      async () => {
        const p = await asked.promise;
        await p.collect();
        return p.digits();
      },
    ];
    const terminal = new FakeTerminal({ answers });
    const running = pairDevice({ control, terminal, pollMs: 25 });
    await waitFor(() => terminal.output.includes("Waiting for the phone"), "the code");
    const link = printedLink(terminal.output);
    const p = phone("Doubtful");
    expect((await p.pair(link)).status).toBe(200);
    asked.resolve(p);
    await waitFor(() => terminal.output.includes("Ctrl-C ends the pairing."), "the four digits");
    const { nonce } = (await p.collect({ approve: false })).json;
    terminal.pressCtrlC();
    expect(await running).toBe(PAIR_CANCELLED);
    expect(terminal.output).toContain(`Cancelled: the code no longer works. ${PHONE_NOTE}`);
    const late = await p.collect({ nonce });
    expect({ status: late.status, code: late.json.error.code, signed: late.signed }).toEqual({ status: 410, code: "pairing_failed", signed: true });
    expect((await control.devices()).map((device) => device.name)).not.toContain("Doubtful");
  });

  test("while monadd does not answer about the pairing the phone pairs, and the command hears of it later", async () => {
    let silent = false;
    let unanswered = 0;
    const slow: PairingControl = {
      ...control,
      pairing: async (id) => {
        if (silent) {
          unanswered += 1;
          throw new Error("The operation timed out.");
        }
        return control.pairing(id);
      },
      confirm: async (id, digits) => {
        const answer = await control.confirm(id, digits);
        silent = true;
        return answer;
      },
    };
    const asked = Promise.withResolvers<TestPhone>();
    const answers = [
      async () => {
        const p = await asked.promise;
        await p.collect();
        return p.digits();
      },
    ];
    const terminal = new FakeTerminal({ answers });
    const running = pairDevice({ control: slow, terminal, pollMs: 25 });
    await waitFor(() => terminal.output.includes("Waiting for the phone"), "the code");
    const p = phone("Patient");
    expect((await p.pair(printedLink(terminal.output))).status).toBe(200);
    asked.resolve(p);
    await waitFor(() => unanswered > 2, "reads without an answer");
    expect((await p.collect()).json.status).toBe("paired");
    silent = false;
    expect(await running).toBe(PAIRED);
    expect(terminal.output).toContain('Paired: "Patient" can reach this computer now.');
    expect(terminal.output).not.toContain("no longer count");
    expect(terminal.output).not.toContain("five minutes are over");
  });

  test("an open pairing is left alone on a no, and replaced on a yes", async () => {
    const first = await control.openPairing();
    expect(first.ok).toBe(true);
    const firstId = (first as { pairing: OpenPairingResponse }).pairing.id;
    const no = new FakeTerminal({ answers: ["n"] });
    expect(await pairDevice({ control, terminal: no, pollMs: 25 })).toBe(PAIR_FAILED);
    expect(no.output).toContain("Another pairing is open until");
    expect(no.output).toContain("Left it open.");
    expect(await stateOf(firstId)).toBe("open");

    const yes = new FakeTerminal({ answers: ["y"] });
    const running = pairDevice({ control, terminal: yes, pollMs: 25 });
    await waitFor(() => yes.output.includes("Waiting for the phone"), "the new code");
    expect(printedLink(yes.output).pairingId).not.toBe(firstId);
    yes.pressCtrlC();
    expect(await running).toBe(PAIR_CANCELLED);
  });

  test("a window too low for the code says how many rows it needs, below the code where it is seen", async () => {
    await hintIsRight(/it needs (\d+) rows, and there are 24\. Make the window taller, or copy the link\.\n/);
  });

  test("a window too narrow for the code gets the link alone", async () => {
    const terminal = new FakeTerminal({ columns: 40 });
    const running = pairDevice({ control, terminal, pollMs: 25 });
    await waitFor(() => terminal.output.includes("Waiting for the phone"), "the link");
    terminal.pressCtrlC();
    await running;
    expect(terminal.output).toContain("This window is too narrow for the code");
    expect(terminal.output).not.toContain("\x1b[38;5;16;48;5;231m");
    printedLink(terminal.output);
  });
});

describe("monad device list and revoke against monadd", () => {
  let devices: DeviceSummary[];

  test("lists the paired phones", async () => {
    await pairDirectly("Twin");
    await pairDirectly("Twin");
    devices = await control.devices();
    const terminal = new FakeTerminal();
    expect(await listDevices(control, terminal)).toBe(0);
    const lines = terminal.output.trim().split("\n");
    expect(lines[0]).toMatch(/^NAME\s+KEY\s+PAIRED\s+LAST SEEN\s+ID$/);
    expect(lines.length).toBe(1 + devices.length);
    for (const device of devices) {
      expect(terminal.output).toContain(device.id);
    }
  });

  test("a name two phones share: refused without a terminal, asked with one", async () => {
    const twins = devices.filter((d) => d.name === "Twin");
    expect(twins.length).toBe(2);
    const quiet = new FakeTerminal({ interactive: false });
    expect(await revokeDevice(control, quiet, "twin")).toBe(1);
    expect(quiet.output).toContain("2 paired phones fit twin");
    expect(quiet.output).toContain("monad device revoke <id>");
    expect((await control.devices()).length).toBe(devices.length);

    const none = new FakeTerminal({ answers: [""] });
    expect(await revokeDevice(control, none, "Twin")).toBe(1);
    expect(none.output).toContain("Nothing was revoked.");

    const asked = new FakeTerminal({ answers: ["2"] });
    expect(await revokeDevice(control, asked, "Twin")).toBe(0);
    expect(asked.questions).toEqual(["Which one? 1 to 2, or Enter for none: "]);
    const left = await control.devices();
    expect(left.map((d) => d.id)).not.toContain((twins[1] as DeviceSummary).id);
    expect(left.map((d) => d.id)).toContain((twins[0] as DeviceSummary).id);
    expect(asked.output).toContain("its key no longer works");
    expect(asked.output).toContain("If the phone is lost, revoke it on each of your computers, and remove it from your Tailscale network");
    expect(asked.output).toContain("but for those with a way of monad's own (monad device expose --home or --relay). To stop a relay shuts out every phone that comes through it.\n");
  });

  test("by id, by the start of an id, and an unknown one", async () => {
    const [target] = (await control.devices()).filter((d) => d.name === "Twin");
    const terminal = new FakeTerminal({ interactive: false });
    expect(await revokeDevice(control, terminal, (target as DeviceSummary).id.slice(0, 24))).toBe(0);
    expect((await control.devices()).map((d) => d.id)).not.toContain((target as DeviceSummary).id);
    const unknown = new FakeTerminal({ interactive: false });
    expect(await revokeDevice(control, unknown, "Nobody")).toBe(1);
    expect(unknown.output).toContain("No paired phone is called Nobody");
  });

  test("the command line: device list through main.ts, and pair refused without a terminal", async () => {
    const env = {
      ...process.env,
      MONAD_HOME: home,
      // Never start a monadd on the default port, whatever happens.
      MONAD_DAEMON_BIN: `${process.execPath} --version`,
    };
    const list = Bun.spawnSync([process.execPath, CLI_MAIN, "device", "list"], { env, stdin: "ignore" });
    expect(list.exitCode).toBe(0);
    expect(list.stdout.toString()).toContain("Pocket");
    const pair = Bun.spawnSync([process.execPath, CLI_MAIN, "device", "pair"], { env, stdin: "ignore" });
    expect(pair.exitCode).toBe(1);
    expect(pair.stderr.toString()).toContain("monad device pair needs a terminal on stdin and stdout");
    const usage = Bun.spawnSync([process.execPath, CLI_MAIN, "device"], { env, stdin: "ignore" });
    expect(usage.exitCode).toBe(1);
    expect(usage.stdout.toString()).toContain("revoke <name or id>");
  });
});

describe("device helpers", () => {
  const a = { id: "01937c00-0000-7000-8000-000000000001", name: "Phone", keyKind: "secure-enclave", pairedAt: "2026-12-16T10:00:00.000Z" } as const;
  const b = { ...a, id: "01937c00-0000-7000-8000-000000000002", name: "phone " } as const;
  const c = { ...a, id: "0194aaaa-0000-7000-8000-000000000003", name: "Other" } as const;

  test("a name matches whatever its case and spaces; an id exactly or by its start of 8 or more", () => {
    expect(matchDevices([a, b, c], "PHONE").map((d) => d.id)).toEqual([a.id, b.id]);
    expect(matchDevices([a, b, c], c.id)).toEqual([c]);
    expect(matchDevices([a, b, c], "0194aaaa")).toEqual([c]);
    expect(matchDevices([a, b, c], "0194")).toEqual([]);
  });

  test("the table shows control characters as text", () => {
    const [, row] = deviceTable([{ ...a, name: "Ph‮one" }]);
    expect(row).toContain("Ph\\u{202e}one");
    expect(row).toContain("never");
  });
});

type Confirmation = ControlAnswer<{ status: PairingStatus; done: string }>;

/** Said of a pairing that ended without a device after a phone had asked. */
const PHONE_NOTE = "Digits that the phone may still show no longer count, and it can read a new code right away.";

const SCRIPTED_LINK: ProofPairingLink = {
  address: ADDRESS,
  pairingId: "5f0c3e2a-9d1b-4c6e-8a7f-0b1c2d3e4f50",
  secret: "S_-BE-wMfHCCwW80icQ3wPzRJ42YJAuH54DhoL4_Kss",
  machineId: MACHINE,
  signKey: new TestPhone({ baseUrl: "http://127.0.0.1:1" }).requestKey.publicKey,
  agreeKey: new TestPhone({ baseUrl: "http://127.0.0.1:1" }).requestKey.publicKey,
};

/** A monadd that answers from a script: for the endings a real one cannot be hurried into. An Error is no answer. */
function scripted(
  states: Array<PairingStatus | Refusal | Error>,
  confirmations: Confirmation[] = [],
  link = proofPairingLink(SCRIPTED_LINK),
): PairingControl {
  const opened: OpenPairingResponse = {
    id: SCRIPTED_LINK.pairingId,
    secret: SCRIPTED_LINK.secret,
    machineId: MACHINE,
    address: ADDRESS,
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
    link,
    appPort: 7332,
  };
  let last = states[0] as PairingStatus | Refusal | Error;
  const answer = () => {
    if (last instanceof Error) {
      throw last;
    }
    return "ok" in last ? last : ({ ok: true, status: last } as const);
  };
  return {
    openPairing: async () => ({ ok: true, pairing: opened }),
    // Each read takes the next state; the last one stays.
    pairing: async () => {
      last = states.shift() ?? last;
      return answer();
    },
    confirm: async () => confirmations.shift() ?? { ok: false, status: 409, code: "not_waiting", error: "no" },
    cancel: async () => {
      const now = answer();
      return now.ok ? { ok: true, status: { ...now.status, state: "cancelled" } } : now;
    },
    devices: async () => [],
    revoke: async () => ({ ok: false, status: 404, code: "unknown_device", error: "no" }),
    ways: async () => ({ ok: true, ways: { home: false, ways: [] } }),
    setHome: async () => ({ ok: false, status: 409, code: "no_address", error: "no" }),
    setRelay: async () => ({ ok: false, status: 409, code: "no_address", error: "no" }),
  };
}

const base: PairingStatus = {
  id: "5f0c3e2a-9d1b-4c6e-8a7f-0b1c2d3e4f50",
  state: "open",
  expiresAt: new Date(Date.now() + 300_000).toISOString(),
  digitsLeft: 3,
};
const requested: PairingStatus = { ...base, state: "requested", phone: { name: "Pocket", keyKind: "secure-enclave" } };
const confirmed: PairingStatus = { ...requested, state: "confirmed" };
/** Bun's words when monadd took longer than ten seconds. */
const silence = new Error("The operation timed out.");
/** The digits fitted; these four go to the phone. */
const fitted: Confirmation = { ok: true, status: confirmed, done: "4071" };

async function runScripted(control: PairingControl, answers: Answer[] = [], now?: () => number): Promise<{ code: number; out: string }> {
  const terminal = new FakeTerminal({ interactive: false, answers });
  const code = await pairDevice({ control, terminal, pollMs: 5, now });
  return { code, out: terminal.output };
}

describe("monad device pair on a computer with more home addresses than a code has room for", () => {
  test("names those that are not in it, and what to do when the phone's network is one of them", async () => {
    const link = proofPairingLink({ ...SCRIPTED_LINK, home: { hosts: ["192.168.50.20", "10.0.0.7", "172.17.0.1"], port: 7333 } });
    const sentence =
      "This computer has more addresses than the code has room for. Not in it: 172.18.0.1, 172.19.0.1. If the phone's network is one of these, end what made the others, such as Docker or a VPN, and run monad device pair again.\n";
    for (const more of [{}, { pasteLink: proofPairingLink(SCRIPTED_LINK) }]) {
      for (const leftOut of [undefined, ["172.18.0.1", "172.19.0.1"]]) {
        const control = scripted([{ ...base, state: "expired" }], [], link);
        const openPairing = async () => {
          const answer = await control.openPairing();
          return answer.ok ? { ...answer, pairing: { ...answer.pairing, ...more, leftOut } } : answer;
        };
        const { out } = await runScripted({ ...control, openPairing });
        expect(out).toContain("192.168.50.20 or 10.0.0.7 or 172.17.0.1");
        expect({ leftOut, said: out.includes(sentence) }).toEqual({ leftOut, said: leftOut !== undefined });
      }
    }
  });
});

describe("monad device pair's endings", () => {
  test("the five minutes run out before a phone asks", async () => {
    const { code, out } = await runScripted(scripted([base, base, { ...base, state: "expired" }]));
    expect(code).toBe(PAIR_FAILED);
    expect(out).toContain("The code ran out: a pairing lasts five minutes.");
    // No phone asked, so nothing is said of one.
    expect(out).not.toContain(PHONE_NOTE);
  });

  test("a monadd from before an update: its link is for no phone, so it is not shown, and the pairing ends", async () => {
    const link = `monad-pair://v1?u=${encodeURIComponent(ADDRESS)}&p=${base.id}&s=${SCRIPTED_LINK.secret}&m=${MACHINE}`;
    const cancelled: string[] = [];
    const old = scripted([base], [], link);
    const control: PairingControl = {
      ...old,
      cancel: (id) => {
        cancelled.push(id);
        return old.cancel(id);
      },
    };
    const { code, out } = await runScripted(control);
    expect(code).toBe(PAIR_FAILED);
    expect(cancelled).toEqual([base.id]);
    expect(out).toBe("The running monadd cannot pair phones: it is older than this monad. Run monad daemon stop, then try again.\n");
  });

  test("a door for the home network that no phone could reach now: the reason, and the other way", async () => {
    const error = "no phone can reach this computer: it is in no private network now";
    const { code, out } = await runScripted({ ...scripted([base]), openPairing: async () => ({ ok: false, status: 503, code: "home_unavailable", error }) });
    expect({ code, out }).toEqual({
      code: PAIR_FAILED,
      out: `monadd did not open a pairing: ${error}. When that is put right, run monad device pair again. Or run monad device expose, which goes over Tailscale.\n`,
    });
  });

  test("the five minutes run out while the person has not typed yet: the question ends", async () => {
    const { code, out } = await runScripted(scripted([requested, requested, requested, { ...requested, state: "expired" }]), [
      never,
    ]);
    expect(code).toBe(PAIR_FAILED);
    expect(out).toContain(`The code ran out: a pairing lasts five minutes. Run monad device pair for a new one. ${PHONE_NOTE}`);
  });

  test("wrong digits three times use the code up", async () => {
    const wrongDigits = (left: number): Confirmation => ({
      ok: false,
      status: 400,
      code: "wrong_digits",
      error: "these are not the digits the phone shows",
      pairing: { ...requested, digitsLeft: left },
    });
    const control = scripted([requested], [wrongDigits(2), wrongDigits(1), wrongDigits(0)]);
    const { code, out } = await runScripted(control, ["111111", "222222", "333333"]);
    expect(code).toBe(PAIR_FAILED);
    expect(out).toContain("2 tries left.");
    expect(out).toContain("1 try left.");
    expect(out).toContain(`The digits were wrong three times: this code is used up. Run monad device pair for a new one. ${PHONE_NOTE}`);
    expect(out).toContain("If you typed what the phone showed, the link was changed on its way there. Scan the next code from this screen.");
    expect(out).not.toContain("four digits");
  });

  test("digits before the phone is ready: it says so, asks again, and counts no try", async () => {
    const notReady: Confirmation = {
      ok: false,
      status: 409,
      code: "phone_not_ready",
      error: "The phone is not ready yet. Open monad on it.",
      pairing: requested,
    };
    const control = scripted(
      [requested, { ...confirmed, state: "paired", deviceId: "01937c00-0000-7000-8000-000000000001" }],
      // Once more than there are tries.
      [notReady, notReady, notReady, notReady, fitted],
    );
    const { code, out } = await runScripted(control, ["111111", "111111", "111111", "111111", "123456"]);
    expect(code).toBe(PAIRED);
    expect(out.split("\nThe phone is not ready yet. Open monad on it.\n").length - 1).toBe(4);
    expect(out.split("Type the six digits your phone shows: ").length - 1).toBe(5);
    expect(out).not.toMatch(/tr(y|ies) left/);
  });

  test("after the digits the phone takes four others and finishes with a fingerprint or a face", async () => {
    const control = scripted([requested, confirmed, { ...confirmed, state: "paired" }], [fitted]);
    const { code, out } = await runScripted(control, ["123456"]);
    expect(code).toBe(PAIRED);
    expect(out).toContain('Confirmed. Now type these four digits on "Pocket":\n\n    4071\n\nThen approve there with your fingerprint or your face.');
  });

  test("a pairing that failed, and a phone that never finishes", async () => {
    const failed = await runScripted(scripted([{ ...base, state: "failed", reason: "a wrong secret was sent five times" }]));
    expect(failed.out).toContain("The pairing failed: a wrong secret was sent five times.");
    const control = scripted([requested, confirmed, { ...confirmed, state: "expired" }], [fitted]);
    const late = await runScripted(control, ["123456"]);
    expect(late.code).toBe(PAIR_FAILED);
    expect(late.out).toContain(`The phone did not finish before the code ran out. Run monad device pair for a new one. ${PHONE_NOTE}`);
  });

  test("a pairing that monadd does not know any more: once a phone asked, the person looks at the list first", async () => {
    const unknown: Refusal = { ok: false, status: 404, code: "unknown_pairing", error: "there is no such pairing" };
    const gone = "The pairing is gone from monadd: it was restarted, or another monad device pair replaced it.";
    const before = await runScripted(scripted([base, unknown]));
    expect(before.code).toBe(PAIR_FAILED);
    expect(before.out).toContain(gone);
    expect(before.out).not.toContain("monad device list");
    for (const { states, confirmations, answers } of [
      // While the person has not typed yet, as the answer to the digits, and while the phone finishes.
      { states: [requested, unknown], confirmations: [], answers: [never] },
      { states: [requested], confirmations: [unknown], answers: ["123456"] },
      { states: [requested, unknown], confirmations: [fitted], answers: ["123456"] },
    ]) {
      const after = await runScripted(scripted(states, confirmations), answers);
      expect(after.code).toBe(PAIR_FAILED);
      expect(after.out).toContain(`${gone} Look at monad device list first, because the phone may be paired already.`);
      expect(after.out).not.toContain("Paired:");
    }
  });

  test("a read without an answer ends nothing, wherever the pairing stands", async () => {
    const busy: Refusal = { ok: false, status: 500, code: "internal", error: "request failed" };
    const control = scripted(
      [base, silence, busy, requested, silence, busy, requested, confirmed, silence, busy, silence, { ...confirmed, state: "paired" }],
      [fitted],
    );
    // The person types with the third read of those while the question is open.
    let reads = 0;
    const seen = Promise.withResolvers<void>();
    const counting: PairingControl = {
      ...control,
      pairing: (id) => {
        reads += 1;
        if (reads === 7) {
          seen.resolve();
        }
        return control.pairing(id);
      },
    };
    const { code, out } = await runScripted(counting, [() => seen.promise.then(() => "123456")]);
    expect(code).toBe(PAIRED);
    expect(reads).toBe(12);
    // Said once while it waits for a phone, and once while the phone finishes.
    expect(out.split("monadd does not answer about the pairing: The operation timed out. The pairing may go on all the same").length - 1).toBe(2);
    expect(out).not.toContain("no longer count");
    expect(out).not.toContain("monad device list first");
  });

  test("a monadd that never answers again: it ends with the five minutes, not before, and then says only what holds", async () => {
    const over = "monadd stopped answering about the pairing: The operation timed out. The pairing's five minutes are over now.";
    const list = "Look at monad device list first, because the phone may be paired already.";
    for (const { states, confirmations, answers, sure } of [
      { states: [base], confirmations: [], answers: [], sure: `${over}\n` },
      { states: [requested], confirmations: [], answers: [never], sure: `${over} ${list}` },
      { states: [requested], confirmations: [fitted], answers: ["123456"], sure: `${over} ${list}` },
    ]) {
      const control = scripted([...states, silence], [...confirmations]);
      let unanswered = 0;
      const counting: PairingControl = {
        ...control,
        pairing: (id) =>
          control.pairing(id).catch((error) => {
            unanswered += 1;
            throw error;
          }),
      };
      // The time runs out with the 20th of them.
      const { code, out } = await runScripted(counting, answers, () => Date.now() + (unanswered < 20 ? 0 : 300_001));
      expect(code).toBe(PAIR_FAILED);
      expect(unanswered).toBe(20);
      expect(out).toContain(sure);
      expect(out).not.toContain("..");
    }
  });

  test("digits without an answer: the pairing says what they did, and they are not sent twice", async () => {
    const sent: string[] = [];
    /** The answer to the first digits is lost; the pairing then stands as in `since`. */
    const losing = (since: PairingStatus, confirmations: Confirmation[] = []): PairingControl => {
      const control = scripted([requested, silence, since], confirmations);
      let lost = false;
      return {
        ...control,
        confirm: async (id, digits) => {
          sent.push(digits);
          if (!lost) {
            lost = true;
            throw silence;
          }
          return control.confirm(id, digits);
        },
      };
    };
    const notThere = await runScripted(losing(requested, [{ ok: false, status: 404, code: "unknown_pairing", error: "no" }]), ["111111", "222222"]);
    expect(notThere.out).toContain("monadd did not take the digits: The operation timed out. Type them again.");
    expect(sent.splice(0)).toEqual(["111111", "222222"]);

    const wrong = await runScripted(losing({ ...requested, digitsLeft: 2 }, [{ ok: false, status: 404, code: "unknown_pairing", error: "no" }]), ["111111", "222222"]);
    expect(wrong.out).toContain("Those are not the digits your phone shows. 2 tries left.");
    expect(sent.splice(0)).toEqual(["111111", "222222"]);

    const used = await runScripted(losing({ ...requested, state: "failed", digitsLeft: 0, reason: "the digits were wrong three times" }), ["111111"]);
    expect(used.code).toBe(PAIR_FAILED);
    expect(used.out).toContain(`The digits were wrong three times: this code is used up. Run monad device pair for a new one. ${PHONE_NOTE}`);

    // They fitted. Nobody shows the four again, so the pairing is of no use to anybody.
    const fitting = await runScripted(losing(confirmed), ["111111"]);
    expect(fitting.code).toBe(PAIR_FAILED);
    expect(fitting.out).toContain("The digits fitted, but monadd's answer with the four digits for the phone was lost");
    expect(fitting.out).toContain(`Cancelled: the code no longer works. ${PHONE_NOTE}`);
  });

  test("digits without an answer behind a wrong entry: the try that was gone before does not count again", async () => {
    const two: PairingStatus = { ...requested, digitsLeft: 2 };
    const sent: string[] = [];
    const control: PairingControl = {
      ...scripted([requested]),
      pairing: async () => ({ ok: true, status: sent.length === 0 ? requested : two }),
      confirm: async (_id, digits) => {
        sent.push(digits);
        if (sent.length === 1) {
          return { ok: false, status: 400, code: "wrong_digits", error: "no", pairing: two };
        }
        if (sent.length === 2) {
          throw silence;
        }
        return { ok: false, status: 404, code: "unknown_pairing", error: "no" };
      },
    };
    const { out } = await runScripted(control, ["111111", "222222", "333333"]);
    expect(sent).toEqual(["111111", "222222", "333333"]);
    expect(out.split("Those are not the digits your phone shows.").length - 1).toBe(1);
    expect(out).toContain("monadd did not take the digits: The operation timed out. Type them again.");
  });

  /**
   * Ctrl-C while the command waits for a read that then gets no answer. With `confirm` that is the first read behind
   * the digits, without it the second read of all.
   */
  async function interrupted(status: PairingStatus, confirm?: () => Promise<Confirmation>) {
    const terminal = new FakeTerminal({ interactive: false, answers: ["123456"] });
    const script = scripted([status]);
    let quiet = false;
    let cancels = 0;
    const control: PairingControl = {
      ...script,
      pairing: async (id) => {
        if (quiet) {
          terminal.pressCtrlC();
          throw silence;
        }
        quiet = confirm === undefined;
        return script.pairing(id);
      },
      confirm: async (id, digits) => {
        quiet = true;
        return confirm ? confirm() : script.confirm(id, digits);
      },
      cancel: async (id) => {
        cancels += 1;
        return script.cancel(id);
      },
    };
    const code = await pairDevice({ control, terminal, pollMs: 5 });
    return { code, cancels, out: terminal.output };
  }

  test("Ctrl-C while nobody says what the digits did cancels the pairing", async () => {
    const { code, cancels, out } = await interrupted(requested, () => Promise.reject(silence));
    expect({ code, cancels }).toEqual({ code: PAIR_CANCELLED, cancels: 1 });
    expect(out).toContain(`Cancelled: the code no longer works. ${PHONE_NOTE}`);
  });

  test("Ctrl-C during a read that then gets no answer: it does not say that it asks again", async () => {
    for (const { code, cancels, out } of [await interrupted(base), await interrupted(requested, async () => fitted)]) {
      expect({ code, cancels }).toEqual({ code: PAIR_CANCELLED, cancels: 1 });
      expect(out).toContain("Cancelled: the code no longer works.");
      expect(out).not.toContain("monadd does not answer about the pairing");
    }
  });

  test("digits that monadd takes only after it was asked about them: they are not lost on the person", async () => {
    // It answered the read first, then took the digits.
    const control = { ...scripted([requested, requested, requested, confirmed]), confirm: () => Promise.reject(silence) };
    const { code, out } = await runScripted(control, ["123456", never]);
    expect(code).toBe(PAIR_FAILED);
    expect(out).toContain("Type them again.");
    expect(out).toContain("The digits fitted, but monadd's answer with the four digits for the phone was lost");
    expect(out).toContain(`Cancelled: the code no longer works. ${PHONE_NOTE}`);
  });

  test("Ctrl-C while monadd does not answer: it does not say that the pairing is over", async () => {
    const paired: Refusal = { ok: false, status: 409, code: "already_paired", error: "this pairing made a device already; revoke the device instead" };
    for (const { answer, says } of [
      {
        answer: () => Promise.reject(silence),
        says: "Stopped. monadd did not say whether it cancelled the pairing: The operation timed out. If not, it ends by itself at ",
      },
      { answer: async () => paired, says: "Stopped. monadd did not cancel the pairing: this pairing made a device already; revoke the device instead." },
    ]) {
      const control: PairingControl = { ...scripted([requested, silence], [fitted]), cancel: answer };
      const terminal = new FakeTerminal({ interactive: false, answers: ["123456"] });
      const running = pairDevice({ control, terminal, pollMs: 5 });
      await waitFor(() => terminal.output.includes("monadd does not answer about the pairing"), "a read without an answer");
      terminal.pressCtrlC();
      expect(await running).toBe(PAIR_CANCELLED);
      expect(terminal.output).toContain(says);
      expect(terminal.output).not.toContain("no longer");
    }
  });
});
