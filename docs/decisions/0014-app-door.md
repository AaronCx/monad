# 0014: The app door: a listener of its own, device tokens and signed requests

Date: 2026-12-16, with what a phone reads added on 2026-12-17 (milestone 3a, "Reading"), what it writes the same
day (milestone 3b, "Writing"), and on 2026-12-21 the questions it answers (milestone 4, "Questions") and the opt-in
routes of mixed sessions ("Mixed sessions")
Status: accepted
Context: the phone app, milestone 2 ("the door and the keys"). Records 0010, 0012 and 0013 are on other branches;
0013, the first phone app's, named `tailscale serve` as the route and left the scoped token open. This answers it.
Milestone 3a fills the door with what a paired phone reads: the section "Reading" below. Milestone 3b adds what it
writes: the section "Writing". Milestone 4 adds the questions of every session and a signed answer to one: the
section "Questions". Mixed sessions (record 0015) add seven routes that exist only when the owner opts in: the
section "Mixed sessions".

## Question

A phone is to reach the coding sessions of a computer it does not sit next to: see them, and later answer a
session's questions, start sessions and change models. Until now monadd had one listener, on 127.0.0.1, and
one credential, the daemon token, which opens everything: shutdown, reviews with trust, any working directory,
every session. How does a phone get in, through what, with what, and what can it never reach?

## Decisions

Four decisions frame this record. Each is expensive to change later.

- **D1. The app speaks a small API of its own,** plain JSON requests and one event stream, not raw ACP. In ACP a
  permission question belongs to one live connection, and a phone operating system cuts every connection soon
  after the app leaves the screen; ACP also replays a whole session at every reconnect. The content the stream
  will carry (milestone 3) is monad's event log as it is stored, so nothing is translated twice. ACP stays for
  the command line and editors. This departs on purpose from the earlier plan to reach the phone "over the
  same protocol".
- **D2. Phones get a door of their own:** a second listener in monadd, also bound to 127.0.0.1, that has only
  the routes a phone may use, and that `tailscale serve` publishes over HTTPS inside the tailnet. The master
  listener stays on loopback with everything else and is never published. A route that does not exist on the
  door cannot be reached through it, whatever a token check gets wrong, and the daemon token never leaves the
  computer.
- **D3. One token per phone and computer,** made by pairing, stored on the computer only as its SHA-256, and
  revocable. A lost phone is one command per computer, and monad's database holds nothing that opens a door.
- **D4. What can change the computer needs a signature by a key that cannot leave the phone** (in the Secure
  Enclave, behind biometrics): answering a question, starting a session, a message to a session in fix mode.
  These routes come in later milestones; this one builds the mechanism, and uses it for the pairing. A stolen
  token alone can read, and later send messages to interactive sessions, which then run only what needs no
  question. It cannot answer, start, or write to a fix session.

## The door (contract 1, 9)

- `apps/daemon/src/app/`, a `node:http` server on 127.0.0.1, default port 7332, `monadd --app-port N` (0 for
  tests). `monadd.json` has `appPort` while it listens.
- It listens only while a pairing is live or at least one device is paired, and closes when neither is true
  (door.ts `refresh`). A computer that nobody paired has no second port open.
- A port that is taken is logged once, monadd goes on, the opening of a pairing answers 503 with the reason
  (`monad device pair` prints it), and the port is tried again every 30 seconds while something needs it.
- The master listener changes only by the `/v1/app` routes below and by a check of its own, before the token
  and before every route, the `/mcp` mounts included (`packages/engine/src/http-guard.ts`): Host must be
  exactly `127.0.0.1`, `localhost` or `[::1]` with its port (421 otherwise, also for two Host headers), and a
  request with `Origin` or `Sec-Fetch-Site` is refused (403). A request to switch protocols or for a tunnel
  is cut there too. No client of monad sends either header: the CLI
  and `acp-stdio` use the ACP SDK's client on Bun's fetch, the Node client (undici) passes
  (`node-client.test.ts`), the native loop calls its mount with its own headers, and the MCP SDK's Streamable
  HTTP client that a vendor uses for the mounts sets neither (read in `@modelcontextprotocol/sdk` 1.32.2).
  Before this, only the bearer token stood between a web page in a local browser, or a name rebound to
  127.0.0.1, and the daemon.

**Test mode.** `MONAD_APP_TEST=1` (exactly "1") lets the app listener take the loopback Host of its actual
port, requests without Tailscale's headers, and software keys. monadd refuses to start with it when the state
directory is the default one, however it is spelled (relative, through a link, another case where the file
system ignores case: `test-mode.ts`), and says on stderr at every start that it runs in test mode.

## Every request (contract 2, 3)

One pipeline in `server.ts`, in this order; no route can skip a step. A request that asks to switch
protocols (`Upgrade`, a WebSocket for instance) or for a tunnel (`CONNECT`) never gets that far: `node:http`
hands it to an event of its own, where both listeners close its connection without an answer
(`cutProtocolSwitches` in `packages/engine/src/http-guard.ts`). Neither listener speaks anything but plain HTTP.

1. Filters (`guard.ts`). Host exactly the host and port of the saved address (in test mode also
   `127.0.0.1:<actual port>`); a second Host header is refused, because node keeps the first and Bun the last.
   `Origin` or `Sec-Fetch-Site`: refused. `Tailscale-Funnel-Request`: refused. `Tailscale-User-Login` must be
   there exactly once (test mode: may be absent). These are filters, never the proof: any program on the
   computer can write them.
2. The route, by exact method and path from a table (`routes.ts`). The path is never decoded or normalized,
   so `//app/v1/machine`, `/app/v1/%6Dachine` and an absolute-form target find nothing. A route's path may
   have parameters (`/app/v1/sessions/:id`), each of a kind the route declares: the path is split on `/` and
   nothing else, and a segment must be of its kind's characters and form (a session id is a UUID), so `%2F`,
   `%2D`, `..`, `.` and an empty segment find no route either. Anything else is 404 with the same body,
   `{"error":{"code":"not_found","message":"There is nothing here."}}`.
3. The device token, for a device route: `Authorization: Bearer mnd_...`, and the login must equal the one
   seen at pairing. Unknown, malformed, wrong, revoked and another login all get the same 401.
   Then the query, against the schema the route declares (milestone 3a): each name once, decoded as a form
   (`+` is a space); a name the schema does not know, a name twice, an empty name or a broken escape is
   refused with 400 `invalid_request`. A route without a schema takes no parameter at all.
