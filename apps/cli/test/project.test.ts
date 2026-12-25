import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { removeDir } from "../../../packages/backends/test/fixtures/remove-dir.ts";
import { git } from "../../../packages/engine/test/fixtures/hostile-repo.ts";
import { bootDaemon } from "../../daemon/test/helpers.ts";
import { daemonProjectControl, folderArgument, type ListedFolder, parseAddFlags, type ProjectControl, runProject } from "../src/project.ts";
import type { Terminal } from "../src/terminal.ts";

/**
 * `monad project` (decision record 0014): against a monadd that a test stands in for, an older one among them, and
 * against a real one with a state directory of its own.
 */

setDefaultTimeout(60_000);

let cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) {
    await cleanup();
  }
  cleanups = [];
});

function terminal(): Terminal & { out: string } {
  const term = {
    out: "",
    interactive: false,
    columns: 100,
    write(text: string) {
      term.out += text;
    },
  };
  return term as unknown as Terminal & { out: string };
}

function control(projects: ListedFolder[] = []): ProjectControl & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async add(path, { name, area }) {
      calls.push(`add ${path} ${name ?? ""}`.trim());
      const kind = area ? ("area" as const) : ("folder" as const);
      const project = { id: crypto.randomUUID(), name: name ?? "app", path, addedAt: "2026-12-17T00:00:00.000Z", kind };
      projects.push(project);
      return project;
    },
    async list() {
      return projects;
    },
    async remove(id) {
      calls.push(`remove ${id}`);
      const found = projects.find((project) => project.id === id);
      if (!found) {
        throw new Error("no registered folder has this id");
      }
      projects.splice(projects.indexOf(found), 1);
      return found;
    },
  };
}

/** The control of a monadd at a port. */
function controlAt(port: number, token = "t"): ProjectControl {
  return daemonProjectControl({ url: `http://127.0.0.1:${port}`, token, info: { pid: process.pid, port, startedAt: new Date().toISOString() } });
}

describe("the folder a person names", () => {
  test("this one, a relative one, an absolute one; a '.' goes, a '..' stays for monadd to refuse", () => {
    const cwd = `${sep}work${sep}here`;
    expect(folderArgument(".", cwd)).toBe(cwd);
    expect(folderArgument("app", cwd)).toBe(`${cwd}${sep}app`);
    expect(folderArgument("./app/.", cwd)).toBe(`${cwd}${sep}app`);
    expect(folderArgument("../app", cwd)).toBe(`${cwd}${sep}..${sep}app`);
    if (process.platform !== "win32") {
      expect(folderArgument("/srv/./app", cwd)).toBe("/srv/app");
      expect(folderArgument("/srv/link/..", cwd)).toBe("/srv/link/..");
      // A backslash is part of a name outside Windows.
      expect(folderArgument("a\\b", cwd)).toBe(`${cwd}/a\\b`);
    }
  });

  test("flags", () => {
    expect(parseAddFlags([".", "--name", "Monad"])).toEqual({ folder: ".", name: "Monad" });
    expect(parseAddFlags(["--area", "."])).toEqual({ folder: ".", area: true });
    expect(() => parseAddFlags([])).toThrow("needs a folder");
    expect(() => parseAddFlags(["a", "b"])).toThrow("one folder");
    expect(() => parseAddFlags(["a", "--yes"])).toThrow("unknown flag --yes");
  });
});

