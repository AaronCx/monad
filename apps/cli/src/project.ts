import { isAbsolute, sep } from "node:path";
import {
  AddProjectResponseSchema,
  AppControlErrorSchema,
  ListProjectsResponseSchema,
  type ProjectRecord,
  RemoveProjectResponseSchema,
} from "@aaroncx/protocol";
import { authHeaders, type DaemonHandle, ensureDaemon } from "./daemon.ts";
import { displayText } from "./render.ts";
import { processTerminal, type Terminal } from "./terminal.ts";

/**
 * `monad project`: the folders a paired phone may start sessions in and write to (decision record 0014,
 * milestone 3b). Only this computer registers one, over the master listener; a phone cannot.
 */

export function projectUsage(): string {
  return [
    "Usage: monad project <command>",
    "",
    "  add <folder> [--name <text>]  let paired phones start sessions in this folder and write to",
    "                                its sessions. It must be the top of a git repository; it is",
    "                                taken by its real path",
    "  list                          the registered folders",
    "  remove <name or id>           phones can no longer write there; its sessions go on",
  ].join("\n");
}

const REQUEST_TIMEOUT_MS = 10_000;

/** What `monad project` needs of monadd; tests can stand in for it. */
export interface ProjectControl {
  add(path: string, name?: string): Promise<ProjectRecord>;
  list(): Promise<Array<ProjectRecord & { usable?: boolean }>>;
  remove(id: string): Promise<ProjectRecord>;
}

