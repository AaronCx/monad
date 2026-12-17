import { describe, expect, test } from "bun:test";
import { sep, resolve } from "node:path";
import type { ProjectRecord } from "@aaroncx/protocol";
import { folderArgument, parseAddFlags, type ProjectControl, runProject } from "../src/project.ts";
import type { Terminal } from "../src/terminal.ts";

/** `monad project` (decision record 0014, milestone 3b), against a monadd that a test stands in for. */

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

function control(projects: ProjectRecord[] = []): ProjectControl & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async add(path, name) {
      calls.push(`add ${path} ${name ?? ""}`.trim());
      const project = { id: crypto.randomUUID(), name: name ?? "app", path, addedAt: "2026-12-17T00:00:00.000Z" };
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
      return found;
    },
  };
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
    const first = (await fake.list())[0] as ProjectRecord;
    expect(await runProject(["remove", first.id], fake, term)).toBe(0);
    await expect(runProject(["remove", "Nothing"], fake, term)).rejects.toThrow("no registered folder");
    expect(fake.calls).toEqual([`add ${app} App`, `add ${other} App`, `remove ${first.id}`]);
    expect(await runProject([], fake, term)).toBe(1);
  });
});