describe("monad project", () => {
  test("add, list and remove, by name or id; two of one name are asked about by id", async () => {
    const term = terminal();
    const fake = control();
    const [app, other] = [resolve("/srv/app"), resolve("/srv/other")]; // With a drive on Windows.
    expect(await runProject(["add", app, "--name", "App"], fake, term)).toBe(0);
    expect(term.out).toContain(`Registered App: ${app}`);
    await runProject(["add", other, "--name", "App"], fake, term);
    await runProject(["list"], fake, term);
    expect(term.out).toContain("NAME");
    await expect(runProject(["remove", "App"], fake, term)).rejects.toThrow("2 folders are called App");
    const first = (await fake.list())[0] as ListedFolder;
    expect(await runProject(["remove", first.id], fake, term)).toBe(0);
    await expect(runProject(["remove", "Nothing"], fake, term)).rejects.toThrow("no registered folder");
    expect(fake.calls).toEqual([`add ${app} App`, `add ${other} App`, `remove ${first.id}`]);
    expect(await runProject([], fake, term)).toBe(1);
  });

  test("a folder without a commit is registered, and the person hears that a copy needs one", async () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), "monad-no-commit-")));
    cleanups.push(() => removeDir(folder));
    git(folder, "init", "-q");
    const hint = "Its branch has no commit yet, and a copy begins with the last one. So make one first, or switch off the copy when you start a session.\n";
    expect(await run(control(), "add", folder)).toEndWith(hint);
    git(folder, "commit", "-q", "--allow-empty", "-m", "first");
    expect(await run(control(), "add", folder)).not.toContain("commit yet");
  });

  const run = async (projects: ProjectControl, ...argv: string[]) => {
    const term = terminal();
    expect(await runProject(argv, projects, term)).toBe(0);
    return term.out;
  };

  test("an area and a folder in it: what each is named as, how the list tells them apart, and what is left after a removal", async () => {
    const [work, app, hidden] = [resolve("/srv/Developer"), resolve("/srv/Developer/github/app"), resolve("/srv/Developer/.config/app")];
    const fake = control();
    expect(await run(fake, "add", work, "--area", "--name", "Developer")).toBe(
      `Named Developer as an area: ${work}. Paired phones see the names of the folders in it, and can start a session in any of them with a fingerprint. Such a session asks before every command and change. Hidden folders, links and node_modules are left out. For a folder of your own code: monad project add <folder>\n`,
    );
    expect(await run(fake, "add", app)).toBe(
      `Registered app: ${app}. Paired phones can start sessions there now, also in a copy and in fix mode. monad takes it for your own code.\n`,
    );
    expect((await run(fake, "list")).split("\n").map((line) => line.split(/ {2,}/).slice(0, 3))).toEqual([
      ["NAME", "KIND", "FOLDER"],
      ["Developer", "area", work],
      ["app", "folder", app],
      [""],
    ]);
    const gone = "Its sessions go on; phones can no longer write to them";
    // Where each is so: app-folders.test.ts of the daemon.
    expect(await run(fake, "remove", "app")).toBe(
      `Removed app. ${gone}, but for those they started there while it was not registered. A phone can still pick it, because the area Developer holds it.\n`,
    );
    // Nobody can pick a folder that is gone, nor one in an area that is.
    for (const [area, folder] of [[true, false], [false, true]]) {
      const listed = (id: string, path: string, kind: "area" | "folder", usable?: boolean) => ({ id, name: id, path, addedAt: "2026-12-17T00:00:00.000Z", kind, usable });
      const there = control([listed("work", work, "area", area), listed("app", app, "folder", folder)]);
      expect(await run(there, "remove", "app")).toBe(`Removed app. ${gone}.\n`);
    }
    await run(fake, "add", hidden, "--name", "hidden");
    expect(await run(fake, "remove", "hidden")).toBe(`Removed hidden. ${gone}.\n`);
    // One name for both is asked about, and the id tells them apart.
    await run(fake, "add", work, "--name", "Developer");
    const failed = await runProject(["remove", "Developer"], fake, terminal()).catch((error: Error) => error.message);
    expect(failed).toMatch(/^2 folders are called Developer; remove one by its id:\nNAME +KIND +FOLDER +ID\nDeveloper +area .*\nDeveloper +folder /);
    const [area] = await fake.list();
    expect(await run(fake, "remove", area?.id as string)).toBe(
      "Removed Developer. Phones can no longer pick a folder in it, nor write to sessions they started in a folder picked there, unless another area holds that folder or it is registered.\n",
    );
  });

  test("a monadd that is older than areas: it says so for --area, and its list has folders only", async () => {
    const project = { id: "p1", name: "app", path: "/srv/app", addedAt: "2026-12-17T00:00:00.000Z", usable: false };
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) =>
        request.method === "GET" ? Response.json({ projects: [project] }) : Response.json({ error: "expected a path", code: "invalid_request" }, { status: 400 }),
    });
    cleanups.push(() => server.stop(true));
    const older = controlAt(server.port as number);
    await expect(older.add("/srv", { area: true })).rejects.toThrow(
      "the running monadd does not know areas: it is older than this monad. Run monad daemon stop, then try again.",
    );
    // What is wrong by this version's own rules is no sign of an older one.
    await expect(older.add("/srv", { area: true, name: "x".repeat(81) })).rejects.toThrow("expected a path");
    await expect(older.add("/srv", {})).rejects.toThrow("expected a path");
    expect(await older.list()).toEqual([{ ...project, kind: "folder" }]);
  });

  test.skipIf(process.platform === "win32")("against a real monadd: an area named, listed and removed, and one refused", async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-project-")));
    cleanups.push(() => removeDir(root));
    const [work, app] = [join(root, "work"), join(root, "work", "app")];
    mkdirSync(join(app, ".git"), { recursive: true });
    const daemon = await bootDaemon(join(root, "home"));
    cleanups.push(async () => {
      daemon.proc.kill("SIGKILL");
      await daemon.proc.exited;
    });
    const real = controlAt(daemon.port, daemon.token);
    expect(await run(real, "add", work, "--area")).toStartWith(`Named work as an area: ${work}. Paired phones`);
    expect(await run(real, "add", app)).toStartWith(`Registered app: ${app}. Paired phones`);
    expect(await real.list()).toMatchObject([
      { kind: "folder", path: app, usable: true },
      { kind: "area", path: work, usable: true },
    ]);
    await expect(real.add(join(root, "home"), { area: true })).rejects.toThrow(
      `${join(root, "home")} cannot be registered: it is the home folder, or holds it`,
    );
    expect(await run(real, "remove", "app")).toContain("the area work holds it");
    expect(await run(real, "remove", "work")).toStartWith("Removed work. Phones can no longer pick");
    expect(await real.list()).toEqual([]);
  });
});
