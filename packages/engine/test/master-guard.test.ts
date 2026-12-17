import { afterEach, describe, expect, test } from "bun:test";
import { connect } from "node:net";
import { agent, methods, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { fromBrowser, headerCount, loopbackRequestRefusal, singleHeader } from "../src/http-guard.ts";
import { type AcpHttpServer, createAcpHttpServer } from "../src/transport/index.ts";

/**
 * The master listener's own Host and browser check (decision record 0014): it runs before the token and before
 * any route, so a page in a browser on this machine, or a name rebound to 127.0.0.1, reaches nothing.
 */

const TOKEN = "t".repeat(64);
let servers: AcpHttpServer[] = [];

afterEach(async () => {
  for (const server of servers) {
    await server.close();
  }
  servers = [];
});

async function start(): Promise<{ port: number; seen: string[] }> {
  const seen: string[] = [];
  const server = createAcpHttpServer(
    agent({ name: "guard-test" }).onRequest(methods.agent.initialize, () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: {},
    })),
    {
      authToken: TOKEN,
      selfAuthenticated: (pathname) => pathname.startsWith("/mcp/"),
      fallback: (req, res) => {
        seen.push(req.url ?? "");
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      },
    },
  );
  servers.push(server);
  const { port } = await server.listen(0);
  return { port, seen };
}

function get(port: number, path: string, headers: Record<string, string>): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}${path}`, { headers: { authorization: `Bearer ${TOKEN}`, ...headers } });
}

/** A request with two Host headers, which fetch cannot send. Answers the status line. */
function twoHosts(port: number, first: string, second: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.write(
        `GET /v1/status HTTP/1.1\r\nHost: ${first}\r\nHost: ${second}\r\nAuthorization: Bearer ${TOKEN}\r\nConnection: close\r\n\r\n`,
      );
    });
    let text = "";
    socket.on("data", (chunk) => {
      text += chunk;
    });
    socket.on("close", () => resolve(text.split("\r\n")[0] ?? ""));
    socket.on("error", reject);
  });
}

describe("the master listener's request guard", () => {
  test("serves 127.0.0.1, localhost and [::1] with its own port", async () => {
    const { port, seen } = await start();
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, `LOCALHOST:${port}`]) {
      expect((await get(port, "/v1/status", { host })).status).toBe(200);
    }
    expect(seen).toHaveLength(4);
  });

  test("refuses any other Host, before the token is read", async () => {
    const { port, seen } = await start();
    for (const host of ["evil.example", `evil.example:${port}`, "127.0.0.1", `127.0.0.1:${port + 1}`, `127.0.0.2:${port}`]) {
      const response = await get(port, "/v1/status", { host });
      expect({ host, status: response.status }).toEqual({ host, status: 421 });
      expect(await response.json()).toEqual({ error: expect.stringContaining("127.0.0.1") });
    }
    // A wrong token does not change the answer: the guard comes first.
    const noToken = await fetch(`http://127.0.0.1:${port}/acp`, { headers: { host: "rebound.example" } });
    expect(noToken.status).toBe(421);
    expect(seen).toEqual([]);
  });

  test("refuses a request with two Host headers", async () => {
    const { port, seen } = await start();
    expect(await twoHosts(port, `127.0.0.1:${port}`, "evil.example")).toContain("421");
    expect(await twoHosts(port, "evil.example", `127.0.0.1:${port}`)).toContain("421");
    expect(seen).toEqual([]);
  });

  test("refuses what a browser sends, on every path", async () => {
    const { port, seen } = await start();
    const browsers: Record<string, string>[] = [{ origin: "http://127.0.0.1" }, { origin: "null" }, { "sec-fetch-site": "same-origin" }];
    for (const headers of browsers) {
      for (const path of ["/v1/status", "/acp", "/mcp/x"]) {
        expect((await get(port, path, headers)).status).toBe(403);
      }
    }
    expect(seen).toEqual([]);
  });

  test("cuts a request that asks to switch protocols, or for a tunnel, before anything else", async () => {
    // node:http hands these to the "upgrade" and "connect" events, which the request handler never sees.
    const { port, seen } = await start();
    for (const request of [
      `GET /v1/status HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${TOKEN}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
      "GET /acp HTTP/1.1\r\nHost: evil.example\r\nOrigin: https://evil.example\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
      `CONNECT 127.0.0.1:${port} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
    ]) {
      const started = Date.now();
      const answer = await new Promise<{ text: string; closed: boolean }>((resolve) => {
        let text = "";
        const socket = connect(port, "127.0.0.1", () => socket.write(request));
        const timer = setTimeout(() => {
          socket.destroy();
          resolve({ text, closed: false });
        }, 3000);
        socket.on("data", (chunk) => {
          text += chunk;
        });
        socket.on("close", () => {
          clearTimeout(timer);
          resolve({ text, closed: true });
        });
        socket.on("error", () => {});
      });
      expect({ request: request.split("\r\n")[0], ...answer }).toEqual({ request: request.split("\r\n")[0], text: "", closed: true });
      expect(Date.now() - started).toBeLessThan(2000);
    }
    expect(seen).toEqual([]);
  });

  test("the helpers read the request as sent", () => {
    const raw = ["Host", "a", "host", "b", "Origin", "x"];
    expect(headerCount(raw, "host")).toBe(2);
    expect(singleHeader(raw, "host")).toBeUndefined();
    expect(singleHeader(raw, "origin")).toBe("x");
    expect(singleHeader(raw, "cookie")).toBeUndefined();
    expect(fromBrowser(raw)).toBe(true);
    expect(fromBrowser(["Host", "a"])).toBe(false);
    expect(loopbackRequestRefusal(["Host", "127.0.0.1:1"], 1)).toBeUndefined();
    expect(loopbackRequestRefusal([], 1)?.status).toBe(421);
  });
});
