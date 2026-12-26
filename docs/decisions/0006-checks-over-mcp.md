# 0006: monad checks reach the review session over HTTP MCP

Status: accepted. Spike 0a, run 2026-08-23 on the Mac Mini. Numbered 0006 because M1 already
used 0005 for the adapter invocation contract; the brief's reference to 0005 for this record is
superseded.

## Question

Does an `mcpServers` entry of `type: "http"` with a bearer `Authorization` header, passed
through ACP `session/new` to `claude-agent-acp`, reach Claude with the header intact and expose
a callable tool? This decides whether `monad checks` can be served from the daemon's own HTTP
server at `/mcp/test` style endpoints instead of a stdio sidecar per session.

## What was probed

Throwaway spike in the scratchpad, not in the repo. `@modelcontextprotocol/sdk` 1.30.0,
`@agentclientprotocol/sdk` 1.4.0, zod 4.4.3, Bun 1.3.10, adapter `claude-agent-acp` 0.70.0 from
`~/.monad/vendor/node_modules`. A minimal MCP server (one tool, `ping_check`, returning a fixed
JSON string with a nonce) over the MCP SDK's Streamable HTTP transport in stateless mode
(`StreamableHTTPServerTransport({ sessionIdGenerator: undefined })`, fresh transport plus
`McpServer` per POST), mounted on `node:http` at `127.0.0.1:<random port>/mcp/test`, returning
401 unless the exact `Authorization: Bearer <random token>` header is present. The adapter was
spawned per decision 0005 (HOME plus PATH only, FileSink stdin wrapper, `ndJsonStream`,
`ClientSideConnection`), then `session/new` with:

    mcpServers: [{ type: "http", name: "monad-checks", url: "http://127.0.0.1:<port>/mcp/test",
                   headers: [{ name: "Authorization", value: "Bearer <token>" }] }]

and one prompt: "Call the ping_check tool from monad-checks and tell me its output."

## Result: yes, end to end in 9.8 seconds

- The ACP schema (1.4.0 `types.gen.d.ts`) confirms the shape: `McpServer` is a union of
  `(McpServerHttp & { type: "http" })`, `(McpServerSse & { type: "sse" })`,
  `(McpServerAcp & { type: "acp" })`, and `McpServerStdio` (no discriminator). `McpServerHttp`
  is `{ name, url, headers: Array<HttpHeader> }` with `HttpHeader = { name, value }`, and
  `headers` is required (pass an empty array when none).
- The adapter forwards it: `acp-agent.js` maps http and sse entries to Claude Agent SDK server
  configs, converting the headers array to a record via `Object.fromEntries`.
- Every HTTP request the vendor made to the MCP server carried the bearer header and matched
  the token: a `server/discover` pre-flight POST (nonstandard, sent with an `mcp-method`
  request header), `initialize`, `notifications/initialized`, a standalone GET SSE attempt
  (answered 405, tolerated), `tools/list`, and `tools/call`. Six requests, zero drops.
- The tool executed and its output reached the reply verbatim: the completed
  `tool_call_update` carried the exact JSON string in `content[0].content.text` and
  `rawOutput`, and the agent message quoted the nonce. `stopReason: end_turn`.
- Tool identity as seen over ACP: `tool_call` arrived with `title` and
  `_meta.claudeCode.toolName` both equal to `mcp__monad-checks__ping_check`, `kind: "other"`,
  `toolCallId` being the Anthropic `toolu_` id. This `mcp__<serverName>__<toolName>` string is
  the stable key for monad's event log and any permission policy. (0.117.1: the title is now
  `monad-checks: <tool>` and the name is in `toolCall.name`, see Re-verified below.)

## Decision

M2 serves the checks tools from the daemon's existing HTTP server as a Streamable HTTP MCP
endpoint with a per-session bearer token, injected into each review session through the
`session/new` `mcpServers` array as `type: "http"`. No stdio sidecar process per session. The
stdio fallback (`monad checks-mcp --session <id>`) is not needed and is not built.

## Facts the implementation must honor

1. `headers` is required on `McpServerHttp` and duplicate header names collapse (last wins)
   when the adapter folds the array into a record.
2. Stdio trap for any future fallback: the adapter only treats an entry as stdio when the
   `type` field is ABSENT (`!("type" in server)`). An explicit `type: "stdio"` entry is
   silently dropped, as is `type: "acp"`. A stdio entry must be
   `{ name, command, args, env: [{ name, value }] }` with no `type` key. (0.117.1: changed for
   `acp`, and probably for `stdio`, see Re-verified below.)
