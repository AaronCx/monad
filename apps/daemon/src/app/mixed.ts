import { type MixedDevice, MixedProjectUnavailable, MixedSessionError, type MixedSessions } from "@aaroncx/engine";
import {
  type AppErrorCode,
  MixedCancelSchema,
  MixedAppConfirmationSchema,
  type MixedDestinationInfo,
  MixedEventsQuerySchema,
  MixedSessionsQuerySchema,
  MixedStartSchema,
  MixedTurnRequestSchema,
} from "@aaroncx/protocol";
import { sendError, sendJson } from "./http.ts";
import { type AppRoute, parseBody, type RouteContext } from "./routes.ts";

const PATH = "/app/v1/mixed";
const SESSION = { id: "session-id" } as const;
const STATUS: Readonly<Record<number, AppErrorCode>> = {
  400: "invalid_request",
  404: "not_found",
  409: "mixed_busy",
  429: "mixed_preview_limit",
  502: "mixed_provider_failed",
  503: "mixed_unavailable",
};

function deviceOf(ctx: RouteContext): string {
  if (!ctx.device) throw new MixedSessionError(404, "no device");
  return ctx.device.id;
}

function verifiedDevice({ device, services: { devices } }: RouteContext): MixedDevice {
  if (!device) throw new MixedSessionError(404, "no device");
  return { id: device.id, isCurrent: () => devices.stillAuthenticated(device) };
}

/** These routes are registered only on host opt-in and always use the authenticated device's scope. */
export function createAppMixedRoutes(
  open: () => MixedSessions,
  list: () => MixedDestinationInfo[],
): AppRoute[] {
  const routes: AppRoute[] = [
    {
      method: "GET", path: `${PATH}/destinations`, auth: "device",
      handle: ({ res }) => sendJson(res, 200, { destinations: list() }),
    },
    {
      method: "GET", path: PATH, auth: "device", query: MixedSessionsQuerySchema,
      handle: (ctx) => {
        const { before } = ctx.query as { before?: string };
        sendJson(ctx.res, 200, open().appSessions(deviceOf(ctx), before));
      },
    },
    {
      method: "POST", path: PATH, auth: "device+signature",
      handle: (ctx) => {
        const body = parseBody(ctx, MixedStartSchema);
        if (!body) return;
        const { projectId } = body;
        const deviceId = deviceOf(ctx);
        const { id } = open().start(deviceId, projectId);
        ctx.services.devices.audit("session_started", { deviceId, detail: { sessionId: id, mixed: true } });
        sendJson(ctx.res, 201, { id, projectId });
      },
    },
    {
      method: "GET", path: `${PATH}/:id`, params: SESSION, auth: "device", query: MixedEventsQuerySchema,
      handle: (ctx) => {
        const { before, after } = ctx.query as { before?: number; after?: number };
        sendJson(ctx.res, 200, open().appEvents(ctx.params.id!, deviceOf(ctx), before, after));
      },
    },
    {
      method: "POST", path: `${PATH}/:id/preview`, params: SESSION, auth: "device+signature",
      // Two bounded text fields can expand to six JSON bytes per code unit.
      bodyLimitBytes: 300_000,
      handle: (ctx) => {
        const body = parseBody(ctx, MixedTurnRequestSchema);
        if (!body) return;
        sendJson(ctx.res, 200, open().preview(ctx.params.id!, body, verifiedDevice(ctx)));
      },
    },
    {
      method: "POST", path: `${PATH}/:id/confirm`, params: SESSION, auth: "device+signature",
      handle: (ctx) => {
        const body = parseBody(ctx, MixedAppConfirmationSchema);
        if (!body) return;
        const sessionId = ctx.params.id!;
        const device = verifiedDevice(ctx);
        const sessions = open();
        const { promptSeq } = sessions.confirmForDevice(sessionId, body, device);
        try {
          ctx.services.devices.audit("prompt_sent", { deviceId: device.id, detail: { sessionId, mixed: true, promptSeq } });
        } catch (error) {
          // The provider starts on the next microtask. A failed audit must stop it before then.
          sessions.cancelForDevice(sessionId, promptSeq, device.id);
          throw error;
        }
        sendJson(ctx.res, 202, { promptSeq });
      },
    },
    {
      method: "POST", path: `${PATH}/:id/cancel`, params: SESSION, auth: "device+signature",
      handle: (ctx) => {
        const body = parseBody(ctx, MixedCancelSchema);
        if (!body) return;
        const deviceId = deviceOf(ctx);
        const sessionId = ctx.params.id!;
        open().cancelForDevice(sessionId, body.promptSeq, deviceId);
        ctx.services.devices.audit("session_cancelled", { deviceId, detail: { sessionId, mixed: true, promptSeq: body.promptSeq } });
        sendJson(ctx.res, 200, {});
      },
    },
  ];
  return routes.map((route) => ({
    ...route,
    handle(ctx) {
      try {
        return route.handle(ctx);
      } catch (error) {
        if (error instanceof MixedProjectUnavailable) {
          sendError(ctx.res, "project_unavailable");
          return;
        }
        sendError(ctx.res, error instanceof MixedSessionError ? STATUS[error.status] ?? "internal" : "internal");
      }
    },
  }));
}