async function call(handle: DaemonHandle, method: string, path: string, body?: unknown): Promise<{ status: number; json: unknown }> {
  const response = await fetch(`${handle.url}${path}`, {
    method,
    headers: { ...authHeaders(handle.token), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  try {
    return { status: response.status, json: JSON.parse(text) };
  } catch {
    return { status: response.status, json: undefined };
  }
}

function failure(status: number, json: unknown, path: string): Error {
  const parsed = AppControlErrorSchema.safeParse(json);
  if (parsed.success) {
    return new Error(parsed.data.error);
  }
  return new Error(
    status === 404
      ? "the running monadd has no registered folders: it is older than this monad. Run monad daemon stop, then try again."
      : `${path} answered HTTP ${status}`,
  );
}

export function daemonProjectControl(handle: DaemonHandle): ProjectControl {
  return {
    async add(path, name) {
      const { status, json } = await call(handle, "POST", "/v1/projects", { path, ...(name === undefined ? {} : { name }) });
      const parsed = AddProjectResponseSchema.safeParse(json);
      if (status !== 201 || !parsed.success) {
        throw failure(status, json, "/v1/projects");
      }
      return parsed.data.project;
    },
    async list() {
      const { status, json } = await call(handle, "GET", "/v1/projects");
      const parsed = ListProjectsResponseSchema.safeParse(json);
      if (status !== 200 || !parsed.success) {
        throw failure(status, json, "/v1/projects");
      }
      const usable = new Map(
        ((json as { projects?: Array<{ id?: unknown; usable?: unknown }> }).projects ?? []).map((entry) => [entry.id, entry.usable]),
      );
      return parsed.data.projects.map((project) => ({ ...project, usable: usable.get(project.id) !== false }));
    },
    async remove(id) {
      const path = `/v1/projects/${encodeURIComponent(id)}`;
      const { status, json } = await call(handle, "DELETE", path);
      const parsed = RemoveProjectResponseSchema.safeParse(json);
      if (status !== 200 || !parsed.success) {
        throw failure(status, json, path);
      }
      return parsed.data.project;
    },
  };
}

/**
 * The folder as monadd is to judge it: an absolute path as typed, or this directory and the relative path after
 * it. A "." segment is dropped, since it names the same folder; a ".." is left for monadd to refuse, because only
 * the system can say where `<link>/..` leads.
 */
export function folderArgument(given: string, cwd: string = process.cwd()): string {
  // A backslash is a separator on Windows only; elsewhere it can be part of a name.
  const parts = given.split(process.platform === "win32" ? /[\\/]/ : /\//);
  const kept = parts.filter((part, index) => part !== "." || index === 0);
  if (isAbsolute(given)) {
    return kept.join(sep) || given;
  }
  const relative = kept.filter((part) => part !== "." && part !== "");
  return relative.length === 0 ? cwd : `${cwd}${sep}${relative.join(sep)}`;
}

export function parseAddFlags(argv: string[]): { folder: string; name?: string } {
  let folder: string | undefined;
  let name: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg === "--name") {
      name = argv[++i];
      if (name === undefined) {
        throw new Error("--name needs a text");
      }
    } else if (arg.startsWith("-") && arg !== "-") {
      throw new Error(`unknown flag ${arg}`);
    } else if (folder === undefined) {
      folder = arg;
    } else {
      throw new Error("monad project add takes one folder");
    }
  }
  if (folder === undefined) {
    throw new Error("monad project add needs a folder (. for this one)");
  }
  return { folder, ...(name === undefined ? {} : { name }) };
}

function table(projects: ReadonlyArray<ProjectRecord & { usable?: boolean }>): string[] {
  const rows = [
    ["NAME", "FOLDER", "ID"],
    ...projects.map((p) => [displayText(p.name), `${displayText(p.path)}${p.usable === false ? " (not usable now)" : ""}`, p.id]),
  ];
  const widths = rows[0]?.map((_, column) => Math.max(...rows.map((row) => Array.from(row[column] ?? "").length))) ?? [];
  return rows.map((row) =>
    row
      .map((cell, column) => (column === row.length - 1 ? cell : cell + " ".repeat((widths[column] ?? 0) - Array.from(cell).length)))
      .join("  "),
  );
}

export async function runProject(argv: string[], control: ProjectControl, terminal: Terminal): Promise<number> {
  const [sub, ...rest] = argv;
  switch (sub) {
    case "add": {
      const { folder, name } = parseAddFlags(rest);
      const project = await control.add(folderArgument(folder), name);
      terminal.write(`Registered ${displayText(project.name)}: ${displayText(project.path)}\nPaired phones can start sessions there now.\n`);
      return 0;
    }
    case "list": {
      if (rest.length > 0) {
        throw new Error("monad project list takes no arguments");
      }
      const projects = await control.list();
      terminal.write(
        projects.length === 0 ? "No folder is registered. monad project add <folder> registers one.\n" : `${table(projects).join("\n")}\n`,
      );
      return 0;
    }
    case "remove": {
      const [target, ...extra] = rest;
      if (target === undefined || target.startsWith("-") || extra.length > 0) {
        throw new Error("monad project remove needs one name or id (see monad project list)");
      }
      const projects = await control.list();
      const byId = projects.find((project) => project.id === target);
      const byName = projects.filter((project) => project.name === target);
      if (!byId && byName.length > 1) {
        throw new Error(`${byName.length} folders are called ${displayText(target)}; remove one by its id:\n${table(byName).join("\n")}`);
      }
      const chosen = byId ?? byName[0];
      if (!chosen) {
        throw new Error(`no registered folder is called ${displayText(target)} (see monad project list)`);
      }
      const removed = await control.remove(chosen.id);
      terminal.write(`Removed ${displayText(removed.name)}. Its sessions go on; phones can no longer write to them.\n`);
      return 0;
    }
    case undefined:
    case "--help":
    case "-h":
    case "help":
      terminal.write(`${projectUsage()}\n`);
      return sub === undefined ? 1 : 0;
    default:
      throw new Error(`unknown project command ${sub}\n\n${projectUsage()}`);
  }
}

export async function cmdProject(argv: string[]): Promise<number> {
  const terminal = processTerminal();
  const [sub] = argv;
  if (sub === undefined || sub === "--help" || sub === "-h" || sub === "help") {
    return await runProject(argv, { add: never, list: never, remove: never }, terminal);
  }
  return await runProject(argv, daemonProjectControl(await ensureDaemon()), terminal);
}

async function never(): Promise<never> {
  throw new Error("unreachable");
}