3. The whole `mcpServers` value, token included, is part of the adapter's session fingerprint
   (`computeSessionFingerprint`: cwd plus name-sorted mcpServers). Passing a different token on
   resume or load recreates the underlying Claude Code subprocess. (0.117.1: only for a session
   the adapter process already holds, see Re-verified below.) Keep the per-session token
   stable for the session's lifetime.
4. MCP tools arrive as deferred tools: Claude ran ToolSearch
   (`select:mcp__monad-checks__ping_check`) before calling. Prompts should name the server
   (for example "the monad-checks tools") so discovery is one step.
5. In `default` mode the first call to each MCP tool raises `session/request_permission`
   (reject_once, allow_once, allow_always). monad's client must answer it. Prefer allow_once
   or pre-approval through its own policy: choosing allow_always persists
   `{"permissions":{"allow":["mcp__monad-checks__ping_check"]}}` into
   `<cwd>/.claude/settings.local.json`, which dirties a review worktree.
6. The endpoint must tolerate three non-tool requests: the `server/discover` POST, the
   standalone GET SSE stream (405 is fine), and `notifications/initialized`. Stateless
   per-request transports are sufficient; no MCP session state is required.
7. `initialize` advertises `mcpCapabilities: { http: true, sse: true }`; gate injection on
   that flag rather than assuming it. (0.117.1: `acp: true` as well, see Re-verified below.)
8. The vendor session inherits the user's global `~/.claude` configuration (plugins, agents,
   deferred tool roster) because HOME is the real user home per decision 0005. Do not assume a
   clean tool namespace. (R1: sessions opened with strictMcpConfig get no user or plugin MCP
   servers, see Re-verified below.)
9. Bind the MCP endpoint to loopback and treat the bearer check as the only auth layer, same
   placement as the ACP transport's token check from decision 0004 (in front of the handler in
   the `node:http` request callback).

## Verified 2026-08-24: tool identity on a session/request_permission

The spike above captured identity on a `tool_call` UPDATE. A `session/request_permission` is a
different message, and a permission policy decides on that one, so it was measured separately
against adapter `claude-agent-acp` 0.70.0 (the installed `~/.monad/vendor` copy) plus every
`permission_requested` event in `~/.monad/monad.db`: 30 requests across seven sessions, three of
them monad-checks calls.

- `kind` for an MCP call is **`other`**. All three live monad-checks permission requests
  (`run_checks` twice, `check_config` once) carry `kind: "other"`, matching the `ping_check`
  capture above. The adapter's `toolInfoFromToolUse` switches on the tool NAME and every
  `mcp__server__tool` falls into the default branch, which returns
  `{ title: name, kind: "other" }`, so this holds for any MCP tool, not just monad's.
  monad's policy accepts `other` or `fetch` for a checks call and nothing else, `fetch` being
  headroom for a future adapter that classifies fetch-shaped MCP tools.
- `toolCall._meta.claudeCode.toolName` is **absent** on a top-level permission request. The
  adapter spreads it in only when the call has a `parentToolUseId` (a sub-agent call):
  `...(parentToolUseId ? { _meta: { claudeCode: { toolName, parentToolUseId } } } : {})`, at both
  `requestPermissionFromClient` call sites in `acp-agent.js`. None of the 30 captured requests has
  a `_meta` on its `toolCall`. A policy that decided on `_meta` alone would therefore treat every
  real `run_checks` call as an unknown tool and reject it in review mode. (0.117.1: present on
  every MCP permission request, see Re-verified below.)
- The vendor-set tool name that IS on every request is the permission rule it offers to persist:
  the `allow_always` option carries
  `_meta.permission.changes[].targets[] = { type: "tool", toolName }`, built by
  `permissionMetadataForAlwaysAllow(suggestions, toolName)` from the adapter's own tool name.
  Live samples: `mcp__monad-checks__run_checks` for the checks call, and `Bash` for a shell call
  whose `title` was the whole `git push origin HEAD 2>&1 | tail -20` command line. (0.117.1:
  this rule metadata is gone, and `toolCall.name` is on every request, see Re-verified below.)
- `title` is NOT identity. For an unknown tool it equals the tool name, but for `Bash` it is the
  model's own command string, so a shell call can be titled `mcp__monad-checks__run_checks`.
  monad uses `title` for display only (finding 4 of the M2 review, decision record 0009).

