# 0004: HTTP transport under Bun

Date: 2026-08-22
Status: accepted

## Context

monadd serves ACP to its own clients over the SDK's Streamable HTTP transport. The server side
of that transport ships as experimental exports built for Node (`AcpServer` from
`@agentclientprotocol/sdk/experimental/server`, `createNodeHttpHandler` from
`.../experimental/node`), and monad runs on Bun. Before building `packages/engine/src/transport`
we needed to know whether Bun's `node:http` shim carries the whole flow, in particular the SSE
streams that deliver `session/update` notifications, or whether we need a hand-written
`Bun.serve` handler that satisfies `createHttpStream`.

## What was probed

Throwaway spike (scratch dir, not in the repo), `@agentclientprotocol/sdk@1.4.0` exactly,
`zod@4.4.3`, Bun 1.3.10 on macOS arm64. A minimal echo agent modeled on the SDK's shipped
`dist/examples/http-server.js` (Bun process one: `node:http` `createServer` +
`createNodeHttpHandler(new AcpServer({ agent }))` on `127.0.0.1:7431/acp`, bearer token check in
front of the handler, no WebSocket path). Driven from Bun process two with `createHttpStream`:

1. `initialize`, `session/new`, `session/prompt`; the prompt streamed three
   `agent_message_chunk` updates over the session SSE stream.
2. Reconnect: a fresh `createHttpStream` sharing the same `MemoryAcpCookieStore`, `initialize`,
   capability check, `session/load` replaying the full history, then a live prompt on the
   loaded session.
3. Cross-runtime check: the same client run under Node 25.8.0 against the Bun server.

## Result

Everything passed under Bun as shipped. POST round trips work, the initialize response carries
`Acp-Connection-Id`, SSE streams deliver ordered `session/update` notifications through Bun's
`node:http` shim, and the reconnect flow (new stream, `initialize`, `session/load`, live
updates) works end to end. The Node client against the Bun server also passed, so the two
runtimes interoperate on this transport. The `Bun.serve` fallback was not needed and was not
built.

## Decision

M1 uses the SDK's node adapter as is: `packages/engine/src/transport` wraps `AcpServer` +
`createNodeHttpHandler` behind `createAcpHttpServer(agent, opts)` with `listen(port, host)` and
`close()`. No `Bun.serve` fallback, no WebSocket upgrade path in M1. The transport module is the
only place that imports `experimental/*` paths, per decision 0001 and the repo rules.

## Facts the implementation must honor

- Wire shape: first POST is `initialize` with no connection header and returns 200 with the
  JSON-RPC response body plus an `Acp-Connection-Id` response header. Every later POST carries
  `Acp-Connection-Id` (plus `Acp-Session-Id` for session scoped messages) and returns 202 with
  an empty body; responses and notifications arrive on SSE GET streams (`Accept:
  text/event-stream` plus the same headers). DELETE with `Acp-Connection-Id` tears down the
  connection.
- No cross-stream ordering guarantee: the transport routes the `session/load` response to the
  connection SSE stream while replayed `session/update` notifications ride the per-session SSE
  stream (see `pendingResponseRoute` in `dist/server.js`). The load response can resolve before
  the replay finishes arriving. Attach and replay code must not treat the `session/load`
  response as replay complete; the CLI needs an explicit completion signal from the daemon
  (event count in the load response `_meta`, or a sentinel update) before printing the
  `--- live ---` divider.
- One active SSE receiver per stream: a second GET on the same connection or session stream is
  rejected with 409. Multi-client attach therefore means one `createHttpStream` connection per
  client, which is monad's model anyway.
- Cookie affinity is client side only. `createHttpStream` persists any `Set-Cookie` it sees into
  its `AcpCookieStore` for external load balancers; `AcpServer` never touches cookies. A single
  process monadd needs no cookie handling, and clients should hold one cookie store across
  reconnects like the shipped example does.
- `stream.writable.close()` after session traffic rejects on both Bun and Node because
  `connectWith` already closed the connection and the writable is still locked. Swallow it or
  skip the manual close; connection cleanup happens through the transport's own close path.
- The shipped example imports `ws`, which is a devDependency of the SDK. The HTTP plus SSE path
  needs only `node:http`; do not add `ws` in M1.
- The SDK has zero runtime dependencies and declares zod as a peer dependency
  (`^3.25.0 || ^4.0.0`) (2.15.0: range changed, see Re-verified below); zod 4 works.
  `createNodeHttpHandler` caps request bodies at 16 MiB by default. Auth middleware sits in front
  of the handler in the `node:http` request callback, which is where the bearer token check from
  `packages/engine/src/auth.ts` goes.

## Revisit when

The `experimental/*` export paths or option shapes change on an SDK bump, or when a later
milestone wants the WebSocket upgrade path or non-loopback exposure.