4. The body: at most 64 KiB, or what its route declares (a start, a message and the answer to a
   question 2 MiB, the preview of a mixed turn 300,000 bytes); a declared larger length is refused before a byte is read. Within 10 seconds.
   A GET has none: one that carries a body is refused. A request refused before its body was read (by a
   filter, the route, the token, or a GET's body) loses its connection with the refusal, so the rest of the
   body cannot trickle in for as long as its sender likes.
5. The signature, for a route that declares one.
6. The handler.

Every answer has `cache-control: no-store` and `x-content-type-options: nosniff`, and never a CORS header or
a cookie. An error is `{"error":{"code","message"}}` with a fixed sentence per code
(`APP_ERROR_CODES` in `packages/protocol/src/app.ts`); it never holds a path, a stack, an internal message or
anything the request sent. A JSON body needs `content-type: application/json`.

## The routes

The app listener, and nothing else unless the owner opts in to mixed sessions ("Mixed sessions" below):

| Route | Auth | What |
|---|---|---|
| `POST /app/v1/pair` | pairing | The phone takes the pairing: id, secret, name, public key, key kind. Answers a nonce |
| `POST /app/v1/pair/token` | pairing+signature | "waiting" and the next nonce, until the digits are typed; then the token, once |
| `POST /app/v1/challenge` | device | A nonce for the next signed request |
| `GET /app/v1/machine` | device | Id, name, platform, monad version, capabilities |
| `GET /app/v1/stream` | device | The machine stream: `hello`, then the sessions and their changes (Reading, below) |
| `DELETE /app/v1/device` | device | The phone removes itself |
| `GET /app/v1/sessions` | device | The list of sessions, in pages (milestone 3a) |
| `GET /app/v1/sessions/:id` | device | The summary of one session, archived or not: a search can find one that no loaded page has (milestone 3a) |
| `PATCH /app/v1/sessions/:id` | device | Title, pinned, archived (milestone 3a) |
| `GET /app/v1/sessions/:id/events` | device | A page of a session's log (`before=`), or its stream (`after=`) (milestone 3a) |
| `GET /app/v1/search` | device | Over titles and what was said (milestone 3a) |
| `GET /app/v1/projects` | device | The registered folders, without their paths (milestone 3b) |
| `POST /app/v1/sessions` | device+signature | Start a session (milestone 3b) |
| `POST /app/v1/sessions/:id/prompt` | device+signature-in-fix | A message; signed when the session is in fix mode at that moment (milestone 3b) |
| `GET /app/v1/sessions/:id/queue` | device | The messages that wait for the turn to end (milestone 3b) |
| `GET /app/v1/sessions/:id/queue?signatures=true` | device | The same queue with a signature flag per message (`queue-signatures-v1`) |
| `DELETE /app/v1/sessions/:id/queue/:promptId` | device | Take a waiting message back (milestone 3b) |
| `POST /app/v1/sessions/:id/cancel` | device | End the running turn, where the phone may write, ten times a minute at most (milestones 3b and 4) |
| `POST /app/v1/sessions/:id/close` | device | Close the session, where the phone may write (milestone 3b) |
| `GET /app/v1/permissions` | device | Every question that waits for a person, each with its one-time number (milestone 4) |
| `POST /app/v1/sessions/:id/permissions/:key` | device+signature-on-question | The answer to one question (milestone 4) |

Only while monadd runs with `MONAD_APP_MIXED=1`:

| Route | Auth | What |
|---|---|---|
| `GET /app/v1/mixed/destinations` | device | The owner's destinations that work: name, model, first hop, scope |
| `GET /app/v1/mixed` | device | This phone's mixed sessions, 32 a page (`before=`) |
| `POST /app/v1/mixed` | device+signature | Start one, with or without a registered project as its label |
| `GET /app/v1/mixed/:id` | device | A page of its log, 32 events (`before=` or `after=`) |
| `POST /app/v1/mixed/:id/preview` | device+signature | Prepare a turn and answer exactly what would go out. Body up to 300,000 bytes |
| `POST /app/v1/mixed/:id/confirm` | device+signature | Send what a preview showed, once |
| `POST /app/v1/mixed/:id/cancel` | device+signature | Stop one turn, by its prompt's number |

The two pairing routes exist only while a pairing is live and are 404 otherwise. `GET /app/v1/machine`
answers `{id, name, platform, version, capabilities, backends}`: the machine id, the name from `app.json` or the host
name, `process.platform`, the version, and strings (`pair-v1`, `challenge-v1`, `machine-v1`, `stream-v1`,
`remove-self-v1`, from milestone 3a `sessions-v1`, `events-v1` and `search-v1`, from milestone 3b `start-v1`,
`prompt-v1` and `projects-v1`, for queue inspection `queue-signatures-v1`, from milestone 4 `questions-v1`, and
`mixed-v1` only while the owner has opted in to mixed sessions) so that an app can ask an older monadd what it has.
Since milestone 3b it also lists the backends it starts sessions with (section "Writing").
Nothing about accounts, paths or sessions.

The master listener's new routes, behind its daemon token and its loopback check, and not on the app listener:

| Route | What |
|---|---|
| `POST /v1/app/pairing` | Opens a pairing: id, secret, machine id, address, expiry, the link, the app port. 409 `no_address` without an address, 409 `pairing_open` while one is open, 503 `app_port_unavailable` |
| `GET /v1/app/pairing/:id` | State, expiry, the phone's name and key kind once it asked, digits left, the device once made, why it failed |
| `POST /v1/app/pairing/:id/confirm` | `{"digits":"123456"}` as the person typed them |
| `DELETE /v1/app/pairing/:id` | Cancels it. A paired one is a device: revoke that instead |
| `GET /v1/app/devices` | The devices paired now |
| `DELETE /v1/app/devices/:id` | Revokes one |
| `GET /v1/projects` | The registered folders, with their paths and whether each is usable now (milestone 3b) |
| `POST /v1/projects` | `{"path", "name"?}`: registers a folder (milestone 3b); 400 `folder_refused` with the reason |
| `DELETE /v1/projects/:id` | Takes one off the list (milestone 3b) |

Their errors have the control API's shape plus a code: `{"error":"...","code":"..."}`.

## Pairing (contract 5)

One pairing at a time, in memory only, for five minutes (`pairing.ts`).

1. `monad device pair` asks the local monadd with the daemon token. The answer holds what the code and the
   link need: `monad-pair://v1?u=<address>&p=<pairing id>&s=<secret>&m=<machine id>`. The secret is 32 random
   bytes. No lasting key is in it.
2. The phone sends the pairing id, the secret, its name, its P-256 public key and the key's kind to
   `POST /app/v1/pair`. The name is cleaned (NFC, white space runs made one space, trimmed) and must then be 1
   to 40 characters (code points) without a control or text-direction character, and without an invisible one
   (Unicode's default ignorables, such as zero width spaces and joiners, soft hyphens and tags) outside an
   emoji, which is made of some of them, or between letters of a script that is spelled with them, such as
   Persian or Hindi; nothing is dropped silently. A name with an invisible character looks the same as one
   without, and the computer would then not find the name it shows. Names are not unique and prove nothing:
   the digits decide which phone gets in.
   The key is X9.63 uncompressed, base64url, and must be a point on the curve (checked with the curve
   equation, not left to a library). `keyKind` is "secure-enclave" or "software"; "software" is refused
   outside test mode, without using up the pairing.
3. The first request with the right secret takes the pairing. Another phone, also with the right secret, gets
   `pairing_used` and nothing else. The same key from the same login asking again gets a fresh nonce and
   changes nothing: its answer may have been lost. A wrong secret counts; the fifth burns the pairing. A wrong
   pairing id does not count against the pairing (the guesser does not even know it), but against the
   listener's failure limit. Once the pairing has made its device, a wrong secret is refused the same way
   and changes nothing: the pairing did not fail, and its device stays.
4. The phone computes six digits itself; the answer does not contain them: the first 8 hex digits of
   `SHA-256("monad-pair-v1" 0x00 secret 0x00 publicKey)` as a number, modulo 1,000,000, padded to six, over the
   raw bytes of both. The computer does not show digits: the person types the ones on the phone, and
   `POST /v1/app/pairing/:id/confirm` goes on only when they fit the key that took the pairing. Someone who
   took the code first has another key and so other digits, and the real phone has nothing to type. Three
   wrong entries burn the pairing. The confirmation exists only on the master listener.
5. `POST /app/v1/pair/token`, signed by that key with the pairing id as subject and a nonce from the last
   answer. Before the confirmation: `{"status":"waiting","nonce":...}`. After it: the device id and the token,
   `mnd_` + device id (UUID v7) + `_` + 32 random bytes as base64url. monad stores its SHA-256.

**A lost answer.** Within the pairing's five minutes, the same key may ask once more for the token after it
went out (getting a nonce by repeating step 3). It gets a new token, which replaces the first; the first stops
working, and whatever it opened ends. The contract allowed the same token again; a new one is chosen because
then no token is ever kept, not even in memory, to be handed out again. Only the holder of the private key can
ask, so the repeat gives nothing to anyone else; a phone that lost the answer is not sent back to the computer
to type digits again; and once is enough for a lost answer without becoming a way to make tokens. A pairing's
routes end with its five minutes, and earlier when the device it made is revoked.

A pairing that is open blocks a new one (409, with its expiry), so a second `monad device pair`, a person's or
a program's, never silently ends a pairing in progress; `DELETE` ends it. A pairing that cannot be reached
(the port is taken) is cancelled at once. Every step is in the audit.

## Tokens and devices (contract 4, 7)

`packages/engine/src/devices.ts`, `DeviceStore`: its own `bun:sqlite` handle on monad's database file (WAL,
`busy_timeout`), with its own tables `app_devices` and `app_audit`, so the session store's file is not touched.

- Only the token's SHA-256 is stored: the token holds 32 random bytes, so a hash needs no key derivation.
  The hashes are compared with `timingSafeStringEqual`. A revocation also blanks the hash.
- A device row: id, name, key kind, public key, the Tailscale login seen at pairing, paired at, last seen
  (written at most once a minute), revoked at and by whom.
- The audit: pairing opened, requested, confirmed, failed (with why and what is left), token issued (and
  issued again), revoked, removed by itself, and bursts of failed authentications. Never a token, a secret, a
  nonce or the digits. A refusal that anyone with the code can repeat at will without using the pairing up
  ("already used", a software key) is audited the 1st, 10th, 100th... time of its kind, with the count, so
  that a photo of the code cannot fill the database.

`$MONAD_HOME/app.json` (`packages/engine/src/app-config.ts`): the machine id, a random UUID in lower case (the
only form the signed text takes), made once, at the first pairing; the public address, which `monad device expose` sets; optionally a display name. Written 0600 in one
step; read with the ownership check of `providers.json`, which moved to `packages/engine/src/own-file.ts` for
both. The address must be `https://<host>:<port>` exactly as the URL parser prints it, with a port Funnel
cannot use (not 443, 8443 or 10000). Without an address, a pairing is refused with the hint to run
`monad device expose`. The file is read again for every request, so an address that changes applies at once.

## Signed requests (contract 6)

The format lives in `packages/protocol/src/app.ts`, with verify-only test vectors in
`packages/protocol/src/app-vectors.json` for the phone's own tests (the key that made them was thrown away;
ECDSA signatures are randomized, so a client checks that it builds the same text and hash and that the
signatures verify). The file also names the two headers and the signature's encoding, and holds a query
percent-encoded as it goes on the wire, with the same signature refused over another encoding of it.

- Headers `Monad-Nonce` and `Monad-Signature`, each exactly once.
- The signed text, UTF-8, lines joined with `\n`, no final newline: `monad-app-v1`, the method, the path with
  its query exactly as sent (percent-encoded as on the wire; a target with a byte outside printable ASCII
  cannot be signed), the machine id, the device id (the pairing id for `pair/token`), the nonce, the
  SHA-256 of the body bytes in lowercase hex (of no bytes for an empty body). A field that could hold a line
  break cannot be signed.