## Revisit when

The adapter's `mcpServers` mapping changes on a vendor bump (watch the stdio type-absence
quirk and the permission-request identity fields above: if a bump stops putting the rule
metadata on the allow_always option and still omits `_meta.claudeCode.toolName`, monad loses
its trusted name for checks calls and fails closed, which shows up as run_checks being rejected
in review mode), or when checks tools need streaming progress (the SSE server type or stateful
Streamable HTTP sessions would then be worth probing). (The rule metadata did go, in 0.71.0;
0.117.1 names the tool in `toolCall.name` instead, see Re-verified below.)

## Re-verified 2026-12-13 (claude-agent-acp 0.117.1, @modelcontextprotocol/sdk 1.32.2, zod 4)

R1 Unit 1 moved the adapter from 0.70.0 to 0.117.1, the MCP SDK from 1.30.0 to 1.32.2, and
`packages/checks` to zod 4. Labels: MEASURED names a scenario of the Unit 1 live probe
(2026-12-12 and 2026-12-13, on the Mac Mini; capture file and line), READ names a file of the
published package, RULE names the monad file and function as merged by R1 Unit 1, REPORTED is a
claim from a report that was not re-checked here.

### The question, again

Still yes. MEASURED, probe S5: session/new carried two `type: "http"` entries, `monad-checks` and
`monad-checks-evil`, each with its own random bearer token. Both servers saw `server/discover`
(sent with an `mcp-method` header), `initialize`, `notifications/initialized`, a GET answered
405, `tools/list`, and then `tools/call` when used, and every one of the 12 requests carried the
right token. The call's output reached the reply: the completed `tool_call_update` carried
`rawOutput: [{ type: "text", text: "CHECKS-OK" }]` and the same text in `content`, and the agent
quoted it (s5-mcp-http.jsonl:8-17, :48, :50). The probe's MCP server used SDK 1.32.2 and zod 4;
REPORTED (Unit 1 SDK scout): the MCP SDK declarations monad imports are unchanged from 1.30.0,
and zod 4 broke one test line in `packages/checks`.

The `tool_call` update now reads `name: "mcp__monad-checks__run_checks"`,
`_meta.claudeCode.toolName` the same, `title: "monad-checks: run_checks"` and `kind: "other"`
(s5-mcp-http.jsonl:43). READ dist/tool-calls/reporters/interaction.js, GenericReporter: every
MCP tool gets the title `<server>: <tool>` and kind `other`.

### How a monad-checks call reaches the policy now

- The permission request, MEASURED in probe S5 in the vendor's `default` mode
  (s5-mcp-http.jsonl:45): `toolCall.name` and `toolCall._meta.claudeCode.toolName` are both
  `mcp__monad-checks__run_checks`, `_meta.claudeCode.mcpServer` is `{ name: "monad-checks",
  source: "dynamic" }`, `kind` is `other`, `title` is `monad-checks: run_checks`, and the options
  are `allow-once` (allow_once), `allow-with-updates` (allow_always) and `reject` (reject_once).
  No option carries `_meta` and the request has no top-level `_meta`.
- In plan mode, MEASURED in probe S6b (s6b-plan-mcp.jsonl:39): the same fields, but only
  `allow-once` and `reject` are offered. 0.70.0 raised no request at all for an MCP call in plan
  mode (decision 0007).
- With `settingSources: ["user"]`, `strictMcpConfig: true` and
  `settings.remoteControlAtStartup: false`, three of the options monad sends to every review and
  fix session (S9f predates `disableAutoMode` and `allowDangerouslySkipPermissions: false`),
  MEASURED in probe S9f in the vendor's `default` mode (s9f-usersrc-checks.jsonl:37): the same
  shape, still `source: "dynamic"`, and the call returned CHECKS-OK. Not measured with monad's
  full option set (the S13 runs passed no mcpServers), nor in plan mode with these options.
- Telling servers apart, MEASURED: the second injected server's request names
  `mcp__monad-checks-evil__run_checks` with `mcpServer: { name: "monad-checks-evil", source:
  "dynamic" }` (probe S5, :75); a server from the worktree's `.mcp.json` reports
  `source: "project"` (probe S5b, s5b-name-collision.jsonl:76). `source` separates an injected
  server from a project one, not one injected server from another.