## Re-verified 2026-12-13 (@agentclientprotocol/sdk 2.15.0, Bun 1.3.10)

R1 Unit 1 moved the SDK from 1.4.0 to 2.15.0. Labels: READ means read in the installed 2.15.0
package (file named), RULE means what monad's code does on branch r1/deps (file and function
named), TEST names the test that checks it, MEASURED names a scenario of the Unit 1 live probe of
claude-agent-acp 0.117.1, REPORTED is a claim from a report that was not re-checked here.

### The check is now monad's own

The probe above cannot be re-run as written: SDK 2.x does not publish its examples (READ:
package.json "files" lists "!dist/examples", and the installed package has no examples
directory). The Bun check now lives in monad's own tests, run by `bun test`:

- packages/engine/test/transport.test.ts: "rejects a request with no token", "rejects a request
  with the wrong token", "accepts the right token and serves ACP initialize", "guards the
  fallback (control API) routes with the same token", "builds a fresh agent per accepted
  connection", the two SSE liveness reaper tests, and "initialize round trips through the SDK's
  own client transport".
- apps/daemon/test/integration.test.ts, "monadd over the HTTP transport": session/new plus a
  prompt streaming the turn, "session/load from a second client replays identical history",
  "both clients receive the next live turn", permission routing to the most recently active
  client, a client dying mid-permission, and "a SIGKILLed client (socket death, no DELETE) frees
  the held permission".
