/**
 * An ACP client that runs under Node, not Bun: the cross-runtime half of
 * decision record 0004's check, kept as a permanent test
 * (node-client.test.ts). It drives monadd over the SDK's Streamable HTTP
 * client transport: initialize, session/new, one prompt, then it waits for
 * the turn's streamed updates, prints one JSON line describing what it saw,
 * and closes the connection.
 *
 * Plain JavaScript on purpose, so any Node the SDK supports runs it without
 * type stripping.
 *
 * Env: MONAD_URL (daemon base URL), MONAD_TOKEN, MONAD_CWD, and
 * MONAD_HTTP_CLIENT_MODULE, the file URL of the SDK's client transport. The
 * test resolves that from packages/engine/src/transport, the one module
 * allowed to name the SDK's experimental exports.
 */
import { client, methods, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";

const { MONAD_URL, MONAD_TOKEN, MONAD_CWD, MONAD_HTTP_CLIENT_MODULE } = process.env;
if (!MONAD_URL || !MONAD_TOKEN || !MONAD_CWD || !MONAD_HTTP_CLIENT_MODULE) {
  console.error(
    "node-client: MONAD_URL, MONAD_TOKEN, MONAD_CWD and MONAD_HTTP_CLIENT_MODULE are required",
  );
  process.exit(2);
}
const { createHttpStream } = await import(MONAD_HTTP_CLIENT_MODULE);

const updates = [];
const stream = createHttpStream(`${MONAD_URL}/acp`, {
  headers: { Authorization: `Bearer ${MONAD_TOKEN}` },
});
const connection = client({ name: "monad-node-client" })
  .onNotification(methods.client.session.update, (ctx) => {
    updates.push(ctx.params);
  })
  .connect(stream);

const init = await connection.agent.request(methods.agent.initialize, {
  protocolVersion: PROTOCOL_VERSION,
  clientCapabilities: {},
});
const created = await connection.agent.request(methods.agent.session.new, {
  cwd: MONAD_CWD,
  mcpServers: [],
});
const response = await connection.agent.request(methods.agent.session.prompt, {
  sessionId: created.sessionId,
  prompt: [{ type: "text", text: "hello from node" }],
});

// Trailing updates can arrive after the prompt response resolves (see
// integration.test.ts); the fake agent's turn ends with a tool_call_update.
const deadline = Date.now() + 10_000;
while (
  !updates.some((u) => u.update.sessionUpdate === "tool_call_update") &&
  Date.now() < deadline
) {
  await new Promise((resolve) => setTimeout(resolve, 25));
}

console.log(
  JSON.stringify({
    runtime: { node: process.versions.node, bun: process.versions.bun ?? null },
    protocolVersion: init.protocolVersion,
    agentName: init.agentInfo?.name,
    sessionId: created.sessionId,
    stopReason: response.stopReason,
    updates: updates.map((u) => ({
      sessionId: u.sessionId,
      kind: u.update.sessionUpdate,
      text: u.update.content?.type === "text" ? u.update.content.text : undefined,
    })),
  }),
);

// Closing cancels the readable side, which makes the transport send its
// DELETE. No process.exit: the DELETE in flight keeps Node alive until sent.
connection.close();
await connection.closed;