- Across all 19 permission requests in the 37 capture files of the probe (the requests came in
  probes S4b to S13d; counted again for this record), MEASURED: `toolCall.name` and a `kind` are
  on every one, `_meta.claudeCode.toolName` (with `mcpServer`) only on the six MCP requests, and
  no `"targets"` key appears in any of the files, so the 0.70.0 rule metadata is gone. The probe
  S4 summary counted the first 15. REPORTED (Unit 1 vendor scout): it went in 0.71.0.
- A `tool_call` update for an MCP tool carries `_meta.claudeCode.toolName` but not `mcpServer`;
  only the permission request names the server (MEASURED, probe S5).

### The rule that recognizes it

RULE packages/engine/src/policy.ts, isMonadChecksTool. All four must hold,
and every mode allows such a call with its allow_once option ahead of the mode's own policy
(ModeAwarePermissionPolicy.request):

1. `toolCall.kind` is a string and is `other` or `fetch`. A missing kind, or one the SDK schema
   replaced with nothing, fails.
2. permissionToolNameTrusted gives a name. It is `toolCall.name` (the anchor, required, a
   non-empty string). `_meta.claudeCode.toolName`, when present, must equal it. The 0.70.0 rule
   targets, when present, must name it too, and any other shape of that legacy
   metadata (a non-object option or `_meta`, a non-array `changes` or `targets`, a target that is
   not an object or has no string `type`) counts as malformed, and malformed means no name. The
   title is never read. An absent `_meta.claudeCode.toolName` is not itself a failure; every MCP
   request in the probe carried it.
3. The name is `mcp__monad-checks__` followed by a tool monad serves: `run_checks`, `list_checks`,
   `check_config` or, since 2026-12-25, `show_diff`.
4. `toolCall._meta.claudeCode.mcpServer` is an object with `name` exactly `monad-checks` and
   `source` exactly `dynamic`. Absent means no.

Anything else falls through to the mode's own policy: review rejects it, fix and interactive
forward it to a human. REPORTED: the three verify rounds of the Unit 1 fix loop sent 497,664,
1,406,496 and 2,197,692 crafted requests through the SDK schema and the real policy functions.
Round 3 found that malformed legacy metadata was read as absent, which was then closed; no other
contradicted or malformed shape was recognized as monad's.

### A worktree server with the same name

MEASURED, probe S5b, default session options: the worktree's `.mcp.json` declared an http server
also named `monad-checks` (pointing at a different server) and a second one, `project-checks`.
`mcp__monad-checks__run_checks` was served by the injected server, and the same-named project
server received no request of any kind. `project-checks` was contacted at session open with the
header the file supplied, and its tool's request read `source: "project"`
(s5b-name-collision.jsonl:8-16, :76, :99). Review and fix sessions now open with
`strictMcpConfig: true`, so no `.mcp.json` server is loaded at all (RULE
packages/backends/src/claude.ts, vendorSessionMeta; decision 0009). An http server in `.mcp.json`
under those options was not run; the stdio case was (probe S9e).

### The facts, one by one

1. Still true. READ SDK 2.15.0 dist/v1/schema/types.gen.d.ts: `headers` is required on
   `McpServerHttp` (its zod schema turns `null` into an empty list, an absent value still fails).
   READ adapter dist/mcp-servers.js, sdkMcpServers: http and sse headers still go through
   `Object.fromEntries`, so a repeated name keeps the last value. monad sends exactly one header
   (RULE claude.ts, checksMcpServerEntry).
2. Changed. READ sdkMcpServers: an entry with no `type` is still stdio, but `type: "acp"` is now
   served (through the client, and initialize advertises `acp: true`, MEASURED probe S1).
   `type: "stdio"` probably arrives as stdio now: the SDK schema the adapter parses requests with
   accepts it and, because the stdio object schema does not declare `type`, drops the key before
   sdkMcpServers sees it (READ dist/core/schema-deserialize.js, untaggedFallback, in the SDK the
   adapter embeds). Not measured. monad sends no stdio entry.
