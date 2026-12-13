# 0001: The daemon speaks ACP on both sides

Status: accepted, 2026-08-22

## Context

monad sits between vendor coding agents (Claude Code, Codex, Gemini CLI) and its own clients
(CLI, editors, later desktop and phone). Both edges need a wire protocol. Inventing one means
writing and maintaining clients for every editor; adopting one only toward vendors still
leaves the client edge bespoke.

The Agent Client Protocol (ACP) already standardizes exactly this shape: agents expose
sessions, prompts, streamed updates, and permission requests; clients drive them. Vendors ship
ACP adapters (`claude-agent-acp`, `codex-acp`, Gemini CLI speaks it natively), and editors
ship ACP clients (Zed, JetBrains, a VS Code extension).

## Decision

The daemon is an ACP client toward vendor agents (spawned per session over stdio) and an ACP
agent toward its own clients (served over the SDK's Streamable HTTP transport). Anything ACP
does not cover (cross-repo session listing, webhook-triggered sessions, check results) goes in
a small control API beside it (`/v1/*`), not in protocol extensions.

## Consequences

- Any existing ACP client can drive monad through a dumb stdio bridge (`monad acp-stdio`).
  Editor support costs nothing beyond the bridge.
- Vendor auth stays inside vendor binaries. monad never holds a vendor token.
- The SDK's HTTP server and client are experimental exports in 1.4.0, so every such import is
  wrapped in one module (`packages/engine/src/transport`) to contain churn.
- Multi-client attach to one session is a monad extension of ACP's one-connection-per-session
  model; the daemon's event log, not the transport, is what makes replay possible.

## Re-verified 2026-12-13 (ACP SDK 2.15.0, claude-agent-acp 0.117.1): monad stays on ACP v1

R1 Unit 1 moved monad from SDK 1.4.0 to 2.15.0 and the vendor adapter from 0.70.0 to 0.117.1.
monad still speaks ACP v1 on both sides. Each statement below says where it comes from: MEASURED
in the Unit 1 live probe of the adapter (2026-12-12 and 2026-12-13, on the Mac Mini; scenario
named), READ in the published package source (file named), RULE for what monad's code does on
branch r1/deps (file and function named), or REPORTED for a claim from a report that was not
re-checked here.

What SDK 2.15.0 offers beyond stable v1:

- READ (package.json "exports"): "." is stable ACP v1 (dist/v1/stable). "./unstable" is v1 plus
  its unstable features. "./experimental/v2" and "./experimental/v2/unstable" are the ACP v2
  draft (dist/v2). The rest are experimental transports (http-client, ws-client, server, node),
  "experimental/nes", "experimental/mcp-http", "experimental/mcp-server", and versioned JSON
  schemas.
- READ: v1's PROTOCOL_VERSION is 1 (dist/v1/schema/index.js) and v2's is 2
  (dist/v2/schema/index.js). The v2 entry's header (dist/v2/stable/acp.d.ts) calls v2 a Preview
  whose wire protocol and API "may change incompatibly in any SDK release", and says the stable
  entry point remains ACP v1. MIGRATION_STABLE_UNSTABLE.md says the same: SDK version and
  protocol version are independent, and the default import still speaks v1.
- READ: the v2 draft's method table (dist/v2/schema/index.js, AGENT_METHODS) has no session/load
  and no session/set_mode. monad depends on both: vendor session/load restores a session after a
  daemon restart, monadd's own session/load is how a second client attaches and replays, and
  session/set_mode is the vendor mode layer of decision 0007. The draft has session/resume and
  session/set_config_option; whether they could carry what monad uses those two for was not
  studied.
- READ: unstable v1 adds methods the stable table lacks (dist/v1/methods.js against
  dist/v1/stable/methods.js), among them session/fork, session/rewind, session/status,
  session/options, session/archive, providers/*, quota/status and mcp/message. monad uses none.

What adapter 0.117.1 offers:

- READ (dist/serve.js, acpProtocolRouter): one stdio connection serves either version. A client
  whose initialize asks for protocol version 2 or later gets the v2 core (dist/v2/), every other
  client gets v1 (dist/v1/). CLAUDE_AGENT_ACP_PROTOCOL set to v1 or v2 narrows that. monad does
  not set it: the child environment is HOME and PATH plus CLAUDE_AGENT_LOGS (RULE
  packages/backends/src/claude.ts, defaultChildEnv).
- READ: the adapter embeds SDK 2.14.0 (its package.json dependencies) and imports
  "experimental/v2" and "/unstable" itself. That is inside the vendor's process, not monad's.
- MEASURED: every probe initialize sent protocolVersion 1 and the adapter answered
  protocolVersion 1 (probe S1, s1-s2-init-new.jsonl lines 2 and 3; probe S13a line 3, with the
  session options monad now sends).

What monad uses, all of it stable v1:

- RULE, checked with git grep over the repository as merged by R1 Unit 1: the only SDK subpaths
  any file names are "experimental/http-client",
  "experimental/node" and "experimental/server", all three in packages/engine/src/transport
  (index.ts). Every other file imports the bare "@agentclientprotocol/sdk", which is stable v1.
  Nothing imports "/unstable" or "experimental/v2".
- Methods: initialize, session/new, session/load, session/list, session/prompt, session/cancel and
  session/set_mode toward an agent; session/update and session/request_permission toward a
  client. READ: all nine are in the stable table (dist/v1/stable/methods.js). monad calls
  neither session/resume nor session/close, which the vendor also offers (git grep finds no
  call).
- Capabilities: monadd advertises loadSession and sessionCapabilities.list
  (apps/daemon/src/acp-agent.ts, the initialize handler) and reads the vendor's loadSession and
  mcpCapabilities.http (packages/backends/src/acp-client.ts and claude.ts). READ: all are in the
  stable AgentCapabilities and SessionCapabilities types (dist/v1/schema/types.gen.d.ts).
- Payload fields: the permission policy reads toolCall.name, kind, locations, rawInput and
  _meta, and each option's optionId and kind. READ: all are in the stable ToolCallUpdate and
  PermissionOption schemas (dist/v1/schema/zod.gen.js). MEASURED: all 651 session/update and 15
  session/request_permission messages from 29 probe captures parse with the stable schemas, with
  no failure and no stripped key (probe S3).
- READ, one note: the SDK's own experimental HTTP client takes its method name constants from
  its unstable v1 schema module (dist/transports/http-stream.js). That import is inside the SDK
  and changes nothing monad sends.
- The SDK's HTTP server and client are still experimental exports in 2.15.0 (READ, the
  "./experimental/*" exports) and are still wrapped in one module (RULE
  packages/engine/src/transport/index.ts). Decision 0004 re-checks that transport.

The R1 brief rules ACP v2 out: "ACP v2 is a preview (`experimental/v2`). Do not adopt it in R1",
and its acceptance list says "No ACP v2".

Worth revisiting when any of these happens:

- The SDK's stable entry point moves to v2, or v2 leaves Preview with methods that cover what
  monad uses session/load and session/set_mode for.
- A vendor adapter monad runs stops serving v1, or offers something monad needs only over v2.
- monad needs a protocol feature that exists only in unstable v1 or in v2. The migration guide
  then requires moving every protocol import in that package to the chosen entry point together.
