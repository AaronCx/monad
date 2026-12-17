import type { IncomingMessage, ServerResponse } from "node:http";
import type { StreamHello } from "@aaroncx/protocol";
import type { DeviceConnections } from "./connections.ts";
import { APP_HEADERS } from "./http.ts";

/** A sign of life every 15 seconds, for the phone to notice a dead stream; injectable for tests. */
export const KEEPALIVE_MS = 15_000;
/** The streams one device may hold; a new one ends the oldest. */
export const STREAMS_PER_DEVICE = 4;

export interface StreamDeps {
  hello: StreamHello;
  keepaliveMs: number;
  /** Asked at every sign of life: a device revoked by any route ends its stream there at the latest. */
  stillPaired: () => boolean;
  /** Notes that the device is still there. */
  seen: () => void;
  streams: DeviceConnections;
}

/**
 * GET /app/v1/stream: one "hello" event, then a comment at every sign of life. Milestone 3 fills it with the
 * machine's events.
 */
export function openDeviceStream(req: IncomingMessage, res: ServerResponse, deps: StreamDeps): void {
  let ended = false;
  const end = (): void => {
    if (ended) {
      return;
    }
    ended = true;
    clearInterval(timer);
    forget();
    res.off("close", end);
    res.off("finish", end);
    req.socket?.off("close", end);
    if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
  };
  const timer = setInterval(() => {
    // Ended from elsewhere (a revocation ends the request too), or the device is gone.
    if (res.writableEnded || res.destroyed || !deps.stillPaired()) {
      end();
      return;
    }
    deps.seen();
    res.write(": keepalive\n\n");
  }, deps.keepaliveMs);
  const forget = deps.streams.track(deps.hello.deviceId, end, STREAMS_PER_DEVICE);
  res.writeHead(200, { ...APP_HEADERS, "content-type": "text/event-stream; charset=utf-8" });
  res.write(`event: hello\ndata: ${JSON.stringify(deps.hello)}\n\n`);
  // Bun reports a peer that vanished on the socket only, not on the response.
  res.once("close", end);
  res.once("finish", end);
  req.socket?.once("close", end);
}