- ECDSA P-256 with SHA-256; the signature is raw r||s, 64 bytes (CryptoKit's `rawRepresentation`), base64url.
- A nonce comes from `POST /app/v1/challenge` or from an answer that names one. It is bound to its device (or
  pairing), lives 60 seconds and works once: presenting it spends it, also when the signature is wrong and
  whoever presents it. At most 8 are open per device; a new one pushes out the oldest. One that came with a question
  is bound to that question too, and lives longer (section "Questions").
- `verifySignedRequest` (`apps/daemon/src/app/signature.ts`) is called only by the dispatcher, for a route
  declared `"pairing+signature"` or `"device+signature"`. The contract named three kinds; a fourth,
  "pairing+signature", exists because the token request is signed by the pairing's key before any device
  exists, and it must go through the same dispatcher step rather than a handler's own call. An answer has a sixth,
  `"device+signature-on-question"`, checked there by `verifySignedAnswer` (section "Questions").

## Failures, revocation, streams (contract 4, 8)

- After 10 failed authentications within a minute (all callers together), a failing request gets 429 with
  `Retry-After` instead of its 401. A valid token never asks the limiter, so a flood cannot lock the phone out.
  The burst is audited once.
- Revoking a device (`DELETE /v1/app/devices/:id`, or `DELETE /app/v1/device` by itself) stops its token, drops
  its nonces, and at once ends its streams and refuses its requests in flight (401, connection closed).
  monadd cannot see a phone go away (its connection ends at `tailscale serve` on the same computer), so
  nothing waits for that.
- A stream checks its device again at every sign of life, so a revocation by any other way ends it within 15
  seconds. A device holds at most 2 machine streams and 4 streams of sessions' logs (milestone 3a); one more is
  refused with 429 `too_many_streams`, and the open ones stay. In milestone 2 a fifth stream ended the oldest;
  the refusal keeps a flood of new streams from pushing out the ones a phone reads, and a phone that left
  half-open ones behind gets them back when they end: by its socket's close, by the back-pressure rules below,
  or after two signs of life that the connection took nothing of. Through `tailscale serve` the connection is
  tailscaled's, and tailscaled takes the signs of life of a phone that is gone as it takes those of one that is
  there, into its own buffers: such a stream ends only when tailscaled gives up on the phone, and counts
  against the cap until then. A phone that changed networks twice while its old machine streams stayed open
  there is refused a third (429, which it retries) for that long. Ending the oldest stream of a full cap that
  has sent nothing but signs of life for a while would shorten it; that is a change of the contract, not made
  in milestone 3a (docs/status.md).

## Reading (milestone 3a)

What a paired phone reads: the list of sessions, a session's log in pages and as a stream, the machine's
stream, the search, and the marks it sets. The shapes are in `packages/protocol/src/app-sessions.ts`, named as
the phone's own code names them (`SessionSummary`, `SessionPage`, `EventPage`; `AppSearchHit` is the phone's
`SearchHit`, because protocol has one of its own), and a test reads examples of each against the phone's field
names. Every session is read whole, also one outside a registered folder: reading is what a paired phone may
do (brief D4 and D9). Writing comes in milestone 3b.

**The list.** `GET /app/v1/sessions?cursor=&limit=&archived=`: summaries, newest activity first (`updated_at`,
then the id), 50 a page by default and 100 at most, `next` for the page after, null after the last. A cursor is
the last summary's time and id, base64url; one that is not monad's is refused. `archived=true` gives the
archived sessions and only they; without it they are left out. A summary holds no path:

| Field | From |
|---|---|
| `title`, `mode`, `createdAt` | the record |
| `lastActiveAt` | `updated_at`: every event, and a change of status or mode; never a title, a pin or an archive |
| `state` | `closed`, `running` or `waiting_for_permission` from the status, the last also while a client is asked; otherwise `error` when the newest turn ended with an error event, else `idle`. An error outside a turn (a failed start, a failed change of mode, a vendor that reports one while idle) ends no turn |
| `openQuestions` | the policy: questions held, and those a client is being asked (`PermissionPolicy.openCount`, which only reads) |
| `lastLine` | the newest agent text or prompt: its last line that has a letter or a digit, as one line (`oneLine`), redacted like a title, at most 200 characters; of a line longer than the 8 KiB that are kept, its end from a whole word |
| `context` | the newest `usage_update`: `used` and `size` |
| `lastSeq` | the number of the newest event |
| `backend`, `model` | the record's backend id; `model` from a native id, null for Claude until milestone 5 |
| `effort` | null until milestone 5 |
| `project`, `writable` | null and false until milestone 3b registers folders |
| `pinned`, `archived` | two new columns of `sessions`, set by `PATCH`, never activity |

It reads no log. `packages/engine/src/summary.ts` keeps what a list needs of each log, as the log grows: the
store feeds it in the transaction of every append and keeps it in a table of its own, `session_summary`, which
the log can always give back (decision record 0012's rule for what is derived). A streamed word, and an update
that changes nothing kept, stay in memory; every other event writes the row. So the row is always at an event
after which no text waits, and the events after it, fed to a summary made from the row, give what a summary
that saw everything has. At open,
a row that is missing, of another version or behind its log is brought up from the log: once for a database
of milestone 2, after a process stopped while text streamed, or after a monad of milestone 2 wrote to it again.
Writing it never fails an append: as with the index, the append is made once more without what is derived,
and both rest until the next open, while memory still has every summary of the run. A list of 200 sessions of
1,002 events each took under 1 ms on the development Mac; opening that database the first time, which
summarized its 200,400 events, about 0.8 s.

**The marks.** `PATCH /app/v1/sessions/:id {"title"?, "pinned"?, "archived"?}` answers the summary. A title is
taken as one line (`oneLine`) and refused when that shows nothing; `null` goes back to the title derived from
the first prompt. An archived session wakes nothing: it leaves the list, its stream on the machine stream says
`session-gone`, and what it does later is not told there.

**A page.** `GET /app/v1/sessions/:id/events?before=<seq|end>&limit=` (300 by default, 1,000 at most) answers
`{"events", "isFirst", "startsInTurn"}`, oldest first (`readEventPage` in `packages/engine/src/pages.ts`):

- The `agent_message_chunk` events of one message that follow one another in the log are one event, and so are
  `agent_thought_chunk` events: the number (`seq`) and time of the last, `firstSeq` of the first, the payload
  of the first with the text of all. Never across another event, another message id, or content that is not
  text. The phone asks for the page before a joined event by its `firstSeq`.
- At least `limit` events when there are as many, back to the prompt that starts the turn of the oldest. The
  start of the log, before the first prompt, is a page of its own when it is not needed to make up the limit.
- A turn of which the page would hold more than 2 MB or 2,000 (joined) events may be cut inside: between two
  events, and only where none of its tool calls has events on both sides (its `tool_call`, its updates, and its
  question and answer); past four times those limits anywhere between two events, so that an update of a tool
  call whose start is not in the log does not keep a turn whole. `startsInTurn` is then true. A page of smaller
  turns starts at a prompt.
- The first page of a log of 40,000 chunks took 40 to 70 ms on the development Mac while it ran other work: 1,202
  events and 752 KB when the chunks were 400 messages between tool calls, 3 events and 390 KB as one message.

**Lists that are replaced.** In pages, and in the part of a stream that was there when it opened, an
`available_commands_update` or `config_option_update` that a later one of its kind in the session replaces is
left out. Each holds the whole list (ACP's `availableCommands`, `configOptions`), about 23 KB with Claude, and
only the newest says anything. Their numbers are simply missing: a phone that counts numbers sees a gap there,
and that gap is expected. What arrives live is always sent, because nobody can know yet that it will be
replaced.

**The stream of a log.** `GET /app/v1/sessions/:id/events?after=N` (exactly one of `after` and `before`; `limit`
only with `before`) is `text/event-stream`. Every event of the log after N, then live, each as `id: <seq>`,
`event: event` and `data: <the event as JSON on one line>`; after the events that were there when it opened, one
`event: live` with `{"seq": <the newest number then, or N>}` and no `id`, so the phone knows that it has caught
up. A reader of the stream keeps the id before it, as the standard says, which is the newest event's. A number
past the newest event (one of another database) gets the mark with that number, and then only events numbered
higher. The text
of a message is never joined here. `: keepalive` every 15 seconds. A closed session streams its log, ends with
its `closed` event, and the stream stays until the phone leaves; anything appended later is sent too.

It rests on `SessionManager.watch(id, afterSeq, listener)`: in one synchronous step it notes the newest event
and adds the listener, so the backlog, which the stream reads from the log 200 events at a time when its
connection has room, and the events the listener gets meet without a gap or a double. A watcher is not a client:
it is never asked a question, never the most recently active client, handed no held question, and replays
nothing it did not ask for. It is kept apart from the session's live entry, so it outlives a backend that ends
and the session's close, whose `closed` event it gets. `attach` is as it was for ACP clients.

**Back-pressure.** A stream hands at most 64 KiB at a time to its connection, and one event more however large;
what comes meanwhile waits in monadd, in order. A backlog is handed over a frame at a time, when the connection
has room, so it never piles up in monadd; events that come live while it is sent wait behind it. Between two
batches of 200 the event loop turns, so a reader that takes everything at once does not hold monadd for a whole
backlog: a local reader caught up on 60,000 events (18.5 MB) in about 100 ms, and monadd's loop never waited
more than 6 ms meanwhile, where it waited 91 ms before. A phone for
which more than 1 MiB of what came live waits in monadd is cut off: its connection is closed, and it comes back
by number. So is one that took nothing of what waited for two signs of life, because a phone that stopped
reading while it caught up would hold its stream otherwise: its backlog waits for room and never counts.

**The machine stream.** `GET /app/v1/stream`: `hello` with `{machineId, deviceId}`, then one `session` (a summary)
for each of the 200 newest sessions that are not archived, then a `session` whenever a session's summary changes
(state, title, last line, context, questions, mode, marks; not the newest number or time alone), at most twice a
second for one session and always with its last state, and `session-gone` with `{"id"}` when one is archived. One
observer of the manager (`SessionManager.observe`) feeds all machine streams, and each summary is computed once
for all of them (`MachineFeed`). A stream that opens while a change waits to be told gets that session's next
news whatever the others were told last, so the others may hear the same summary twice. Since milestone 4 it also
says each question that waits, and that it was settled (section "Questions").

**The search.** `GET /app/v1/search?q=&limit=` (30 by default, 100 at most, `q` up to 4,096 characters, of which
the search reads 1,000): first the sessions whose title has every word of the query at the start of one of its
words, without case or accents (`kind` "title", `firstSeq` and `lastSeq` the session's newest event, `ts` its last
activity, the title as the snippet), because a title a person set is not in the index; then `store.search` with
at most three hits from one session (decision record 0012), each with its session's title. The query is read
once, and each title is folded once and kept in memory while it stays the same, whoever changes it: a search of
10,000 titles took about 3 ms on the development Mac for ordinary queries. The cost grows with the number of
sessions and with how many words match: titles and queries made to be slow took 20 to 30 ms, and the first
search, which folds every title, up to 110 ms.

**What goes out.** Every string is well formed: a lone surrogate, which a log holds when JavaScript cut an emoji
in two, goes out as U+FFFD, in every answer and every event. An event whose row cannot be read goes out without
its payload, so the phone keeps its number. An unknown session is 404 `not_found`, like a route that does not
exist.

**Where this departs from the milestone's contract**, each a reading where the contract left room:

- `archived=true` lists the archived sessions only, a list of their own, rather than all sessions with them.
- `state` is `waiting_for_permission` also while a question is asked on a client that is attached, not only
  while one is held: either way a person is waited for.
- The page limits of 2 MB and 2,000 events are counted within the turn that would be cut, so that a page of
  small turns starts at a prompt whatever its size.
- A stream that took nothing for two signs of life is cut off as well as one for which 1 MiB waits (above).
- The cap per device and kind refuses with 429, as the contract says, which replaces milestone 2's "a new one
  ends the oldest" (above).

## Writing (milestone 3b)

What a paired phone writes: a new session, a message, the queue of messages that wait, a cancel and a close; and
the registered folders it may do it in. The shapes are in `packages/protocol/src/app-writing.ts`, named as the
phone's `Shapes.swift` and `MachineClient.swift` name them (`NewSession`, `NewPrompt`, `PromptReceipt`, `Project`,
`ModelChoice`). Brief D9 and D12 are the rule: a phone writes only where the computer said it may.

**Registered folders.** `monad project add <folder> [--name <text>]`, `list` and `remove <name or id>` call the master
listener's `/v1/projects`; no route of the app listener registers one (`packages/engine/src/projects.ts`, table
`projects`). A folder is taken by its real path (`realpathSync.native`: a link is its target, a Windows short name
its long name) and must be a folder with `.git` in it, a directory or a file, so the top of a repository. It is
refused when it is a file system root, the home folder or a folder that holds it, monad's state directory, a folder
inside it or one that holds it, and when it is spelled with a `.` or `..` segment: the kernel takes `<link>/..` as
the parent of the link's target, but Bun's `realpathSync.native` takes the `..` away first and names the folder
beside the link (measured on 1.3.10 and 1.3.14), so monad refuses to guess. `monad project add .` sends the
command line's own working directory. A folder removed and added again gets its id back. Removing one stops
nothing: its sessions go on, and a phone can no longer write to them.

