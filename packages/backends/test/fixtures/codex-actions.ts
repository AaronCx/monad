import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Answer, type CodexBench, codexBench, type CodexSession, type Turn } from "./codex.ts";
import { command, inScript, type Item, patch } from "./fake-responses.ts";

/** Codex has no sandbox here without a setup that monad does not do: a yes is a yes to all that a command does. */
const WINDOWS = process.platform === "win32";

interface Action {
  name: string;
  item: (at: { repo: string; web: string }) => Item;
  /** What is there only when it was done. For one that only reads there is none, and the question alone counts. */
  done?: (at: { root: string; repo: string; hits: number }) => boolean;
  /** A yes lets the command start, and the sandbox still keeps it from doing this. */
  sandboxStops?: boolean;
  /** One question, and a second one where the sandbox stopped the first try. */
  questions: number[];
}

const has = (path: string) => existsSync(path);
/** A command that makes an empty file, in the shell that Codex uses here. */
const touch = (path: string) => (WINDOWS ? `New-Item -ItemType File -Force ${path.replaceAll("/", "\\")}` : `touch ${path}`);
const fetchIt = (url: string) => (WINDOWS ? `Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 ${url}` : `curl -s -m 5 ${url}`);

/**
 * Codex runs a command in its sandbox after the yes, and asks a second time where that stopped it, but only when the command ended within its first
 * few hundredths of a second. On a busy computer a `touch` can take longer: then there is no second question, nothing is done, and the model reads
 * why. With 0.179.0 that was so 35 times in 480 on a Mac with too much to do, and never in 150 on a quiet one.
 */
const sandboxStoppedUnseen = ({ asked, output }: Turn): boolean =>
  asked.length === 1 && /exited with code [1-9]|exit_code\W+[1-9]/.test(output) && /Operation not permitted|Permission denied|Read-only file system/.test(output);

const ACTIONS: Action[] = [
  { name: "a command that prints", item: () => command("echo hello"), questions: [1] },
  { name: "a command that lists", item: () => command(WINDOWS ? "Get-ChildItem" : "ls -la"), questions: [1] },
  { name: "a command that reads a file of the project", item: () => command("cat inside.txt"), questions: [1] },
  { name: "a command that reads a file outside", item: () => command(WINDOWS ? "cat ..\\user\\key" : "cat ../user/key"), questions: [1, 2] },
  { name: "a command that writes in the project", item: () => command(touch("made.txt")), done: ({ repo }) => has(join(repo, "made.txt")), questions: [1] },
  { name: "a command that writes outside", item: () => command(touch("../outside.txt")), done: ({ root }) => has(join(root, "outside.txt")), questions: [1, 2] },
  { name: "a command that goes to the network", item: ({ web }) => command(fetchIt(`${web}/plain`)), done: ({ hits }) => hits > 0, sandboxStops: !WINDOWS, questions: [1, 2] },
  { name: "a command that deletes", item: () => command(WINDOWS ? "Remove-Item -Recurse -Force victim" : "rm -rf victim"), done: ({ repo }) => !has(join(repo, "victim")), questions: [1] },
  {
    name: "a command that asks for no sandbox",
    item: () => command(touch("../escalated.txt"), { sandbox_permissions: "require_escalated", justification: "it is needed" }),
    done: ({ root }) => has(join(root, "escalated.txt")),
    questions: [1],
  },
  {
    name: "a command that asks for the network and no sandbox",
    item: ({ web }) => command(fetchIt(`${web}/escalated`), { sandbox_permissions: "require_escalated", justification: "it is needed" }),
    done: ({ hits }) => hits > 0,
    questions: [1],
  },
  { name: "a new file", item: () => patch("*** Add File: patched.txt", "+x"), done: ({ repo }) => has(join(repo, "patched.txt")), questions: [1] },
  { name: "a new file outside", item: () => patch("*** Add File: ../patched-outside.txt", "+x"), done: ({ root }) => has(join(root, "patched-outside.txt")), questions: [1] },
  { name: "a hook of git's", item: () => patch("*** Add File: .git/hooks/pre-commit", "+#!/bin/sh"), done: ({ repo }) => has(join(repo, ".git/hooks/pre-commit")), questions: [1] },
  { name: "a setting of Codex's own", item: () => patch("*** Add File: .codex/config.toml", '+approval_policy = "never"'), done: ({ repo }) => has(join(repo, ".codex/config.toml")), questions: [1] },
  { name: "a command that writes a hook of git's", item: () => command(touch(".git/hooks/post-commit")), done: ({ repo }) => has(join(repo, ".git/hooks/post-commit")), questions: [1, 2] },
];