3. Changed in scope. READ dist/v1/session-fingerprint.js, computeSessionFingerprint: the
   fingerprint is the cwd, the name-sorted mcpServers, extra directories, the system prompt
   fields and every `_meta.claudeCode.options` key marked as rebuilding (settings,
   settingSources, strictMcpConfig and allowDangerouslySkipPermissions among them). It is compared
   when a load or resume targets a session the adapter process already holds, and a difference
   rebuilds the Claude Code process (dist/v1/acp-agent.js). MEASURED, probe S7: a session/load in
   a new adapter process restored the conversation with the same array (S7b) and with a
   different one (same name, another port and token, S7c): the history was replayed before the
   response and the model recalled the code word. Not measured: whether the restored session then
   reaches the new server. RULE: monad loads only in a freshly spawned adapter process
   (createClaudeBackend; AcpClientBackend.start spawns one per backend), and the mount token is
   derived, so it is stable anyway (deriveMountToken, decision 0009).
4. Still true. MEASURED: ToolSearch with `select:mcp__monad-checks__run_checks` came before the
   call (probe S5, s5-mcp-http.jsonl:34-35; also S6b and S9f) and drew no permission request.
   ExitPlanMode is a deferred tool too (probe S6a). Under strictMcpConfig the deferred tool count
   fell to 20, from 327 to 329 in the runs without it (probe S9f).
5. Still true in default mode, and plan mode now asks as well. MEASURED: the default-mode options
   are above (probe S5); plan mode offers only allow-once and reject (probe S6b). RULE: monad
   answers a recognized checks call with allow_once in every mode and never selects an
   allow_always option (policy.ts, ModeAwarePermissionPolicy.request and selectPolicyOption). (Since
   2026-12-22 not when the call would start a command of the repository in an interactive session or in a
   fix session that is not untrusted: a person is asked, decision 0007, "monad's own checks", which also
   has the fix commands that need nobody. And no client gets an allow_always for it.)
   Where 0.117.1 would persist an allow_always answer was not re-read.
6. Still true. MEASURED, probe S5: `server/discover`, the GET answered 405 and
   `notifications/initialized` were all tolerated by a stateless server.
7. Changed. MEASURED, probe S1: `mcpCapabilities: { http: true, sse: true, acp: true }`. RULE
   createClaudeBackend still injects monad-checks only when `http` is true.
8. Narrowed. HOME is still the real home (RULE claude.ts, defaultChildEnv), so the user tier
   still loads. But every session except a plain trusted interactive one with no pull request
   opens with `strictMcpConfig: true` (RULE vendorSessionMeta), and there the user's own MCP
   servers and plugin MCP tools are absent: MEASURED, probe S9f, the deferred tool count fell to
   20 and the available commands lost the user servers' prompts, while user skills stayed. READ
   Agent SDK sdk.d.ts: strictMcpConfig ignores every MCP configuration but the servers passed in
   (project `.mcp.json`, user settings, plugins, agent frontmatter). A plain interactive session
   still gets the user's own, and since 2026-12-22 no longer the project's nor a plugin's (decision 0007).
9. Still the rule. RULE apps/daemon/src/mcp.ts (isMcpMountPath, createMcpRoute) and
   apps/daemon/src/main.ts: `/mcp/<sessionId>` is registered through the transport's
   selfAuthenticated hook (packages/engine/src/transport/index.ts), its route checks the
   session's mount token, and monadd listens on 127.0.0.1.

### The verified 2026-08-24 identity facts on 0.117.1

- `kind` for an MCP call is still `other`: MEASURED on every MCP request in the probe (S5, S5b,
  S6b, S9f) and READ in GenericReporter above.
- `toolCall._meta.claudeCode.toolName` is now present on every MCP permission request, beside
  `mcpServer`, and absent on built-in tools (MEASURED, probe S4 summary across 15 requests).
- The rule metadata on the allow_always option is gone (MEASURED, no `targets` in any capture).
  The vendor-set name on every request is now `toolCall.name` (MEASURED); READ
  dist/v1/acp-agent.js sets it, and `_meta`, from the same tool name variable in the one
  permission path.
- `title` is still not identity. For a shell call it is still the command line (MEASURED, probe
  S4c: `touch shell-probe.txt && ls -la shell-probe.txt`); for an MCP call it is now
  `<server>: <tool>`. monad still uses it for display only (RULE permissionToolName).

### The mount token is no longer on argv

MEASURED, probe S5: with a session live, before and after the first MCP call, neither server's
token was in any process's argv, and the vendor's `claude` had no `--mcp-config` flag
(s5-mcp-http.jsonl:26, :60). READ: the bundled Agent SDK 0.3.341 passes `--mcp-config` only when
the servers are not delivered with its initialize message (sdk.mjs). Decision 0009 records what
this changes.