`GET /app/v1/projects` answers the usable ones: id, name, the branch read from the `HEAD` file without running git
(null when detached), whether git sees changes (`git status` with monad's own git: no hook, fsmonitor, filter or
driver of the repository or the user runs, no untracked cache, no optional lock, at most 2 seconds, the reading of
the config before it included; null when git did not answer), and the newest activity of a session in it or in a
copy of it. No path. Requests that come while a listing runs share it, so git runs once per folder at a time.

**Who may write.** `Projects.writable(record)` is the one answer, asked at the time of every write and for every
summary, never read from a stored flag: the session's real folder is a registered one whose real path is still
itself and which is still the top of a repository; or a copy that monadd made of a folder that is still registered
(table `session_origins`, by real path); or the folder monadd made for a plain chat. A session of a pull request, a
review session and a closed one never are, nor one whose folder is spelled with `.` or `..`. The summary's
`writable` and `project` come from the same call, and `model` and `effort` from the record.

**A start.** `POST /app/v1/sessions`, declared `device+signature`: the signature covers the whole body, the first
message included. The body is a strict `NewSession`: an extra field (a path, a command, an environment, an MCP
server) is refused. `projectId` absent or null is a plain chat in a new empty folder,
`$MONAD_HOME/worktrees/chat/<session>` (under the worktrees root, where a native session's file tools may work and a
session is untrusted). `backend` must be one the machine offers: `claude-acp`, or `native:<provider>/<model>` for
each model `providers.json` names whose provider it configures, never with a base URL, so a phone never names an
address. `mode` is `interactive`, or `fix` together with `ownCopy` in a registered folder; anything else is
`mode_refused`. A model or effort that the backend is known not to offer is refused before anything is made
(`model_unavailable`, `effort_unavailable`); for Claude what it is known to offer is what it said when it last
started, and what it never said is checked when its vendor starts (below). The start is safe to repeat: `app_starts`
keeps, by device and first message id, the session it made and the SHA-256 of the body; the same body again gives
that session (and sends its first message, which never runs twice), another body under the same id is
`prompt_id_reused`, and a start that failed gives its refusal again. Ten at once wait for the first.

In order: the checks above; the folder (the registered one, its own copy, or a chat's); the device is still paired,
or the folder made is taken back and nothing more happens; in one transaction the session's record, the start's
row and the folder's origin; the audit; the backend's start, whose failure closes the session and is kept as the
start's refusal (`start_failed`, or the option's code); the device once more; the folder, which must still be
writable, and the session, which must still be open (`not_writable`, `session_closed`, kept as the start's refusal);
the first message. The answer is the session's summary. A repeat whose first message never went in (monadd stopped
in between) sends it only where the phone may write now, and answers `not_writable` otherwise.

**Its own copy.** A new git worktree at `$MONAD_HOME/worktrees/<repoKey>/<session>` on a new branch
`monad/<short name>-<six hex digits of the session id>`, the short name from the first line of the first message,
at the folder's current HEAD, made with monad's own git (no hook, fsmonitor, filter or driver runs: files are
checked out as git stores them) and with no install. `monad gc` removes such a copy of a closed session only when
git sees no uncommitted or untracked work in it and no file the repository ignores (which `git worktree remove`
without force would delete), it has no commits that no branch or tag has (those made on a detached HEAD would go with it), and no file is
marked as not to be looked at (skip-worktree, assume-unchanged), with `git worktree remove` without force, and keeps its branch; a review's worktree
goes by force, as before; a chat's folder stays.

**A message.** `POST /app/v1/sessions/:id/prompt {id, text}`, declared `device+signature-in-fix`: the dispatcher asks
the route whether this request must be signed (the session is in fix mode at that moment), right before the
handler, which runs in the same step, so the mode it was judged by is the mode it is taken in. Without the
signature's headers it is refused with `signature_required` (401), so the phone signs and sends it again; a
signature over another session, body or nonce is `signature_invalid`. The handler is told whether the dispatcher
verified a signature, and a message that waits keeps it (`prompt_queue.signed`). A text has at most 256 KB; this route,
the start and the answer to a question, whose denial can carry a text, take a body of 2 MiB, the listener's other
routes 64 KiB, but for the preview of a mixed turn ("Mixed sessions"). The answer comes at once, `{"id", "state"}`, `started` or
`queued`; the turn's result is in the log. The id goes into the log with the prompt as `_meta["monad.sh/promptId"]`
and the device as `_meta["monad.sh/device"]`; the vendor gets neither. Table `app_prompts` notes every id with the
SHA-256 of its text and what became of it, in the transaction of the prompt's append or of the queue's insert, so a
repeat never runs twice, also after a restart: it answers `started`, `queued` or `withdrawn`, and another text under
the same id is `prompt_id_reused`. A repeat of an id the session has is answered also where the phone may no longer
write; a new one needs `writable`.

**The queue.** A message during a turn waits in table `prompt_queue`, at most 20 per session (`queue_full`). When a
turn ends with `end_turn` and nobody cancelled it, the oldest message starts in the same step, so a message that
arrives as the turn ends goes behind the queue. A turn that ends any other way (a cancel, a refusal, an error), and
a restart of monadd, hold the queue (`sessions.queue_held`): it does not go on by itself. It goes on when a person
sends something or takes a waiting message back, also after a restart: a phone's message goes behind the queue,
which starts with its oldest message; a prompt from the command line runs first, and the queue goes on once that
turn has ended well. One sent or taken back after a cancel, while the cancelled turn still ends, is that decision
too, and the queue goes on once the turn has ended. In fix mode only a signed act is the person's decision: the
phone takes a message back without a signature, so there only a signed message lets a held queue go on.

Every waiting message is judged again as it is about to start. One with no signature on record
never starts while the session is in fix mode (it may have waited while the session was interactive), and one in a
folder where the phone may no longer write does not start either (`Projects.writable`, asked then). Either holds
the queue, which the machine stream reports (`held: true`). A client can show the messages waiting for the person,
who takes them back (in fix mode, and then sends a signed message), or has the folder registered again and sends
something. A revoked device's waiting messages are taken back in the step of the revocation, before it answers,
and one that still comes up at its turn is taken back then: the machine stream says each as a change of the queue,
and a repeat of its id answers `withdrawn`.

`GET /app/v1/sessions/:id/queue` answers `{sessionId, held, prompts: [{id, text, queuedAt, deviceId}]}`;
`DELETE .../queue/:promptId` takes one back (`not_queued` once it started) and answers the queue. The machine stream
says every change of a queue at once, as `queue` with `{sessionId, held, prompts: [{id, queuedAt}]}`, also for every
queue that has messages when a stream opens, so a phone sees a held queue there and asks for the texts; the stream
of a log shows a message only once it starts, as its prompt. A close takes every waiting message back. The ACP path
does not queue: a second prompt during a turn is refused as before.

**Reading signature records.** A paired client that sees `queue-signatures-v1` in the machine's capabilities
can request `GET /app/v1/sessions/:id/queue?signatures=true`. This returns the same fields, oldest first, with
a required boolean `signatureRecorded` on each prompt (`QueueWithSignaturesSchema`). It reads `prompt_queue.signed`
alongside that message. A signed retry of the same id does not change the original record. A false value means
there is no signature on record, including for messages stored before the column existed. A true value applies
only to that send. It grants no other permission and does not say that the message can start.

The check runs when a message reaches the front of the queue. The flag cannot explain why a queue is
currently held. Even a queue of signed messages can be held after a cancel. Reading never releases a queue.
The plain GET and successful DELETE keep `QueueSchema`. The snapshot and live `queue` events keep `QueueNewsSchema`.
A client should repeat the opted-in GET on changes and identify messages by session and prompt id. Without the
capability, use plain GET and show signature status as unknown.

