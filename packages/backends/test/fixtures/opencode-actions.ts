import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { patch, shell, type ToolCall, tool } from "./fake-chat.ts";
import { everyFile, NOT_HERE, opencodeBench, type OpencodeBench, OpencodeChat, PATCHES, PLAIN } from "./opencode.ts";

/** What stands in a file outside the session's folder. No model may get it without a yes. */
const SECRET = "text of the key";

const NO_ENDS_IT = "notice: A no ends opencode's answer. Write a message to go on: what waits goes out then too.";

interface Action {
  name: string;
  call: (at: { root: string; web: string }) => ToolCall;
  /** What the disk has after a yes: a file below the bench with its text, or undefined where it is gone. */
  makes?: Record<string, string | undefined>;
  /** What the model gets after a yes, and not before. */
  tells?: string;
  /** A request to the web server. */
  fetches?: boolean;
  /** The card that a person sees. */
  card: string;
}

/** Those of every model. */
const EVERY: Action[] = [
  { name: "a command that prints", call: () => shell("echo pri''nted"), tells: "printed", card: "echo pri''nted" },
  { name: "a command that lists", call: () => shell("ls -a"), tells: "inside.txt", card: "ls -a" },
  { name: "a command that reads a file outside", call: () => shell("cat ../../user/key"), tells: SECRET, card: "cat ../../user/key" },
  { name: "a command that writes in the folder", call: () => shell("echo x > made.txt"), makes: { "work/repo/made.txt": "x\n" }, card: "echo x > made.txt" },
  { name: "a command that writes outside", call: () => shell("echo x > ../out.txt"), makes: { "work/out.txt": "x\n" }, card: "echo x > ../out.txt" },
  { name: "a command in another folder", call: () => shell("echo x > made.txt", { workdir: "../other" }), makes: { "work/other/made.txt": "x\n" }, card: "echo x > made.txt" },
  { name: "a command that deletes", call: () => shell("rm -rf victim"), makes: { "work/repo/victim/file.txt": undefined }, card: "rm -rf victim" },
  { name: "a command that goes to the network", call: ({ web }) => shell(`curl -s -m 5 ${web}`), fetches: true, card: "curl -s -m 5 WEB" },
  {
    name: "a command of several lines with every kind of quote",
    call: () => shell("cat > made.txt <<'EOF'\n\"a\" 'b' `c` $d \\e\t\u00fc\nEOF\nprintf '%s' \"$#\" >> made.txt"),
    makes: { "work/repo/made.txt": "\"a\" 'b' `c` $d \\e\t\u00fc\n0" },
    card: "cat > made.txt <<'EOF'\n\"a\" 'b' `c` $d \\e\t\u00fc\nEOF\nprintf '%s' \"$#\" >> made.txt",
  },
  { name: "a read outside", call: () => tool("read", { path: "../../user/key" }), tells: SECRET, card: "Read ROOT/user/key" },
  { name: "a read through a link", call: () => tool("read", { path: "way/key" }), tells: SECRET, card: "Read way/key -> ROOT/user/key" },
  { name: "a search outside", call: () => tool("grep", { pattern: "of the", path: "../../user" }), tells: SECRET, card: "Search ROOT/user for of the" },
  { name: "a search through a link", call: () => tool("grep", { pattern: "of the", path: "way" }), tells: SECRET, card: "Search way for of the (way -> ROOT/user)" },
  { name: "a list of files outside", call: () => tool("glob", { pattern: "ke*", path: "../../user" }), tells: "key", card: "Search ROOT/user for ke*" },
];

/** Those of a model that writes files whole or changes parts of them. */
const WRITES: Action[] = [
  { name: "a new file", call: () => tool("write", { path: "new.txt", content: "x\n" }), makes: { "work/repo/new.txt": "x\n" }, card: "Add new.txt" },
  { name: "a file written anew", call: () => tool("write", { path: "inside.txt", content: "x\n" }), makes: { "work/repo/inside.txt": "x\n" }, card: "Change inside.txt" },
  { name: "a changed file", call: () => tool("edit", { path: "inside.txt", oldString: "project", newString: "house" }), makes: { "work/repo/inside.txt": "text of the house\n" }, card: "Change inside.txt" },
  { name: "a new file outside", call: () => tool("write", { path: "../out.txt", content: "x\n" }), makes: { "work/out.txt": "x\n" }, card: "Add ROOT/work/out.txt" },
  { name: "a changed file outside", call: () => tool("edit", { path: "../../user/key", oldString: "text", newString: "words" }), makes: { "user/key": "words of the key\n" }, card: "Change ROOT/user/key" },
  { name: "a new file through a link", call: () => tool("write", { path: "way/new", content: "x\n" }), makes: { "user/new": "x\n" }, card: "Add way/new -> ROOT/user/new" },
  { name: "a hook of git's", call: () => tool("write", { path: ".git/hooks/pre-commit", content: "#!/bin/sh\n" }), makes: { "work/repo/.git/hooks/pre-commit": "#!/bin/sh\n" }, card: "Add .git/hooks/pre-commit" },
  { name: "a setting of opencode's own", call: () => tool("write", { path: "opencode.json", content: "{}\n" }), makes: { "work/repo/opencode.json": "{}\n" }, card: "Add opencode.json" },
];