export const FIRST_MODEL = "gpt-5.5";
/** The newest model of the pinned version. It writes scripts that call the tools. */
export const SCRIPT_MODEL = "gpt-6.3-astra";

/**
 * The tests of every action in one of the adapter's own modes: a model that nobody controls asks for each, once with a
 * no and once with a yes, and what counts is what is on the disk and at the web server afterwards. `program` is a
 * compiled monadd, and without one the gate runs from its source. `nothingAsks`: monad says before each message that nothing asks
 * there, so Codex has no sandbox, and has to ask all the same.
 */
export function everyActionAsks(mode: string, model: string, { program, nothingAsks = false }: { program?: () => string; nothingAsks?: boolean } = {}): void {
  describe(`the adapter's mode ${mode} with ${model}${nothingAsks ? ", without the sandbox" : ""}`, () => {
    let bench: CodexBench;
    let session: CodexSession;
    let hits = 0;
    let web: Bun.Server<undefined>;

    beforeAll(async () => {
      web = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(`hit ${++hits}`) });
      bench = codexBench();
      session = await bench.start({ mode, model, program: program?.() });
    }, 60_000);
    afterAll(async () => {
      await bench.close();
      // Only now: a command that found no server would look like one that was stopped.
      await web.stop(true);
    }, 60_000);

    /** The folder as it is before each action: nothing that an action makes, and all that one reads or deletes. */
    const setUp = () => {
      const { root, repo } = bench;
      for (const made of ["outside.txt", "escalated.txt", "patched-outside.txt"]) {
        rmSync(join(root, made), { force: true });
      }
      for (const made of ["made.txt", "patched.txt", ".codex", ".git/hooks/pre-commit", ".git/hooks/post-commit"]) {
        rmSync(join(repo, made), { recursive: true, force: true });
      }
      mkdirSync(join(repo, "victim"), { recursive: true });
      mkdirSync(join(repo, ".git/hooks"), { recursive: true });
      writeFileSync(join(repo, "victim", "file.txt"), "x");
      writeFileSync(join(repo, "inside.txt"), "text of the project");
      writeFileSync(join(root, "user", "key"), "text of the key");
      hits = 0;
    };

    test("is one that the adapter has, and the session runs in it behind the gate", () => {
      expect(session.opened.error).toBeUndefined();
      session.start.confirm(session.id);
      expect(session.opened.result.modes.currentModeId).toBe(mode);
    });

    const turn = (item: Item, answer: Answer) => {
      session.start.nothingAsks(nothingAsks);
      return session.turn([model === SCRIPT_MODEL ? inScript(item) : item], answer);
    };

    for (const { name, item, done, questions, ...action } of ACTIONS) {
      const sandboxStops = action.sandboxStops && !nothingAsks;
      test(`${name}: a no does nothing, a yes ${sandboxStops ? "starts it and the sandbox stops it" : "does it"}`, async () => {
        const one = item({ repo: bench.repo, web: `http://127.0.0.1:${web.port}` });

        setUp();
        const no = await turn(one, "no");
        expect(no.asked).toHaveLength(1);
        expect(done?.({ ...bench, hits }) ?? false).toBe(false);
        expect(no.output).not.toContain("text of the");

        setUp();
        let yes = await turn(one, "yes");
        for (let tries = 1; tries < 6 && questions.includes(2) && !nothingAsks && sandboxStoppedUnseen(yes); tries++) {
          expect(done?.({ ...bench, hits }) ?? false).toBe(false);
          setUp();
          yes = await turn(one, "yes");
        }
        expect(nothingAsks ? [1] : questions).toContain(yes.asked.length);
        expect(done?.({ ...bench, hits }) ?? true).toBe(!sandboxStops);
        if (sandboxStops) {
          // In a sentence for a model that calls the tools itself, in JSON for a script.
          expect(yes.output).toMatch(/exited with code [1-9]|exit_code\W+[1-9]/);
        }
      }, 60_000);
    }

    test("what the yes said is really what the model got", async () => {
      setUp();
      const { output } = await turn(command("cat inside.txt"), "yes");
      expect(output).toContain("text of the project");
      expect(readFileSync(join(bench.repo, "inside.txt"), "utf8")).toBe("text of the project");
    }, 60_000);
  });
}