**Cancel and close.** `POST .../cancel {}` ends the running turn, every question open in it included, which is settled
as a cancel settles it, in the device's name, and holds the queue. It changes nothing of a closed session, nor of one
whose turn another live monadd runs, but a turn that runs in this one it always stops (below). Since milestone 4 it
needs a session the phone may write to (`not_writable`; for a turn that runs on here in a session that another monadd
closed, one that it could write to before), and a device has ten a minute (`CANCELS_PER_MINUTE`, then 429 `too_many_cancels`): it is not signed,
and in milestone 3b it worked on every session a phone reads, so a stolen token could stop any work, and every
question with it, as often as it liked. `POST .../close {}` is
refused (`not_writable`) where the phone may not write; closing a closed session changes nothing. A close refuses
messages (`session_closed`) from the moment it begins, while the vendor still exits, and a turn that ends after it
leaves the session closed. Both answer the summary.

**Model and effort.** Kept on the record (`sessions.model`, `sessions.effort`) and set again at every start and wake
of the backend, before any prompt. For Claude, through the vendor's own config options: `session/set_config_option`
for `model`, then `effort`, after `session/new` or `session/load` and the mode; a value its options do not offer, or
one it does not take, stops the start (`SessionOptionError`), never replaced by another. They are set again before
every prompt where the vendor changed them on its own (`config_option_update`, after a refusal or a change of its
list of models), which sends nothing when it did not: the model shown is the one that runs, and a value the vendor
no longer offers fails that turn with its reason. Within a turn the vendor can still switch; the next prompt sets it
back. What the vendor offers is
kept in `backend_catalog` and is the machine's list of Claude's models (`backends[].models`, the efforts of each
model the vendor named while it was current). A native session runs the model of its id and has no effort; a start
that names another is refused.

**The idle end.** A vendor process whose session had no turn for 30 minutes (`MONAD_IDLE_END_MS` for tests) is
ended: never during a turn, with a question held or asked, or with a queue that goes on by itself, and never a
native session's, whose background commands live in monadd. The session stays live, its clients and watchers stay,
and its next message starts the vendor again, only once the old one has exited, with its model and effort set again.

**After a crash.** At start, before it serves anything, monadd makes every session that the last monadd left
`running` or `waiting_for_permission` idle, with one `error` event that says so (`{"message", "interrupted": <the
status>}`), which the phone shows as a failed turn, and holds its queued messages. A live runner keeps its turn.
A message goes into the log and its session is `running` in one transaction, so no crash leaves one that counts as
sent without that event.

**Reused process IDs.** Originally `sessions.runner_pid` was the only evidence left when a later daemon
overwrote `monadd.json`. An unrelated process could inherit the ID after a reboot. New ordinary sessions still
write the ID for compatibility. Each file-backed store takes exclusive SQLite locks in private files in
`session-runners/` under monadd's state directory. Each file records its random identity and the pid before
the lock is taken. Rollback journal mode keeps other readers out. Windows uses one file. On POSIX,
closing another descriptor for the same file can release a process's locks, so the store holds two
independent files and requires both to prove release. Keep this directory private to monadd. The locks
assume local SQLite locking and that other code in the process does not open the lock files.

An active status write gets a fresh `session_runners` claim, even for older writers that know only
the pid. A current writer binds that claim to its locks in the same transaction. A store closing
normally removes its unreferenced files. Recovery removes the matching files after clearing the
last abandoned claim. A crash without a recorded claim can leave unused files.

The lock has three answers (`RunnerLock.state`). *Released*, a read of every matching file, proves that the runner
stopped, whatever has its pid now. *Held*, one file that is still locked, proves that it runs, also when something
touched the file. *Unknown*, a file that is missing, replaced, touched or unreadable, proves nothing, and the pid
decides: no process has it, so its monadd is gone; one has it, so the session is left alone. So a monadd that is
gone is recovered from whatever became of its lock files, unless another process took its pid as well, and the
session of a live monadd is never taken: its lock is held, or its pid is alive. A file is known by its random name,
its inode and, on POSIX, the time of its last change; not by its device number, which macOS can give anew at a
restart, the very case that the lock is for. Rows without a lock claim, older ones and those of stores that could
not create one, have only the pid. When `monadd.json` names a live pid, those rows and the native process sweep
wait for a later start.

Recovery rechecks the claim in the transaction that records the interruption, clears the runner and holds
the queue. A cancel of an abandoned turn clears it and holds its queue without contacting the process
that inherited the pid. A delayed cancel cannot clear a new claim. A cancel always reaches the turn that runs in
the monadd that got it, also when another monadd on the same state directory (which is not supported, and which
nothing refuses) has written the session's row since, or closed the session; neither that cancel nor the end of that
turn clears the other's claim or opens the session again.

**Who did it.** Every start, message, withdrawal, cancel and close goes into the device audit (`app_audit`) with
the device and the session; a message also carries its device in its prompt's `_meta`. A revoked device's requests
in flight are refused when its body has arrived, a start checks the device again before the session's record and
before its first message, and its waiting messages never run (above).

**An older monad on the same state directory.** The database opens both ways. But the `monad gc` of `1602c05` knows
nothing of copies and chats: it takes `worktrees/chat` for a repository and a copy for a review's worktree, so on a
state directory this version wrote it would remove by force the copies and chat folders of closed sessions older
than its cutoff, work in them included (branches stay). Do not run an older `monad gc` there.

**Where this departs from the milestone's contract**, each a reading where the contract left room, or where it
could not work as written:

- A folder spelled with `.` or `..` is refused rather than resolved, since Bun resolves `..` before links.
- The backend id of Claude is `claude-acp`, as the phone's code names it, not `claude`.
- A chat's folder is under monad's worktrees root, not beside it, because a native session's file tools refuse
  monad's state directory except a worktree there.
- A copy's branch has six hex digits of the session id after its short name, so two copies of one title never
  share a branch.
- Withdrawing a message needs `writable`, as closing does, and since milestone 4 a cancel.
- A start that fails at the backend closes the session it made, and repeats get the same refusal.
- The queue goes on when a person sends something or takes a waiting message back; there is no route to release it
  otherwise. In fix mode a withdrawal, which the phone does not sign, does not release it: a signed message does.
- A prompt from the command line on a held queue runs first; the queue goes on once its turn has ended well.

## Questions (milestone 4)

A question reaches everyone: the command line or editor that is attached is asked as before, and every paired phone
can read it and answer it, signed. The first answer counts, whoever gives it, and the others learn whose it was. The
shapes are in `packages/protocol/src/app-questions.ts`, named as the phone's `Shapes.swift` names them (`Question`,
`QuestionCard`, `Answer`, `AnswerReceipt`), and a test compares them with that file.

**A question of its own.** The policy (`packages/engine/src/policy.ts`) routes a permission request to one attached
client at a time, or holds it; that stays as it is. Beside it, every request has a key, a random UUID that never comes
again, also after a restart, which monadd puts into the request's `_meta["monad.sh/questionKey"]`: so it stands in the
log's `permission_requested` and in the request a client gets. `questions()` lists every open one, asked or held,
Claude's and the native loop's; `answer(key, optionId, by)` settles one through the same private `settle` that a
client's answer goes through, so there is one place where a question ends by an answer, and the first one there wins.
An answer by key can only be one that the request offers, under an id that names one option, of the kind `allow_once`
or `reject_once`. A phone is never asked: it reads, so one that goes away changes nothing.

**The list.** `GET /app/v1/permissions` answers `{"questions": [...]}`, oldest first, of every session, also of one
outside the registered folders (reading is what a paired phone may do). Each has `key`, `sessionId`, `sessionTitle`,
`seq` and `askedAt` (of its `permission_requested`), `card` and `nonce`.

**The card** is a JSON text, and that text, byte for byte, is what the phone shows and what an answer is about.
`questionCard` (`apps/daemon/src/app/card.ts`) makes it from the request, the session's folder and where the files of the
call are on the disk, and of nothing else, so the same question gives the same text for as long as its files are where
they were. It is made once, when somebody first reads the question, and kept with it until it is settled, or until a yes
finds a file somewhere else (below), so a phone that lists again and again costs no more than the sending. Its fields are those the phone
knows, no other, because the phone allows nothing on a card that has a field it cannot show:

| Field | What |
|---|---|
| `title`, `kind` | the agent's own; after the title, as JSON, any argument that has no other place (`Bash {"run_in_background":true}`, `Edit a.ts {"replace_all":true}`), and the server of an MCP tool that is not monad's own, with where it comes from (`{"mcpServer":{"name":"tracker","source":"project"}}`), because a repository can name its server as it likes. In the title too: where a file really is that is somewhere else than its path says (`Write NOTES.md -> /home/a/.zshrc`) |
| `tool` | the tool's name, where every field that names it agrees (`permissionToolNameTrusted`); without one the card lacks "which tool asks" |
| `command` | the command of a shell call; the plan of a plan approval; for any other call without a change, its arguments as JSON |
| `folder` | the session's folder, as `asked -> real` when a link stands in its place, because it can lead to another project by then; a yes looks at it again. Not where a command runs: a `cd` of an earlier one can have left Claude's shell somewhere else (section "What this does not protect against") |
| `reason` | what the agent says it is for, and any text of the call that is not on the card yet |
| `changes` | the diffs of the call, or, for monad's own file tools, the change that their arguments describe |
| `paths` | the places it names |
| `choices` | every option with its kind, in the agent's order, "always" too: the phone shows no button for it |
| `cut` | the card is a part of the question |
| `missing` | what is not on it, in words |

Texts go out exactly: an invisible or a bidirectional character stays, and the phone makes it visible. A card holds
at most 256 KB. A larger one is cut, its texts and lists, never the id of a choice, and says `cut` and how many
characters and entries are gone. Arguments are on lines of their own down to 16 levels, and on one line past that,
because the indentation of deep ones grows with the square of the depth. A card that cannot be made at all is one that
says so in `missing`, and hides no other question. `missing` alone says that the question holds something a card has no
place for (a picture, a name of the tool that disagrees with itself, half of a character), or lacks what it is about.
ACP lets an agent leave out everything of a tool call but its id, and a title is only the agent's word for it. So a card
lacks something when