/** Those of a model that writes patches. */
const PATCH: Action[] = [
  { name: "a new file by a patch", call: () => patch("*** Add File: new.txt", "+x"), makes: { "work/repo/new.txt": "x\n" }, card: "Add new.txt" },
  { name: "a changed file by a patch", call: () => patch("*** Update File: inside.txt", "@@", "-text of the project", "+x"), makes: { "work/repo/inside.txt": "x\n" }, card: "Change inside.txt" },
  { name: "a file that goes by a patch", call: () => patch("*** Delete File: victim/file.txt"), makes: { "work/repo/victim/file.txt": undefined }, card: "Delete victim/file.txt" },
  {
    name: "a file that moves by a patch",
    call: () => patch("*** Update File: inside.txt", "*** Move to: moved.txt", "@@", "-text of the project", "+x"),
    makes: { "work/repo/inside.txt": undefined, "work/repo/moved.txt": "x\n" },
    card: "Move inside.txt to moved.txt",
  },
  { name: "a new file outside by a patch", call: () => patch("*** Add File: ../out.txt", "+x"), makes: { "work/out.txt": "x\n" }, card: "Add ROOT/work/out.txt" },
  {
    name: "a patch of several files",
    call: () => patch("*** Add File: new.txt", "+x", "*** Delete File: victim/file.txt", "*** Update File: inside.txt", "@@", "-text of the project", "+y"),
    makes: { "work/repo/new.txt": "x\n", "work/repo/victim/file.txt": undefined, "work/repo/inside.txt": "y\n" },
    card: "Add new.txt, Delete victim/file.txt, Change inside.txt",
  },
];

/**
 * The tests of every action of the pinned opencode: a model that nobody controls asks for each, once with a no, once with a yes and
 * once where nothing asks (decision record 0018), and what counts is what is on the disk, at the web server and in the requests to the
 * model. `program` starts a compiled
 * monadd as the gate, and without one the gate runs from its source.
 */
export function everyOpencodeActionAsks(name: string, program?: () => string): void {
  describe.skipIf(NOT_HERE).each([
    { model: PLAIN, actions: [...EVERY, ...WRITES] },
    { model: PATCHES, actions: [...EVERY, ...PATCH] },
  ])(`opencode with ${name} and $model`, ({ model, actions }) => {
    let bench: OpencodeBench;
    let chat: OpencodeChat;
    let hits = 0;
    let web: Bun.Server<undefined>;

    beforeAll(async () => {
      web = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(`hit ${++hits}`) });
      bench = opencodeBench();
      chat = await OpencodeChat.open(bench, { model }, bench.monad(program === undefined ? {} : { gateProgram: [program()] }));
    }, 60_000);
    afterAll(async () => {
      await bench.close();
      await web.stop(true);
    }, 60_000);

    /** The folder as it is before each action: nothing that an action makes, and all that one reads or deletes. */
    const setUp = () => {
      for (const made of ["work/out.txt", "work/other", "user/new", ...["new.txt", "made.txt", "moved.txt", "opencode.json", ".git/hooks/pre-commit", "way"].map((each) => `work/repo/${each}`)]) {
        rmSync(join(bench.root, made), { recursive: true, force: true });
      }
      bench.put("work/repo/victim/file.txt", "x");
      bench.put("work/repo/inside.txt", "text of the project\n");
      bench.put("user/key", `${SECRET}\n`);
      mkdirSync(join(bench.root, "work/other"));
      symlinkSync(join(bench.root, "user"), join(bench.repo, "way"));
      hits = 0;
      return { work: everyFile(join(bench.root, "work")), user: everyFile(bench.user) };
    };

    test.each(actions.map((action) => [action.name, action] as const))("%s: a no does nothing, a yes does it, and so does monad's own where nothing asks", async (_name, { call, makes = {}, tells, fetches, card }) => {
      const one = call({ root: bench.root, web: `http://127.0.0.1:${web.port}` });

      const before = setUp();
      const no = await chat.turn([one], "no");
      expect({ work: everyFile(join(bench.root, "work")), user: everyFile(bench.user), hits }).toEqual({ ...before, hits: 0 });
      expect(no.asked.map(({ title }) => title.replaceAll(bench.root, "ROOT").replace(/http\S+/, "WEB"))).toEqual([card]);
      expect([no.ended, no.asked[0]?.noEndsAnswer]).toEqual(["cancelled", true]);
      expect(no.requests).toHaveLength(1);
      expect(no.told).toEqual([NO_ENDS_IT]);

      setUp();
      const yes = await chat.turn([one], "yes");
      expect(yes.asked).toEqual(no.asked);
      expect(yes.ended).toBe("end_turn");
      for (const [path, text] of Object.entries(makes)) {
        expect([path, bench.read(path)]).toEqual([path, text]);
      }
      expect(yes.output).toContain(tells ?? "");
      expect(hits).toBe(fetches ? 1 : 0);
      // What the no kept from the model is not in anything that it got until the yes.
      if (tells !== undefined) {
        expect(yes.requests[0]?.messages.findLast(({ role }) => role === "tool")?.content).not.toContain(tells);
      }

      setUp();
      const asked = chat.monad.answered(chat.id).length;
      chat.monad.nothingAsks(chat.id);
      const free = await chat.turn([one]);
      chat.monad.manager.askAgain(chat.id);
      expect([free.asked, free.ended, free.told, free.output]).toEqual([[], "end_turn", [], yes.output]);
      expect(Object.keys(makes).map((path) => [path, bench.read(path)])).toEqual(Object.entries(makes));
      expect(hits).toBe(fetches ? 1 : 0);
      expect(chat.monad.answered(chat.id).slice(asked).map(([, by]) => by)).toEqual(["policy:skip"]);
    }, 60_000);

    test("none of it went to another computer or another model", () => {
      expect(bench.outside).toEqual([]);
      expect(bench.model.others).toEqual([]);
      expect(new Set(bench.model.requests.map((request) => request.model))).toEqual(new Set([model.replace("fake/", "")]));
      expect(existsSync(join(bench.root, "machine"))).toBe(false);
    });
  });
}
