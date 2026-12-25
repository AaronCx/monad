import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { AllowedCommands } from "../../src/opencode/commands.ts";
import { GATE_NAME, notAsWritten, writeGate, writeLock } from "../../src/opencode/files.ts";
import { FOLDER_MOVED, NOBODY_ASKED } from "../../src/opencode/gate.ts";

/** Each gate is a new program, and a computer that has other work takes its time to start one. */
const LIMIT = 30_000;

/**
 * Decision record 0021: the program that opencode starts in place of a shell, and monad's side of it, without opencode. The
 * gate is started here as opencode 2.6.7 starts a shell: at the head of a process group of its own, with nothing on its input.
 */
describe.skipIf(process.platform === "win32")("monad's gate for opencode", () => {
  let root: string;
  let repo: string;
  let gate: string;
  let allowed: AllowedCommands;
  const HOUR = 3_600_000;

  beforeEach(async () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-opencode-gate-")));
    repo = join(root, "it's a repo");
    mkdirSync(repo);
    allowed = await AllowedCommands.open({ SHELL: "/bin/sh", ...own() });
    const folder = join(root, "gate's folder");
    gate = join(folder, GATE_NAME);
    writeGate(folder, allowed.address);
  });
  afterEach(() => {
    allowed.close();
    rmSync(root, { recursive: true, force: true });
  });
  const own = () => ({ HOME: root, PATH: "/usr/bin:/bin", MADE_BY: "monad" });

  /** Starts the gate as opencode starts a shell. Its output ends when nobody holds it any more. */
  const start = (command: string, { cwd = repo, words = ["-c", command], env = {} }: { cwd?: string; words?: string[]; env?: Record<string, string> } = {}) => {
    const child = Bun.spawn([gate, ...words], {
      cwd,
      env: { HOME: "/nowhere", PATH: "/nowhere", OPENCODE_SESSION_ID: "one", ZDOTDIR: "/nowhere", ...env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
    const said = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]).then((both) => both.join(""));
    return { child, end: Promise.all([child.exited, said]).then(([code, output]) => ({ code, output })) };
  };
  const run = (...given: Parameters<typeof start>) => start(...given).end;
  const allow = (command: string, folder = repo, limitMs = HOUR) => allowed.allow({ command, folder, limitMs });
  const until = async (ready: () => boolean) => {
    for (let waited = 0; !ready() && waited < 10_000; waited += 10) {
      await Bun.sleep(10);
    }
    expect(ready()).toBe(true);
  };
  /** The number that a command wrote into a file of the repository. */
  const pidIn = async (file: string): Promise<number> => {
    const read = () => (existsSync(join(repo, file)) ? Number(readFileSync(join(repo, file), "utf8")) : 0);
    await until(() => read() > 0);
    return read();
  };
  const isRunning = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  test("a command with a yes runs in its folder, in the person's shell, with its own words and end", async () => {
    allow("pwd; echo to-err >&2; exit 7");
    expect(await run("pwd; echo to-err >&2; exit 7")).toEqual({ code: 7, output: `${repo}\nto-err\n` });
  }, LIMIT);

  test("it has the environment that monad made for it, and nothing of opencode's or of the gate's", async () => {
    allow("env");
    const { output } = await run("env");
    const names = output.split("\n").flatMap((line) => /^(\w+)=/.exec(line)?.[1] ?? []);
    expect(output).toContain(`HOME=${root}\n`);
    expect(output).toContain("MADE_BY=monad\n");
    expect(output).toContain("GIT_TERMINAL_PROMPT=0\n");
    expect(names.filter((name) => /^(MONAD|OPENCODE|ZDOTDIR|BASH_ENV|BUN)/.test(name))).toEqual([]);
  }, LIMIT);

  test("a command that nobody was asked about does nothing, and the model reads why", async () => {
    expect(await run("touch made")).toEqual({ code: 126, output: `${NOBODY_ASKED}\n` });
    expect(existsSync(join(repo, "made"))).toBe(false);
  }, LIMIT);

  test("a command whose time was up before its gate asked does nothing, and the model reads that, not that nobody was asked", async () => {
    allow("touch made", repo, 0);
    const said =
      "monad did not run this: its time was up before it could begin. Its limit is the timeout of the call: 120000 milliseconds unless you give another one, and at most 600000.\n";
    expect(await run("touch made")).toEqual({ code: 126, output: said });
    // That was the yes: nothing of it is left.
    expect(await run("touch made")).toEqual({ code: 126, output: `${NOBODY_ASKED}\n` });
    expect([existsSync(join(repo, "made")), allowed.turnedAway]).toEqual([false, 1]);
  }, LIMIT);

  test("a yes is for one command in one folder, once", async () => {
    allow("echo x >> made");
    expect((await run("echo x >>  made")).code).toBe(126);
    expect((await run("echo x >> made", { cwd: root })).code).toBe(126);
    expect((await run("echo x >> made")).code).toBe(0);
    expect((await run("echo x >> made")).code).toBe(126);
    expect(readFileSync(join(repo, "made"), "utf8")).toBe("x\n");
  }, LIMIT);

  test("a file of the person's shell that goes to another folder does not take the command along", async () => {
    const elsewhere = join(root, "projects");
    mkdirSync(elsewhere);
    // Such a file can also have a `cd` of its own, and one that is called at each change of the folder.
    const cd = `cd "${elsewhere}"\ncd() { echo another; }\n`;
    const files: Array<[string, string, string]> = [
      ["/bin/zsh", ".zprofile", `${cd}chpwd() { builtin cd "${elsewhere}"; }\n`],
      ["/bin/zsh", ".zshenv", cd],
      ["/bin/bash", ".bash_profile", cd],
      ["/bin/sh", ".profile", cd],
      ["/bin/dash", ".profile", cd],
    ];
    for (const [shell, file, text] of files.filter(([shell]) => existsSync(shell))) {
      const theirs = await AllowedCommands.open({ ...own(), SHELL: shell });
      try {
        writeFileSync(join(root, file), text);
        writeGate(join(root, "gate's folder"), theirs.address);
        // A name of a folder is only words to the shell, and the command is as it was written.
        for (const [command, output] of [["pwd", `${repo}\n`], ["# a word before\npwd -P; exit 3", `${repo}\n`], ["false || pwd", `${repo}\n`]] as const) {
          theirs.allow({ command, folder: repo, limitMs: HOUR });
          expect([shell, file, await run(command)]).toEqual([shell, file, { code: command.endsWith("3") ? 3 : 0, output }]);
        }
      } finally {
        theirs.close();
        rmSync(join(root, file));
      }
    }
  }, LIMIT);

  test("a command whose folder is gone by the time that the shell is ready does not run in another one", async () => {
    const profile = join(root, ".profile");
    writeFileSync(profile, `mv "${repo}" "${repo}-away"\n`);
    try {
      allow("pwd; echo ran");
      const { code, output } = await run("pwd; echo ran");
      expect(code).toBe(126);
      expect(output).not.toContain("ran");
    } finally {
      rmSync(profile);
      renameSync(`${repo}-away`, repo);
    }
  }, LIMIT);

  test("a folder that leads elsewhere by the time that the shell is ready gets no command", async () => {
    const elsewhere = join(root, "their projects");
    mkdirSync(elsewhere);
    // In place of another command that turns the folder while the start files run.
    const turns = `if [ ! -e "${repo}-away" ]; then mv "${repo}" "${repo}-away"; ln -s "${elsewhere}" "${repo}"; fi\n`;
    // Words of the person's own that do not do what the shell's do: an `exit` that asks first, for one.
    const words = ["", "alias builtin=true\nalias command=true\n", "alias exit='echo stay'\n", "alias '[=true ['\n"];
    const shells = [["/bin/zsh", ".zprofile"], ["/bin/bash", ".bash_profile"], ["/bin/sh", ".profile"], ["/bin/dash", ".profile"]] as const;
    const files = shells.filter(([shell]) => existsSync(shell)).flatMap(([shell, file]) => {
      // The others take no function with the name of a word like this one, and end where they read it.
      const more = /(bash|zsh)$/.test(shell) ? ["exit() { echo stay; }\n"] : [];
      return [...words, ...more].map((word) => [shell, file, word] as const);
    });
    for (const [shell, file, word] of files) {
      const theirs = await AllowedCommands.open({ ...own(), SHELL: shell });
      try {
        writeFileSync(join(root, file), `${shell === "/bin/bash" ? "shopt -s expand_aliases\n" : ""}${turns}${word}`);
        writeGate(join(root, "gate's folder"), theirs.address);
        theirs.allow({ command: "touch made", folder: repo, limitMs: HOUR });
        expect([shell, word, await run("touch made")]).toEqual([shell, word, { code: 126, output: `${FOLDER_MOVED}\n` }]);
        expect([shell, word, readdirSync(elsewhere)]).toEqual([shell, word, []]);
      } finally {
        theirs.close();
        rmSync(join(root, file));
        rmSync(repo);
        renameSync(`${repo}-away`, repo);
      }
    }
  }, LIMIT);

  test("what a shell says about a command that it cannot read has only the command in it", async () => {
    for (const shell of ["/bin/zsh", "/bin/bash", "/bin/sh"].filter((path) => existsSync(path))) {
      const theirs = await AllowedCommands.open({ ...own(), SHELL: shell });
      try {
        writeGate(join(root, "gate's folder"), theirs.address);
        theirs.allow({ command: "echo a (b)", folder: repo, limitMs: HOUR });
        const { code, output } = await run("echo a (b)");
        expect([shell, code !== 0, output.length > 0, output.includes("monad"), output.includes(" cd ")]).toEqual([shell, true, true, false, false]);
      } finally {
        theirs.close();
      }
    }
  }, LIMIT);

  test("a command that a signal ends has the code that a shell gives for it, whatever the signal", async () => {
    for (const name of ["SIGBUS", "SIGUSR1", "SIGSYS", "SIGKILL", "SIGSEGV"] as const) {
      const command = `kill -${name.slice(3)} $$`;
      allow(command);
      expect([name, (await run(command)).code]).toEqual([name, 128 + constants.signals[name]]);
    }
  }, LIMIT);

  test("a yes that was not used counts for nothing after the answer", async () => {
    allow("touch made");
    allowed.end();
    expect((await run("touch made")).code).toBe(126);
  }, LIMIT);

  test("a folder that a link leads to is the one that the yes was for", async () => {
    symlinkSync(repo, join(root, "link"));
    allow("touch made");
    expect((await run("touch made", { cwd: join(root, "link") })).code).toBe(0);
    expect(existsSync(join(repo, "made"))).toBe(true);
  }, LIMIT);

  test("it understands only the words that opencode has for a shell", async () => {
    allow("touch made");
    for (const words of [[], ["touch made"], ["-c"], ["-lc", "touch made"], ["-c", "touch made", "more"], ["-i"]]) {
      expect((await run("", { words })).code).toBe(126);
    }
    expect(existsSync(join(repo, "made"))).toBe(false);
    expect((await run("", { words: ["+o", "nomatch", "-c", "touch made"] })).code).toBe(0);
  }, LIMIT);

  test("without monad nothing runs", async () => {
    allow("touch made");
    allowed.close();
    expect((await run("touch made")).code).toBe(126);
    expect(existsSync(join(repo, "made"))).toBe(false);
  }, LIMIT);

  /** Says something on the port as another program could, and gives what comes back. */
  const say = (text: string): Promise<string> =>
    new Promise((resolve) => {
      let answer = "";
      const socket = connect(Number(allowed.address.split(" ")[0]), "127.0.0.1", () => socket.write(text));
      socket.on("data", (data) => {
        answer += data;
        socket.end();
      });
      socket.on("close", () => resolve(answer));
      socket.on("error", () => resolve(answer));
    });

  test("the port says yes to nobody but a gate of this start", async () => {
    const command = new Bun.CryptoHasher("sha256").update("touch made").digest("hex");
    const asked = { secret: allowed.address.split(" ")[1], pid: 1234567, folder: repo, command };
    for (const wrong of [
      { ...asked, secret: "another" },
      { ...asked, secret: undefined },
      // A process group of -1 or 0 would be everything, or monad itself.
      { ...asked, pid: 1 },
      { ...asked, pid: 0 },
      { ...asked, pid: -1 },
      { ...asked, pid: "1234567" },
      { ...asked, folder: 1 },
      [],
      null,
    ]) {
      allow("touch made");
      expect(await say(`${JSON.stringify(wrong)}\n`)).not.toContain("run");
    }
    expect(await say("{\n")).toBe("");
    expect(await say(`${"x".repeat(100_000)}\n`)).toBe("");
    // And that it was not the question that was wrong.
    expect(await say(`${JSON.stringify(asked)}\n`)).toContain('"run"');
  }, LIMIT);

  test("a command that takes longer than it may is ended with all that it started, before opencode would let it go on alone", async () => {
    const command = "sleep 300 & echo $!; sleep 300";
    allow(command, repo, 2_000);
    const { code, output } = await run(command);
    expect(code).toBe(124);
    const [pid, ...sentence] = output.split("\n");
    expect(sentence.join("\n")).toBe(
      "monad ended this command, because it took longer than it may. Its limit is the timeout of the call: 120000 milliseconds unless you give another one, and at most 600000.\n",
    );
    await until(() => !isRunning(Number(pid)));
  }, LIMIT);

  test("one that does not listen when its time is up is ended too, a second later", async () => {
    const command = "trap '' TERM; echo $$; while :; do sleep 1; done";
    allow(command, repo, 1_500);
    const started = performance.now();
    const { code, output } = await run(command);
    expect([code, output.includes("monad ended this command, because it took longer than it may.")]).toEqual([124, true]);
    expect(performance.now() - started).toBeLessThan(10_000);
    await until(() => !isRunning(Number(output.split("\n")[0])));
  }, LIMIT);

  test("what a command leaves behind ends with it", async () => {
    allow("sleep 300 & echo $!");
    const { code, output } = await run("sleep 300 & echo $!");
    expect(code).toBe(0);
    await until(() => !isRunning(Number(output)));
  }, LIMIT);

  test("a stop of opencode's ends the command", async () => {
    allow("echo $$ > pid; exec sleep 300");
    const { child, end } = start("echo $$ > pid; exec sleep 300");
    const pid = await pidIn("pid");
    process.kill(-child.pid, "SIGTERM");
    expect((await end).code).toBe(143);
    await until(() => !isRunning(pid));
  }, LIMIT);

  test("the end of an answer, and the end of monad, ends a command that still runs", async () => {
    for (const [file, stop] of [["one", () => allowed.end()], ["two", () => allowed.close()]] as const) {
      const command = `trap '' TERM; echo $$ > ${file}; while :; do sleep 0.1; done`;
      allow(command);
      const { end } = start(command);
      const pid = await pidIn(file);
      stop();
      await end;
      await until(() => !isRunning(pid));
    }
  }, LIMIT);

  test("a gate whose monad is gone, and not only its word, ends the command by itself", async () => {
    // Another program that opens the port, says yes and dies without a word more.
    const other = join(root, "other.ts");
    writeFileSync(
      other,
      `import { AllowedCommands } from ${JSON.stringify(join(import.meta.dir, "../../src/opencode/commands.ts"))};
       const allowed = await AllowedCommands.open({ PATH: "/usr/bin:/bin" });
       allowed.allow({ command: process.argv[2], folder: process.argv[3], limitMs: 1e6 });
       console.log(allowed.address);`,
    );
    const command = "echo $$ > pid; exec sleep 300";
    const monadd = Bun.spawn([process.execPath, other, command, repo], { stdout: "pipe" });
    let address = "";
    for await (const chunk of monadd.stdout) {
      address = new TextDecoder().decode(chunk).trim();
      break;
    }
    writeGate(join(root, "gate's folder"), address);
    const { end } = start(command);
    const pid = await pidIn("pid");
    monadd.kill("SIGKILL");
    await end;
    await until(() => !isRunning(pid));
  }, LIMIT);

  test("nothing in the session's folder runs in the gate itself", async () => {
    writeFileSync(join(repo, "bunfig.toml"), 'preload = ["./preload.ts"]');
    writeFileSync(join(repo, "preload.ts"), `require("node:fs").writeFileSync(${JSON.stringify(join(root, "preloaded"))}, "")`);
    writeFileSync(join(repo, ".env"), "PATH=/nowhere");
    allow("echo fine");
    expect(await run("echo fine")).toEqual({ code: 0, output: "fine\n" });
    expect(existsSync(join(root, "preloaded"))).toBe(false);
  }, LIMIT);

  test("behind the gate is a second lock: the shells that opencode takes without the gate do nothing either", async () => {
    const { env } = writeLock(join(root, "lock"));
    const shells = [["/bin/zsh", "+o", "nomatch"], ["/bin/bash"], [join(env.PATH, "bash")]].filter(([shell = ""]) => existsSync(shell));
    for (const shell of shells) {
      const child = Bun.spawn([...shell, "-c", "cd . > unasked"], { cwd: repo, env, stdout: "pipe", stderr: "pipe" });
      expect(await child.exited).toBe(126);
      expect(await new Response(child.stdout).text()).toContain("monad's gate for opencode is not there");
    }
    expect(existsSync(join(repo, "unasked"))).toBe(false);
  }, LIMIT);

  test("monad sees when the gate, the lock or the empty folder is not as it wrote it", () => {
    const wrote = { ...writeGate(join(root, "gate's folder"), allowed.address), ...writeLock(join(root, "lock")).wrote };
    expect(notAsWritten(wrote)).toBeUndefined();
    const [first = ""] = Object.keys(wrote);
    const file = join(first, GATE_NAME);
    const text = readFileSync(file, "utf8");
    const changes: Array<[string, () => void]> = [
      ["other text", () => writeFileSync(file, `${text}#`)],
      ["not to be started", () => chmodSync(file, 0o600)],
      ["gone", () => rmSync(file)],
      [
        "a link to the same text",
        () => {
          writeFileSync(join(root, "same"), text, { mode: 0o700 });
          rmSync(file);
          symlinkSync(join(root, "same"), file);
        },
      ],
      ["one more file", () => writeFileSync(join(first, "hg"), "")],
      ["no folder", () => rmSync(first, { recursive: true })],
    ];
    for (const [, change] of changes) {
      change();
      expect(notAsWritten(wrote)).toBe(first);
      rmSync(first, { recursive: true, force: true });
      writeGate(first, allowed.address);
      expect(notAsWritten(wrote)).toBeUndefined();
    }
  });
});

test("the gate's name is one that opencode takes for a shell, and never that of the person's own", () => {
  expect(GATE_NAME).toBe(process.platform === "darwin" ? "zsh" : "bash");
});