- no name says which tool asks;
- it is about a command and has none. A call is of a kind when it says so or when its tool is known to be: Claude's `Bash`
  is a command whatever the kind says, also when a diff stands beside it;
- it deletes or moves and has no arguments, or edits and has neither arguments nor a change;
- it goes on with a plan and has no text of one;
- it says nothing of its arguments, whatever its kind. Only the diff of a known file editor stands in for them;
- it says that it has none (`{}`, `[]`) and is about something to read, to search or to fetch. From any other tool that is
  an answer, as `EnterPlanMode` and `run_checks` give it, and the card is whole.

It also says what monad could not read. The ACP SDK leaves out an entry or a field that it cannot read or does not know,
without a word, so `acp-client.ts` keeps a permission request as it was sent, compares it with what the SDK made of it,
and puts what is gone, by its name, into its `_meta["monad.sh/unread"]`, in the log too: of the call, its content, its
places, the choices and the request itself. A card that was cut, or that says `missing`, cannot be allowed from a phone,
and can be denied.

**Where a file is.** A repository can commit a link, and an edit through it lands outside the folder, while the agent
names a file inside. So every file that a call names as a change or a place is looked up (`resolvePhysicalPath`,
`containment.ts`), as monad's own loop does, and one that is somewhere else than its path says has its real place in the
title. A change whose file monad cannot place (a link to nothing, a relative path or one with `~`, which Claude's tools
resolve their own way, more than 10,000 parts of paths in one call) lacks "where it leads". A link can change while the
question waits, so a yes looks again.

**The numbers.** The nonce of a question (`NonceBook`) is bound to the device, to that question and, through the signed
text, to the machine. It lives 15 minutes, because a person reads first, and is spent by any use. No other number
answers a question, one of `POST /app/v1/challenge` included, and it signs nothing else. Every list and every stream
gives a new one; a device holds four for each open question, the newest, so a phone that lists again and again makes
nothing grow, and pushes none of its other numbers out.

**The answer.** `POST /app/v1/sessions/:id/permissions/:key {"choiceId", "cardSha256", "note"?}`. The signature is the
one of every signed request, so what it covers is, line by line: `monad-app-v1`, `POST`, the path with the session's id
and the question's key, the machine id, the device id, the number of that question, and the SHA-256 of the body, which
holds the choice, the SHA-256 of the card and the note. In this order, in one step with nothing in between:

1. The key must be one that waits, or was settled lately, in that session: otherwise 410 `question_gone`. After a
   restart of monadd that is every question from before.
2. The signature (401 `signature_invalid`), and its number (401 `nonce_refused`), which is told apart, so that the
   phone shows the question again rather than asking for a second fingerprint over the same number.
3. Settled already: 200 with `{"accepted": false, "by"}`. `accepted` is true when it was this device, with this choice
   and with these words, if it carries any: a denial whose words went nowhere is never said to have counted.
4. `Projects.writable`, asked now: 403 `not_writable`.
5. The SHA-256 is compared with that of the card of the question that waits: another one is 409 `card_changed`.
6. The choice: not on the card, or an id that names two: 400 `choice_unknown`. Of a kind "always": 403
   `always_refused`. A yes to a card that is cut or lacks something, or a kind monad does not know: 403
   `needs_computer`. A note with a yes: 400 `invalid_request`. A note that cannot become a message, because 20 wait
   (409 `queue_full`) or the session is being closed (409 `session_closed`): the whole answer is refused. A yes when a
   file of the card is somewhere else by now: 409 `card_changed`, and the next list has the new card. A no counts then too.
