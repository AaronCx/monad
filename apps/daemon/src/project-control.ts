import type { IncomingMessage, ServerResponse } from "node:http";
import { areaUsable, ProjectFolderError, type Projects, projectUsable } from "@aaroncx/engine";
import { AddProjectRequestSchema, type ProjectRecord } from "@aaroncx/protocol";
import { BodyError, readBody } from "./app/http.ts";
import { APP_BODY_LIMIT_BYTES, APP_REQUEST_TIMEOUT_MS } from "./app/server.ts";

/**
 * The master listener's /v1/projects (decision record 0014, milestone 3b), behind its daemon token and its
 * loopback Host check: what `monad project add`, `list` and `remove` call, for the registered folders and the areas. A
 * phone can never register a folder nor name an area: the app listener has no such route. Answers say the path, which
 * the computer's own person typed.
 */

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function refuse(res: ServerResponse, status: number, code: string, error: string): void {
  send(res, status, { error, code });
}

function recordOf(project: { id: string; name: string; path: string; addedAt: string }, usable: boolean): ProjectRecord {
  return { id: project.id, name: project.name, path: project.path, addedAt: project.addedAt, usable };
}

async function add(projects: Projects, req: IncomingMessage, res: ServerResponse): Promise<void> {
  let json: unknown;
  try {
    json = JSON.parse((await readBody(req, APP_BODY_LIMIT_BYTES, APP_REQUEST_TIMEOUT_MS)).toString("utf8"));
  } catch (error) {
    if (error instanceof BodyError && error.code === "body_too_large") {
      refuse(res, 413, "body_too_large", "the request is too large");
    } else {
      refuse(res, 400, "invalid_request", "the body is not JSON");
    }
    return;
  }
  const parsed = AddProjectRequestSchema.safeParse(json);
  if (!parsed.success) {
    refuse(res, 400, "invalid_request", 'expected {"path": "<absolute path>", "name"?: "<name>", "area"?: true}');
    return;
  }
  const { path, name, area } = parsed.data;
  try {
    send(res, 201, { project: recordOf(area ? await projects.addArea(path, name) : projects.add(path, name), true) });
  } catch (error) {
    if (error instanceof ProjectFolderError) {
      refuse(res, 400, "folder_refused", error.message);
      return;
    }
    throw error;
  }
}

/**
 * Returns true when the request was a /v1/projects request and was answered; false hands it on. `removed` hears that a
 * folder or an area left its list.
 */
export function createProjectControlRoute(projects: Projects, removed: () => void) {
  return (req: IncomingMessage, res: ServerResponse): boolean => {
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    if (pathname !== "/v1/projects" && !pathname.startsWith("/v1/projects/")) {
      return false;
    }
    const method = req.method ?? "";
    const one = /^\/v1\/projects\/([0-9a-f-]{36})$/.exec(pathname);
    const answer = async (): Promise<void> => {
      if (pathname === "/v1/projects" && method === "GET") {
        send(res, 200, {
          projects: projects.all().map((project) => recordOf(project, projectUsable(project))),
          areas: projects.areas().map((area) => recordOf(area, areaUsable(area))),
        });
      } else if (pathname === "/v1/projects" && method === "POST") {
        await add(projects, req, res);
      } else if (one && method === "DELETE") {
        const project = projects.remove(one[1] as string);
        if (project) {
          removed();
          send(res, 200, { removed: true, project: recordOf(project, false) });
        } else {
          refuse(res, 404, "unknown_project", "no registered folder or area has this id");
        }
      } else {
        refuse(res, 404, "not_found", "not found");
      }
    };
    answer().catch((error: unknown) => {
      if (!res.headersSent) {
        refuse(res, 500, "internal", error instanceof Error ? (error.message.split("\n", 1)[0] ?? "") : "request failed");
      }
    });
    return true;
  };
}
