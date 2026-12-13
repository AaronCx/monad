import { afterEach, describe, expect, test } from "bun:test";
import { type DaemonHandle, setSessionMode } from "../src/daemon.ts";

describe("setSessionMode", () => {
  let server: ReturnType<typeof Bun.serve> | undefined;
  afterEach(() => {
    void server?.stop(true);
    server = undefined;
  });

  const handleFor = (respond: () => Response): DaemonHandle => {
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: respond });
    const port = server.port ?? 0;
    return {
      url: `http://127.0.0.1:${port}`,
      token: "test-token",
      info: { pid: process.pid, port, startedAt: new Date().toISOString() },
    };
  };

  test("a refused switch carries the daemon's reason, not only the status", async () => {
    const reason = "cannot switch session s1 to fix while a turn is running";
    const handle = handleFor(() => Response.json({ error: reason }, { status: 500 }));
    await expect(setSessionMode(handle, "s1", "fix")).rejects.toThrow(
      `POST /v1/sessions/s1/mode failed with 500: ${reason}`,
    );
  });

  test("a failure with no readable reason still reports the status", async () => {
    const handle = handleFor(() => new Response("not json", { status: 502 }));
    await expect(setSessionMode(handle, "s1", "fix")).rejects.toThrow(/failed with 502$/);
  });
});
