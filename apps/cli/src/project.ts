import { isAbsolute, sep } from "node:path";
import { isClosedName, lacksCommit } from "@aaroncx/engine";
import {
  AddProjectRequestSchema,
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
 * `monad project`: the folders a paired phone may start sessions in and write to, and the areas below which it may
 * pick one (decision record 0014). Only this computer names either, over the master listener; a phone cannot.
 */

export function projectUsage(): string {
  return [
    "Usage: monad project <command>",
    "",
    "  add <folder> [--name <text>]  let paired phones start sessions in this folder and write to",
    "                                its sessions. It must be the top of a git repository; it is",
    "                                taken by its real path. For your own code",
    "  add <folder> --area           let paired phones see the names of the folders in this one, and",
    "                                start a session in any of them, which asks before every command",
    "                                and change",
    "  list                          the registered folders and the areas",
    "  remove <name or id>           phones can no longer write there; its sessions go on",
  ].join("\n");
}

const REQUEST_TIMEOUT_MS = 10_000;
/** monadd reads an area as it is named, and macOS may ask the person about that first. */
const AREA_TIMEOUT_MS = 120_000;

const AREA_LIMITS =
  "Such a session asks before every command and change. Hidden folders, links and node_modules are left out. For a folder of your own code: monad project add <folder>";

/** A registered folder or an area, as `list` shows it. */
export type ListedFolder = ProjectRecord & { kind: "folder" | "area" };

/** What `monad project` needs of monadd; tests can stand in for it. */
export interface ProjectControl {
  add(path: string, options: { name?: string; area?: true }): Promise<ProjectRecord>;
  list(): Promise<ListedFolder[]>;
  remove(id: string): Promise<ProjectRecord>;
}

async function call(
  handle: DaemonHandle,
  method: string,
  path: string,
  body?: unknown,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<{ status: number; json: unknown }> {
  const response = await fetch(`${handle.url}${path}`, {
    method,
    headers: { ...authHeaders(handle.token), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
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
    async add(path, options) {
      const body = { path, ...options };
      const { status, json } = await call(handle, "POST", "/v1/projects", body, options.area ? AREA_TIMEOUT_MS : undefined);
      const parsed = AddProjectResponseSchema.safeParse(json);
      if (status !== 201 || !parsed.success) {
        const refused = AppControlErrorSchema.safeParse(json);
        // Its body is right, so it is the word "area" that this monadd does not know.
        if (options.area && refused.data?.code === "invalid_request" && AddProjectRequestSchema.safeParse(body).success) {
          throw new Error("the running monadd does not know areas: it is older than this monad. Run monad daemon stop, then try again.");
        }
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
      const { projects, areas = [] } = parsed.data;
      return [...projects.map((project) => ({ ...project, kind: "folder" as const })), ...areas.map((area) => ({ ...area, kind: "area" as const }))];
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

export function parseAddFlags(argv: string[]): { folder: string; name?: string; area?: true } {
  let folder: string | undefined;
  let name: string | undefined;
  let area = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg === "--name") {
      name = argv[++i];
      if (name === undefined) {
        throw new Error("--name needs a text");
      }
    } else if (arg === "--area") {
      area = true;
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
  return { folder, ...(name === undefined ? {} : { name }), ...(area ? { area } : {}) };
}

function table(folders: readonly ListedFolder[]): string[] {
  const rows = [
    ["NAME", "KIND", "FOLDER", "ID"],
    ...folders.map((p) => [displayText(p.name), p.kind, `${displayText(p.path)}${p.usable === false ? " (not usable now)" : ""}`, p.id]),
  ];
  const widths = rows[0]?.map((_, column) => Math.max(...rows.map((row) => Array.from(row[column] ?? "").length))) ?? [];
  return rows.map((row) =>
    row
      .map((cell, column) => (column === row.length - 1 ? cell : cell + " ".repeat((widths[column] ?? 0) - Array.from(cell).length)))
      .join("  "),
  );
}

/** The area in which a phone can still pick a folder that is registered no more. Not one that is gone, or whose folder is. */
function areaHolding({ path, usable }: ListedFolder, folders: readonly ListedFolder[]): ListedFolder | undefined {
  if (usable === false) {
    return undefined;
  }
  return folders.find((area) => area.kind === "area" && area.usable !== false && path.startsWith(area.path + sep) && !path.slice(area.path.length + 1).split(sep).some(isClosedName));
}

export async function runProject(argv: string[], control: ProjectControl, terminal: Terminal): Promise<number> {
  const [sub, ...rest] = argv;
  switch (sub) {
    case "add": {
      const { folder, ...options } = parseAddFlags(rest);
      const added = await control.add(folderArgument(folder), options);
      const named = `${displayText(added.name)}${options.area ? " as an area" : ""}: ${displayText(added.path)}`;
      terminal.write(
        options.area
          ? `Named ${named}. Paired phones see the names of the folders in it, and can start a session in any of them with a fingerprint. ${AREA_LIMITS}\n`
          : `Registered ${named}. Paired phones can start sessions there now, also in a copy and in fix mode. monad takes it for your own code.\n`,
      );
      if (!options.area && (await lacksCommit(added.path))) {
        terminal.write("Its branch has no commit yet, and a copy begins with the last one. So make one first, or switch off the copy when you start a session.\n");
      }
      return 0;
    }
    case "list": {
      if (rest.length > 0) {
        throw new Error("monad project list takes no arguments");
      }
      const folders = await control.list();
      terminal.write(
        folders.length === 0 ? "No folder is registered. monad project add <folder> registers one.\n" : `${table(folders).join("\n")}\n`,
      );
      return 0;
    }
    case "remove": {
      const [target, ...extra] = rest;
      if (target === undefined || target.startsWith("-") || extra.length > 0) {
        throw new Error("monad project remove needs one name or id (see monad project list)");
      }
      const folders = await control.list();
      const byId = folders.find((folder) => folder.id === target);
      const byName = folders.filter((folder) => folder.name === target);
      if (!byId && byName.length > 1) {
        throw new Error(`${byName.length} folders are called ${displayText(target)}; remove one by its id:\n${table(byName).join("\n")}`);
      }
      const chosen = byId ?? byName[0];
      if (!chosen) {
        throw new Error(`no registered folder or area is called ${displayText(target)} (see monad project list)`);
      }
      const removed = await control.remove(chosen.id);
      const area = areaHolding(chosen, folders);
      terminal.write(
        chosen.kind === "area"
          ? `Removed ${displayText(removed.name)}. Phones can no longer pick a folder in it, nor write to sessions they started in a folder picked there, unless another area holds that folder or it is registered.\n`
          : `Removed ${displayText(removed.name)}. Its sessions go on; phones can no longer write to them` +
              `${area ? `, but for those they started there while it was not registered. A phone can still pick it, because the area ${displayText(area.name)} holds it` : ""}.\n`,
      );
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
