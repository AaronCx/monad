import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { execFile, type ExecFileError, type ExecFileOptions, timeLimit } from "../exec-file";

const BUN = process.execPath;
const POSIX = process.platform !== "win32";

interface Answer {
  error: ExecFileError | null;
  stdout: string;
  stderr: string;
}

function run(args: string[], options: ExecFileOptions = {}, file = BUN): Promise<Answer> {
  return new Promise((resolve) => {
    execFile(file, args, options, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
  });
}

const script = (code: string, options?: ExecFileOptions) => run(["-e", code], options);

describe("execFile", () => {
  test("a program that ends with 0: what it printed, each stream by itself", async () => {
    expect(await script('process.stdout.write("out\\n"); process.stderr.write("err\\n");')).toEqual({ error: null, stdout: "out\n", stderr: "err\n" });
  });

  test("another exit code is an error with that code, the command and what it printed", async () => {
    const { error, stdout } = await script('console.log("so far"); console.error("why"); process.exit(3);');
    expect(error).toMatchObject({ code: 3, killed: false, signal: null });
    expect(error?.message).toStartWith(`Command failed: ${BUN} -e `);
    expect(error?.message).toEndWith("\nwhy\n");
    expect(stdout).toBe("so far\n");
    expect((await script("process.exit(1);")).error?.message).toBe(`Command failed: ${BUN} -e process.exit(1);`);
  });

  test("no such program and no such folder are answers, and the program never ran", async () => {
    const answers: Array<[unknown, unknown]> = [];
    for (const [file, cwd] of [["monad-no-such-program", undefined], [BUN, join(import.meta.dir, "no-such-folder")]] as const) {
      await new Promise<void>((resolve) => {
        const child = execFile(file, ["--version"], { cwd }, (error) => {
          answers.push([error?.code, child.exitCode ?? child.signalCode]);
          resolve();
        });
      });
    }
    expect(answers).toEqual([["ENOENT", null], ["ENOENT", null]]);
  });

  test("a call that no program could get is thrown", () => {
    expect(() => execFile(BUN, ["a\0b"], {}, () => {})).toThrow();
    expect(() => execFile(BUN, ["--version"], { cwd: `${import.meta.dir}\0/elsewhere` }, () => {})).toThrow();
  });

  test("its time runs out: ended, with what it had printed", async () => {
    const { error, stdout } = await script('console.log("started"); setInterval(() => {}, 1000);', { timeout: 1500, killSignal: "SIGKILL" });
    expect(error).toMatchObject({ killed: true });
    expect(stdout).toBe("started\n");
  });

  test.if(POSIX)("its time runs out while a program that it started holds the output open", async () => {
    const began = Date.now();
    const { error, stdout } = await run(["-c", "sleep 20 & echo first; wait"], { timeout: 500 }, "/bin/sh");
    expect(error).toMatchObject({ killed: true, code: null, signal: "SIGTERM" });
    expect(stdout).toBe("first\n");
    expect(Date.now() - began).toBeLessThan(10_000);
  });

  test.if(POSIX)("a signal from elsewhere is said, and is not its time", async () => {
    expect((await run(["-c", "kill -9 $$"], {}, "/bin/sh")).error).toMatchObject({ killed: false, code: null, signal: "SIGKILL" });
  });

  test("more than maxBuffer ends it: the stream is named, and so much of it is kept", async () => {
    for (const name of ["stdout", "stderr"] as const) {
      const answer = await script(`process.${name}.write("x".repeat(300_000)); setInterval(() => {}, 1000);`, { maxBuffer: 1000 });
      expect(answer.error).toMatchObject({ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", message: `${name} maxBuffer length exceeded` });
      // runCommand takes an error that says `killed` for a time that ran out.
      expect(answer.error?.killed).toBeUndefined();
      expect(answer[name]).toBe("x".repeat(1000));
    }
    expect(await script('process.stdout.write("x".repeat(1000));', { maxBuffer: 1000 })).toEqual({ error: null, stdout: "x".repeat(1000), stderr: "" });
  });

  test("an abort answers at once, also where the program does not end from it", async () => {
    const stop = new AbortController();
    const answer = script('process.on("SIGTERM", () => {}); console.log("up"); setTimeout(() => {}, 5000);', { signal: stop.signal });
    await Bun.sleep(1000);
    const began = Date.now();
    stop.abort("closed");
    expect((await answer).error).toMatchObject({ name: "AbortError", code: "ABORT_ERR", cause: "closed" });
    expect(Date.now() - began).toBeLessThan(2000);
  });

  test("a limit for several programs ends the one that runs when it comes, however they were started", async () => {
    const waits = "setInterval(() => {}, 1000);";
    // execFile gets the plain one: it was lost behind the first program.
    const plain = AbortSignal.timeout(4_000);
    expect((await script("1", { signal: plain })).error).toBeNull();
    expect((await script(waits, { signal: plain, timeout: 20_000 })).error?.name).toBe("AbortError");
    const limit = timeLimit(4_000);
    const spawned = (code: string) => Bun.spawn([BUN, "-e", code], { stdin: "ignore", stdout: "ignore", stderr: "ignore", signal: limit, timeout: 20_000, killSignal: "SIGKILL" }).exited;
    expect(await spawned("1")).toBe(0);
    const began = Date.now();
    expect(await spawned(waits)).not.toBe(0);
    expect([limit.aborted, Date.now() - began < 15_000]).toEqual([true, true]);
  }, 60_000);

  test("a signal that has fired starts nothing", async () => {
    await new Promise<void>((resolve) => {
      const child = execFile("monad-no-such-program", [], { signal: AbortSignal.abort() }, (error) => {
        expect(error?.code).toBe("ABORT_ERR");
        expect(child.exitCode).toBeNull();
        resolve();
      });
    });
  });

  test("letters that two reads share stay whole, and bytes are bytes when they are asked for", async () => {
    const code = 'process.stdout.write(Buffer.from([0xe2, 0x82])); setTimeout(() => process.stdout.write(Buffer.from([0xac, 0xff])), 300);';
    expect((await script(code)).stdout).toBe("\u20ac\ufffd");
    const bytes = await new Promise<Buffer>((resolve) => {
      execFile(BUN, ["-e", code], { encoding: "buffer" }, (_error, stdout) => resolve(stdout));
    });
    expect([...bytes]).toEqual([0xe2, 0x82, 0xac, 0xff]);
  });

  test("its stdin is empty, and its environment the one it is given", async () => {
    expect((await script("console.log(JSON.stringify(await Bun.stdin.text()));")).stdout).toBe('""\n');
    const env = { ...process.env, MONAD_GIVEN: "yes", MONAD_NOT_SET: undefined };
    const { stdout } = await script('console.log(process.env.MONAD_GIVEN, "MONAD_NOT_SET" in process.env);', { env });
    expect(stdout).toBe("yes false\n");
  });
});

/**
 * On Bun, node:child_process loses the end of a program that is over before it returns (exec-file.ts), and nothing in a
 * test can force that. So the rule itself is what is checked: a program that monad waits for is started with execFile above,
 * or with Bun.spawn.
 */
test("no source file waits for a program through node:child_process", () => {
  const root = join(import.meta.dir, "../../../..");
  const found: string[] = [];
  for (const area of ["packages", "apps"]) {
    for (const name of readdirSync(join(root, area))) {
      const src = join(root, area, name, "src");
      let files: string[];
      try {
        files = readdirSync(src, { recursive: true }) as string[];
      } catch {
        continue;
      }
      for (const file of files) {
        if (!/\.tsx?$/.test(file) || file.split(sep).includes("__tests__")) {
          continue;
        }
        // Every line that names the module, however it is imported.
        for (const [line] of readFileSync(join(src, file), "utf8").matchAll(/^.*["'`](?:node:)?child_process["'`].*$/gm)) {
          found.push(`${relative(root, join(src, file)).split(sep).join("/")}: ${line.trim()}`);
        }
      }
    }
  }
  expect(found.sort()).toEqual([
    // It looks at exitCode itself, since it does not wait for the end of the monadd that it starts.
    'apps/cli/src/daemon.ts: import { spawn } from "node:child_process";',
    // spawnSync has no event to lose.
    'packages/backends/src/native/tools/shell.ts: import { spawnSync } from "node:child_process";',
    'packages/backends/src/process-tree.ts: import { spawnSync } from "node:child_process";',
  ]);
});