- apps/daemon/test/node-client.test.ts with apps/daemon/test/fixtures/node-client.mjs:
  "initialize, session/new and one prompt stream the turn, then the client closes with DELETE".
  A Node process drives the Bun-served monadd through the SDK's createHttpStream. The test
  asserts that the client really ran under Node (no process.versions.bun), that
  protocolVersion is PROTOCOL_VERSION, that the four streamed update kinds arrive in order on the
  right session, and that the close was a graceful DELETE (the daemon log never shows the
  reaper's "vanished without DELETE"). This replaces run 3 of the original probe. It is skipped
  only when no node is installed.

The whole suite, these tests included, ran green on the Unit 1 branch head on 2026-12-13 on the
Mac Mini: 773 pass, 1 skip, 0 fail. The skip is the real-vendor test, which passed on its own
with MONAD_E2E=1. The Unit 1 verify passes had run the suite green at every commit they checked.

### Import paths today

RULE, packages/engine/src/transport/index.ts as merged by R1 Unit 1, the only file in the
repository that names an experimental path (git grep):

- `createNodeHttpHandler` from `@agentclientprotocol/sdk/experimental/node`;
- `AcpServer` and the type `AcpServerOptions` from `@agentclientprotocol/sdk/experimental/server`;
- re-exported for the CLI and tests: `createHttpStream`, `MemoryAcpCookieStore` and the types
  `AcpCookieStore` and `HttpStreamOptions` from `@agentclientprotocol/sdk/experimental/http-client`;
- `HTTP_CLIENT_MODULE`, a string naming that last path, which the Node test resolves and hands
  to its child process so the path is spelled in this one module.

The Decision above still holds: `createAcpHttpServer` wraps `AcpServer` plus
`createNodeHttpHandler` on `node:http`, with no `Bun.serve` and no WebSocket path. It now also
takes a per-connection agent factory (RULE, createAcpHttpServer passes a function as
`createAgent`).

### The facts above, one by one

1. Wire shape: still true. READ dist/transports/server.js (handlePost, handleInitialize,
   handleGet, handleDelete): an initialize POST without `Acp-Connection-Id` gets 200, the
   JSON-RPC response and the header; every later POST needs the header (400 when missing, 404
   when unknown) and gets 202 with no body; a session-scoped message needs `Acp-Session-Id`, and
   400 comes back when it is missing or differs from params.sessionId; an SSE GET needs `Accept:
   text/event-stream` (406 otherwise); DELETE gives 202, or 404 for an unknown connection. New in
   2.x, same file: a POST must be `application/json` (415), a JSON-RPC batch gets 400 with one
   -32600 error, an initialize on an existing connection gets 400, and a WebSocket upgrade GET
   gets 426. TEST: the transport and integration tests above drive this shape end to end.
2. No cross-stream ordering: still true. READ server.js `pendingResponseRoute` still sends the
   session/load response to the connection stream while replayed updates ride the session
   stream. monad's completion signal is the replayed event count in monadd's session/load
   response `_meta` (RULE apps/daemon/src/acp-agent.ts, the session/load handler and
   REPLAY_COUNT_META_KEY). TEST: "session/load from a second client replays identical history".
3. One SSE receiver per stream: still true. READ server.js handleGet answers a second receiver
   with 409 "Outbound stream already has an active receiver". TEST: "a receiver returning within
   the grace window keeps the connection alive" accepts 409 for a re-GET that arrives before the
   old lease is released.
4. Cookie affinity is client side only: still true. READ: server.js never reads or sets a
   cookie; dist/transports/http-stream.js keeps an `AcpCookieStore`, `MemoryAcpCookieStore` by
   default.
5. `stream.writable.close()` rejecting after session traffic: not re-checked on 2.15.0. monad's
   clients do not call it. They close with `connection.close()` (RULE apps/cli/src/main.ts and
   review.ts; the Node fixture does the same), and TEST node-client.test.ts asserts that this
   close sends the DELETE.
6. `ws`: still only a devDependency of the SDK (READ package.json). 2.x adds a server-side
   WebSocket path (dist/transports/ws-server.js) that monad does not use. monad's HTTP plus SSE
   path imports `node:http` only (RULE transport/index.ts).
7. Still true with one change. READ package.json: no runtime dependencies. The zod peer range is
   now `^3.25.76 || ^4.0.0`, and there is a new optional peer `@modelcontextprotocol/server`
   `^2.4.0`, which monad does not install. REPORTED: the workspace resolves zod 4.4.3 (Unit 1
   verify). READ dist/transports/node-adapter.js: `createNodeHttpHandler` still caps a request
   body at 16 MiB by default (DEFAULT_MAX_REQUEST_BODY_BYTES) and answers a larger one with 413;
   monad passes its `maxRequestBodyBytes` option through. The bearer check still sits in front of
   the handler in the `node:http` callback (RULE createAcpHttpServer: a self-authenticated path
   goes to its own route, everything else meets `checkBearer` first). TEST: the three auth
   middleware tests named above.

### 2.x behavior monad depends on or must tolerate

Each was read in the SDK source; none of the size or parsing limits was exercised by a test.

- A request before initialize. Over HTTP no connection exists before initialize, so any other
  POST lacks `Acp-Connection-Id` and gets HTTP 400 "Missing Acp-Connection-Id" (READ server.js
  handlePost). Over stdio the agent side answers -32600 "first ACP request must be initialize"
  (MEASURED, probe S3, s3-sdk-gate.jsonl; that was the adapter's embedded SDK 2.14.0 answering).
- Size caps. One ACP message may be at most 32 MiB on a newline-delimited stream and on the HTTP
  client's SSE reader (READ dist/core/stream-limits.js DEFAULT_MAX_MESSAGE_BYTES, used by
  dist/core/stream.js, dist/transports/sse.js and http-stream.js); a larger one fails with
  MessageTooLargeError. The server's request body cap is the 16 MiB above.
- mcpServers parsing. Stable v1 accepts an entry tagged `type: "http"` or `type: "sse"`, or a
  stdio entry with no `type` or `type: "stdio"`; any other tag, `acp` included, fails the
  session/new or session/load params (READ dist/v1/schema/zod.gen.js zMcpServer and
  dist/core/schema-deserialize.js untaggedFallback). `headers: null` becomes an empty list; an
  absent `headers` still fails. monadd's own session/new ignores the client's mcpServers (RULE
  apps/daemon/src/acp-agent.ts), but the SDK parses the params before the handler runs and
  turns a schema failure into invalid params (dist/core/jsonrpc.js), so a client that sends an
  `acp` server gets that error from monadd.
- Unknown values become nothing. In a tool call, an unrecognized `kind`, `status`, `title`,
  `name` or `_meta` is replaced with undefined instead of failing the message, and bad `content`
  or `locations` entries are dropped (READ zod.gen.js zToolCallUpdate, defaultOnError and
  vecSkipError). A permission option's `kind` is a strict union and the options list is a plain
  array, so one option with an unknown kind fails the whole request: the SDK answers the vendor
  with invalid params and monad's policy never sees it. monad's policies read a
  missing tool kind as the least trusted kind (RULE packages/engine/src/policy.ts:
  decideReviewPermission rejects it, decideFixPermission forwards it to a human,
  isMonadChecksTool refuses it, editedExecAllowlistInputs counts a granted one). MEASURED: the 15
  permission requests and 651 updates in the 29 captures replayed by probe S3 parse with no
  failure and no stripped key; the later S11 to S13 captures (4 more requests and 115 more
  updates) were not replayed.
- Notifications nobody registered for are dropped. The vendor's `_auth/status_update`,
  `auth/status_update` and `quota/status_update` reached the SDK client and were dropped with
  nothing logged (MEASURED, probe S3). monad registers only session/update and
  session/request_permission on the vendor connection (RULE packages/backends/src/acp-client.ts,
  AcpClientBackend.start).
- The comment at the top of transport/index.ts names the SDK files its liveness reaper relies on
  (server.js handleDelete, connection.js shutdown, server-sse.js lease release). READ: all three
  are still there in 2.15.0 with the same roles. TEST: "an SSE receiver dying without DELETE
  tears the connection down after the grace window".