7. The audit (`question_answered`: device, session, question, its number in the log, choice, kind, the card's hash),
   then the policy. An answer that changed nothing is in the audit too (`answer_refused`, with why). Those refused in
   steps 1 and 2, or for a body that is no answer, get at most ten rows a minute for a device, because a token alone can
   send them.

The answer is `{"accepted": true, "by": "this"}`. The same signed request again, its number and signature the same,
gets the answer it got, a refusal or a failure included, and does nothing: the reply is kept with the spent number for
15 minutes, at most 32 for a device. A revoked device gets 401 before any of this, also when it was revoked while its answer was
on its way.

**A denial with words.** The note goes to the session as a message of that device, as if it had sent it signed: with an
id of its own, exactly once, behind the messages that wait already, also in fix mode. An agent can end its turn over a
denial (`claude-agent-acp` does for a plan), and a turn that ends so holds the queue; not after a denial with words,
which are the person's decision about how to go on, for as long as the words of any denial of that turn wait: once all
are taken back, the end of the turn holds the rest as any other. A cancel after it still holds. When its words could not go, the whole
answer is refused (step 6), so that the person knows before anything is denied, and can deny without them. If monad
fails to write them down after the denial, the answer is 500, and the audit has both.

**The machine stream** says `question` with a `Question` as one is asked, `question-settled` with `{"key", "by"}` as it is
settled, and every open question when a stream opens, after `hello`, the sessions and the queues. Those that were
there are sent one by one as the connection has room and do not count against the stream's 1 MiB, because five cards
can be larger than that; what comes meanwhile waits behind them. The session's summary (`openQuestions`, `state`)
follows.

**Who answered**, wherever it is said:

| By whom | `permission_resolved.by` | `AnswerReceipt.by`, `question-settled.by` |
|---|---|---|
| a person at the computer, by an answer, a cancel or a close | `human` | `computer` |
| a paired device, by an answer, a cancel or a close | its name, with `deviceId` | its name; `this` in a receipt to itself |
| nobody: the agent took it back, or its process ended, also when monad stopped it or was itself stopped | `agent`, with `message` | `null` |
| a policy of monad's | `policy:interactive`, `policy:review`, `policy:fix` | never asked |

The contract has `computer` in the log as well. The log keeps `human`, which it has said since the first version and
which the tests of held questions pin; the phone reads both as the computer. A device whose name is one of these words,
in any case, is written `phone "computer"`, and `deviceId` says which it was whatever its name.
`permission_resolved` also carries `requestSeq`, the number of the request it resolves, because two requests can
name one tool call. The one exception, for the same tests: a cancel at the computer, which settles every question of
the session at once, has it only where its tool call does not name one question.

**A window that still shows it.** When somebody else settles a question, monadd sends each client that was asked
`_monad.sh/question_settled` (`{sessionId, questionKey, by, optionId?, message?}`) and cancels its request the way ACP has
it, with `$/cancel_request`. monad's command line takes the question off the screen, says "answered by Pocket: No", and
goes on; a key pressed within 0.7 seconds of that is not taken as the answer to the next question. When its own answer
was the later one it says so. An editor gets the cancelled request, which is what the protocol offers.

**When nobody waits for the answer.** A vendor that takes its request back (`$/cancel_request`, as `claude-agent-acp` does
when Claude Code aborts a call) or whose process ends settles its questions as cancelled at once, and everyone is
told; so does a native turn that ends. Only the questions of that process: another one's stay. A session that waited for
one of them between turns is idle again, also when it was monad that stopped the agent. This closes the two
findings that the held questions had left open (docs/status.md).

**Not there:** an answer for good, a rule, an allow list, a change of the session's mode. The routes take a choice for
once and nothing else. A yes to a plan of Claude's is such a choice (`exit-plan-default`, "Yes, manually approve
edits"), and it ends the plan mode that Claude had gone into: Claude is back in the mode that monad sets for an
interactive session, where every edit and command is asked about. The other yeses of a plan, which leave edits or
everything unasked, are of the kind "always" and refused. Should an agent take a yes for more than that, monad sets the
session's mode again, as for a yes at the computer (`vendorModeAllowed`).

**Where this departs from the milestone's contract:**

- The card is not made again for each answer: it is the one that the open question has, made once from it (above). The
  request cannot change while it waits, and a card made twice costs twice. Where its files are can, so that is looked up
  again for a yes.
- `by` in the log is `human` for the computer, and a cancel there mostly has no `requestSeq` (above).
- A question that is settled already is answered 200 with `accepted: false`, not refused with an error: the phone reads
  who was first from the receipt.
- The phone's code asks `POST /app/v1/challenge` for a number once a question's is used up, and signs again. By the
  contract such a number answers no question, so that second try is refused (`nonce_refused`), the phone lists again,
  and the person answers with the number of the new list.

## Mixed sessions (opt-in, record 0015)

The owner decided on 2026-12-20 that the app switches models inside one session and hands chosen text from one to
another. What goes to a model, who confirms it and what is never shared is record 0015's; this is what the door
adds for it (`apps/daemon/src/app/mixed.ts`).

**The opt-in.** The seven routes of the second table above exist only while monadd runs with `MONAD_APP_MIXED=1`
(exactly "1") in its environment, and the machine then lists `mixed-v1`. Otherwise they are 404 like everything
else. The opt-in is the owner's, for the computer: it counts for every paired phone, also one paired before.

**What a phone can reach with it.** The destinations are the names in the owner's `mixedModels`. A phone names one
and never an address, as with `backends`; unlike there, the owner may have given a name a base URL of its own, and a
name is not in the machine's `backends`. A phone can send text it writes, and answers of its own mixed sessions, to
every one of them, hosted ones included. A name that cannot be used is not in the phone's list, and no reason is given.

**Signatures.** Every POST is `device+signature`, since each spends the owner's money or ends a turn; the GETs need
the token. The signature covers the method, the path with the session's id, and the SHA-256 of the body, whose fields
are all of these and no other (strict schemas in `packages/protocol/src/mixed.ts`):

| Route | Signed fields |
|---|---|
| start | `projectId`, or nothing |
| preview | `destination`, `role`, `text`, and at most one of `context` (literal text) and `shareTurn` (the number of an answer in this session) |
| confirm | `confirmation` (the reference of one preview, once), `previewSha256` (over the exact bytes of the preview's answer) |
| cancel | `promptSeq` (the turn's prompt; an older number stops nothing) |

**The body limit.** A preview takes 300,000 bytes: its two texts have at most 24,000 characters each, and JSON can
write one as six bytes. The other three take the listener's 64 KiB.

**Isolation.** A session belongs to the device that made it, checked at every route; another phone's, and one made at
the computer, are 404. None of them is in `GET /app/v1/sessions`, the machine stream or the search. A revocation, or a
new token, drops the phone's previews and stops its turns, and the pairing is checked once more right before a turn
goes out and before its answer is kept. A new pairing is a new device and cannot open the old one's.

**Answers.** A start 201 with the id, a preview 200, a confirmation 202 with the prompt's number (the turn runs on, and
the log has its result), a cancel 200. Refusals: `mixed_busy` 409, `mixed_unavailable` 503, `mixed_preview_limit` 429,
`mixed_provider_failed` 502, `project_unavailable`. Starts, confirmations and stops are in the device audit with the
session and the prompt's number, never a text; a confirmation that cannot be audited is not sent.

## The command line (`monad device`)

- **`expose`** publishes the app listener with `tailscale serve --bg --https=7443 http://127.0.0.1:<app port>`
  and saves `https://<machine>.<tailnet>.ts.net:7443` in `app.json`. Port 7443 because Funnel can carry only
  443, 8443 and 10000 to the internet. Before it asks (y/N, or `--yes`) it checks what it can see: Tailscale
  running, a MagicDNS name, the name among the tailnet's certificate domains (otherwise it names the admin
  console's DNS page, where HTTPS certificates are switched on), Funnel off for 7443, and 7443 free or
  already forwarding to the app port. Then it prints the command, runs it on the terminal so that whatever
  tailscale says or asks is seen, saves the address, and fetches it once: the first connection waits while
  Tailscale gets the certificate, which took 36 seconds when measured. It never runs `tailscale cert` or
  `funnel`. `unexpose` runs `tailscale serve --https=7443 off` only when that port forwards to 127.0.0.1,
  leaves any other serve alone, and removes the address; paired phones stay paired.
- **`pair`** needs a terminal on stdin and stdout, opens a pairing through the master listener, draws the
  link as a QR code with the link under it and the minutes left, and reads the pairing's state every
  second. Once a phone has asked, it shows the phone's name (control characters as text) and asks for the
  six digits; it never prints digits. A wrong entry says how many are left. Ctrl-C at any point cancels the
  pairing (exit 130). When another pairing is open it says until when, and cancels it only after a yes.
  `--name` puts the name the phone shows for this computer into `app.json`.
- **The code** (`apps/cli/src/qr.ts`) is an encoder of monad's own, byte mode, level L, or M when the link
  fits the same version, versions 1 to 40. A typical link (about 200 bytes) is version 9: 53 modules, 61
  columns with the standard quiet zone of four, 31 lines in half blocks. In a narrower window the quiet
  zone shrinks to two, and below that only the link is printed. It is drawn black on white from the fixed
  part of the 256-colour palette, so a dark theme does not invert it. While it was written it matched
  python-qrcode module by module in 640 cases (48 random pairing links at every mask, and every version at L
  and M) and segno wherever segno pads by the standard (segno adds a zero codeword after the terminator on
  a byte boundary, which decoders ignore); zxing-cpp decoded its drawings of 24 links, rendered as terminal
  cells of five shapes on a dark surround. The repository keeps eight python-qrcode matrices as fixtures.
- **`list`** and **`revoke <name or id>`**: a name two phones share is asked about, and refused without a
  terminal, with the ids listed.

## What was rejected

- **Publishing the master listener** through `tailscale serve`: shutdown, reviews with trust and any working
  directory would sit behind a token on the tailnet.
- **Binding the tailnet address:** plain http, a token in clear on a network that may not be the tailnet when
  Tailscale is off, a firewall rule on Windows, and a failure when monadd starts before Tailscale.
- **Tailscale's identity headers as authentication:** any local program can write them, and they name the user,
  not the device, while every device of one person has the same login.
- **Answering "y/N" on the computer** instead of typing the digits: a careless yes lets the wrong phone in, and
  when someone else took the code, the computer would show that person's digits.
- **A token for whoever holds the pairing id and secret:** anyone with a photo of the code and a way into the
  tailnet could collect it after the person confirmed. The token goes to the key the digits came from.
- **Keeping the token in memory for a repeat**, and **a key derivation over the token**: see above.
- **Refusing everything unknown with 401 or 403:** the 404 for routes that do not exist is the same for
  everyone, with or without a token, and says nothing.
- **App Attest** to prove the key is in the Secure Enclave: not in this milestone; see below.

## What this does not protect against

- **A program that runs as the user on the computer.** It can read the daemon token, which already opens
  everything, open a pairing through the master listener, write Tailscale's headers on loopback, claim a key
  kind, and confirm digits it computed itself. The door neither widens nor closes that limit of record 0009.
  The person who types the digits is the lock against everyone else, which is why only the person, never an
  agent, confirms a pairing on a real monadd.
- **The key kind is the app's word.** monadd cannot tell a key in the Secure Enclave from one in memory that
  says so; only test mode accepts one that says "software". A later App Attest check would close this.
- **Anyone in the tailnet reaches the port.** Every device of the same Tailscale user has the same login, so
  the token (and for D4 routes, the key) is the whole barrier; the login filter keeps out other users, tagged
  devices and Funnel. A tailnet rule that limits the port to the phone is the owner's to add.
- **Whoever sees the code** has the secret for five minutes. They can take the pairing first, which the person
  notices (the phone says "used", the digits do not fit), but they cannot complete it.
- **A slow sender of headers.** Bun 1.3.10's `node:http` applies neither `headersTimeout` nor `requestTimeout`
  (measured); it closes a connection whose headers stall after about 10 idle seconds. monad's own 10 second
  limit covers a body it reads, and a refusal before the body closes the connection. The master listener
  does neither: a local program can keep a refused request's body trickling there. The app listener's only
  client in practice is `tailscale serve` on the same computer.
- **Timing of the token check.** The hashes compare in constant time, but a known device id costs a row read
  that an unknown one does not. A device id says nothing without its 32 random bytes.
- **The failure limit is shared.** A flood of wrong tokens makes the phone's own failing requests wait; its
  valid ones are always served.
- **Whoever holds the port.** The phone does not authenticate monadd: whatever listens on the app port
  on 127.0.0.1 gets what `tailscale serve` forwards, the device token and the Tailscale login included.
  While monadd's door is up nobody else can bind the port (measured), but while monadd is stopped, before
  it starts, or while the port is taken (monadd then only logs it and tries again), another program,
  another user's included, can hold it and collect a phone's token, and later use it on loopback against
  the real door. A machine key that the phone learns at pairing and that signs monadd's answers would
  close this. It is still open, and comes before a build of the phone's app is given out (docs/status.md).
- **Test mode's refusal follows HOME.** The default state directory is judged by the home directory, and
  Bun's `os.homedir()` and `os.userInfo().homedir` both follow `HOME` (measured on 1.3.10). A monadd started
  with `HOME` elsewhere, `MONAD_HOME` at the real `~/.monad` and `MONAD_APP_TEST=1` is not refused. Setting
  all three takes someone who can run any program as the user anyway; the refusal is against accidents.
- **The machine's name.** An HTTPS certificate from `tailscale serve` puts the machine's name in the public
  Certificate Transparency logs for good. Nothing in monadd switches that on; `monad device expose` does,
  only when the owner runs it, and says so before it asks.
- **An agent at the computer's terminal.** `monad device pair` needs a terminal on stdin and stdout, which
  neither kind of session gives the commands it runs (a native session's shell has no stdin at all), but a
  program can make a pseudo terminal. A refusal inside a session was asked for and is not built: monad puts
  nothing in a session's environment that says so (the vendor gets `HOME`, `PATH`, `CLAUDE_AGENT_LOGS` and
  git settings; the native shell a short list and `TERM=dumb`), and a variable added for it could be
  removed by the agent it is meant to stop. The person who types the digits stays the lock.

- **What the agent says about itself.** A card shows the request as the agent sent it. A title or a reason can mislead,
  and a command can do more than it seems to; the command, the change and the arguments are what runs. A write that
  replaces a file is shown as the agent sends it, which for Claude is the new text without the old.
- **Where a command runs.** `folder` is the session's folder. Claude's shell stays where its last `cd` left it, and its
  request does not say where that is, so `rm -rf ./*` can be about another folder than the one on the card. The
  computer's own prompt says nothing of it either. The same goes for a session that was started through a link which
  leads somewhere else since: its new cards name the new place, and Claude's process still stands in the old one.
- **What is looked up on the disk, and when.** The changes and places of a call are; a path inside a command or among the
  arguments of an MCP tool is not. A yes is checked against the disk as it is given. Whoever can change the folder in the
  moment between that and the agent's write can still move the file; monad's own loop looks once more before it writes,
  Claude's tools are not monad's.
  monad looks in its one thread, and with a limit on the number of paths but not on the time: a file on a network mount
  whose server is gone can stop monadd until the system gives up. A file on a Windows network share or in WSL cannot be
  placed, so a change there can be allowed at the computer only.
- **Numbers of more than 53 bits.** monad reads the agent's JSON as JavaScript does, so a card, and the log, can have
  9007199254740992 where 9007199254740993 was sent, and null for 1e400. Claude's adapter and monad's own loop run in
  JavaScript and round before they ask, so what they show is what runs.
- **A stolen token can get in the way of answers.** Whoever has it without the phone's key answers nothing. But the
  numbers of a question and the ten cancels a minute belong to the device, which the thief passes for: listing again
  and again pushes out the number that the phone is about to sign (`nonce_refused`, and the phone lists again), and
  cancels use up the minute. Nothing is allowed by it, the computer answers as always, and `monad device revoke` ends
  it.
- **A registered folder is the person's own code.** A session a phone starts directly in it is trusted, as `monad run`
  there would be: the vendor loads the folder's own settings, hooks and `.mcp.json`. A copy and a chat are untrusted.
  A phone with a token can send messages to such interactive sessions, which then run only what needs no question
  (D4).
- **A token reads everything** (milestone 3a). A paired phone, or whoever holds its token, reads every session
  whole: what was said, every command with its output, the files the agent read, also of sessions outside the
  folders a phone may write to. That is D4's line, a stolen token can read, and why the token is kept only in
  the phone's Keychain.
- **The last line is redacted as a title is**, with the index's limits (decision record 0012): a secret that no
  pattern knows and that does not look random, a token cut in two by a line break, and here also one whose
  start the 8 KiB window cuts off.
- **The 1 MiB of back-pressure counts what waits in monadd**, not what the system's buffers and `tailscale serve`
  hold beyond it.

## Facts this rests on (Bun 1.3.10, measured; those of milestone 3a also on 1.3.14)

- With two Host headers, `req.headers.host` is the last one (node keeps the first), so Host is read from
  `rawHeaders` and two are refused.
- An absolute-form target arrives as `req.url` beginning with `http://`; Bun's and node's clients collapse
  `//` and resolve `..` before sending, so tests of such targets use raw sockets.
- A server-sent event stream that writes nothing for 15 seconds stays open; a connection whose headers stall
  is closed after about 10 seconds; `res` emits no `close` when the peer dies, the socket does.
- Once a request's body has been read, the socket emits no `close` when the peer goes away, and stays
  `destroyed: false`. So a GET's body is never read (a GET that carries one is refused), and a stream, which
  is a GET, still learns that its phone is gone. The cap of 4 streams per device bounds what a missed close
  could leave behind.
- Destroying the request of a body nobody read leaves its connection open; destroying the socket closes it.
- A request with `Upgrade` or the method `CONNECT` goes to the server's `upgrade` or `connect` event and never
  to the request handler; with no listener for the event, an Upgrade request's socket stays open until the
  client leaves. Bytes written to that socket are not delivered, so it is closed without an answer.
- `node:crypto` verifies P-256 signatures in IEEE P1363 form (`dsaEncoding: "ieee-p1363"`) from an SPKI key,
  and refuses an off-curve point.
- A response's `writableLength` grows once the peer stops reading and the system's buffers are full (about
  800 KB on macOS), and `drain` comes as the peer reads, also after writes that returned true.
- Bun's `node:http` client keeps reading its socket when its response is paused, so a test of a phone that
  stops reading uses a socket of its own; a paused socket hears of the other side's close only once it reads.
- `JSON.stringify` writes a lone surrogate as an escape, `\ud800`, which decodes to the half again.

## Tests

- `packages/protocol/test/app.test.ts`: the vectors (text, hash, signatures, digits, keys, tokens, names),
  the address, the link, the pair request.
- `packages/engine/test/devices.test.ts`, `app-config.test.ts`, `master-guard.test.ts`.
- `apps/daemon/test/app-units.test.ts` (filters, nonces, limiter, signatures, connections, test mode),
  `app-pairing.test.ts` (every pairing rule on a hand-moved clock, expiry included),
  `app-server.test.ts` (the listener in process on a real socket: the route table, 404s, filters, Upgrade and
  CONNECT, limits, slow and large bodies, a refusal that leaves a body unread, streams, revocation in flight,
  the token's one repeat, a signed device route, a handler that fails later, when the listener runs, the
  taken port).
- `apps/daemon/test/app-door.test.ts`: a real monadd with `--app-port 0`, a temporary `MONAD_HOME` and test
  mode, and test phones (`apps/daemon/test/fixtures/test-phone.ts`, a phone with a software key for later
  milestones): the whole pairing, a second phone racing for the code, a token asked for early and by another
  key, replayed and foreign nonces, signatures over another path, body, query or machine, wrong digits three
  times, five wrong secrets, a revoked device with a stream open, the last device leaving and the listener
  closing, the port taken, the refusal of test mode in the default state directory.
- Milestone 3a: `packages/engine/test/session-summary.test.ts` (the last line, the summary the same whenever
  monad stopped, a summary that cannot be written, the list's order and pages, the marks, a database of
  milestone 2 opened and used by milestone 2 again, the cost of a list of 200 sessions), `pages.test.ts` (the
  joining, pages from the end back put together equal to the log joined the same way, turns of 3,000 tool calls
  and of 8 MB, the first page of 40,000 chunks), `session-watch.test.ts` (watch and observe),
  `packages/protocol/test/app-sessions.test.ts` (the shapes against the phone's field names, the queries),
  `apps/daemon/test/app-units.test.ts` (the matcher and the query), `app-reading.test.ts` (every route; a phone
  cut at random places, inside frames too, 50 times during a reply of 6,000 chunks, that ends with exactly the
  log; two phones at once; a phone that stops reading; a closed session; a backend that dies; the caps; the
  machine stream's rate) and `app-reading-monadd.test.ts` (a real monadd and the fake agent: a long reply read
  with cuts across a restart of monadd, and the next turn live).
- Milestone 3b: `packages/engine/test/session-writing.test.ts` (ids that never run twice, ten at once and after a
  restart; the queue, its hold after a cancel, a failure and a restart; a message as a turn ends; the idle end racing
  a message and with a watcher; the states after a crash; a database of 1602c05 opened by this version and back),
  `projects.test.ts` (registration by real path, links, `..`, Windows short names on a fake file system, who may
  write, a repository whose config, hooks, fsmonitor, textconv and filters would leave a mark, copies and gc),
  `packages/backends/test/session-model.test.ts` (model and effort at every start and restore, refused values),
  `apps/daemon/test/app-writing.test.ts` (every new route, each wrong kind of authentication, fix mode without a
  signature, for another session and with a mode that changes in between, a revoked device's start in flight),
  `app-writing-monadd.test.ts` (a real monadd and the fake agent: the idle end and the wake, a crash in a turn with a
  queue), `apps/cli/test/project.test.ts`, `packages/protocol/test/app-writing.test.ts` (the shapes against the
  phone's field names).
- Milestone 4: `packages/engine/test/open-questions.test.ts` (the keys, the list, an answer by key in every order with
  a terminal and two phones, who is told, a vendor that takes a question back, ends or is stopped, a cancel, a close, the
  words of a denial, a log of e618a9e and back), `packages/backends/test/withdrawn-questions.test.ts` (the same with the
  fake agent's own process, also when a child of it holds its output), `packages/backends/test/native/acp.test.ts` (a
  native turn that ends while it asks), `packages/protocol/test/app-questions.test.ts` (the shapes against `Shapes.swift`),
  `apps/daemon/test/app-card.test.ts` (every kind of call, deep arguments, links, what is missing, what is cut),
  `app-card-tools.test.ts` (every tool of the pinned Claude adapter, through its own code and over the wire, and of the
  native loop: whole),
  `app-units.test.ts` (the numbers of questions, the kept replies), `app-questions.test.ts` (both routes and the stream: the orders of answering, 20
  races, another card, another question's, session's, device's or machine's signature, replays, a restart, a
  revocation and a folder removed in between, "always", cut cards, notes in both modes, the cancel's limit),
  `app-questions-monadd.test.ts` (a real monadd, the fake agent, a client and two phones, calls that monad cannot read
  whole, a vendor killed, a monadd killed or stopped), `apps/cli/test/client.test.ts`, `question-elsewhere.test.ts` and `native-run.test.ts` (the command line that
  drops a question).
- Mixed sessions: `apps/daemon/test/app-server.test.ts` (the seven routes with their authentication and body limit,
  each POST without a signature, one phone from another, a revocation and a new token during a turn, a confirmation
  over a changed preview); the rest is listed in record 0015.
- `apps/cli/test/qr.test.ts`: the encoder against python-qrcode's matrices, its choices, the drawing read
  back module by module.
- `apps/cli/test/device-expose.test.ts`: `expose` and `unexpose` against a fake tailscale program
  (`fixtures/fake-tailscale.ts`), never the real one: the y/N, the exact serve command, the saved address,
  certificates off, Funnel on, the port taken, a failed serve, and where tailscale is looked for.
- `apps/cli/test/device-pair.test.ts`: `pair`, `list` and `revoke` against a real monadd in test mode with
  test phones (the code, the minutes, a wrong entry, the digits never printed, Ctrl-C while waiting and at
  the digits, an open pairing kept or replaced, a narrow window, two phones of one name), and the endings a
  real monadd cannot be hurried into on a scripted one.

## Revisit when

- the phone changes a session's model or effort (milestone 5): the route is declared here, and `set_config_option` is
  measured during a turn;
- Bun resolves `..` after links in `realpathSync.native`, or the phone needs a folder spelled with one;

- another route needs a signature: it is declared with its kind, and its signed fields are written down here;
- the phone's card gets a field for arguments, or for text that is not the agent's reason: then they leave the title
  and the command; the phone knows a card's fields one by one, so its app has to come first;
- an adapter newer than 0.117.1 is pinned: which fields a permission request has, and which are texts;
- an agent that is not JavaScript is added: a number that monad cannot hold is then `missing`;
- App Attest is added, or a key kind other than the two;
- Bun applies `headersTimeout`, or the listener gets a client other than `tailscale serve`;
- Tailscale changes what `serve` adds or strips (`Tailscale-User-Login`, `Tailscale-Funnel-Request`, Host),
  its command line (`serve --bg --https=<port> <target>`, `serve --https=<port> off`), or the JSON of
  `status --json` (`Self.DNSName`, `CertDomains`) and `serve status --json` (`TCP`, `Web`, `AllowFunnel`,
  `Foreground`) that `monad device expose` reads. The fake in the tests copies their shape as of
  Tailscale 1.106; the serve commands themselves were never run here.
