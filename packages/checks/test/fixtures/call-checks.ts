import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { type ChecksMcpBinding, createChecksMcpServer } from "../../src/mcp";

/** The text and the structured part of one answer of monad-checks, over MCP as a vendor gets it. */
export async function callChecks(binding: ChecksMcpBinding, name: string, args: Record<string, unknown> = {}): Promise<{ text: string; structured: unknown }> {
  const checks = createChecksMcpServer(binding);
  const server = createServer((req, res) => void checks.handleRequest(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const client = new Client({ name: "test", version: "0.0.0" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`)));
    const { content, structuredContent } = await client.callTool({ name, arguments: args });
    return { text: (content as Array<{ text: string }>).map(({ text }) => text).join("\n"), structured: structuredContent };
  } finally {
    await client.close();
    server.closeAllConnections();
    server.close();
  }
}
