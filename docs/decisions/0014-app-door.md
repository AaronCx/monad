# 0014: The app door: a listener of its own, a proof on both sides, and signed approvals

Date: 2026-12-16, with what a phone reads added on 2026-12-17 (milestone 3a, "Reading"), what it writes the same
day (milestone 3b, "Writing"), on 2026-12-21 the questions it answers (milestone 4, "Questions") and the opt-in
routes of mixed sessions ("Mixed sessions"), on 2026-12-22 how both sides prove themselves ("Proof on both sides")
and the folders that a phone picks by itself ("Folders of an area"), and on 2027-01-01 the minute behind the last phone
("The door")
Status: accepted. Both sides are built, and a real phone has been paired with a monadd in daily use since 2026-12-26
Context: the phone app, milestone 2 ("the door and the keys"). Records 0010, 0012 and 0013 are on other branches;
0013, the first phone app's, named `tailscale serve` as the route and left the scoped token open. This answers it.
Milestone 3a fills the door with what a paired phone reads: the section "Reading" below. Milestone 3b adds what it
writes: the section "Writing". Milestone 4 adds the questions of every session and a signed answer to one: the
section "Questions". Mixed sessions (record 0015) add seven routes that exist only when the owner opts in: the
section "Mixed sessions". Until 2026-12-22 a phone showed a token that monadd had given it, and knew nothing of who
answered. "Proof on both sides" replaced that before any phone was paired; what of it was given up is in "What was
rejected".

## Question

A phone is to reach the coding sessions of a computer it does not sit next to: see them, and later answer a
session's questions, start sessions and change models. Until this record monadd had one listener, on 127.0.0.1, and
one credential, the daemon token, which opens everything: shutdown, reviews with trust, any working directory,
every session. How does a phone get in, through what, with what, and what can it never reach?

## Decisions

Four decisions frame this record. Each is expensive to change later.

- **D1. The app speaks a small API of its own,** plain JSON requests and one event stream, not raw ACP. In ACP a
  permission question belongs to one live connection, and a phone operating system cuts every connection soon
  after the app leaves the screen; ACP also replays a whole session at every reconnect. The content the stream
  carries (milestone 3) is monad's event log as it is stored, so nothing is translated twice. ACP stays for
  the command line and editors. This departs on purpose from the earlier plan to reach the phone "over the
  same protocol".
- **D2. Phones get a door of their own:** a second listener in monadd, also bound to 127.0.0.1, that has only
  the routes a phone may use, and that `tailscale serve` publishes over HTTPS inside the tailnet. The master
  listener stays on loopback with everything else and is never published. A route that does not exist on the
  door cannot be reached through it, whatever a check gets wrong, and the daemon token never leaves the
  computer. Since 2026-12-30 the person can also open a TLS door for the home network in front of the same routes,
  and have monadd call a relay of theirs that leads to such a door on loopback (record 0023).
- **D3. Two keys per phone and computer, and no token.** The phone makes them for one pairing: a request key, which
  signs every request, and an approval key (D4). The computer stores their public halves, so monad's database holds
  nothing that opens a door. The computer has two keys of its own, which the phone learns from the pairing's code: with
  them every answer is signed, and what both sides say is sealed. So nothing that a phone sends opens the door a second
  time, and an answer that monadd did not make counts for nothing. A lost phone is one command per computer.
- **D4. What can change the computer needs a signature by a key that cannot leave the phone** (the approval key, in the
  Secure Enclave, behind biometrics): answering a question, starting a session, a message to a session in fix mode, or in
  a picked folder that is no repository ("Folders of an area"). The request key signs without asking the person. It alone
  can read, and send messages to the other interactive sessions, which then run only what needs no question. It cannot
  answer, start, or write to a fix session.

## The door (contract 1, 9)

- `apps/daemon/src/app/`, a `node:http` server on 127.0.0.1, default port 7332, `monadd --app-port N` (0 for
  tests). `monadd.json` has `appPort` while it listens.
- It listens only while a pairing is live, for one more minute after a pairing ended without a device (so that its phone
  still hears why), while at least one device is paired, and for one more minute after the computer removed one
  (`refresh` in `door.ts`). It closes when none of this is true and the last answers to a phone that was just revoked are
  out. A computer that nobody paired has no second port open.
- **The minute behind the last phone** (since 2027-01-01). A phone that is not connected as `monad device revoke` removes
  it hears of that only when it asks. Before, the door closed at once behind the last one, so that phone saw a computer
  that does not answer, as one that sleeps, and one that is paired only at home (record 0023) never heard of its removal.
  Now it gets its signed `device_revoked`, on every way that was open.
  - Nobody gets anything else in that minute: all is as where another phone is paired. The phone is refused, its streams
    have ended, a stranger hears what every stranger hears, and a new phone pairs only if the person opens a pairing.
  - Nothing opens for it. A door that was shut, because its port was taken for instance, stays shut, and a relay that is
    named then is not called. A monadd that is started again does not open for it, and one that is shut down closes at
    once.
  - A phone that removed itself knows it, so behind that one the door closes at once, unless the computer removed another
    one less than a minute before: that one still has its minute.
  - Where another process on the same database removed the phone, a stream finds it out ("Failures, revocation, streams").
    The minute begins there, because the stream ends without a word and the phone asks now. Not where the row says that
    the phone removed itself there. Without a stream nothing tells monadd of it. Its door stays as it is until something
    else has it look, and till then the phone hears it whenever it asks.
  - The minute ends by a timer, so it is never longer because somebody put the computer's clock back.
- A port that is taken is logged once, monadd goes on, the opening of a pairing answers 503 with the reason
  (`monad device pair` prints it), and the port is tried again every 30 seconds while something needs it.
- The same goes for a phone that is paired while the machine's key file is missing or refused ("Devices"): the door
  stays shut, the log says once why, and it is tried again. Without the keys every answer would be one that the phone
  takes for a stranger's.
- A listener that closes cuts what is still connected, without an answer (`closeAllConnections`, and then `close`: the
  other way round Bun cuts nothing, measured on 1.3.10 and 1.3.14).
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
port, requests without Tailscale's headers, software keys, and an address outside `ts.net`. monadd refuses to start with
it when the state directory is the default one, however it is spelled (relative, through a link, another case where the
file system ignores case: `test-mode.ts`), and says on stderr at every start that it runs in test mode. The address in
`app.json` and in the link is an ordinary one there too, and both sides sign that one ("Proof on both sides"). The door
for the home network (record 0023) listens on 127.0.0.1 then, at a port that is free or at `MONAD_APP_TEST_HOME_PORT`.
monadd does not start with a value there that is no port. Outside test mode it does not read it.

## Every request (contract 2, 3)

One way through `server.ts`, in one order, and no route can skip a step: "What monadd checks, in this order" under
"Proof on both sides" has all twelve. This section has what a few of them look at.

A request that asks to switch protocols (`Upgrade`, a WebSocket for instance) or for a tunnel (`CONNECT`) never gets
that far: `node:http` hands it to an event of its own, where both listeners close its connection without an answer
(`cutProtocolSwitches` in `packages/engine/src/http-guard.ts`). Neither listener speaks anything but plain HTTP.

- **The filters** (`guard.ts`, step 1). Host exactly the host and port of the saved address (in test mode also
  `127.0.0.1:<actual port>`), otherwise 421 `host_refused`; a second Host header is refused, because node keeps the
  first and Bun the last. Without an address in `app.json` that is every request here; monad's own doors need none (record 0023). `Origin` or `Sec-Fetch-Site`: 403
  `browser_refused`. `Tailscale-Funnel-Request`: 403 `funnel_refused`. `Tailscale-User-Login` must be there exactly
  once (test mode: may be absent), otherwise 403 `login_refused`. These are filters, never the proof: any program on
  the computer can write them.
- **The route** (step 12), by exact method and path from a table (`routes.ts`). The path is never decoded or normalized.
  One that is not in the single spelling of "Encodings" (`//app/v1/machine`, `/app/v1/%6Dachine`, an absolute-form
  target) never gets here, because no proof fits it. A route's path may have parameters (`/app/v1/sessions/:id`), each
  of a kind the route declares: the path is split on `/` and nothing else, and a segment must be of its kind's
  characters and form (a session id is a UUID), so `%2F` finds no route either. Anything else is 404 with the same
  body, `{"error":{"code":"not_found","message":"There is nothing here."}}`.
- **The query** (step 12), against the schema the route declares (milestone 3a): each name once, decoded as a form
  (`+` is a space, though no signed target can hold one); a name the schema does not know, a name twice, an empty name
  or a broken escape is refused with 400 `invalid_request`. A route without a schema takes no parameter at all.
- **The body** (step 10): at most 64 KiB, or what its route declares (a start, a message and the answer to a
  question 2 MiB, a picture or a text file 1,500,000 bytes, the preview of a mixed turn 300,000 bytes), counted before it is sealed; a declared larger length is
  refused before a byte is read. A GET has none: one that carries a body is refused.

Every answer has `cache-control: no-store` and `x-content-type-options: nosniff`, and never a CORS header or
a cookie. An error is `{"error":{"code","message"}}` with a fixed sentence per code
(`APP_ERROR_CODES` in `packages/protocol/src/app.ts`); it never holds a path, a stack, an internal message or
anything the request sent.

A handler gets the body out of its seal and one object to answer with (`Reply` in `reply.ts`), never the response
itself. It seals and signs whatever it is given, so no route can send an answer that is not.

## The routes

The app listener, and nothing else unless the owner opts in to mixed sessions ("Mixed sessions" below). "device": signed
with the request key of a paired device. "pairing": with that of the phone that took the pairing. With "+signature" the
approval key signs the request too ("Signed requests").

| Route | Auth | What |
|---|---|---|
| `POST /app/v1/pair` | the pairing's secret, in the seal | The phone takes the pairing: id, secret, name, its two public keys, the key's kind, the hash of a random number. Answers a random number of monadd's |
| `POST /app/v1/pair/token` | pairing | `waiting`, `confirmed` with a nonce once the six digits were typed, `paired` with the device's id once the approval key signed. The name is from the time when the answer was a token |
| `POST /app/v1/challenge` | device | A nonce for the next signed request |
| `GET /app/v1/machine` | device | Id, name, platform, monad version, capabilities, and the other ways to this computer (`ways-v1`, record 0023) |
| `GET /app/v1/stream` | device | The machine stream: `hello`, then the sessions and their changes (Reading, below) |
| `DELETE /app/v1/device` | device | The phone removes itself |
| `GET /app/v1/sessions` | device | The list of sessions, in pages (milestone 3a) |
| `GET /app/v1/usage?from=2026-12-20&to=2026-12-26` | device | The tokens that the sessions used on these days (`usage-v1`, milestone 5) |
| `GET /app/v1/sessions/:id` | device | The summary of one session, archived or not: a search can find one that no loaded page has (milestone 3a) |
| `PATCH /app/v1/sessions/:id` | device | Title, pinned, archived (milestone 3a) |
| `GET /app/v1/sessions/:id/events` | device | A page of a session's log (`before=`), or its stream (`after=`) (milestone 3a) |
| `POST /app/v1/search` | device | Over titles and what was said (milestone 3a). A POST, because a target is not sealed |
| `GET /app/v1/projects` | device | The registered folders, without their paths (milestone 3b); the areas and the folders picked last (`folders-v1`) |
| `POST /app/v1/attachments` | device | A picture for a message, as the body itself, up to 1,500,000 bytes (`photos-v1`, record 0024), or a text file, up to 256 KiB (`files-v1`) |
| `POST /app/v1/attachments/read` | device | A picture or a text file again, by its hash (`photos-v1`, `files-v1`). A POST like the search |
| `POST /app/v1/folders` | device | The names of the folders on one level of an area (`folders-v1`). A POST like the search |
| `POST /app/v1/sessions` | device+signature | Start a session (milestone 3b); with `?permissions=skip` one in which nothing asks (`modes-v1`, record 0018), with `auto` there one in which Claude decides (`auto-v1`) |
| `POST /app/v1/sessions/:id/prompt` | device+signature-in-fix | A message; signed when the session is in fix mode at that moment (milestone 3b), in a picked folder that is no repository, or one in which nothing asks or Claude decides, and whenever its address has another word than `ask` in `permissions` (`modes-v1`) |
| `POST /app/v1/sessions/:id/asking?permissions=skip`, or `auto` | device+signature | The session stops asking, between two answers (`modes-v1`, `auto-v1`, record 0018) |
| `POST /app/v1/sessions/:id/ask-again` | device | The session asks a person again, at any moment (`modes-v1`). Where Claude decides the answer that runs is stopped |
| `GET /app/v1/sessions/:id/queue` | device | The messages that wait for the turn to end (milestone 3b) |
| `GET /app/v1/sessions/:id/queue?signatures=true` | device | The same queue with a signature flag per message (`queue-signatures-v1`) |
| `DELETE /app/v1/sessions/:id/queue/:promptId` | device | Take a waiting message back (milestone 3b) |
| `GET /app/v1/sessions/:id/options` | device | The models a session can have, and the model and effort of its next message (`options-v1`) |
| `PUT /app/v1/sessions/:id/options` | device | Another model or effort from the next message on, where the phone may write, ten times a minute at most (`options-v1`); with `backend`, a model of any provider that the chat is on or agreed to (`providers-v1`) |
| `POST /app/v1/sessions/:id/provider` | device+signature | A person agrees that another provider gets the whole chat, and the chat goes on there (`providers-v1`) |
| `GET /app/v1/next` | device | The computer's list of who goes on where an AI is at its limit, each with what the person agreed to and how it stands (`next-v1`, record 0026) |
| `PUT /app/v1/next` | device | That list in another order, shorter or empty, ten times a minute at most (`next-v1`). Nobody is put on it: an id that is not there is refused, and so is every change where the list is not the one any more that the phone had shown, if it says which that was (`was`, `next-v2`) |
| `POST /app/v1/sessions/:id/back` | device | The AI that the session began with has it again, where the phone may write (`next-v1`) |
| `POST /app/v1/sessions/:id/cancel` | device | End the running turn, or only the one that is named, where the phone may write, ten times a minute at most (milestones 3b and 4) |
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

`GET /app/v1/machine` answers `{id, name, platform, version, capabilities, backends, ways}`: the machine id, the name from
`app.json` (`monad device pair --name`) or else what the computer is called (on a Mac the name from its settings, since 2026-12-25;
elsewhere the host name without `.local`), `process.platform`, the version, and strings (`pair-v1`, `challenge-v1`, `machine-v1`,
`stream-v1`, `remove-self-v1`, from milestone 3a `sessions-v1`, `events-v1` and `search-v1`, from milestone 3b
`start-v1`, `prompt-v1` and `projects-v1`, for queue inspection `queue-signatures-v1`, from milestone 4 `questions-v1`,
`mixed-v1` only while the owner has opted in to mixed sessions, `harness-v1`, `options-v1`, `folders-v1`,
`providers-v1`, `modes-v1`, `details-v1`, `auto-v1`, `usage-v1`, `ways-v1`, `photos-v1`, `next-v1` and `next-v2`) so that an app can ask an older monadd what it has. Since
milestone 3b it also lists the backends it starts sessions with (section "Writing"),
and with `harness-v1` the harness of each, how it stands and what to do where it is not ready (record 0016), and with
`modes-v1` who can say yes in a session with it, for the phone that asks (record 0018). Nothing
about accounts, paths or sessions. The answer waits for no vendor, and half a second at most for model servers
(record 0017, "Servers that are found"). What the phone may choose is read after that wait, and a phone
that was removed by then hears `device_revoked`, also where another monadd on the same state directory removed it.

The master listener's new routes, behind its daemon token and its loopback check, and not on the app listener:

| Route | What |
|---|---|
| `POST /v1/app/pairing` | Opens a pairing: id, secret, machine id, address, expiry, the link, the app port, and in `pasteLink` the link to copy where the first is for a camera only, and in `leftOut` the home addresses that it has no room for (record 0023, "Pairing at home"). 409 `no_address` with neither an address nor the door for the home network, 503 `home_unavailable` where there is only that door and no phone could reach it now, 409 `address_outside_tailnet` with one that no phone takes, 409 `pairing_open` while one is open, 500 `app_config` or `app_keys` when `app.json` or the key file is refused, 503 `app_port_unavailable` |
| `GET /v1/app/pairing/:id` | State, expiry, the phone's name and key kind once it asked, tries left, the device once made, why it failed |
| `POST /v1/app/pairing/:id/confirm` | `{"digits":"123456"}` as the person typed them. When they fit, the pairing's state with the four digits for the phone in it, `"done":"0427"`. 409 `phone_not_ready` before the phone has sent all that they are made of |
| `DELETE /v1/app/pairing/:id` | Cancels it. A paired one is a device: revoke that instead |
| `GET /v1/app/devices` | The devices paired now |
| `DELETE /v1/app/devices/:id` | Revokes one |
| `GET /v1/app/ways`, `PUT /v1/app/ways` | Whether the door for the home network may be open, which relay monadd calls, and how both stand. `{"home":true}` or `{"home":false}` switches the one, `{"relay":"<host>:<port>"}` or `{"relay":null}` the other, and `"before"` and `"calls"` beside an address name the relay that is called too while it moves, and those that were called when the person was asked (record 0023) |
| `GET /v1/app/permissions` | The phones that may choose that nothing asks in a session, those that may choose that Claude decides, why nothing can choose the second on this computer, the sessions where either is so, and the path of monadd's database (record 0018). That a phone may is no route |
| `DELETE /v1/app/permissions/skip`, `/auto` | Takes the one or the other from every phone, and the sessions in which it is so ask again |
| `POST /v1/sessions/:id/permissions` | `{"permissions":"ask"}`: one session asks again. 403 `phone_only` for the two other words |
| `GET /v1/projects` | The registered folders, with their paths and whether each is usable now (milestone 3b), and beside them the areas |
| `POST /v1/projects` | `{"path", "name"?, "area"?}`: registers a folder (milestone 3b), or with `"area":true` names an area; 400 `folder_refused` with the reason |
| `DELETE /v1/projects/:id` | Takes one off its list, a folder or an area (milestone 3b) |
| `GET /v1/harness` | The phone's list of backends after a new look at each, with the paths and addresses that its own answer leaves out (record 0016) |

Their errors have the control API's shape plus a code: `{"error":"...","code":"..."}`.

## Opening a pairing (contract 5)

What the phone and the computer say to each other is under "Proof on both sides", "Pairing". This is what holds around
it, on the computer (`pairing.ts`).

- One pairing at a time, in memory only, for five minutes. One that is open blocks a new one (409, with its expiry), so
  a second `monad device pair`, a person's or a program's, never silently ends a pairing in progress; `DELETE` ends it.
  A pairing that cannot be reached (the port is taken) is cancelled at once.
- The first phone with the right secret takes it. Before that the fifth wrong secret burns it, and three wrong entries
  of the six digits do so after. A wrong pairing id does not count against the pairing (the guesser does not even know
  it), but against the listener's failure limit.
- The person types the phone's digits on the computer, and nothing else confirms a pairing. The route for them exists
  only on the master listener, and the computer never shows the six. Someone who took the code first has other keys and
  so other digits, and the real phone has nothing to type.
- Every step is in the audit.

## Devices (contract 4, 7)

`packages/engine/src/devices.ts`, `DeviceStore`: its own `bun:sqlite` handle on monad's database file (WAL,
`busy_timeout`, `synchronous = FULL`, so that a phone that was revoked stays so after a power cut), with its own tables
`app_devices` and `app_audit`, and of record 0018 `app_may_skip` and `app_numbers`, so the session store's file is not touched.

- **A device row:** id (a UUID v7), name, key kind, the two public keys (`public_key` is the approval key, `request_key`
  the other), the fingerprint of the machine's keys that the phone knows (`machine_keys`), the id of the pairing that
  made it (`pairing_id`), the address that its code had (`address`), the Tailscale login seen at pairing, none for one that paired at home,
  paired at, last seen (written at most once a minute),
  revoked at and by whom. The public keys stay after a revocation, so that the phone's next request gets a signed
  `device_revoked`, and go when the machine's keys change, because the phone would take no answer made with the new
  ones.
- **The audit:** pairing opened, requested, confirmed, failed (with why and what is left), device paired, revoked,
  removed by itself, bursts of failed authentications, and what a device wrote (sections "Writing" and "Questions").
  Never a secret, a random number of a pairing, a nonce or digits. A refusal that anyone with the code can repeat at
  will without using the pairing up ("already used", a software key) is audited the 1st, 10th, 100th... time of its
  kind, with the count, so that a photo of the code cannot fill the database.
- **A database from the time of the tokens.** A row without a request key can never prove anything and would hold the
  door open. Each is revoked when the database is opened, once, with a line in the audit. The column `token_hash` stays,
  empty, and an audit row `token_issued` can still be read. A monadd from before opens the database, finds no hash that
  a token has, and lets nobody in.

`$MONAD_HOME/app.json` (`packages/engine/src/app-config.ts`): the machine id, a random UUID in lower case (the
only form the signed text takes), made once, at the first pairing; the public address, which `monad device expose` sets;
optionally a display name. Written 0600 in one step; read with the ownership check of `providers.json`, which moved to
`packages/engine/src/own-file.ts` for both. The address has the one form of "Encodings" below, with a port Funnel
cannot use (not 443, 8443 or 10000), and outside test mode monadd makes a link only when its host ends in `.ts.net`.
With neither an address nor the door for the home network (record 0023), a pairing is refused with the hint to run `monad device expose`, with or without `--home`. An address that is
refused, one that an older monad wrote for instance, is put right by `expose`, which keeps the machine id and the name;
`unexpose` and `pair --name` change nothing then and say so in a sentence. The file is read again for every request, so
an address that changes applies at once.

`$MONAD_HOME/app-keys.json` (`packages/engine/src/app-keys.ts`): the machine's two private keys, `sign` and `agree`,
each as PKCS#8 in PEM. Made at the first pairing, both together, and never replaced: a new file is written beside it
with mode 0600 and linked into its place (`createOwnFile`), so of several monadds that start at once all end with the
same keys, and no reader sees half of a file. That needs a file system with hard links. A link in its place, a file of
another user or one that others can read or write, one that is damaged, and one without two different P-256 keys are
refused and left as they are, and nothing of the content is quoted. When the file is gone while phones are paired, the
door stays shut until it is back. A pairing that is opened then makes new keys, and every phone that knows the old ones
is revoked, each with a line in the audit; so it is when somebody exchanged the file, at the next pairing or the next
start.

## Signed requests (contract 6)

The approval key's signature, which the person gives with a fingerprint or a face. A request that has one is besides an
ordinary signed and sealed request; "What stays, and how it is carried" says how the two fit together.

The format lives in `packages/protocol/src/app.ts`, with verify-only test vectors in
`packages/protocol/src/app-vectors.json` for the phone's own tests (the key that made them was thrown away;
ECDSA signatures are randomized, so a client checks that it builds the same text and hash and that the
signatures verify). The file also names the two headers and the signature's encoding, and holds a query
percent-encoded as it goes on the wire, with the same signature refused over another encoding of it.

- Headers `Monad-Nonce` and `Monad-Signature`, each exactly once.
- The signed text, UTF-8, lines joined with `\n`, no final newline: `monad-app-v1`, the method, the path with
  its query exactly as sent, the machine id, the device id (the pairing id for `pair/token`), the nonce, the
  SHA-256 of the body's bytes before they are sealed, in lowercase hex (of no bytes for an empty body). A field that
  could hold a line break cannot be signed.
- ECDSA P-256 with SHA-256; the signature is raw r||s, 64 bytes (CryptoKit's `rawRepresentation`), base64url.
- A nonce comes from `POST /app/v1/challenge` or from an answer that names one. It is bound to its device (or
  pairing), lives 60 seconds and works once: presenting it spends it, also when the signature is wrong and
  whoever presents it. At most 8 are open per device; a new one pushes out the oldest. One that came with a question
  is bound to that question too, and lives longer (section "Questions"). When somebody has a session ask again, every open
  one of every device is void, also at another monadd on the same database (record 0018).
- A signature that does not hold is 401 `signature_invalid`. One that holds over a nonce that is spent, void, too old or from
  another opening of the door is 401 `nonce_refused`, on every route: the phone gets a new nonce and asks the person
  again.
- `signedRequestRefusal` (`apps/daemon/src/app/signature.ts`) is called by the dispatcher for a route declared
  `"device+signature"`, and for `"device+signature-in-fix"` when the session is in fix mode, in a picked folder that is
  no repository or one in which not a person says yes (`SessionManager.signsMessages`, record 0018), or when the address
  says something else than
  that a person is asked, so a handler cannot forget it. An answer to a question has a kind of its own, `"device+signature-on-question"`, checked there by
  `verifySignedAnswer` (section "Questions"). `pair/token` is the one route that asks by itself (`pairing.ts`), because
  it takes a request with this signature and one without.

## Failures, revocation, streams (contract 4, 8)

- After 10 failed authentications within a minute (all callers together), a failing request gets 429 with
  `Retry-After` instead of its 401. A request whose proof fits never asks the limiter, so a flood cannot lock the phone
  out. The burst is audited once.
- Revoking a device (`DELETE /v1/app/devices/:id`, or `DELETE /app/v1/device` by itself) drops its nonces, and at once
  ends its streams and answers its requests in flight with a signed `device_revoked`, one whose body still comes behind
  that body ("A request in flight"). What it
  was sent before and has not read has five seconds more to go out. Then every connection is closed whose last request
  was its own, also where monadd is done with the answer: it cannot tell what of that the phone has read. One on which
  anybody else's request came since stays, because `tailscale serve` sends the requests of all down the same ones. One
  on which a refused body still comes is closed behind that body ("The rest of a body that is refused"). When the last
  phone removed itself, there are no five seconds: the door closes once that phone's requests in flight are answered,
  and cuts every connection. Behind one that the computer removed it stays for a minute ("The door"). monadd cannot see
  a phone go away (its connection ends at `tailscale serve` on the same computer), so nothing waits for that.
- A stream checks its device again at every sign of life, so a revocation by any other way ends it within 15
  seconds, and from there on all is as above, the minute too. A phone without an open stream keeps the connections it has: nothing tells
  monadd of that revocation. It gets only refusals on them, and one ends behind the first body that is refused on it before it was
  read.
- A device holds at most 2 machine streams and 4 streams of sessions' logs. One more ends the oldest of its kind,
  as a stream ends that is done, and the phone that still reads that one comes back by number. Where nobody takes the rest
  of it for five seconds, its connection is dropped. From milestone 3a until
  2026-12-25 one more was refused with 429 `too_many_streams`, so that a flood of new streams could not push out the
  ones a phone reads. But only the phone's own key opens a stream, and no request counts twice, so nobody else can make
  such a flood. Two cases are left: a GET that monadd refused with `clock_differs` or `too_many_requests` can be sent once
  more, while its time fits, by whoever kept its bytes. That ends one stream, which the phone opens again. The refusal did
  harm instead. Through `tailscale serve` the connection is tailscaled's, and tailscaled takes the
  signs of life of a phone that is gone as it takes those of one that is there, into its own buffers. So a phone whose
  line broke twice without a goodbye had both places taken by streams that nobody read, got no third machine stream until
  tailscaled gave up on the old ones, and showed no question meanwhile, because it counted the computer as away. The app
  opens one machine stream and one stream for the conversation on screen, so its live ones never push each other out. It
  still knows the refusal, from an older monadd.
- A stream whose connection takes nothing ends by its socket's close, by the back-pressure rules below, or after two
  signs of life that it took nothing of (5 minutes while a large event is on its way, see "Reading").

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
| `title`, `mode`, `createdAt` | the record; where not a person says yes `mode` has that word, `skip` or `auto` (record 0018) |
| `permissions` | who says yes: `ask`, or `skip` or `auto`, and then with `permissionsBy` and `permissionsUntil` (`modes-v1`, `auto-v1`) |
| `lastActiveAt` | `updated_at`: every event but one that says only that a command still runs (a piece of what it prints, record 0020, or how long it has run, which Claude Code's adapter says every 30 seconds), and a change of status or mode; never a title, a pin or an archive |
| `state` | `closed`, `running` or `waiting_for_permission` from the status, the last also while a client is asked; otherwise `error` when the newest turn ended with an error event, else `idle`. An error outside a turn (a failed start, a failed change of mode, a vendor that reports one while idle) ends no turn, and neither does one with `notice` (below) |
| `openQuestions` | the policy: questions held, and those a client is being asked (`PermissionPolicy.openCount`, which only reads) |
| `lastLine` | the newest agent text or prompt: its last line that has a letter or a digit, as one line (`oneLine`), redacted like a title, at most 200 characters; of a line longer than the 8 KiB that are kept, its end from a whole word |
| `context` | the newest `usage_update`: `used` and `size` |
| `lastSeq` | the number of the newest event |
| `backend`, `model` | the record's backend id; `model` from a native id, otherwise the one that was chosen, null where none was |
| `effort` | the one that was chosen, null where none was |
| `standsIn` | only where another AI has the session since a limit (`next-v1`, record 0026): `for` is the name of the one that it began with, `name` of the one that has it now, and `until` is when the limit of the first one ends, absent where its vendor did not say |
| `project`, `writable` | null and false until milestone 3b registers folders |
| `folder`, `picked` | where the folder of `project` is in an area, as its place, and that a phone picked it there when nobody had registered it (`details-v1`, "Folders of an area"). Each is absent where it is not so |
| `signsMessages` | whether a message there needs the approval key's signature (`folders-v1`). An older monadd does not send it: then `mode` decides alone |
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
`session-gone`, and what it does later is not told there. So one in which nothing asks, or Claude decides, asks again
before it is archived (record
0018, "When it ends").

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
- A page has at most 32 MiB, and ends sooner than the rules above where it must ("Proof on both sides", "An answer").
- The first page of a log of 40,000 chunks took 40 to 70 ms on the development Mac while it ran other work: 1,202
  events and 752 KB when the chunks were 400 messages between tool calls, 3 events and 390 KB as one message.

**Lists that are replaced.** In pages, and in the part of a stream that was there when it opened, an
`available_commands_update` or `config_option_update` that a later one of its kind in the session replaces is
left out. Each holds the whole list (ACP's `availableCommands`, `configOptions`), about 23 KB with Claude, and
only the newest says anything. Their numbers are simply missing: a phone that counts numbers sees a gap there,
and that gap is expected. What arrives live is always sent, because nobody can know yet that it will be
replaced.

**An `error` event that tells of no failure** has `"notice": true` in its payload since 2026-12-24, so that an app need not show it as one. It
tells what a person or monad decided and what follows from that, or what still goes on: a no that ended an answer, a change that monad refused
by itself, a command that Codex left running, a message that waits for a person or until the session asks again, an answer that
was stopped because its phone may not have Claude decide any more, a mode that monad put back, instructions that were left out because of a link,
and since 2027-01-01 another AI that goes on with the chat at a limit, or the first one that has it again (`handover`, record 0026).
It is never on an event that ends a turn in the place of `turn_ended`, nor on one with `notSent`. An older monadd sends it on none, so absent
means "not known". The kind of the event and its `message` stay as they were, and an app that does not know the field shows it as before.

**The stream of a log.** `GET /app/v1/sessions/:id/events?after=N` (exactly one of `after` and `before`; `limit`
only with `before`) is `text/event-stream`. Every event of the log after N, then live, each as `id: <seq>`,
`event: event` and `data: <the event as JSON on one line>` (this is what is in the seal; how it goes over the wire is
under "Proof on both sides", "An answer"); after the events that were there when it opened, one `event: live` with
`{"seq": <the newest number then, or N>}` and no `id`, so the phone knows that it has caught up. A reader of the stream
keeps the id before it, as the standard says, which is the newest event's. A number past the newest event (one of
another database) gets the mark with that number, and then only events numbered higher. The text of a message is never
joined here. `: keepalive` every 15 seconds. A closed session streams its log, ends with its `closed` event, and the
stream stays until the phone leaves; anything appended later is sent too.

It rests on `SessionManager.watch(id, afterSeq, listener)`: in one synchronous step it notes the newest event
and adds the listener, so the backlog, which the stream reads from the log 200 events at a time when its
connection has room, and the events the listener gets meet without a gap or a double. A watcher is not a client:
it is never asked a question, never the most recently active client, handed no held question, and replays
nothing it did not ask for. It is kept apart from the session's live entry, so it outlives a backend that ends
and the session's close, whose `closed` event it gets. `attach` is as it was for ACP clients.

**Back-pressure.** A stream hands its connection the next event while at most 64 KiB wait there, and a larger event in
pieces of 64 KiB, as every answer goes too;
what comes meanwhile waits in monadd, in order. A backlog is handed over a frame at a time, when the connection
has room, so it never piles up in monadd; events that come live while it is sent wait behind it. Between two
batches of 200 the event loop turns, so a reader that takes everything at once does not hold monadd for a whole
backlog: a local reader caught up on 60,000 events (18.5 MB) in about 100 ms, and monadd's loop never waited
more than 6 ms meanwhile, where it waited 91 ms before. A phone for
which more than 1 MiB of what came live waits in monadd is cut off: its connection is closed, and it comes back
by number. So is one that took nothing of what waited for two signs of life, because a phone that stopped
reading while it caught up would hold its stream otherwise: its backlog waits for room and never counts. While an
event of more than 64 KiB is on its way, it is cut only after 5 minutes without taking any: what it takes shows in
steps of up to some MiB (`writableLength` falls as the system's buffers empty), so with two signs of life one that read
8 MiB at 60 KB/s was cut after 45 seconds, and came back to the same event. An answer that is no stream is cut after as
long without taking any of it, and goes on for as long as it takes some, however slowly.

**The machine stream.** `GET /app/v1/stream`: `hello` with `{machineId, deviceId}`, then one `session` (a summary)
for each of the 200 newest sessions that are not archived, then a `session` whenever a session's summary changes
(state, title, last line, context, questions, mode, marks; not the newest number or time alone), at most twice a
second for one session and always with its last state, and `session-gone` with `{"id"}` when one is archived. One
observer of the manager (`SessionManager.observe`) feeds all machine streams, and each summary is computed once
for all of them (`MachineFeed`). A stream that opens while a change waits to be told gets that session's next
news whatever the others were told last, so the others may hear the same summary twice. Since milestone 4 it also
says each question that waits, and that it was settled (section "Questions"), and since `details-v1` that the lists of the
folders changed (section "Folders of an area").

**The search.** `POST /app/v1/search {"q", "limit"?}` (30 by default, 100 at most, `q` up to 4,096 characters, of which
the search reads 1,000; a POST because a body is sealed and a target is not): first the sessions whose title has every
word of the query at the start of one of its words, without case or accents (`kind` "title", `firstSeq` and `lastSeq`
the session's newest event, `ts` its last activity, the title as the snippet), because a title a person set is not in
the index; then `store.search` with at most three hits from one session (decision record 0012), each with its session's
title. The query is read once, and each title is folded once and kept in memory while it stays the same, whoever
changes it: a search of 10,000 titles took about 3 ms on the development Mac for ordinary queries. The cost grows with
the number of sessions and with how many words match: titles and queries made to be slow took 20 to 30 ms, and the
first search, which folds every title, up to 110 ms.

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
- The cap per device and kind refused with 429 from here until 2026-12-25. Since then a new one ends the oldest again, as in
  milestone 2 (above).

## Writing (milestone 3b)

What a paired phone writes: a new session, a message, the queue of messages that wait, a cancel and a close; and
the registered folders it may do it in. The shapes are in `packages/protocol/src/app-writing.ts`, named as the
phone's `Shapes.swift` and `MachineClient.swift` name them (`NewSession`, `NewPrompt`, `PromptReceipt`, `Project`,
`ModelChoice`). Brief D9 and D12 are the rule: a phone writes only where the computer said it may.

**Registered folders.** `monad project add <folder> [--name <text>]`, `list` and `remove <name or id>` call the master
listener's `/v1/projects`; no route of the app listener registers one, and picking one in an area does not either (section
"Folders of an area") (`packages/engine/src/projects.ts`, table
`projects`). A folder is taken by its real path (`realpathSync.native`: a link is its target, a Windows short name
its long name) and must be a folder with `.git` in it, a directory or a file, so the top of a repository. It is
refused when it is a file system root, the home folder or a folder that holds it, monad's state directory, a folder
inside it or one that holds it, and when it is spelled with a `.` or `..` segment: the kernel takes `<link>/..` as
the parent of the link's target, but Bun's `realpathSync.native` takes the `..` away first and names the folder
beside the link (measured on 1.3.10 and 1.3.14), so monad refuses to guess. `monad project add .` sends the
command line's own working directory. A folder removed and added again gets its id back. Removing one stops
nothing: its sessions go on, and a phone can no longer write to them, but for those in a folder that it picked in an
area ("Folders of an area").

`GET /app/v1/projects` answers the usable ones: id, name, the branch read from the `HEAD` file without running git
(null when detached), whether git sees changes (`git status` with monad's own git: no hook, fsmonitor, filter or
driver of the repository or the user runs, no untracked cache, no optional lock, at most 2 seconds, the reading of
the config before it included; null when git did not answer), and the newest activity of a session in it or in a
copy of it. No path. Requests that come while a listing runs share it, or where the lists changed since it began wait for
it and share the next one ("News of the lists"), so git runs once per folder at a time. Since
`folders-v1` each has its place in an area, `folder`, and beside `projects` stand `areas` and `recent`.

**Who may write.** `Projects.writable(record)` is the one answer, asked at the time of every write and for every
summary, never read from a stored flag: the session's real folder is a registered one whose real path is still
itself and which is still the top of a repository; or a copy that monadd made of a folder that is still registered
(table `session_origins`, by real path); or the folder monadd made for a plain chat; or a folder that a phone picked for
this very session and could pick now ("Folders of an area"). A session of a pull request, a
review session and a closed one never are, nor one whose folder is spelled with `.` or `..`. The summary's
`writable` and `project` come from the same call, and `model` and `effort` from the record.

**A start.** `POST /app/v1/sessions`, declared `device+signature`: the signature covers the whole body, the first
message included. The body is a strict `NewSession`: an extra field (a path, a command, an environment, an MCP
server) is refused. `projectId` names a registered folder, or `folder` one of an area. Without either it is a plain chat
in a new empty folder,
`$MONAD_HOME/worktrees/chat/<session>` (under the worktrees root, where a native session's file tools may work and a
session is untrusted). `backend` must be one the machine offers: `claude-acp`, or `native:<provider>/<model>` for
each model `providers.json` names and that could run (record 0016), never with a base URL, so a phone never names an
address. Since 2026-12-23 a model that a server of the owner's has is offered too; where the list does not have the one that is named,
the start waits for a look at its server, two seconds at most, and is judged then. `mode` is `interactive`, or `fix` together with `ownCopy` in a registered folder; anything else is
`mode_refused`, and after that look so is a fix with a model that only talks (record 0017). A model or effort that the backend is known not to offer is refused next, before anything is made
(`model_unavailable`, `effort_unavailable`); for a chat with Claude that is known by what it said it offers. What it
never said, and what is chosen in a registered or a picked folder, whose settings decide too, is checked with the same
codes when its vendor starts (below). A first message that monad does not send (`command_refused`, "A message" below)
comes after these and before the folder is looked at. The start is safe to repeat: `app_starts`
keeps, by device and first message id, the session it made and the SHA-256 of the body, or, of a start in which nothing
asks, that of `skip`, a line break and that hash; the same start again gives
that session (and sends its first message, which never runs twice), another body or another word under the same id is
`prompt_id_reused`, and a start that failed gives its refusal again. Ten at once wait for the first.

Since `details-v1` that `prompt_id_reused` says in `"sessionId"` which session has the id, so a phone that lost the answer and
sent something else under the same id need not search for it. The row is kept by device, so only the phone that made the
session hears it: for another phone, also for the same one paired anew, the id is a new one, and it gets a session of its own. A
session that the phone cannot read is not named. One whose start failed is: it is there, and closed. A message's
`prompt_id_reused` ("A message" below) says no session, because the phone named it itself in the address.

In order: the checks above; the folder (the registered one, its own copy, a picked one, or a chat's), where a picked
one is found first (`project_unavailable`) and then refuses an own copy (`not_registered`); the device is still
paired, or the folder made is taken back and nothing more happens; in one transaction the session's record, the
start's row and the folder's origin; the audit; the backend's start, whose failure closes the session and is kept as
the start's refusal (`start_failed`, with the sentence that the session's log has where the reason is one for a phone, the option's code, since record 0021 also with that sentence where another model would help, as with a provider of monad's own loop that is set up wrongly, `session_closed` where somebody closed it while it started, or
`project_rules_unreadable`, 409, where the project's deny and ask rules cannot be read: once the file is fixed it
needs a new message id); the device once more; the folder, which must still be writable, and the session, which must
still be open (`folder_changed`, `session_closed`, kept as the start's refusal); the first message. The answer is the
session's summary. A repeat whose first message never went in (monadd stopped in between) sends it only where the
phone may write now, and answers `folder_changed` otherwise (and see `shown`, below). Until 2026-12-22 both said `not_writable`, "A phone can
read this session but not write to it", to somebody who had asked for a new one.

**What the person saw** (`shown`, capability `details-v1`). A person signs a start over what the phone showed, and that
can be old by then. So the body can say it, and the signature covers it:

```
"shown": {"provider": {"ask": "Anthropic gets this whole chat: ...", "mark": "company"},
          "folder": {"registered": true, "repository": true}}
```

`provider` is the sentence and the mark that the model's entry in the machine's list had, both together (record 0017).
`folder` is whether the folder was registered and whether it was a repository, each for itself. Every part can be left
out, and what is left out is not looked at. A part that is there and is not so now refuses the start, with
`agreement_needed` or `folder_changed` (both 409), before anything is made: no folder, no session and no row for the
message's id, which stays free. A plain chat with a `folder` in `shown` is `invalid_request`. A model or a folder that is
not there at all is answered as before (`backend_unavailable`, `project_unavailable`), since there is nothing to compare.

monadd compares twice: before it makes the folder, and again in the very step that writes the session down, because git
can take minutes for a copy. What was made of a folder by then is taken back. Between the second look and the writing no
other request runs and nothing is waited for, so what remains is another program that changes a file or a folder within
that step. After it the session is there, and the rules of every session hold: the folder is looked at again before the first
message goes in (`folder_changed`, then kept as the start's refusal, as above), and the mark of that step stays with the
chat. But `providers.json` can get another address while the agent starts, and then the first message goes there, because
the file is the owner's word; only the company itself in the place of a server of the owner's does not get it (record
0017).

A repeat of a start whose first message is in the log looks at none of this again, and gives the session. Where the message
never went in, because monadd was stopped in between, nobody knows how long ago that was: so the repeat compares once more,
who gets the chat by what the session runs on now, before it sends the message. `agreement_needed` and `folder_changed` are not
kept then, and the session stays as it is, open and without a message.

`shown` is a part of the body, so a repeat after a lost answer is the very body of the first try, only signed anew. With what
the phone shows by then the same id is `prompt_id_reused`, and with a new id the message would run a second time, in a second
session. After `agreement_needed` and `folder_changed` a new id is right: such a start did not send its message.

**Its own copy.** A new git worktree at `$MONAD_HOME/worktrees/<repoKey>/<session>` on a new branch `monad/<short
name>-<six hex digits of the session id>`, the short name from the first line of the first message, at the folder's
current HEAD, made with monad's own git (no hook, fsmonitor, filter or driver runs: files are checked out as git stores
them) and with no install. git waits for good on a pipe that lies where it looks for a file, so each git of a copy has
a limit: ten seconds to read the config and to make the worktree without its files, ten minutes to write the files,
because a large repository on a slow disk needs some. Past it, and when monadd stops, that git is killed, what was made
is taken back, and the start answers `start_failed`. The files get a git of their own, since `git worktree add` starts
a second one for them that a kill of the first would leave behind (measured). A copy has what is committed, the
project's `CLAUDE.md` and rules among it, and they count there as in the folder (record 0007, "What a project brings").
Of what is not committed monad reads the folder's two settings files in `.claude`, for their deny and ask rules. `monad
gc` removes such a copy of a closed session only when git sees no uncommitted or untracked work in it and no file the
repository ignores (which `git worktree remove` without force would delete), it has no commits that no branch or tag
has (those made on a detached HEAD would go with it), and no file is marked as not to be looked at (skip-worktree,
assume-unchanged), with `git worktree remove` without force, and keeps its branch; a review's worktree goes by force,
as before; a chat's folder stays.

**A message.** `POST /app/v1/sessions/:id/prompt {id, text}`, with `attachments` for pictures and text files (record 0024), declared `device+signature-in-fix`: the dispatcher asks
the route whether this request must be signed (the session is in fix mode at that moment, in a picked folder that was
no repository, or one in which nothing asks or Claude decides), right before the handler, which runs in the same step,
so the mode it was judged by is the mode it is taken in. Without the
signature's headers it is refused with `signature_required` (401), so the phone signs and sends it again; a
signature over another session, body or nonce is `signature_invalid`. The handler is told whether the dispatcher
verified a signature, and a message that waits keeps it (`prompt_queue.signed`). A text has at most 256 KB, with its text files; this route,
the start and the answer to a question, whose denial can carry a text, take a body of 2 MiB, the listener's other
routes 64 KiB, but for an attachment and the preview of a mixed turn ("Mixed sessions"). The answer comes at once, `{"id", "state"}`, `started` or
`queued`; the turn's result is in the log. The id goes into the log with the prompt as `_meta["monad.sh/promptId"]`
and the device as `_meta["monad.sh/device"]`; the vendor gets neither. Table `app_prompts` notes every id with the
SHA-256 of its text and attachments and what became of it, in the transaction of the prompt's append or of the queue's insert, so a
repeat never runs twice, also after a restart: it answers `started`, `queued` or `withdrawn`, and another text or other attachments under
the same id is `prompt_id_reused`. A repeat of an id the session has is answered also where the phone may no longer
write; a new one needs `writable`. A message to Claude that begins with a command which acts without a question, as
`/plugin` and `/config` do, is `command_refused` (400), and nothing of it is kept (decision record 0007, "Messages that act
without a question"). The first message of a new session gets that before a folder is made.

**The queue.** A message during a turn waits in table `prompt_queue`, at most 20 per session (`queue_full`). When a
turn ends with `end_turn` and nobody cancelled it, the oldest message starts in the same step, so a message that
arrives as the turn ends goes behind the queue. A turn that ends any other way (a cancel, a refusal, an error), and
a restart of monadd, hold the queue (`sessions.queue_held`): it does not go on by itself. It goes on when a person
sends something or takes a waiting message back, also after a restart: a phone's message goes behind the queue,
which starts with its oldest message; a prompt from the command line runs first, and the queue goes on once that
turn has ended well. One sent or taken back after a cancel, while the cancelled turn still ends, is that decision
too, and the queue goes on once the turn has ended. Where messages are signed, in fix mode, in a picked folder that
is no repository and where nothing asks, only a signed act is the person's decision: the phone takes a message back without a signature, so
there only a signed message lets a held queue go on.

Every message of a phone's is judged again, by one function (`SessionManager.keepsBack`): as it leaves the queue, in the
very step in which it leaves for the vendor or the model, and before one that nobody got goes back to the queue. It asks
whether the device is still paired, whether the phone may still write there (`Projects.writable`), and whether the message
has a signature where one is needed, in a session in which nothing asks, or Claude decides, one for that (record 0018):
it may have waited, or been taken, while the session was interactive. A message that
may not start holds the queue, which the machine stream reports (`held: true`). A client can show the messages waiting for
the person, who takes them back (and, where messages are signed, then sends a signed one), or has the folder registered
again and sends something.

**The step in which it leaves.** Between a message's start and its sending a vendor can start, be opened again or take
another model, and each can need any time. What was checked before that is old by then. So the engine gives the backend
the question together with the message (`SessionBackend.prompt`, `beforeSend`), and every backend asks it right before
it sends, with no wait in between: the ACP client once the model and the effort are set, monad's own loop in the call
that sends a request of the turn's first step to the model. It also asks whether the turn was cancelled or the session
closed meanwhile, for a prompt of the computer too. That first step can have more than one request, because the AI SDK
sends one that failed again, up to a minute later. Each of them asks, whatever failed: no connection, a 503, or an
answer with status 200 that has nothing but an error, as a provider that is overloaded sends it. The requests of later
steps are the turn that runs, and are not asked about. One test runs against every backend and says that each asks.

A message stands in the log before it is sent, and monad's own loop makes each conversation from the log. So the event
that ends a turn names its prompt when that was never let out to an agent or a model, whatever the reason: it was kept
back, the session was closed, or the vendor could not start (`"notSent"`, the prompt's number in the log, in the `error`
or the `turn_ended`). That prompt is in no later request. Else a revoked phone's message, or one without a signature,
would reach the model with the next one, and nobody would have judged it. An app can show by it that a message was not
sent. Since `details-v1` the same event says in `"becomes"` what comes of it, decided in the step that writes both: `waits`,
it is in the queue again and held, for a person or for what the sentence names; `goes_on`, monad sends it now, without
anybody; `dropped`, it is out for good and in no queue. Only a phone's message ever waits or goes on. It is dropped when its
turn was cancelled or its session closed, when its phone was revoked, when its vendor could not start or failed by itself,
when the chat is too long for the model, and when another monadd has the session by then; a prompt of the computer's always is.
`waits` is so at that moment: a switch of the mode that fails, another model or the session asking again can send it later
without a person, and its prompt then comes in the log anew. An event of an older monadd has no `becomes`, and there the
queue says it. A message that was right as it was let out belongs to the conversation from then on, as every one before it, also
when its request failed or found no server. After a crash nobody knows, so no event names the prompt, and it stays too.

A message that may not go out is not sent, an error event says why, and it goes back to the front of the queue, which is
held. Where the phone may not write any more, a process that was started or opened again for the message ends, because it
stands in the folder as it was then. The event names every reason that there can be, because the gate gives none: the
folder, the list, the mode, and a look that failed. Who cancels or closes the session meanwhile drops the message with its
turn, and no event says that it waits.

**A switch to fix mode that is under way.** It waits for git, or for the very vendor that the message waits for, and for
no turn, so it would end in the middle of the one that the message begins. While it runs a message is therefore judged
as in fix mode: it needs a signature, and a folder where the phone may write in fix mode, which a picked folder that is
no repository is not. The event of one that would be right in the mode from before says that the switch is under way,
and that monad sends the message if it fails. So it does: a switch that fails, or is refused, lets the queue go on that
it held, unless somebody cancelled or another turn failed meanwhile. After one that works the queue stays held, for a
person.

When a vendor refuses a mode, monad stops it, and it can still be setting the model for a message then. That message goes
back to the queue as well, whichever mode the switch was to, and from there to the next vendor. A vendor that failed by
itself, or that monad stopped because it left its mode, fails the turn: the next one could do the same, without an end.
One that dies while a switch asks it for the mode is as one that refuses it, so its message has one more try.

A switch that somebody asks for once the vendor has the message changes the turn that runs, as before: whoever does that
at the computer sees the message in the log.

**The end of monadd** is no person's decision about a message. It cancels every turn that runs and then ends the vendors
(`SessionManager.shutdown`). A message that no vendor and no model got by then goes back to the front of its queue, an
event says so, and the next monadd holds that queue for a person, as after any restart. A message that they can have is
not sent again. In monad's own loop that is one whose request is under way, or that a model has begun to answer, and not
one whose last request failed, also by an error in an answer with status 200.

A vendor that still starts when the wait for it is over (`shutdownStartWaitMs`) is as a crash, and so is a monadd that
is killed before that. Its turn never says how it ended, so the session stays `running`, and the next monadd says that
it was interrupted. That message does not wait for it: the person sends it again. A turn that a person had cancelled
before is idle since then, and there the log does not say how it ended.

The event of a message that goes back to its queue also says what sends it: as a rule any later message, once a phone
may write there again. But where messages are signed by then, no later message sends one that has no signature. The
person takes it back and sends it again, and the event says that too.

A revoked device's waiting messages are taken back in the step of the revocation, before it answers, and one that
still comes up at its turn is taken back then: the machine stream says each as a change of the queue, and a repeat of
its id answers `withdrawn`. One whose vendor still starts, ends or takes a model is in no queue at that moment. It is not
sent and does not go back to the queue either: the gate is asked once more in the step in which it would. Its turn ends as
`cancelled`, or with the error for which it would have gone back, and what other devices sent goes on.

`GET /app/v1/sessions/:id/queue` answers `{sessionId, held, heldFor?, prompts: [{id, text, queuedAt, deviceId, withDenial?}]}`;
`DELETE .../queue/:promptId` takes one back (`not_queued` once it started) and answers the queue. The machine stream
says every change of a queue at once, as `queue` with `{sessionId, held, heldFor?, prompts: [{id, queuedAt}]}`, also for every
queue that has messages when a stream opens, so a phone sees a held queue there and asks for the texts; the stream
of a log shows a message only once it starts, as its prompt. A close takes every waiting message back. A message that
waited since before monadd knew `command_refused` is taken back at its turn, with an error in the log, and the queue goes
on. The ACP path does not queue: a second prompt during a turn is refused as before.

**What a held queue waits for** (`heldFor`, `details-v1`). `held` alone is the same after Stop as where the queue goes on by
itself in a moment. So wherever `held` is true, in the three answers and in the news, `heldFor` is beside it, and nowhere else. Its
first two words are those of `waits` ("Model and effort"), and mean the same:

| `heldFor` | The queue is held | It goes on |
|---|---|---|
| `message` | after a stop, after an answer that failed or that the agent broke off, after a restart, where a phone may not write any more, and for everything that is none of the others | with a person's message, and where messages are not signed also as one is taken back |
| `choice` | the vendor refused the model or the effort, or nobody agreed to its provider yet (record 0017) | with another choice alone, too, and an agreement is one |
| `asking` | nothing asks in the session, or Claude decides there, and the first message was not signed for that (record 0018), also after that one was taken back. Or Claude decided, and broke its answer off after a denial with words, which wait | by itself once the session asks again, too |
| `switch` | the first message may not go out while a switch to fix mode or, where nothing asked, to a review runs | by itself when the switch fails, too. After one that works it is `message` |

A message lets the queue try whatever the word is, signed where messages are signed. It does not help a first message that may never
go out as it is, one without a signature in fix mode for one: `signatureRecorded` says that, and it is taken back. A choice sends
nothing where messages are signed, so there a refused model is `message` too, and `choice` again as soon as the session has left
that. One that is made while the mode is being switched counts when that has ended, by the mode that the session has then
("Beside a switch of the mode" below), whatever the word was meanwhile. The news come also when only the word changes: as somebody
stops the session, as a switch of the mode begins, changes the mode and ends, and as the session asks again or stops asking.
Whether a phone may write there at all is not in it, and the summary's `writable` is read beside it: `waits` in the event of a
refused model counts that too, and is `message` where a phone may not.

The word is computed from what the monadd that serves the session keeps in memory (`LiveSession.heldFor`), and it is not written
down, because nothing would act on it: after a restart every queue with messages waits for a person's message, neither a choice nor
the session asking again sends one, and it says `message`. So does another monadd on the same database, whose own choices and "ask
again" send nothing there either. When that other one switches the mode or has the session ask again, the first one gives the word
that holds from then on, but no news of it. A monadd from before has no `heldFor`: a held queue then waits for something that is
not known.

**Reading signature records.** A paired client that sees `queue-signatures-v1` in the machine's capabilities
can request `GET /app/v1/sessions/:id/queue?signatures=true`. This returns the same fields, oldest first, with
a required boolean `signatureRecorded` on each prompt (`QueueWithSignaturesSchema`). It reads `prompt_queue.signed`
alongside that message. With `modes-v1` each also has `permissions`, the word that it was signed for (record 0018). A signed retry of the same id does not change the original record. A false value means
there is no signature on record, including for messages stored before the column existed. A true value applies
only to that send. It grants no other permission and does not say that the message can start.

The check runs when a message reaches the front of the queue, and again as it is sent. The flag cannot explain why a
queue is currently held (`heldFor` does, above). Even a queue of signed messages can be held after a cancel. Reading never
releases a queue.
The plain GET and successful DELETE keep `QueueSchema`, and the snapshot and live `queue` events `QueueNewsSchema`: neither
has the flag.
A client should repeat the opted-in GET on changes and identify messages by session and prompt id. Without the
capability, use plain GET and show signature status as unknown.

**Cancel and close.** `POST .../cancel` takes `{}` or `{"promptSeq": n}`. It ends the running turn, every question open
in it included, which is settled as a cancel settles it, in the device's name, and holds the queue. With `promptSeq`,
the number that the turn's prompt has in the log, only that turn is ended: an older number stops nothing and leaves the
queue as it is, so with it a cancel is safe to repeat. Both answer the session's summary. It changes nothing of a
closed session, nor of one whose turn another live monadd runs, but a turn that runs in this one it always stops
(below). Since milestone 4 it needs a session the phone may write to (`not_writable`; for a turn that runs on here in a
session that another monadd closed, one that it could write to before), and a device has ten a minute
(`CANCELS_PER_MINUTE`, then 429 `too_many_cancels`): it is not signed, and in milestone 3b it worked on every session a
phone reads, so a request that nobody had approved could stop any work, and every question with it, as often as it
came. `POST .../close {}` is refused (`not_writable`) where the phone may not write; closing a closed session changes
nothing. A close refuses messages (`session_closed`) from the moment it begins, while the vendor still exits, and a
turn that ends after it leaves the session closed. A vendor that still starts for a message, or is opened again for one,
is ended as well, and that message is sent to none. The close waits for such a start at most 10 seconds. Then it is
answered all the same, and a vendor that comes later is ended as it comes, without a message. The turn that waited ends
with an error, or with `turn_ended` and `cancelled` where its vendor had started in that very moment, where another monadd
closed the session, or where it had not ended after those 10 seconds. A second close while one runs is that one. A close
answers the summary too.

**After its own close monadd writes nothing of a session until the computer opens it again.** (Where another monadd
closed it, the end of a turn that runs here can still stand behind `closed`.) From its first use to its close a session
is one `LiveSession` in monadd, and when it is opened again it is another one with the same id. The close marks the old
one as over in the step that forgets it, and whatever waited meanwhile asks for that mark before it goes on, not for
the id: a start, a turn, a message that is judged again as it goes to its vendor ("The queue", above), a cancel, a
switch of the mode, a call of the vendor, a question that monad still puts together, a run of the checks, a review. So
nothing that is left of a closed session touches the log, the status, the mode, the questions, the queue or the allowed
checks of the one that came after it. A switch of the mode that had not ended when the session was closed fails, and
the session has the mode from before it. A switch to fix waits for git, which gives the scripts of the pull request's
base. Past 10 seconds, and at once when the session is closed, that git is killed, the switch fails and nothing has
changed. The wait ends then also where no kill ends a git, as on a network drive that is gone. A start of a phone that
is answered `session_closed` closes nothing any more, because the computer can have opened the session again.

**Model and effort.** Kept on the record (`sessions.model`, `sessions.effort`) and set again at every start and wake
of the backend, before any prompt. For Claude, through the vendor's own config options: `session/set_config_option`
for `model`, then `effort`, after `session/new` or `session/load` and the mode; a value its options do not offer, or
one it does not take, stops the start (`SessionOptionError`), never replaced by another. They are set again before
every prompt where the vendor changed them on its own (`config_option_update`, after a refusal or a change of its
list of models), which sends nothing when it did not: the model shown is the one that runs, and a value the vendor
no longer offers fails that turn with its reason. Within a turn the vendor can still switch; the next prompt sets it
back. What the vendor offers is kept in `backend_catalog`, twice, because the settings of a folder decide too:
`availableModels` in a repository's `.claude/settings.json` leaves out every other model there, in each of monad's
modes. The adapter reads that by itself, though no session loads the file (record 0007, "What a project brings"). Under the session's id it is what this session can change to. Under the backend's id it is the machine's list of
Claude's models for a start in any folder (`backends[].models`, the efforts of each model the vendor named while it
was current). A chat, whose folder has no settings, replaces that list. Any other session of a trusted folder only adds to
it, so a repository takes no model from the others; a model that is gone for good leaves the list with the next chat. A
session that is not trusted, such as the review of a pull request, changes nothing on the list, because its folder's
settings can call a model anything (`availableModels`, `modelOverrides`) and name any effort: with one that a stranger's
folder had taught, a chat's start with another effort was refused. The exception is a session in its own copy of a
registered folder, which the app asks for unless told otherwise. It is not trusted either, but its settings come from the
person's own project, and monad knows it by what it wrote down when it made the copy (`writing.origin`). An agent works in
that copy, so it only teaches the efforts of a model, never a name, a model or that one has no effort. Where the project's
settings leave out an effort, a chat's start with that one is refused until a chat has asked the vendor. A session in a
picked folder is never a copy: what it is offered is only in its own list. A start in a registered folder is not refused
by the list: the vendor's start there checks the model and the effort. A native session runs the model of its id and has
no effort; a start that names another is refused.

**Another model or effort in a session** (capability `options-v1`). `GET .../options` answers
`{"models":[...],"model"?,"effort"?}`: what the session can have, in the shape of the machine's `models`, and what its
next message runs with. An absent `model` or `effort` is the vendor's own. `PUT .../options` takes `{"model"?,"effort"?}`,
one or both, each a string, and answers the same, whole. What is not named stays. A body with neither, a null, or any
other field is `invalid_request`: there is no field for the harness, the mode or the folder, so no request can name one,
and none of these two can name a provider. (`{"backend"}` alone is the other body, "Another provider in a session" below.)
`SessionManager.setOptions` checks once more that the harness stays, and an address that the session's id names. The address of a
provider in `providers.json` is not in the id: the loop reads the file before every message, so one that the owner has changed
there holds from the next message on (record 0011, "Another model").

- *What is offered.* For Claude, what it said last in this session (`backend_catalog`): when it started, and since then
  whenever it told of a change. For monad's own loop, those that the machine's list has now for the same provider, whether
  `providers.json` names them or their server does (record 0017, "Servers that are found"), its own model, and any other that it ran on there. Another provider would get the whole conversation, which nobody
  agreed to when the session started: that is asked first (below), and an app that knows only `options-v1` is never
  offered one. A native session whose id names an address of its own keeps its model for the same reason. For a chat on
  the loop another `model` is the same as the `backend` with it at the chat's provider, so it can be answered with
  `agreement_needed` too (below). Anything else is `model_unavailable`, also the model that a session has already, once it
  is not offered any more. The answer still names it as `model`, and `models` does not have it.
- *The effort.* An effort that the model is not known to have is `effort_unavailable`. When only the model changes, the
  effort stays where the new model has it too and otherwise goes back to the vendor's own, which the answer shows. The
  vendor tells the efforts of a model only once that model ran here, so the first change to a model can lose the effort,
  and the list has the efforts of that model after its first message. Read the options again then. Absent `efforts` are
  not known yet, or the loop's, and an empty list is a model that has none. A session whose own model has lost its effort
  has it back at the vendor's own once that model is named again: there may be no other model to name.
- *When it holds.* From the next message on. A turn keeps the model with which it began, also when the vendor of that turn
  is still starting. (Another provider is another matter: below.) **A message that waits runs with what holds when it starts,** not with what held when it was sent:
  who changes the model while messages wait means them too, and a queue where each message has a model of its own would be
  something else to show and to explain. No vendor is asked by the request and none is started, so it works the same while
  the vendor sleeps, after a restart of monadd, and in a session whose turn another monadd runs.
- *What the vendor gets.* Claude gets `session/set_config_option` before the next prompt, and nothing when it has the value
  already. An effort that monad set in that process is given back with the vendor's value `default`, because the pinned
  adapter would carry it over to the next model. Measured against the pinned Claude Code with a model server of the
  test's own: the next request names the new model and no effort of the old one. The loop's next model gets the whole
  conversation, because each turn is built from the log (record 0011). A person can also type `/model` or `/effort`
  to Claude. MEASURED: the adapter tells of the other model a moment after that turn, so a message sent at once still
  runs on what was typed, and from the next one on monad sets the chosen model again. Of a typed effort it tells
  nothing: the messages after it ran on it, and no client shows that. And in a review Claude Code takes Sonnet where
  Haiku was chosen, by a rule of its own for its plan mode.
- *What stays as it was.* A change of the model starts no vendor process and takes no setting back: Claude asks monad
  before it acts as before (record 0007), in the same process, and in one that starts again with the other model.
- *A model that the vendor refuses.* The list can be old, so the refusal can come as the next message starts: Claude
  Code does not take the value of the option. That message never reached the vendor, so a phone's message is not lost.
  An error event says the vendor's reason and what to do, and in the same transaction the message goes back to the front
  of the queue, which is held. For an app the event has `"refused":"model"` or `"effort"`, the message's id as
  `"promptId"`, and in `"waits"` what sends it: `"choice"`, another choice alone, or `"message"`, a message too. That is
  a signed one where messages are signed (in fix mode, and in a picked folder that is no repository), and any one where
  the phone may not write at that moment, once it may again. A message that waits without a signature where one is
  needed is taken back and sent again, as the sentence says. Without `"waits"` another choice was made meanwhile, or its
  phone was revoked, and `"becomes"` says what comes of the message: it goes on by itself, or it is held all the same because
  the phone may not write there any more, monadd ends or a turn that failed at another monadd holds the queue, or it is
  dropped. `"waits"` says what held at that moment, a switch to fix mode that is under way counted as done. That can be over
  at once: another switch of the mode ends after it, one that fails takes the mode back, and a choice made through another
  monadd sends nothing. So an app reads the summary's `signsMessages`, and
  whether the queue is `held`, beside it. With `details-v1` the queue's `heldFor` says it as it is now. Choosing another
  model sends the message, and for a refused effort another effort does too. Where messages are signed a signed one is
  needed too, since the change is not signed. After a restart or a cancel a message is needed everywhere. The log then
  has two prompts with one `monad.sh/promptId`, of which the vendor got the second: the event names the first as
  `"notSent"`. Until it starts again a repeat of the message answers `queued`, and it can be taken back. When somebody
  chose another model while the vendor was still starting, the message goes on by itself, but not where messages are
  signed.
- *Beside a switch of the mode.* A model chosen while the session's mode is being switched is kept at once, and whether
  it sends a message that waits is decided when the switch has ended, by the mode that the session has then: until then
  a switch that fails still takes the mode back (record 0007). A switch that has to open the vendor again fails when the
  vendor refuses the session's model. A message for which the vendor is opened again, because of a link in place of
  `CLAUDE.md` say, runs on the model that held as it started, and waits like any other when that one is refused.
- *A model that a server refuses.* Claude Code can take a model that its server then refuses, because the plan does not
  have it, say, and a model server of monad's own loop has no options at all. There the turn fails with what Claude Code
  or the server says, and nothing waits: the message is in the conversation that the next model gets (measured with the
  pinned Claude Code and a model server of the test's own that answers 404). After another choice the person sends a new
  one.
- *Who hears of it.* An `options_changed` event in the log, `{"backend","model"?,"effort"?,"agreed"?,"by","deviceId"?}`, `by` being
  `human` at the computer or the device's name; the summary's `backend`, `model` and `effort`, and with them a `session`
  event for every phone. Of two changes at once the later one holds, and both phones see it. Naming what the session has
  already changes nothing, and is not in the log. Named as `backend` it does send a message that waits for a choice: what was
  wrong with the model can have been put right since.
- *Who may.* No signature: it gives no new right, in fix mode neither. It needs a session the phone may write to
  (`not_writable`) that is not closed (`session_closed`), and a device has ten a minute (`OPTION_CHANGES_PER_MINUTE`, then
  429 `too_many_changes`).

**Ultracode** (2026-12-30) is one more effort, `"ultracode"`, behind the others of a Claude model. It is what Claude Code's own
`--effort ultracode` is: the model runs at the effort `xhigh`, and Claude Code tells it to do each larger task with a workflow, whatever that
costs. There is no field and no capability for it: it stands in `efforts`, in the body of a start or of `PUT .../options`, in the summary and in
`options_changed` where any effort stands, and an app that has never heard of it shows it as one more word of the list.

- *What Claude gets.* The effort `xhigh`, and its session option `ultracode` set to `on`. Any other effort sets that to `off`. Both are set again
  like the model, before every message and in every new process, because Claude Code forgets the option with its process. Where no
  effort was chosen both are left to it, and what monad had set is given back. MEASURED against the pinned Claude Code
  (`packages/backends/test/vendor-ultracode.test.ts`): the effort of each request, and what the model was told, after each such change.
- *Which models have it.* Those of which Claude Code says so while they run: they have `xhigh`, and the person's plan and settings leave workflows on.
  It is learned like the efforts, so a model has it in the list once it ran here after this change. A message to a model without it waits, as with
  any effort that is refused.
- *Which sessions can have it.* The ones that have workflows and are for work with a person: a session in a registered folder, also where nothing
  asks, one in a copy of it, and a chat (the last two always ask, record 0018). Not fix mode, not a review, not a pull request, not a picked folder,
  and not where Claude decides by itself. The rule is `vendorHasUltracode` in `claude.ts`. Claude Code offers the option in those too, and would tell
  the model to use a tool that most of them do not have (a fix session in the person's own folder does). So a session's
  own list leaves it out, a start and a choice with it are `effort_unavailable` with `Ultracode is not there in fix mode, in a picked folder, or where
  Claude decides by itself.`, and its backend refuses it once more. The machine's list is for every start, so it has it.
- *A session that becomes one of those* goes on at `xhigh`: a switch to fix mode or to a review, and the choice that Claude decides, make that change
  with an `options_changed` of whoever did it. It stays, also when the switch fails and when the session goes back.
- *The person's own settings.* `"ultracode": true` in Claude Code's settings starts every process with it on. That counts where nobody chose an effort, as before.
  Beside a chosen one, and in a session that cannot have it, monad turns it off.
- *What monad does not see.* `/effort ultracode` typed as a message tells the model the same, while the option goes on saying `off` and the phone
  shows the effort as before, until another effort is chosen or the process ends. And the word `ultracode` anywhere in a message has Claude Code tell the
  model to use workflows for that one message. MEASURED, both also in a session without the tool, where it comes to nothing. A person wrote it, so monad leaves it.
  In a text file that the person attached it is only a word (record 0024, "Text files").
- *Who may.* As with any effort no signature is needed, so somebody with the phone's token alone can make the next message dearer. In a start it is signed with the rest.

**Another provider in a session** (capability `providers-v1`). A chat on monad's own loop can go on at any model of the
machine's list that is monad's own, whoever runs it. Record 0017 says who may get a chat and why; this is the wire.

With `details-v1` every answer of `GET` and `PUT .../options` and of the agreement below has `backend` too, what the session's
summary has: the model's name alone does not say at which provider it runs.

The answer of `GET` and `PUT .../options` can have `own`: entries like those of the machine's list, for models of monad's own loop
that this session runs or ran on and that the list does not have, because neither `providers.json` nor their server names them. A session that was
started at the computer can be on one. An app offers them beside the list, in this session alone, and chooses them like any
other. One whose provider cannot run now is left out. `state` is `unknown` for one on this computer: nobody asks its server.

`PUT .../options` with `{"backend":"native:anthropic/claude-opus-5-6"}` and nothing else in it, the id of an entry that has
`models`: for the provider that the chat is on, and for each one that it agreed to. Never signed, in no mode. It answers what
`GET .../options` answers, and that has the models of the new provider alone.

When nobody agreed yet, or the name leads to another server than it did then, the answer is 409 `agreement_needed`, and
nothing was changed. For the provider that the chat is on that is so in one case: its name led to a server of the owner's,
and leads to the company itself now (record 0017, "The company itself"). The app then loads the machine's list, shows
`provider.ask` of that entry as it is, and sends the person's yes:

```
POST /app/v1/sessions/<id>/provider
{"backend":"native:anthropic/claude-opus-5-6","ask":"Anthropic gets this whole chat: your messages, ...","mark":"company"}
```

- *Signed, in every mode,* with a number from `POST /app/v1/challenge` like a start: it hands the whole chat to somebody
  new, who may be paid by use. `ask` is the sentence that the person read, letter for letter, and `mark` stood beside it in the
  same entry, so the signature covers both. It answers as the `PUT` does, and the chat is on that provider from its next
  message on.
- *Both have to be those of this moment.* The settings can have changed while the sheet was open, also only the address, of
  which the sentence says nothing. Then the answer is `agreement_needed` too: load the list again and show the sheet again. An
  app sends nothing by itself.
- *A model that the list does not have yet.* Its server can have it since a moment ago. This request, and both forms of the `PUT`, wait for
  a look at that server that begins after they came, two seconds at most, and everything is judged after that, also whether the phone is still paired. An app
  that got `model_unavailable` loads the list again. If another choice for the same chat came meanwhile and was taken, this one changes
  nothing, no agreement either, and is answered with 200 and the options as they are.
- *Twice is once.* The same request again, signed anew, as after an answer that got lost, changes nothing and gets 200.
- *Refusals.* 400 `model_unavailable`: neither in the list nor in `own`, or without `models` there, not a model of monad's own loop, a
  session on Claude Code, or one whose id has an address of its own. 400 `invalid_request`: a field that is missing or one
  more. 401 `signature_invalid` and `nonce_refused` as for a start. 404 `not_found`, 409 `session_closed`, 403
  `not_writable` and 429 `too_many_changes` as above; a refusal does not count for the ten. How the server stands is no
  reason to refuse: the next message says what is wrong.
- *When it holds.* From the next message on, for one that waits too, and a queue that is held stays held. The agreement is
  no signature for a message: where messages are signed, one that waits needs its own.
- *A message on its way* goes to the provider that the chat has in the step in which it is sent ("The step in which it
  leaves", above): each request of a turn's first step asks, and one for a provider that the chat has left is not made.
  The message goes to the next one in the same turn. So a chat that somebody takes away from a server that is overloaded
  gets its answer from the other one, and the first gets nothing more. The log has the prompt, the change and the answer,
  and no event of its own for that. The same holds when the provider stays and `providers.json` has another address or key
  for it by then, or its entry no more. A request that is out stays out, and a turn that a model has begun to answer ends
  with that model. The wait before the next request, a minute at most, is not made shorter. What keeps a message back
  comes first: a cancel, a close, a phone that was revoked, a folder, a signature.
- *A provider that cannot be used as it is set up now:* its entry is gone, its key is missing or would go out in the
  clear. A phone's message then waits like one whose model was refused ("A model that the vendor refuses", above): the
  same event, with `"refused":"model"`, `"promptId"`, `"notSent"` and `"waits"`, and another model sends it. So does the
  same one, named again once it is put right. While `providers.json` cannot be read as a whole no choice helps, and none
  does for a session whose id has an address of its own, which keeps its model: the message waits too, the event has
  `"notSent"` and none of the other three, and the next message sends both. A prompt from the computer does not wait: it
  gets the reason.
- *A company that nobody agreed to,* where the chat was on a server of the owner's under its name: the message waits in the same way,
  with the same fields. The event says that nobody has agreed yet, and to choose the model again. The `PUT` with it then gets
  `agreement_needed`, and the agreement sends the message. After a restart or a cancel a message is needed too, as above. It
  is an `options_changed` with `agreed` and the same `backend`.
- *What is kept.* `agreed` in the event has the sentence, only where this change was the agreement. `GET .../options` does
  not say what a chat agreed to: an app tries the `PUT`, and asks when it is told to.
- *Nothing of the settings.* No answer and no event has a key, an address or the path of `providers.json` in it, also where
  a provider cannot be used any more: the event then has a sentence of monad's own (record 0011, "Errors"). `mark` is keyed with
  monadd's own token, so nobody finds the address by trying, and at a company's own address, which is public, it is the word
  `company`. One address does reach a phone, and not out of the settings: a session that was started at the computer on
  `native:openai-compatible/<model>@<address>` has it in its id, which is the `backend` of its summary and of `session_created`. It is
  not cut off there. The id without it is that of another server, the one in `providers.json`, and an app compares ids.

**The idle end.** A vendor process whose session had no turn for 30 minutes (`MONAD_IDLE_END_MS` for tests) is
ended: never during a turn, with a question held or asked, or with a queue that goes on by itself, and never a
native session's, whose background commands live in monadd. The session stays live, its clients and watchers stay,
and its next message starts the vendor again, only once the old one has exited, with its model and effort set again.
A process that ended by itself between two messages, in a crash say, is replaced in the same way by the next message.
One that ends while it is asked for a model has refused nothing: that turn fails, and says that the connection closed.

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

**Who did it.** Every start, message, withdrawal, change of the model or effort, cancel and close goes into the device
audit (`app_audit`) with the device and the session, a change by `backend` with the `provider` and whether it was the
agreement (`agreed`); a message also carries its device in its prompt's `_meta`. A
revoked device's requests in flight are refused when its body has arrived, a start checks the device again before the
session's record and before its first message, and its waiting messages never run (above).

**An older monad on the same state directory.** The database opens both ways. But the `monad gc` of `1602c05` knows
nothing of copies and chats: it takes `worktrees/chat` for a repository and a copy for a review's worktree, so on a
state directory this version wrote it would remove by force the copies and chat folders of closed sessions older
than its cutoff, work in them included (branches stay). Do not run an older `monad gc` there. A monad from before
`options-v1` does not know the event `options_changed`: it cannot attach to a session that has one, nor run monad's own
loop in it. The phone's pages of that log are read as before. One with `options-v1` and without `providers-v1` reads
`options_changed` without the field `agreed`. It runs a chat that changed its provider only where it knows the name: on
`anthropic`, `openai` and `openai-compatible`. It says of one on `openrouter`, or on a name of the owner's, that it cannot run its
backend, and it refuses a `providers.json` with such a name, or with `paid`, as a whole, so that its own loop runs nothing at all.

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
  otherwise. Where messages are signed a withdrawal, which the phone does not sign, does not release it: a signed message does.
- A prompt from the command line on a held queue runs first; the queue goes on once its turn has ended well.

## Folders of an area (`folders-v1`)

The owner wants to start a session in any folder that he picks on the phone. Registering each on the computer first is
what "Registered folders" asks for, and it stays the only way to say that a folder's code is one's own. An area is the
smaller word: "a phone may pick a folder in here". Nothing is open before the computer names one.

| | registered | picked in an area |
|---|---|---|
| Said on the computer | `monad project add <folder>` | `monad project add <folder> --area`, once for all in it |
| Trust | trusted, in its own copy not | not trusted |
| Its own copy, fix mode | yes | no (`not_registered`) |
| The project's `CLAUDE.md` and rules | yes | no; what its settings deny or ask about holds all the same in Claude (record 0007) |
| monad's checks tool | yes | no: checks run what the folder's own files name |
| Messages | signed in fix mode | signed where the folder was no repository when the session started |

**An area** is taken like a registered folder, by its real path, and refused where that is (a file system root, the home
folder or one that holds it, monad's state directory). It need not be a repository. It is refused besides when it belongs
to another user, is on another disk than the home folder, is hidden or `node_modules` or lies in such a folder, cannot be
read, and on Windows, which has no user numbers. The disk is compared because another one can be exchanged for one with
other folders at the same path, and because a server that does not answer would hold monadd up. The folder is read once as
it is named, so that a question of macOS, about the documents say, comes while the person sits there. Areas have a table
of their own, `areas`: an older monadd on the same database would take one for a registered folder.

**A place** is `{"areaId", "path": ["github", "monad"]}`: the area's id and the names on the way, at most 32 of at most
255 characters, `[]` for the area itself. monadd joins them and takes the result only when all of this holds
(`Projects.place`): the folder's real path is exactly that path, so no link is on the way, no `..`, no other spelling
and no other case that the disk would take for the same; no name on the way begins with a dot, is `node_modules`, or
holds a slash, a backslash or a control character; the folder and each on the way to it belong to this user and are on
the home folder's disk; and it is neither the home folder nor near the state directory. The list and the start ask the
same function, so what is not shown cannot be started in. Every refusal of it is 404 `project_unavailable`, with one
sentence, whatever the reason: that a hidden folder is there is not said.

**What a phone gets.** `GET /app/v1/projects` has `areas` (id and name), `recent` (at most ten folders that phones picked
and can still pick, the newest first, from the sessions themselves) and, for each registered folder, its place as `folder`,
null outside every area. `POST /app/v1/folders` with a place answers the folders right below it, repositories first, then
by name: `{"folders":[{"name","repository","projectId"}],"more"}`, at most 5,000 (`FOLDER_LEVEL_MAX`), with the id of those
that are registered. Names only, never a path, a file or a count of files. It is not signed, as reading is not. Reading
5,200 folders took 20 to 140 ms on the development Mac. Requests for a level that is being read share it, so one with very
many folders is in monadd's memory once. Where the area is off the list by the end of the reading, all of them get
`project_unavailable`.

**News of the lists** (`details-v1`). When a folder or an area is added, named anew or taken off its list, every connected
phone gets the event `folders-changed` on the machine stream at once, with `{}`: it does not say which, and the phone loads
`GET /app/v1/projects` and the level that it shows again. A list or a level that is asked for from then on is read anew. Where
one that began before still runs, whoever asks waits for its end and all of them share the next one, so somebody who adds many
folders one after the other has nothing read more than once at a time. `monad project add` and `remove` in a terminal have
monadd do it (`/v1/projects`), so they are heard. Three things are not: what a second monadd on the same database writes, or anything else
that writes into it; a folder that is made, renamed or deleted on the disk; and what happened while the phone was not
connected, so it loads the lists again when its stream opens. A summary's `writable` and `project` follow the lists too, and no
`session` event comes for that alone.

**A start** names `folder` in the place of `projectId`; both, or the area itself, is `invalid_request`. The signature covers
the body and so the place. A registered folder named by its place is that project, with all that it may. Any other is a
picked one: `ownCopy` is `not_registered`, the session is `interactive`, its record is `untrusted`, whatever
`defaultTrust` would say of the folder, and its origin row says `repository` or `folder`, what it was at that moment, with
its path and an id. The folder keeps that id: later picks get the same one, and so does a registration. The summary names
the folder by it in `project`, but `projects` does not list it, so an older app and the mixed sessions never take a picked
folder for a registered one. The audit's line of a start has `picked`.

**In the summary** (`details-v1`) `"picked": true` says so of the session, from its origin row, for good: also when the folder
is registered later, since the session keeps its careful form, and once it is closed. An app can say with it what an
agent's git can do in such a folder ("What this does not protect against"). `folder` is the place that the folder of `project`
has now, of a picked folder, of a registered one, and of the one that an own copy was made from. It is absent for one that is
in no area or is an area itself, and where `project` is null. The name alone does not tell two folders apart.

**Which sessions a pick opens: its own.** `Projects.writable` asks the session's origin row, never a list of folders. A
session that a phone started while the folder was registered, or that the computer started there, has no such row, so it
stays shut when somebody picks the folder later. A picked session is writable while its folder is registered or can still
be picked, and is still a repository if it was one: another folder in its place can hold anything, and there an unsigned
message would read it. The area taken away shuts it at once; named again, which gives it its id back, it opens it. It is never writable
in another mode than `interactive` nor when trusted: a session that somebody at the computer moved to fix mode is the
computer's.

**A folder that is no repository** can hold many of them, and the agent reads in it without a question. So there every
message is signed, not only the start (`SessionManager.signsMessages`, `signsMessages` in the summary). What the folder was
at the start decides, so a `.git` that somebody makes there later changes nothing. A held queue goes on there as in fix
mode, only by a signed message.

**No checks tool.** monadd gives a picked session no `run_checks`, neither Claude nor its own loop: the tool runs without a
question, and what it runs and reads follows the repository's own files. Measured: in an untrusted session it ran a
program that the repository's git config named, and in a folder whose `.git` points elsewhere it reported on that other
repository.

**An older monadd** on the same database finds no `areas` in its table of registered folders and does not know the two
kinds of origin, so it lists no picked folder and lets no phone write there (tried with the version before this one).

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
`seq` and `askedAt` (of its `permission_requested`), `card` and `nonce`. The answer has at most 32 MiB and can leave the
newest questions out, without saying so; one that is left out gets no nonce either. The machine stream sends every open
question when it opens.

**The card** is a JSON text, and that text, byte for byte, is what the phone shows and what an answer is about.
`questionCard` (`packages/engine/src/question-card.ts`) makes it from the request, the session's folder and where the files of the
call are on the disk, and of nothing else, so the same question gives the same text for as long as its files are where
they were. It is made once, when somebody first reads the question, and kept with it until it is settled, or until a yes
finds a file somewhere else (below), so a phone that lists again and again costs no more than the sending. `monad run`,
`attach` and `exec` print the same card under the title of a question since 2026-12-22, and still take a yes there when
the card says that something is missing. Its fields are those the phone
knows, no other, because the phone allows nothing on a card that has a field it cannot show. `noEndsAnswer`, and `part` in `changes`,
came on 2026-12-24, agreed with the app's side before the app's first build: one that knows neither can only say no to such a card.

| Field | What |
|---|---|
| `title`, `kind` | the agent's own; after the title, as JSON, any argument that has no other place (`Bash {"run_in_background":true}`, `Edit a.ts {"replace_all":true}`), and the server of an MCP tool that is not monad's own, with where it comes from (`{"mcpServer":{"name":"tracker","source":"project"}}`), because a repository can name its server as it likes. In the title too: where a file really is that is somewhere else than its path says (`Write NOTES.md -> /home/a/.zshrc`) |
| `tool` | the tool's name, where every field that names it agrees (`permissionToolNameTrusted`); without one the card lacks "which tool asks" |
| `command` | the command of a shell call; the plan of a plan approval; for any other call without a change, its arguments as JSON |
| `folder` | the session's folder, as `asked -> real` when a link stands in its place, because it can lead to another project by then; a yes looks at it again. Claude's commands start in it, whatever an earlier `cd` did. With ", or a git worktree of it" after it where Claude may be in a worktree: a helper agent, and any call once the session entered one or started a workflow |
| `reason` | what the agent says it is for, and any text of the call that is not on the card yet |
| `changes` | the diffs of the call, or, for monad's own file tools, the change that their arguments describe. With `part` (only ever `true`) an entry is one place of a file and not all of it: see below |
| `paths` | the places it names |
| `choices` | every option with its kind, in the agent's order, "always" too: the phone shows no button for it |
| `noEndsAnswer` | only ever `true`: a no to this ends the agent's whole answer. So it is with a change of files by Codex (record 0020) and with every question of opencode's (record 0021). Absent means "not known" |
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

**What is only a part of a file.** An entry with `part` shows whole lines around a change, and the file can have more before and after them.
Several entries can then have one path. It always has an `old`, which is empty where lines come in with none around them, and where a file is written as it was (`new` is empty then too). Only what monad
itself knows sets the mark: for opencode it makes the change from the file on the disk and leaves the rest out itself; for Codex, whose
patches show each place with a line before and after it, it compares the entry with the file that it reads, and one that holds the
whole file has no mark. A new file, one that goes and one that is replaced as a whole have none. Under the names that carry this from an
agent's adapter to the card (`_meta["monad.sh/parts"]`, `["monad.sh/noEndsAnswer"]`) nothing from outside counts: `acp-client.ts` takes away
what the program sent there. The edits of Claude Code and of monad's own `edit_file` have no mark, and that means "not known": their `old`
and `new` are the text that the model chose, which can begin in the middle of a line, and monad has not compared it with the file.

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
   (409 `queue_full`), the session is being closed (409 `session_closed`) or its words are a command that monad does not
   send (400 `command_refused`): the whole answer is refused. A yes when a
   file of the card is somewhere else by now: 409 `card_changed`, and the next list has the new card. A no counts then too.
7. The audit (`question_answered`: device, session, question, its number in the log, choice, kind, the card's hash),
   then the policy. An answer that changed nothing is in the audit too (`answer_refused`, with why). Those refused in
   steps 1 and 2, or for a body that is no answer, get at most ten rows a minute for a device, because the request key
   alone can send them.

The answer is `{"accepted": true, "by": "this"}`. The same yes or no again, its nonce and signature the same (in a
request that is signed and sealed anew, as every repeat is), gets the answer it got, a refusal or a failure included,
and does nothing: the reply is kept with the spent nonce for 15 minutes, at most 32 for a device. A revoked device gets
`device_revoked` before any of this, also when it was revoked while its answer was on its way.

**A denial with words.** The note goes to the session as a message of that device, as if it had sent it signed: with an
id of its own, exactly once, behind the messages that wait already, also in fix mode. An agent can end its turn over a
denial (`claude-agent-acp` does for a plan), and a turn that ends so holds the queue; not after a denial with words,
which are the person's decision about how to go on, for as long as the words of any denial of that turn wait: once all
are taken back, the end of the turn holds the rest as any other. A cancel after it still holds. While they wait, each answer with
the queue says of them `"withDenial": true` (`details-v1`), and of no other message anything; those that waited before monad kept
it look like any other.

When its words could not go, the whole answer is refused (step 6), so that the person knows before anything is denied, and
can deny without them. If monad fails to write them down after the denial, the answer is 500, and the audit has both.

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
| a policy of monad's | `policy:interactive`, `policy:review`, `policy:fix`, and `policy:skip` where nothing asks (record 0018) | never asked |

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

## What the sessions used (`usage-v1`, milestone 5)

`GET /app/v1/usage?from=&to=` answers for whole days where the computer is, both included and 31 at most:
`{timeZone, entries, projects, sessions}`. An entry is one day, one backend, one model and one session, with
`tokens: {input, cached, output, turns, unknownTurns, partialTurns?}`, and the phone does all the adding, so that a total is always the
sum of the parts it shows. `cached` is a part of `input`, and thinking a part of `output`. `projects` and `sessions` have the names for
the ids in the entries. Every phone gets the same, closed and archived sessions are in it, and nothing of a mixed session is. An answer has
32 MiB at most, like every other. That is some 125,000 entries; beyond it the phone gets `internal`, and fewer days work.

**Where it is kept: in the event that ends the turn.** That is a `turn_ended`, or an `error` in its place. It has
`turn: {backend, model?, tokens?, partial?}`, or `notSent` where the message never left, which counts for nothing. An `error` with neither
ended no turn, or is from before this. `backend` and `model` are what the message went out on, whatever the session has by now. After a crash they
are what the session had as the message went into the log: a provider that somebody changed in the moment before it left is not known then.
An older monadd reads past the field. An index over the events that count (`idx_turn_ends`) lets monadd read some days without the rest of
the log. A database from before gets it as it is opened, and one that another program keeps locked is read without it.

**What nobody said is "not known", never 0.** A turn without `tokens` is one of `unknownTurns`: it failed, it was stopped before an answer, the
server counts nothing (0 of everything means that too), a monadd ended in the middle of it, or it is from before this. Three kinds of turn are in no
count: one from before this that ended with an error, because such an error does not say that it ended a turn; one that somebody had just stopped as
monadd was killed, before the harness had answered the stop; and one of a monadd that died while another one ran a turn of the same session. `partial` stands beside counts that are too low, or can be:

- a turn that was stopped, always: a request can have been on its way, and nobody says what that used;
- a step of monad's own loop whose server gave no count, or 0, for example because the time was over (`monad.sh/usagePartial` in the answer);
- a turn in which Codex or opencode shortened the conversation by itself. Their answers leave out what that used, and only an update in
  the turn says that it happened (`shortensUnsaid`);
- an answer of Claude Code during which a workflow ran (record 0007): the answer has nothing of what the agents used after it was given.
  What Claude says once the workflow is over is counted as one more turn that is not known, as below. MEASURED: what the agents had used by
  then is in the answer to the next message, where that ended the turn or came after a Stop. So a small message after a Stop can say many
  tokens, and nothing says why. The sum counts none twice. After a workflow that ran to its end no answer has them;
- the first count of Claude Code after it took up a conversation from before: the adapter leaves out helpers and what Claude does on the side.

**Each harness counts in its own way,** and `packages/engine/src/usage.ts` is the only place that knows how. Measured with the pinned
programs against a server that counts 1115 tokens for a request:

- Claude Code: the rows by model (`_meta.quota.model_usage`), not `usage`, which has the main conversation alone. So a turn can have
  several models: helpers have their own row. It counts as a turn where it used the most. Claude Code asks for a title of the chat beside
  a turn, and that request is in the rows of this turn or of the next.
- Codex: `usage`, whose input is without what came from a cache. The model is the chosen one, else the one its answer names.
- opencode: `usage`, with the thinking beside the output, where the two others have it inside. By itself it would also send a long conversation once
  more after an answer, to have a shorter one ready, and say so nowhere. monad has that off (record 0021).
- monad's own loop: `usage`, with the cache inside the input.

What Claude Code does by itself, because a command or a helper in the background ended or by its own clock (`ScheduleWakeup`, `CronCreate`), is
in no turn's count. The update that ends such work says what the conversation has cost so far, so each is one turn that is not known. Two things keep it
from being counted too often. Of several commands that ended together only the last has work of its own, and the others say the cost from before.
Helpers that ended together say their own cost there, so they count as one turn each, which is more than there were. And where Claude Code takes a
message into work that runs already, the end of that work is the end of the turn, whose answer has the tokens. After work by the clock the person's own
answer can come behind that end, and is the turn that is not known.

**A turn is of the day on which it ended,** also one that the next start of monadd ended for a monadd that was gone. Days are the
computer's, by the zone that it had when monadd started, which `timeZone` names. One with 23 or 25 hours is a whole day.

**Names.** A session has the registered folder that it is in or was copied from, or the one that a phone picked for it, also when it is closed or
the folder is taken off the list, where a summary names none: what was used in it does not go away. A folder that was registered once has the name of then, also where a summary calls it by the
folder's own. A session in a folder that nobody registered or picked is in the answer without one, and the path is said nowhere.

Costs are not in it. Claude Code and opencode estimate them, and Claude Code's running total went back after its program was killed.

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

**Signatures.** Every POST is `device+signature`, since each spends the owner's money or ends a turn; the GETs are
`device`. The signature covers the method, the path with the session's id, and the SHA-256 of the body, whose fields
are all of these and no other (strict schemas in `packages/protocol/src/mixed.ts`):

| Route | Signed fields |
|---|---|
| start | `projectId`, or nothing |
| preview | `destination`, `role`, `text`, and at most one of `context` (literal text) and `shareTurn` (the number of an answer in this session) |
| confirm | `confirmation` (the reference of one preview, once), `previewSha256` (over the exact bytes of the preview's answer once it is opened, so before the seal, as every hash of a body in an approval) |
| cancel | `promptSeq` (the turn's prompt; an older number stops nothing) |

**The body limit.** A preview takes 300,000 bytes: its two texts have at most 24,000 characters each, and JSON can
write one as six bytes. The other three take the listener's 64 KiB.

**Isolation.** A session belongs to the device that made it, checked at every route; another phone's, and one made at
the computer, are 404. None of them is in `GET /app/v1/sessions`, the machine stream or the search. A revocation
drops the phone's previews and stops its turns, and the pairing is checked once more right before a turn
goes out and before its answer is kept. A new pairing is a new device and cannot open the old one's.

**Answers.** A start 201 with the id, a preview 200, a confirmation 202 with the prompt's number (the turn runs on, and
the log has its result), a cancel 200. Refusals: `mixed_busy` 409, `mixed_unavailable` 503, `mixed_preview_limit` 429,
`mixed_provider_failed` 502, `project_unavailable`. Starts, confirmations and stops are in the device audit with the
session and the prompt's number, never a text; a confirmation that cannot be audited is not sent.

## Proof on both sides

Decided by monadd's side and the app's on 2026-12-21 and 22, before any phone was paired, so nothing had to stay
compatible, and built in monadd on 2026-12-22: there was no time in which both ways worked. The bytes are in
`packages/protocol/src/app-proof.ts`, with examples under `proof` in `packages/protocol/src/app-vectors.json`. In the
daemon `proof.ts` has the request, its seal and what one opening of the door remembers, `reply.ts` the answers,
`stream.ts` the streams, `pairing.ts` the pairing, and `server.ts` the order. What this section says of the phone is
the contract for the app, whose code comes in a pull request of its own.

**Why.** Whoever holds the app port while monadd's door is down gets what `tailscale serve` passes on. With the token
that stood here before he had the token, the messages and the searches, and he could answer, and show the phone
sessions and questions that do not exist. Now a request holds no text that he can read and nothing that he can use
again, and an answer that monadd did not make does not count.

**Why answers are sealed and not only signed.** Somebody who takes the port while monadd is down can keep a connection
that he accepted, let the port go, and pass everything on to the door that monadd then opens. With answers that were
signed and readable, a program that did so read every one of them and put an event of its own into a proven stream, and
all signatures fitted (run against a phone's code on `URLSession`, with a small door made of this repository's
functions; that tailscaled keeps its connections to the port open in the same way is assumed and not measured). With the
answers and the events of a stream sealed, the same program read nothing, and its event ended the stream.

**Four keys, no token.** All are P-256.

| Key | Whose | What it does | Where the private part is |
|---|---|---|---|
| approval key | the phone's | signs what can change the computer (`monad-app-v1`, "Signed requests") | Secure Enclave, behind the fingerprint |
| request key | the phone's | signs every request | Secure Enclave, this device only, no fingerprint. If a signature for each request is felt on a real phone, the Keychain, this device only |
| sign key | the machine's | signs every answer | `app-keys.json` in monad's state directory, 0600 ("Devices") |
| agree key | the machine's | with a one-off key of the phone, makes the keys that seal a request and its answer | the same |

A phone makes its two keys anew for each code that it reads, and never uses them for another one, also not after a
pairing that failed or was revoked. The machine makes its two once, together; new ones end every pairing. monadd stores
public keys and nothing else about a phone's secrets. A key that signs never seals, and the approval key never signs a
request: each kind of text has a first line of its own. The phone's public keys are no secret: whoever sees a signature
and what was signed can compute the key that made it.

**The request key can be used only while the phone is unlocked,** and leaves neither the phone nor its backup. So nothing
is asked in the background of a locked phone. monadd cannot see which rule a phone's key has.

### Encodings

- **Bytes in text** are base64url without padding, in the one spelling that an encoder writes. A reader decodes, encodes
  again and compares, and refuses `=`, `+`, `/`, white space and a last character with bits that belong to no byte.
- **A public key** is X9.63 uncompressed, 65 bytes that begin with `04` (87 characters), and a point of the curve. This
  is what headers, texts, JSON, the digits and the seal use. Only the link has keys compressed: 33 bytes that begin with
  `02` or `03` (44 characters).
- **A signature** is ECDSA P-256 with SHA-256 over the text's bytes, raw r then s, 64 bytes (86 characters). Both values
  of s that verify are taken.
- **A SHA-256**, wherever one is written, is 64 hex digits in lower case.
- **An id** (machine, device, pairing) is 36 characters and nothing behind them: 8, 4, 4, 4 and 12 hex digits in lower
  case, with dashes between. Nobody looks at the version or the variant that some of these digits say, here, in the link
  or in JSON. Some regular expressions let `$` stand before a line break at the end; a reader checks the length too.
- **A door**, **a number** and **an answer's number** are 16 random bytes each (22 characters); the pairing's `secret`,
  `reveal` and `random` are 32 (43 characters). All come from the system's secure random numbers.
- **A time** is the milliseconds since 1970 in 13 decimal digits, the first not 0. A phone whose clock has fewer says
  that the clocks differ without asking.
- **An address** is `https://<host>:<port>` and nothing more. The host has 1 to 253 characters: labels with a dot
  between them, each of 1 to 63 of `a-z`, `0-9` and `-`, without `-` at its beginning or end and without `xn--` at its
  beginning. The last label begins with a letter, so it is never an IP address. The port is 1 to 65535 without a zero in
  front, and not 443, 8443 or 10000, which are Funnel's. `app.json` takes the same form and no other. Outside test mode
  the host also ends in `.ts.net` ("Pairing", the link). That is checked where a link is made or read and not in the
  form of `app.json`, so a file with another host can still be read and put right.
- **A target** is the path and query of a request, 512 bytes at most, in the one spelling that no HTTP library and no
  proxy rewrites. A path is one or more segments, each with a slash before it, none of them empty, `.` or `..`. A query,
  if there is one, is a `?` and at least one character. In both, letters, digits, `-`, `.`, `_` and `~` stand for
  themselves; every other byte is `%` and two hex digits in capitals; a byte that may stand for itself is never written
  with `%`. The only other characters are `&` and `=` in a query. So a space is `%20`, a plus `%2B`, a colon `%3A`, and
  a slash or question mark in a value `%2F` or `%3F`.
- **A text** that is signed is printable ASCII, lines joined with one line feed (`0A`), none at the end. No field can
  hold a line feed, each kind of text has a fixed number of lines, and the first line names the kind, so no two inputs
  give the same bytes. A field that is not of its form is not signed by one side and not verified by the other.

Right and wrong examples of ids, addresses and targets are in the vectors, `ids`, `addresses`, `tailnetAddresses` and
`targets`.

### A request

Seven headers, each exactly once. Nothing in them is secret.

| Header | Value |
|---|---|
| `Monad-Device` | the device's id; until there is one, the pairing's |
| `Monad-Door` | the id of the door that the phone knows, or `-` (one hyphen) |
| `Monad-Time` | the phone's clock |
| `Monad-Number` | a number that the phone makes for this request and never again |
| `Monad-Key` | the public key of a pair that the phone makes for this request and never again, also for one without a body |
| `Monad-Body` | the SHA-256 of the body as it is sent, so of the sealed bytes; without a body, that of nothing (`e3b0c442...`) |
| `Monad-Proof` | the request key's signature over the text below |

A request that the approval key signs has `Monad-Nonce` and `Monad-Signature` besides ("Signed requests"): both of them
or neither.

**The text**, 13 lines:

| Line | What |
|---|---|
| 1 | `monad-app-req-v1` |
| 2 | the method: 1 to 16 capital letters |
| 3 | the target, exactly as sent |
| 4 | the computer's address: for the phone the one from the link, for monadd the one that it kept with this phone, whatever `Host` says |
| 5 | the machine's id. Like the address it is in no header, since both sides know it |
| 6 to 10 | the values of `Monad-Device`, `Monad-Door`, `Monad-Time`, `Monad-Number` and `Monad-Key` |
| 11 and 12 | the values of `Monad-Nonce` and `Monad-Signature`; `-` and `-` for a request that does not have these headers |
| 13 | the value of `Monad-Body` |

**The door** has a random id, new each time the app listener opens. `POST /app/v1/pair` always has `-` in its place,
also when the phone asks a second time and knows the door by then. `GET /app/v1/machine`, exactly this and without a
query, may have `-` or a door. For any other request `-` is not a door, and there is no text. The phone learns the id
from any signed answer and keeps it with the pairing. It is no secret, and an old one costs one `door_changed`. Only a
phone that has none sends `-`.

**The address** is there because of a link that somebody changed on its way. With another address in it and all else as
it was, the six digits come out the same on both sides, and whoever is at that address could pass everything on for as
long as the pairing lives. With the address in what is signed and sealed, monadd opens nothing that was meant for
another one. Since 2026-12-30 monadd keeps with each phone the address that its code had, and the phone signs that one for good. Before, monadd took the one
in `app.json`, so a computer that got another name, or none, lost its phones on every way. They still reach it only where it is: record 0023, "Pairing at home".

**Test mode has no address of its own.** There too `app.json` and the link carry an ordinary one, such as
`https://monad-test.example:7443`, and both sides sign it. Only a Debug build of the app connects to the loopback port
instead of that address, and it still signs the address.

**No other header changes what a request does:** not `Last-Event-ID`, `If-Match`, `Accept`, `Accept-Encoding` or
`Content-Type`. `Host`, `Origin`, `Sec-Fetch-Site` and Tailscale's headers stay filters that can only refuse, and
`Content-Length` and `Transfer-Encoding` only say where the body ends. monadd takes the target as it arrived, before it
decodes anything: one that was rewritten on the way (`%252F` to `%2F`, `%2F` to `%2f` or `/`, `/` to `//`) is not of its
form or does not fit, and is refused and never repaired.

### Sealing

Everything with a body is sealed, requests and signed answers alike. That is why the search is a `POST`. What has no
body (every GET, a `POST /app/v1/challenge`, a 204) sends no bytes, not a seal of nothing.

**The keys of one request.** Both sides compute, from the pair in `Monad-Key` and the machine's agree key:

1. ECDH of one side's private key and the other side's public key. The shared secret is the x coordinate, 32 bytes,
   zeros at its front included.
2. HKDF-SHA256: that secret; as salt the key in `Monad-Key`, then the agree key, 65 bytes each, 130 in all; as info a
   **seal's text**; 44 bytes out. The first 32 are an AES key, the last 12 an IV.

There is one seal's text for what the phone sends and one for each answer, so each has keys of its own:

| Seal of | Its text | Lines |
|---|---|---|
| a request's body | `monad-app-seal-v1`, then lines 2 to 9 of the request's text: method, target, address, machine, device, door, time, number | 9 |
| an answer's body, or a stream | `monad-app-res-seal-v1`, then lines 2 to 6 of the answer's text (below): device, door, number, the answer's number, status | 6 |

**The seal** is AES-256-GCM of the body with that key and IV and, as additional data, the seal's text again. What goes
out is the encrypted body and the tag of 16 bytes behind it, so 16 bytes more than the body and never fewer than 17. The
phone signs its request over what goes out, and monadd its answer. monadd never says which part of a seal was wrong.
What is inside is JSON, whatever `Content-Type` says; both sides send a sealed body as `application/octet-stream`. A
route's limit counts the body before it is sealed. The phone keeps the private key of `Monad-Key` in memory until it has
read the answer, or for as long as the stream lives, and then forgets it.

**Signing again means sealing again:** a new number, a new time, a new pair for `Monad-Key`, and the door that is now
known. The old bytes are never sent with a new number, and nothing is ever sealed twice under one pair.

**An answer's number** is new for every answer, also for a second answer to the same request. Whoever holds the port can
send a request twice and gets `request_repeated`, whose words he knows. Without a number of its own it would be sealed
with the key and IV of the first answer, and he could read the beginning of that one.

### What monadd checks, in this order

1. The filters ("Every request"). Refused: unsigned. So is every request, with `host_refused`, while `app.json` cannot be read, and on Tailscale's
   way while it has no address. (Without the machine's keys the door does not open at all.)
2. The seven headers, `Monad-Nonce` and `Monad-Signature`, and the target: their forms. Refused: 401 `unauthorized`,
   unsigned. A `HEAD` is refused here too, for any target: its answer has no body, so under a pairing's id nothing would
   say whose it is. `POST /app/v1/pair` leaves this list here, whatever id it names ("Pairing").
3. Whose request it is: a device that is paired, one that was revoked, or the pairing, whose id stands for its device
   once that is made ("Pairing"). Nobody's: 401 `unauthorized`, unsigned.
4. The proof, which covers headers alone. It does not fit: 401 `unauthorized`, unsigned. The failure limit counts the
   401 of 2, 3 and 4, and answers 429 `too_many_failures`, unsigned, when there were too many. A request whose proof
   fits never asks that limit. Up to here monadd has read nothing of the body. A device's id is no secret, and whoever
   knows one could otherwise have monadd hold 2 MiB for every connection that he opens.

A sender without a proof that fits gets the same 401 for every target but `pair`, with a route behind it or without: he
does not learn which routes there are. **From here on every answer is signed and sealed, except in step 10,** a 404 for
a route or a session that does not exist included, so an older monadd without a new route says so and sets off no alarm.

5. Another door than the one that is open: 409 `door_changed`. (`-` names none, and passes.) This comes before every
   other signed refusal, because the phone takes another door from this one only. A phone that was revoked while monadd
   started again would otherwise take `device_revoked` for a stranger's answer, learn no new door, and get the same each
   time.
6. A device that was revoked: 401 `device_revoked`. A pairing that ended without a device: 410 `pairing_expired` or
   `pairing_failed`.
7. A time more than 60,000 ms away from monadd's own clock, either way: 401 `clock_differs`. Exactly 60,000 is taken.
   Such a request never runs later, whichever clock was wrong: monadd remembers the number of one before its time with
   that time, so its bytes get `request_repeated` once the time fits, and takes nothing any more that is as old as one
   after its time. Two are left out, and can run once their time fits. A GET does nothing that a person asked for, and a
   phone whose clock is wrong sends many. `POST /app/v1/pair` makes no device, and whoever saw the code could use up the
   numbers of the pairing with it, with keys of his own.
8. A number that this device, or this pairing, sent before at this door: 409 `request_repeated`. monadd forgets a number
   when its time and the moment when it ran are more than 60,000 ms ago, so exactly 60,000 still counts, and remembers at
   most 4,096 for a device. While it knows the number of a request that ran it says so, also when the time does not fit
   any more: `clock_differs` would tell the phone that it did not run.
   One more is 429 `too_many_requests`: a number is never forgotten early, or its request could run twice. monadd also
   keeps the latest time of all that it forgot, and refuses that time and every one before it with `clock_differs`, so
   that nothing runs again when its own clock goes back. The numbers of 7 count among the 4,096. When one of them finds
   no place, everything up to its time is refused. So a phone can be refused until two minutes after the latest time that it
   ever gave, or until monadd starts again: when it sent 4,096 requests other than a GET while its clock was ahead, or
   when monadd's own clock was past that time once and went back. (`RequestNumbers` in `app-proof.ts` does 7 and 8.)
9. Another Tailscale login than at the pairing: 403 `login_refused`. Whoever passes a request on writes that header, so
   this comes after the number is counted. Otherwise he could get a signed refusal for the phone's request with another
   login, and then let the same request run.
10. The body: within the limit of the target's route, or 64 KiB where there is no route, within 30 seconds, and with the
    hash that `Monad-Body` names. (2 MiB in 10 seconds would need 1.7 Mbit/s.) Refused: 413 `body_too_large`, 408
    `request_timeout`, 400 `invalid_request` for a GET that has one, and 401 `unauthorized` for another hash, all
    unsigned: anybody can put a body of his own behind headers that are right, so none of these says anything about the
    phone's request. The phone keeps to the limits itself. Once the body is there, up to 30 seconds went by, so monadd
    looks at 6 again and refuses as there, signed, before anything runs. A pairing that is no longer kept by then is 410
    `pairing_failed`. (5 and 9 need no second look: when the door closes the connection goes with it, and neither the
    request's login nor the device's changes.)
11. A body that does not open: 400 `seal_refused`.
12. The route, the query ("Every request" has both), the approval key's signature where the route wants one, and the
    handler. A pairing's id may ask `POST /app/v1/pair/token` and nothing else, a device's id everything but that. The
    other way round is the signed 404 `not_found` of a route that does not exist. That a sender is known does not mean
    that he may ask: a phone is known here before anybody has typed its digits.

**The rest of a body that is refused.** A known phone gets a refusal in 5 to 9 behind its body, and so `device_revoked`
when it is revoked while the body comes. monadd reads what still comes and throws it away. When the body came whole, the
answer goes out and the connection stays for the next request. When the body is larger than the limit of step 10, or the
30 seconds are over, the answer goes out there, says `Connection: close`, and the connection ends.

It does not go out sooner because of `URLSession`, which sends the head of a request and then its body. When a whole
answer comes before the body is out, it closes the connection itself, and other requests that were in line for that one
are lost, each `POST` for good. The phone's side measured that with a server that never closes first, with 300 requests
refused and 300 taken at once and bodies of 40, 900 and 200,000 bytes. With the refusal as soon as the head was there,
it opened 237 to 265 connections and lost 10 to 20 of the requests to be taken; with the refusal behind the body, 6
connections and none.

It also measured the app's own code with a monadd that had just started again: 60 requests at once, half of them `POST`,
12 starts, so 720 requests in a run (Bun 1.3.14). 17 and 21 were lost when monadd closed the connection behind each
refused body, 0 to 11 when it kept that but sent the refusal early, and none in six runs with the refusal behind the
body, as it is here. monadd's side also sent 1,000 `POST` requests with `URLSession` on
macOS, 60 or 100 at once and half of them refused: 6 connections each time, and none lost. (Early: 7 to 15 connections,
and 5 of 180 lost.)

A connection that is cut while `URLSession` still sends can cost the answer too: with 2 MiB, 10 of 30 arrived, and 30 of
30 when the rest was read (by the phone's side).

The price is that the answer comes as late as the body, and that a phone whose body is over the limit can lose it when
the connection ends, because more is on its way. The app keeps to the limits itself.

The answer is made when it goes out. A phone that this monadd revoked meanwhile hears `device_revoked` then, unless it
named another door: from that it takes nothing but `door_changed` (step 5). The connection of a revoked phone ends
behind such a body, and its answer says so. When the database cannot say whether it was revoked, it counts as revoked
for that. A body that was taken and is refused by the second look of step 6, because another process revoked the phone
meanwhile, does not end it: the phone gets only refusals there.

The refusal of a body in chunks says it too, and its connection ends in the same way. Bun takes trailers behind the
chunks for the next request and answers that with a 400 of its own, unsigned, which a proxy could hand to whoever asks
next on that connection; and monadd cannot tell that trailers came. This costs the app nothing as far as is known.
Measured: `URLSession` on macOS 27.2 names the length of every `httpBody`, over HTTP/1.1 (by the phone's side) and over
HTTP/2, and the app sends no other body; `ReverseProxy` of Go 1.26 passes such a body on with its length, and only one
without a length in chunks. Measured on 2026-12-25 with `URLSession` on another Mac, through a real `tailscale serve`
(1.106.4): the length of a body arrives, the Host is the address in the link, Tailscale's header with the sender's login is
there, and an answer that says nothing for 110 seconds still comes. Assumed: that an iPhone does the same.

At most eight refusals of one device or pairing wait at a time, because somebody who kept one request can send it on as
many connections as he likes. A ninth goes out at once, and its connection is cut half a second later, with what is in
line for it. A request that came in one piece with the ninth can still run and lose its answer. `URLSession` opens 6
connections to a host, so it does not get there by itself. (There were four places first. The phone's side saw 0 to 4
refusals without one in 720 requests, 60 at once.) A proxy that takes HTTP/2 from the phone can open one for each
request, so there a phone that asks for much at once does. That costs nothing, because such a proxy has nothing in line
for a connection: with `ReverseProxy` of Go 1.27 in between, 56 of 180 refusals found no place, and none of the 360
requests was lost.

A refusal in 1 to 4, and an unsigned one of step 10, goes out at once as well. monadd reads on for half a second and 256
KiB at most, which is enough for a small body, and then closes the connection.

**A request in flight.** When its device is revoked before it was answered, it is answered with `device_revoked`, and
what it asked for may have been done by then. (While its body still comes, that answer waits for the end of it, as above
and 30 seconds at most, but nothing of the body is kept from there on.) Only the phone's own `DELETE /app/v1/device`
gets the answer of its route. When the door closes or monadd stops, its connection is closed without an answer and never
with `device_revoked`: every phone with a request in flight would otherwise read, signed, that it was removed. When the
last device is revoked, its requests in flight get `device_revoked`, and the door closes a minute later and never before
these answers are out. Not so when app-keys.json was exchanged or lost and a pairing is opened with
other keys: the phones of the old ones are revoked, the door closes at once, and a request whose body still comes gets no
answer.

### An answer

Three headers, each exactly once: `Monad-Door`, the id of the door that answers; `Monad-Answer`, the answer's number;
and `Monad-Proof`, the sign key's signature over this text of seven lines:

| Line | What |
|---|---|
| 1 | `monad-app-res-v1` |
| 2 | the request's `Monad-Device` |
| 3 | the answer's `Monad-Door`, never `-` |
| 4 | the request's `Monad-Number` |
| 5 | the answer's `Monad-Answer` |
| 6 | the status in three digits, 200 to 299 or 400 to 599. monadd never redirects |
| 7 | the SHA-256 of the body as it is sent, so of the sealed bytes; for a 204 and an empty body, that of nothing |

Line 2 is there because another paired phone could send the same number and pass its own answer on. While a phone pairs,
line 2 is the pairing's id, the same for everybody who has the code, and only the seal says whose answer it is. So every
signed answer of the two pairing routes has a body. The door puts no `Content-Encoding` on anything, and keeps
`Cache-Control: no-store`.

**Sizes.** An answer is made whole before it is signed, and the phone reads it whole before it can check anything. So
one number holds for both sides: an answer's body, and the text of one event of a stream, have at most 32 MiB
(33,554,432 bytes) before they are sealed (`ANSWER_MAX_BYTES`). It is the limit that the phone's reader of events has
already, because the largest event of a log is a prompt with pictures. No shape gets a field that says "there is more".
These can be larger, and monadd keeps them under it:

- **A page of a log**, a mixed session's too, takes no event with which it would be larger, also in the middle of a turn
  and with fewer events than `limit`. The phone gets the rest as the next page, as always.
- **An event that does not fit by itself**, in a page or in a stream, goes out without its payload, like one whose row
  cannot be read ("Reading"): the phone has its number, and says that it cannot be shown here.
- **`GET /app/v1/permissions`** can leave questions out: it holds as many as fit, from the oldest on, and does not say
  so. The machine stream sends every open question when it opens, each as an event of its own, so the phone has them all
  from there. A question's card is half a MiB at most (measured), so it takes more than sixty of the largest.

A full queue always fits: twenty messages of 256 KiB are 5 MiB as JSON when they are letters and 30 when they are
control characters (measured). The other lists have pages of at most a hundred entries, or are as short as the list of
folders.

**A stream** is proven by its first event, before `hello` and before any event of a log. Its headers have none of the
three above. Its `Content-Type` has to be `text/event-stream`, for time and not for trust: with `text/plain` or without
a type, `URLSession` holds back even the headers (measured by the phone's side), and the phone decides nothing by it.
The stream begins with exactly these bytes, the three fields in this order and without white space, each line with one
line feed at its end and an empty line behind them:

```
event: proof
data: {"door":"<the door's id>","answer":"<the stream's number>","proof":"<the signature>"}
```

The signed text is that of an answer with the status `200` and, as the seventh line, the word `stream` instead of a
hash. So the proof of a stream is never that of an empty answer.

**Everything after it is sealed**, one event at a time, the signs of life too. What is sealed is the event's whole text
as the sections above have it, from its first line (`id: 7`, or `: keepalive`) to the empty line behind it. It goes out
as one line and an empty one, and nothing else is ever between them:

```
data: <the sealed event as base64url>
```

All events of a stream share the key and the additional data of its seal, with the status `200`. They are counted from
0, and the IV of each is the first IV with its last 8 bytes XOR the count, big-endian, as in TLS 1.3. So an event opens
only in its own place: one that is left out, repeated, moved or invented does not, nor does any after it. monadd seals
an event as it hands it to the connection, so that the count is the order on the wire.

**The phone splits these bytes itself**, after the first event at every two line feeds, and no reader of events comes
near them. Every piece goes to the opener as it is; a comment, an `id`, a `retry` or an empty piece does not open and so
ends the stream. A reader of events by the standard would skip these and keep the id: somebody in between could then
name the number from which the phone asks for the next stream, and with a high one it would show a log as complete that
is not. Only the text that opened goes to the phone's reader of events, a new one for each stream, and
the last number comes from there and from nowhere else.

A request for a stream that is refused gets an ordinary signed answer.

### What the phone makes of an answer

It checks in this order, and uses nothing of an answer before all of it fits:

1. **Its form.** The status is 200 to 299 or 400 to 599, there is no `Content-Encoding`, all three headers are there,
   once each and of their form, and the body has at most 32 MiB and the tag. Only for a request that asks for a stream
   (`GET /app/v1/stream`, and the events of a session with `after`) there is a second one: the status is 200 and none of
   the three headers is there. Then the answer is a stream, and its first event has to be the one above to the byte.
   `Content-Type` decides nothing.
2. **The signature**, by the sign key from the link, over its own device's id and number, the door, answer's number and
   status that came, and the bytes that came.
3. **The seal**, if there is a body.
4. **The door:** the one that the request named. After a request with `-`, any. Where the body's `error.code` is
   `door_changed`, whatever the status, it is the other way round: another door than the one that was named, and after a
   request with `-` none fits. No other code changes this, `device_revoked` neither.

What does not pass counts as **unsigned**. An unsigned answer is one of three things, and no answer at all a fourth:

| What came | What the phone says |
|---|---|
| 502, 503 or 504 | The computer is on, but monadd does not answer there. An everyday state, and what the last phone gets that was revoked and asked nothing in the minute behind that: the app offers to pair again here too |
| 408 or 413 | It did not get through: too large, or the connection too slow |
| any other, a 3xx too | Something else answers at this address. Also a monad that was set up anew, which has other keys: pair again |
| nothing | The computer cannot be reached |

On none of them does the phone drop a pairing, hide a session or call a message refused, and it does not say that the
request did not run: it cannot know. `Retry-After` is not signed: it can make the phone wait, for a minute at most, and
nothing else. The phone corrects no clock, from no header.

**In a stream** that began well, the phone ends it at the first event that does not open, uses nothing of that event,
and opens a new stream from the last number that it has. What opened before stays. It does the same when it has waited
for 45 seconds; a sign of life comes every 15. They count from the sending of the request until the whole first event is
there, and then from the last event that opened. While a later piece has begun they count from its last byte, because a
large one takes longer than that on a slow line, and one piece may take 5 minutes at most. The largest needs 1.2 Mbit/s
for that. On a slower line it would come again with every new stream and never arrive, so after a piece that ran into
the 5 minutes the phone first reads that log in pages, from the end back to the last number that it has, and then opens
the stream after the newest event of these. A page has no such limit. It reads pages too when the connection broke twice
inside the same event, and when a stream sent more than any event can be before a new one had opened. That a stream ends
says nothing.

**The refusals of the proof**, all signed, each about this request, which had not run when monadd answered. Three can
come after it did: `device_revoked`, `request_repeated`, and `clock_differs` more than a minute after monadd took it, by
monadd's own clock, when the same bytes come once more. The sentences are in `PROOF_ERRORS`. The phone goes by the code,
not by the status. After `clock_differs` a request that changes something never runs, but for `POST /app/v1/pair` (7
above). monadd remembers no number for `too_many_requests`, so somebody who kept that request can still send it in while
its time fits, for two minutes at most unless monadd's clock goes back. After these two the phone signs again only what
is safe to repeat, as after `request_repeated`: an earlier try of the same may have run.

| Code | Status | The phone |
|---|---|---|
| `door_changed` | 409 | signs and seals again for the door that the answer names, once. A second one in a row is shown like a 503: monadd is starting again and again. An earlier try may have run: a message's id is what makes a repeat safe |
| `clock_differs` | 401 | measures with a steady clock, one that goes on while the phone sleeps, how long ago it signed. After more than 30 seconds the request was held up on its way, and the phone does as for `request_repeated`. Otherwise it tells the person that the clocks differ. The answer names no time |
| `request_repeated` | 409 | signs a GET again, once, without a word: an HTTP library sends a GET a second time by itself when a kept connection closes without an answer. Of the rest it signs again what is safe to repeat. The first one, the same bytes, may have run |
| `too_many_requests` | 429 | waits |
| `device_revoked` | 401 | says that this computer removed it, and offers to pair again |
| `seal_refused` | 400 | a fault: it says so and does not repeat it |
| `pairing_expired` | 410 | asks for a new code |
| `pairing_failed` | 410 | asks for a new code: the digits were wrong three times, or somebody cancelled |

The other codes that this section names, with their status: `unauthorized` 401, `signature_invalid` 401, `nonce_refused`
401, `pairing_invalid` 403, `pairing_used` 409, `software_key_refused` 403, `login_refused` 403,
`invalid_request` 400, `not_found` 404. (Decided and not built: `card_changed` also for a file that the card says is
new, and that is there by the time of the yes.) A `nonce_refused` is always about a signature that holds, on every
route.

**After `request_repeated` on a request with an approval** the phone signs and seals it again with the same approval,
and gets `nonce_refused` when the first one ran: the nonce is spent. (An answer to a question gets the answer that it
got, as "Questions" says.) The phone then says that it is not sure, and looks: for a message or a mixed turn in the
log, for a start in the list. When it is not there, the person can send it again with a new fingerprint. For a start
and a message the message's id keeps it from running twice; a mixed confirmation is good once, so the person sees a new
preview first.

**What the phone's code has to do for all this to hold:**

- **No cache, no cookies, no redirects.** With its usual settings `URLSession` answered a second GET with the first
  one's answer from its cache, whose proof does not fit, and followed a 307 with all headers and the sealed body
  (measured). `urlCache = nil` and a delegate that answers a redirect with nothing end both.
- **Whoever answers has shown nothing yet while the phone reads.** It looks at the status, `Content-Encoding` and the
  three headers when they come and before it takes a body, so in a delegate and not in a completion handler. It counts
  what comes and gives up at the limit: 33,554,448 bytes of an answer, and 44,739,272 of one sealed event, its empty
  line included. The first event of a stream has exactly 185. (`limits` in the vectors has all of them.) Without this,
  291,608 bytes of gzip took 789 MB of memory in a `URLSession` with a completion handler, and about 300 when a delegate
  refused them at the headers (measured on a Mac, not on a phone).
- **The target is a string that the phone builds itself** by the rule above, signs, and puts behind the address as it
  is. `URLComponents` leaves `:`, `/`, `?`, `+` and more in a query unescaped.
- **`URLSession` unpacks a compressed answer** and leaves `Content-Encoding` in the headers, so the phone can refuse it.
  A header that came twice reads as one with a comma in it, which fails its form.
- **Text is compared as UTF-8 bytes.** Swift's `==` on strings takes two spellings of one letter for the same, and
  `String(data:encoding:)` and `String(bytes:encoding:)` drop a byte order mark at the beginning (measured), so three
  bytes more in front of a piece of a stream go unseen. `String(validating:as:)` keeps it. A `UUID().uuidString` is in
  capitals and has to be made lower case.
- **A repeat keeps the body's bytes** and does not encode the JSON again: another order of its fields is another hash,
  and the approval key's signature no longer fits.
- **While the request key cannot sign**, because the phone is locked, there is no request, no repeat and no new stream.
  That is a state of its own and no fault of the computer.

### Pairing

**In short.** The person types two codes: six digits of the phone on the computer, and then four digits of the computer
on the phone. By the first the computer knows that it has this phone's keys, and by the second the phone knows that it
has this computer's.

1. The phone reads the link. For this code it makes its two keys and 32 random bytes, `reveal`, and stores them.
2. `POST /app/v1/pair` with the secret, the keys and `commit`, a hash of `reveal`. monadd answers with 32 random bytes
   of its own, `random`, and the phone stores them with the rest.
3. `POST /app/v1/pair/token` with `reveal`, at once and without a fingerprint. When `waiting` has come, the phone shows
   the six digits and, on the same screen, a field for the four.
4. The person types the six on the computer. When they fit, `monad device pair` shows the four. The person types them on
   the phone, which checks them by itself.
5. When they fit, the phone asks `pair/token` again. The answer is `confirmed` and has a nonce. The person approves
   once, with the fingerprint, and the same request, now signed with the approval key too, makes the device. The answer
   is `paired`.

**What the phone stores** is one item in the Keychain, for this device only: the link, when it was read, the phone's two
keys, `reveal`, the number of entries of the four digits, then `random` and the door, and whether its approval went out.
It writes each of them before the step that needs it: the item before `pair` goes out for the first time, `random` before
`reveal` goes out, an entry before it is compared, and the mark of the approval before the approval goes out. Where it
cannot write, it does not take that step, and the app says so. Only the door may be an old one; that costs one
`door_changed`.

An app that was ended goes on from the item, also when the same code is scanned again. The same code is the same
pairing: the address, both ids, the secret and both keys are the same. The addresses at home are only in the code on the
screen and do not count (record 0023, "Pairing at home"). Without `random` it asks `pair` again, with the same keys and
the same `commit`, and gets the answer that was lost. The five minutes and the three entries of a code hold over a
restart of the app, because the item has both. (Without them, somebody at the other end who never ended the pairing kept
a phone at it for an hour, and a person who ended the app after every second entry made 56 on one code. Both in a model
of the two sides.)

**At `paired`** the app writes the device's id, the link's address, machine id and keys, its own two keys and the door as
the record of that computer, and only then throws the item away. When it was ended between the two, it asks once more and
gets `paired` again.

**The codes that ended on the phone** it remembers besides, each as the SHA-256 of its pairing's id and the time when it
was read, and it refuses such a code in both of its texts: at least the newest 100, and none of them goes because time
has passed. (An app from before kept the SHA-256 of the whole link, and those marks still count.) A code whose item was
thrown away could otherwise be read again, with three new entries and five new minutes.

**Another code** can be read at every step, and takes the place of the item with its keys. It never touches the record of
a computer that is paired already. What is no link that the app takes changes nothing. When the link has the machine id
of a computer that the phone knows, the phone compares both keys. With the same ones it says that this computer is
paired already. With others it does not say so, because anybody who can change a link can write a known id into it: it
names the host of the link, says that the link may have been changed, and asks. After a yes it is another computer, and
nothing that was kept of the old one, no row, no draft and no message that was not sent, goes over to it. Where the item is missing or not whole, the app throws away what is left and needs a new code.

Once the phone has `random` it never asks `pair` for it again: monadd would give it the same one, but whoever changed the
link has seen `reveal` by then and gives it one that he looked for, with which his six digits fit (tried: 20 of 20 times,
about a million tries each). Before that he has only its hash, and another `random` gives him nothing.

**The link** has one spelling, in this order, nothing percent-encoded, nothing before or behind it (the app trims what a
person pastes):

```
monad-pair://v2?u=<address>&p=<pairing id>&s=<secret>&m=<machine id>&k=<sign key>&a=<agree key>
```

The address, both ids and all bytes are of the forms above. Both keys are compressed, and not the same. So the phone
knows the machine's keys from the screen and not from the network, and asks nothing before it sends the secret. Both
sides refuse a link of `monad-pair://v1`, the one of before, which had no keys: whoever can change a link could
otherwise make one without the machine's keys of it.

**The host in the link ends in `.ts.net`,** with something before that dot. (A code of the door for the home network is `monad-pair://v3`, for a camera only, and can have `https://monad.invalid:7443` there, which is nobody's: record 0023,
"Pairing at home".) Only a Debug build of the app takes a link
with another one, for test mode, and monadd makes one only in test mode (`TailnetAddressSchema`). Capitals and a dot at
the end are refused and not put right, as in every address. `monad device expose` refuses a name that does not end so
before it publishes anything, and where `app.json` has one, monadd makes no link and says why. Without this rule whoever
changes a link needs no more than some server on the internet. With it he needs a computer in a tailnet that the phone is
in, or one whose sharing the person has accepted: only Tailscale gives these names out, and only Funnel opens one to a
phone outside the tailnet, on the three ports that no address here has (by Tailscale's documentation; not tried). "What it
does not solve" names one more way, while Tailscale is off on the phone.

**The first request**, `POST /app/v1/pair`, names the pairing's id as its device and `-` as its door, is signed with the
request key, and has sealed in it:

```
{"pairingId":"...","secret":"...","name":"...","approvalKey":"...","requestKey":"...","keyKind":"secure-enclave","commit":"..."}
```

`name` is sent as the person wrote it, and monadd cleans it (NFC, white space runs made one space, trimmed; `names` in
the vectors). It must then be 1 to 40 characters (code points) without a control or text-direction character, and
without an invisible one (Unicode's default ignorables, such as zero width spaces and joiners, soft hyphens and tags)
outside an emoji, which is made of some of them, or between letters of a script that is spelled with them, such as
Persian or Hindi. Nothing is dropped silently. A name with an invisible character looks the same as one without, and
the computer would then not find the name it shows. Names are not unique and prove nothing: the digits decide which
phone gets in. That a key is a point of the curve is checked with the curve's equation, not left to a library.
`keyKind` is about the approval key: `secure-enclave`, or `software`, which is taken in test mode only and is otherwise
403 `software_key_refused`. It says nothing of the request key, on purpose: monadd can check neither, and nothing
depends on where the request key is. `commit` is the SHA-256 of these bytes, `reveal` as its 32 bytes and not as text:

```
"monad-pair-commit-v1" 00 reveal(32)
```

monadd knows the request key only from this body, so here it goes another way after step 2 of the list above, and reads
up to 64 KiB before it can check anything:

1. The pairing with this id is open, taken, or ended less than a minute ago. The body comes as in step 10 above, but
   within 10 seconds. The seal opens, and the secret in it is right. Otherwise 403 `pairing_invalid`, unsigned (413, 408
   and 401 as there), and counted by the failure limit. It is the same answer when no pairing is open at all,
   or when the id is a device's. A wrong secret counts against the pairing, but only one in a seal that opened:
   `Monad-Device` shows the pairing's id to whoever passes things on, and five bodies of rubbish would otherwise end the
   pairing. And only until a phone has taken the pairing: every older code shows the agree key too, and from then on the
   right secret gets nobody else in.
2. **From the right secret on the phone counts as known, and every answer is signed and sealed, except in step 3.** The
   body has the shape above and nothing more, its `pairingId` is the one of the header, and its two keys and the
   machine's two are four different ones: otherwise 400 `invalid_request`.
3. The proof, checked with the request key that was just found: otherwise 401 `unauthorized`, unsigned as everywhere.
   `Monad-Proof` is in no seal, so somebody in between can change it and leave the rest. He could show the phone a
   signed refusal, and then let the right request run.
4. The pairing is not over: otherwise 410 `pairing_expired` or `pairing_failed`.
5. 403 `software_key_refused`, and 409 `pairing_used` when other keys or another `commit` took the pairing, or when its
   device exists already, whoever asks. Such a request never changes anything, so its number is not counted. Whoever saw the code could otherwise use up the 4,096
   numbers with keys of his own, and the phone would get `too_many_requests` until the pairing ends.
6. The time and the number, as in 7 and 8 above, counted for the pairing: `clock_differs`, `request_repeated`,
   `too_many_requests`.
7. 409 `pairing_used` when the keys and the `commit` that took the pairing come with another login, after the number as
   in step 9 above. Otherwise the pairing is this phone's. monadd makes `random` once, as the pairing is taken, and
   answers `{"status":"requested","random":"..."}`. The same phone may ask again, with a new number, and gets the same
   `random`. The name of the first request stays.

The phone takes `random` from the first `requested` that it accepts, and never another one. From then on it asks
`pair/token` only.

**The six digits** are the first 8 hex digits of the SHA-256 of these bytes, as a number, modulo 1,000,000, padded with
zeros to six:

```
"monad-pair-v3" 00 secret(32) 00 approval key(65) 00 request key(65) 00 sign key(65) 00 agree key(65) 00 reveal(32) 00 random(32)
```

**The four digits** are made of the same bytes, only with `monad-pair-done-v1` in the place of `monad-pair-v3`: again
the first 8 hex digits, now modulo 10,000 and padded with zeros to four. With the beginning of the six they would be the
last four of those, and stand on the phone before the computer has shown anything.

The four keys are four: where two are the same there are neither six digits nor four. The address is not among these
bytes. It does not have to be: a request that was made for another address does not open, so no pairing gets as far as
the digits.

**Why both sides add a random number.** Whoever can change the link can put keys of his own into it. He opens the
phone's request and sends the computer one of his own, so the address in the texts does not stop him. If the six digits
covered the secret and the keys alone, he would know those that the phone shows, and look for two more keys with which
the computer gets the same. A million tries find them on average, and one core made 2.5 million a second (measured, with
3,000 pairs of keys made before; two runs took 0.1 and 0.5 seconds). The person would type digits that fit, beside a
name that he copied, and his approval key would be paired. Whoever pairs on the phone itself, over SSH, has the code on
that same screen and can only paste it, so this has to hold for a pasted link too.

With the two numbers he has to fix his keys and his `commit` before he sees monadd's `random`, and the `random` that he
shows the phone before he sees its `reveal`. When he can compute anything there is nothing left to choose, and his
digits fit once in a million times. A new `random` for a repeat, another `commit`, or a second `random` after the reveal
would each bring the search back, so neither side takes one.

**Why the computer shows digits too.** The six keep whoever changed the link away from the computer, but the phone
learns nothing from them. It is he who answers it, with the keys that his link gave it, and by its answers alone it
cannot tell him from the computer. Without the four it would pair with him every time (tried: 500 of 500), send him what
the person writes, and show what he makes up. The computer shows the four only when its six fitted. Over a link with his
keys they do not, so the person finds nothing to type on the phone. The four belong to every pairing, also to one whose
code was scanned, because a picture of the code that came through a chat can be changed like a link. Four are enough:
only the person can try them, and a code has three entries, which fit three times in ten thousand at most. In one pairing
of ten thousand the four are the last four of the six. The phone takes them then like any others: it would refuse an
honest pairing otherwise.

**The second request**, `POST /app/v1/pair/token`, is `{"pairingId":"...","reveal":"..."}`, sealed, and signed with the
request key for the door that the first answer named. It goes through the list of "What monadd checks" with the pairing
in the device's place. The approval key signs it too, or it does not (`-` and `-` in the lines of its two headers). In
step 12 monadd then does this, in this order:

1. The body has that shape and nothing more, its `pairingId` is the one of the header, and until the device exists
   `reveal` is the one that `commit` was made of: otherwise 400 `invalid_request`, and nothing changes.
2. The device exists already: `{"status":"paired","deviceId":"..."}`, with the approval's headers or without, and as
   often as it is asked. So a lost answer costs nothing.
3. With the approval's headers: the signature and its nonce, with the pairing's id as subject, and the
   six digits were typed. Refused: 401 `signature_invalid` or `nonce_refused`, the latter also for any nonce before
   these digits. Otherwise the device is made, and the answer is the one of 2.
4. Without them, `{"status":"waiting"}` until the six digits were typed, and then
   `{"status":"confirmed","nonce":"..."}` with a fresh nonce each time. Whether the four were typed monadd cannot know.

A nonce is given only after the six digits, and only a request with the approval key's signature over it makes the
device. So a phone that does not hold that key is never paired. The nonces of a pairing are like those of a device: each
lives 60 seconds and works once, at most 8 are open, and a new one pushes out the oldest. So the phone asks for one when
the four digits fitted, and not again while the person looks for the finger. When this took too long the answer is
`nonce_refused`: the phone asks without the approval key, gets a fresh one, and has the person approve again, without
typing anything again. Once it is paired, `Monad-Device` is the device's id.

**What the phone shows, and when.** It asks `pair/token` until a signed `waiting` or `confirmed` has come, and does so
again each time that the app was ended before its approval went out. Both say that monadd has `reveal` and can check
digits. Then, and not before, the phone shows its one screen:

- the host that the link names, as the computer that it pairs with;
- the six digits, with "Type these on the computer";
- a field, with "Then type the four digits that the computer shows", and that these stand in the terminal in which
  `monad device pair` runs;
- "The computer shows no code".

While this is on the screen the phone asks monadd nothing. An entry is four digits of 0 to 9; with fewer, or with anything else in
the field, nothing is compared or counted. The phone compares it with the four digits that it computed itself, and no
answer can take their place. Only when they fit the screen goes, the phone asks `pair/token` again, and after `confirmed`
the person approves. `waiting` cannot come then, nor after the approval, from a computer that has shown its four digits.
The phone has nobody approve anything and asks again, with a pause between, until the pairing's five minutes are over:
`pairing_expired` says so, and at the latest they are over five minutes after the phone read the code. It takes both
times from its own clock, and one that is before the reading counts as over. So whoever is told while pairing that the
clocks differ, and puts the phone's clock back, needs a new code, and the app says that with it.

An app that was ended before its approval went out shows the screen again, also when the four digits had fitted already;
the computer still shows them. What it gets first is `confirmed` if the person typed the six in the meantime. Before the
four digits fitted this means no more than `waiting`, and the phone does not use the nonce. An app that was ended after
its approval went out finds that in the item. It asks without the approval key and without the screen: `paired` is the
end of it, and after `confirmed` the person approves again.

**When no answer comes to the approval,** the phone goes on asking after the five minutes too, because the device can be
there and only the answer be lost. It cannot see that nothing will come any more: where no other phone is paired, the
door closes with the pairing, and the phone gets 502 as while monadd is down. So once the five minutes are over it says
that the computer may have paired it, that `monad device list` there shows whether it did, and offers to read another
code. A device that came of the lost answer and that nobody uses goes away with `monad device revoke`.

**What the computer shows.** `POST /v1/app/pairing/:id/confirm` answers six digits that fit with the pairing's state and
the four digits in it: `"done":"0427"`. No other answer has them, that of `GET /v1/app/pairing/:id`
neither, and like the six they are in no log and in no audit. `monad device pair` takes them from there, shows them as
soon as the six fitted, and leaves them there until the phone is paired or the pairing ends. It never prints the six,
and after a wrong entry it shows no four.

When it was ended before the person read the four, by a connection over SSH that broke for instance, nobody shows them
again: a second `confirm` gets `not_waiting`. The person runs it once more, lets it cancel the open pairing,
and reads the new code. And the two do not hear of each other's end: the phone asks nothing while it shows its digits,
and monadd is not told when the phone throws a code away. So `monad device pair` says beside the four that Ctrl-C ends
the pairing when the phone does not take them. And when a pairing ends without a device after a phone has asked, it says
that digits which the phone may still show no longer count, and that a new code can be read there. When monadd does not
know the pairing any more, because it was started again, the device can have been made just before: then the command
points to `monad device list` first.

A question about the pairing that gets no answer, because monadd took longer than ten seconds or the connection broke,
says nothing about it: the pairing goes on, and the phone can finish it. So `monad device pair` says that monadd does not
answer, and asks again until the five minutes are over. (While the question for the six digits is open it asks again
without saying so: the line would run into what the person types.) Only then it says that they are, and points to
`monad device list` first if a phone had asked. When the answer to the six digits is lost, it asks how the pairing
stands and does not send them again by itself, which could cost a second try. If they had fitted, the four are lost with
that answer, so it cancels the pairing.

**Digits before `reveal` has come** cannot be checked: `POST /v1/app/pairing/:id/confirm` refuses them with 409
`phone_not_ready` and "The phone is not ready yet. Open monad on it." They are not one of the three wrong tries.

**What ends a code on the phone.** It throws the item away, with both of its keys, and the person needs a new code:

- After "The computer shows no code", and after three entries of the four digits. (The third goes on when it fits, but no
  longer when the app was ended before its approval went out.) The app says that nothing was paired, and names both
  causes: if the computer said that the pairing ended, a new code there is all it takes; if it never showed four digits,
  the link may have been changed on its way, and the code on the computer's own screen is the one to read. After three
  entries it names a third one first: if the computer still shows four digits, they were typing errors, and the person
  ends the pairing there with Ctrl-C and makes a new code. The phone cannot tell these apart. It could ask, but whoever changed the link signs it an ordinary end.
- After `paired` before its own approval went out. Only the approval key makes a device, so this does not come from the
  computer, and the app says that nothing was paired and that the link may have been changed.
- After a signed `pairing_expired`, `pairing_failed` or `pairing_used`, and after an unsigned answer that means the same
  ("The end of a pairing on the computer"), also when its approval went out. `pairing_used` says that another device took
  this code, or this phone in an earlier try. The app says that, and not only "make a new code": that one would end what
  the other device has begun.
- When the pairing's five minutes are over and the phone's approval did not go out.
- When another code is read, or the item is missing or not whole.

**What does not end it:** a signed `invalid_request`, `software_key_refused`, `login_refused`, `clock_differs` or
`seal_refused` while it pairs. The item stays, the app says the reason, and it asks again only when the person taps,
until the five minutes are over. Most of these the person can put right, the clock or the Tailscale login for instance,
and an app that asked by itself would only hear the same.

Of the first two causes above monadd hears nothing. The pairing goes on until its five minutes are over or somebody
cancels it, and no device comes of it, because the approval key that could make one is gone.

**The end of a pairing on the computer.** An open pairing ends with its door, also when monadd starts again, so a
pairing request that somebody kept is worth nothing at the next one. What the phone gets then depends on that door.
Where another phone is paired it opens at once, does not know the pairing and refuses the phone unsigned. Where none is,
no door opens before the next pairing, and the phone gets 502 until then or until its own five minutes are over. So
while it pairs, an unsigned 403 to `pair` and an unsigned 401 to `pair/token` mean to the phone: this code does not
work, make a new one. An unsigned 429 means the same: it takes the place of these two when too many requests failed,
from anybody, and a code that works never gets it. Every other unsigned answer goes by the table above. A filter refuses
`pair` with an unsigned 403 as well, a phone without a Tailscale login for instance, and without a signature nobody can
tell the two apart, so the app's sentence has room for both. At home (record 0023) whoever answers has shown the key of
the code, so an unsigned 401, 403 or 429 is the computer's own there: it does not know this code any more, and the app
says that.

A pairing without a device is kept for one more minute after its five, or after it failed or was cancelled, and the door
with it, unless the next one is opened before that. In that minute the phone gets its signed `pairing_expired` or
`pairing_failed`.

**A device's row keeps the id of its pairing.** The answer to the request that makes the device can be lost, and then
monadd starts again, or the time runs out, or the person, whose computer says that it is paired, opens the next pairing.
An unsigned 401 would send the phone to a new code and leave a device that nobody uses. So as long as the device is
paired and the door is open, that id stands for it at `pair/token` and at no other route: the request key and the login
are the device's, the memory of numbers goes on from the pairing's, and the answer is `paired`, after a `door_changed`
where the door is another one. `pair` answers with that id what step 5 above says until the pairing's five minutes are
over or the next one is opened, and then 403 `pairing_invalid`, unsigned, as with any id that it does not know. When the
device is revoked, the id is nobody's.

**The code still fits.** Measured with `apps/cli/src/qr.ts` and `qr-terminal.ts` for a host of 60 characters:

| Link | Bytes | Version | On the terminal | With the narrow quiet zone |
|---|---|---|---|---|
| v1, without keys | 223 | 9 | 61 columns, 31 lines | 57 columns, 29 lines |
| v2, with both keys | 309 | 11 | 69 columns, 35 lines | 65 columns, 33 lines |
| one with a hash of both instead | 261 | 10 | 65 columns, 33 lines | 61 columns, 31 lines |

80 columns hold it with room to spare, up to a host of 72 characters without another version. A window of 24 lines holds
none of the three. The hash would save two lines and cost a route that answers before the phone has shown anything, so
the link has the keys.

### What stays, and how it is carried

- **The approval key's requests** are signed as "Signed requests" says, and are in addition an ordinary signed and
  sealed request. The text is the one of "Signed requests": `monad-app-v1`, method, target, the machine's id, the
  device's id (for `pair/token` the pairing's), the nonce of 32 bytes, and the SHA-256 of the body. That hash is of the
  body before it is sealed. So when a request is signed and sealed again, the yes in it keeps its bytes and the person
  is not asked twice. If its nonce belonged to a door that is gone, the answer is `nonce_refused`, and the person is
  asked again.
- **Tailscale's headers** stay filters. **Revoking a device** ends its streams at once. Its row keeps both
  public keys until the machine's keys change, so that its next request gets a signed `device_revoked`, as long as the
  door is open ("What it does not solve" has the last phone).
- **One door.** A proof only says that a monadd with this key answered. A second listener with the same routes would be
  a second place to hold and to pass on to. So app routes are on the app listener and nowhere else, and a test holds the
  master listener to that. The door for the home network and the one behind a relay (record 0023) each lead to a server
  of their own with the same table, the same checks and the same memory of what ran.

**What it costs** monadd on the development Mac: about 40 microseconds to check a proof, 32 for the shared secret, 25 to
seal and sign an answer, and 21 ms for an answer of 32 MiB.

### What it does not solve

- **Who passes things on can still see and withhold.** Somebody with a kept connection, or at an address between the
  two, sees the method, the path with the ids of sessions, messages and questions, the device's id, the times, the
  status, and how long everything is. He can lose a request or an answer, and cut a stream or hold all of it back. He
  can hold a request back for as long as its time fits, and one with a body for 30 seconds more, by sending that slowly;
  then it runs after the phone gave up on it. Its time fits for a minute when the clocks agree. With a phone whose clock
  is ahead it is a minute more than the clock is ahead: two minutes at most while the computer still takes its requests,
  and longer when the clock was moved since the last one, and nobody has told the phone yet. He cannot read,
  change or add anything, use a request twice, or leave one event out of a stream that goes on.
- **Who kept a request can make monadd work.** Its headers fit for as long as monadd knows the phone's keys, also those
  of a phone that was revoked. So monadd reads up to 2 MiB of a body that it refuses, for 30 seconds at most, and throws
  them away, on eight connections of that phone at a time, and on eight more with a kept request of its pairing. That
  costs no memory. While he holds the first eight, a refusal of the phone itself goes out at once, and it can lose that
  and what is in line for its connection. Each refusal is also
  computed, about 0.1 ms on the development Mac (measured, without HTTP), and no limit counts those: a program that
  sends thousands a second keeps monadd's thread busy.
- **A paired phone that asks for much and reads nothing.** monadd holds each answer until the phone took it, or took
  none of it for 5 minutes, and an answer can have 32 MiB. How many wait is not limited: that would be one more refusal
  for the phone to know. After `monad device revoke` its connections are closed after five seconds, and of what it was
  sent it can still read only what the system's buffers had by then: about 1 MiB for a connection, and 2 on macOS after
  the phone read fast. It can open others, as anybody in the tailnet can: they get refusals, and one that asked
  something stays open for as long as its other side likes.
- **A program that waits on all addresses.** While the door is open on 127.0.0.1 nobody else can listen there, but one
  that listens on `0.0.0.0` or `::` with the same port is allowed to, before or after monadd, and monadd does not see it
  (measured with Bun 1.3.10 and 1.3.14 on macOS). It gets nothing while the door is open and every connection from the
  moment that it closes. What it can do then is the first point of this list.
- **A guess can be tested.** The approval key's signature is made over the body before it is sealed and goes beside it,
  so whoever holds the port can try whether a body that he guessed is the one. A message has an id that nobody can
  guess, an answer to a question has the hash of its card, and a pairing has `reveal`; only the few bodies without any
  of these can be guessed.
- **The last phone is told that it was revoked only when it asks within a minute.** Then the door closes ("The door"), and
  that phone gets 502 from then on, the same as while monadd is down. To keep a port open for longer on a computer that
  nobody is paired with, only to say this once, is not worth it. When the door opens for the next pairing, the old phone
  gets `door_changed` and then `device_revoked`. (Until 2027-01-01 there was not even the minute. It was thought not to
  be worth it either, but then a phone that is paired only at home never heard it, seen with a real monadd.)
- **What was kept can be read by who gets the agree key later.** It does not change, so sealed bytes that somebody
  recorded open with a key file from a backup years after. The state directory's key file does not belong in a backup.
- **A program that runs as the owner** can read the machine's keys, as it can read the daemon token (record 0009). It
  can then answer in monadd's place.
- **A link that somebody can change on its way**, pasted through a chat, or a picture of the code that came through one.
  With only the address changed nothing pairs. To put keys of his own in it he needs a computer that the phone reaches
  under a name in `ts.net`, so one in the person's tailnet or shared with it. (While Tailscale is off on the phone,
  whoever runs the network that it is in could lead a name of his own tailnet, with its certificate, to himself. Not
  tried.) With that, the computer pairs with him three times in a million at most: once in a million for each entry of
  the six digits, and the third wrong one ends the pairing. The phone pairs with him when the person types his four
  digits. The computer shows none then, but he knows them as soon as the phone has sent him `reveal`, and can send them
  through the same chat (tried: 3,000 of 3,000). The phone then sends him what the person writes, and shows what he makes
  up. No other code to type would end that: all that the phone knows of the computer is in the link, so he can compute
  whatever it expects. Against that there is only what the screen says: which host the link names, and that the four
  digits stand in the terminal. So the code on the computer's own screen stays the safe way, and the app says so beside
  "Paste a link".
- **Whoever only sees the code** can take the pairing first, which the person notices. After the phone's request it is
  taken.
- **A phone restored from a backup.** On another phone neither key comes back, and the app says "pair again". On the
  same phone, by Apple's documentation, items kept for this device only can come back (not tried), so the app tries the
  key before it says so.
- **A `GET /app/v1/machine` without a door**, kept by somebody, can be sent once more at the next door within its
  minute. It changes nothing, and its answer is sealed.

### The rules that tests hold

The examples hold the bytes. What monadd does with them is held in `apps/daemon/test/`: by `app-proof-units.test.ts`
(one request, one answer, one stream), `app-units.test.ts` (answers and connections that wait), `app-proof-door.test.ts`
(the order, the endings, the pairing, what is there at a start), `app-pairing.test.ts` (every rule of a pairing on a
clock that the test moves), `app-door.test.ts` and `app-proof-monadd.test.ts` (a real monadd, and somebody in between),
`app-server.test.ts` and `app-reading.test.ts`, and by `device-pair.test.ts` and `device-expose.test.ts` of the command
line:

- A target that a proxy rewrites is refused. No app route is on the master listener. Every route's answers are signed
  and sealed, refusals too. Two answers to one request have two numbers. Every stream has `text/event-stream`.
- A relay over a connection from before the door reads nothing and adds nothing.
- Before the proof fits, no byte of the body is read but at `pair`, and the connection is cut with the refusal. A body
  with another hash is refused unsigned, and not counted by the failure limit. A body whose proof fits has 30 seconds,
  that of `pair` 10. One for a target without a route has 64 KiB at most. No `HEAD` gets a signed answer.
- A phone that sends 2 MiB gets every refusal of steps 5 to 9 whole, and no byte of it before the end of the body, or
  before the limit or the 30 seconds, where the connection ends with it. monadd holds nothing of what it reads. Eight
  refusals of one sender wait, and a ninth is cut with its answer.
- A client that closes its connection when an answer comes before its body is out, as `URLSession` does, keeps every
  connection, and no request in line for one is lost.
- Behind a refused body that has a length and came whole, the next request on the connection is answered, also when it
  came in one piece with the end of the body. No byte of a body is taken for a request, and a request behind a body
  whose connection ends with it does not run, also when both came in one piece. A revoked phone's connection ends there.
  One that stayed ends with a later revocation, when this monadd made it or a stream of the phone finds it out. A phone
  that sends on and reads none of its refusals loses it too.
- A device that this monadd revokes while the body of its request still comes gets `device_revoked`, also when that
  request was refused for something else, but not in the place of `door_changed`, and nothing runs; a pairing that was cancelled
  then, with the next one open, gets `pairing_failed`.
- A device that was revoked, and one with another login, that know an older door get `door_changed` first and then the
  refusal. A request that was refused for its login does not run afterwards with the right one.
- A pairing's id gets nothing but `pair/token`, a device's id there the signed 404, and at `pair` the unsigned 403 of an
  id that nobody knows.
- At a pairing, a body whose seal does not open is not counted as a wrong secret, nor is an empty one, nor one that
  opens once a phone has taken the pairing. Another pairing's id in the seal, and two keys that are one, get
  `invalid_request`. A changed proof is refused unsigned, and the right request still runs once; 5,000 requests with
  other keys do not keep the phone's own from being answered.
- `random` is the same in every `requested` of a pairing. The same keys with another `commit` get `pairing_used`, and
  another `reveal` gets `invalid_request`; neither changes anything.
- Without the approval key's signature `pair/token` never makes a device, also not after the six digits; with one over a
  nonce that monadd did not give, or before these digits over one that it did, neither. `confirmed` has a fresh nonce
  each time, the ninth pushes out the first, and none works after 60 seconds. `paired` comes as often as it is asked,
  and never after the device was revoked. When the first one is lost, it still comes after each of these: monadd started
  again, the five minutes and the one more are over, the next pairing is open. The phone is then paired once. A request
  that began before there was a device, and whose body ends when the next pairing is open, gets it too.
- Digits typed before `reveal` has come get `phone_not_ready`, and three tries are left. Somebody in between with keys
  of his own ends with other digits on the two sides, and the computer shows no four.
- The four digits are in the answer of `confirm` to six that fit, and in no other answer, no refusal, no log and no
  audit. `monad device pair` shows them until the phone is paired or the pairing ends, and never the six.
- A revocation answers a request in flight with `device_revoked`, that of the last device too, before the door closes,
  and one that the phone still makes in its pairing's name. The last device that the computer removed gets it for a minute
  more, on every way that was open, and nobody gets anything that he would not get with another phone paired. The phone's
  own `DELETE` gets its answer, and the door closes behind it; a door that closes
  answers none, no refusal that waits for its body either. A revoked phone that does not read loses its connections,
  also where the system's buffers took the whole answer, and also when another process revoked it, once a stream finds
  that out. No other phone loses one with it, not even while only the head of its request is there, nor does the phone
  itself while a refused body still comes. monadd remembers no connection whose other side went away.
- An answer of which the phone takes some now and then goes on, however long all of it takes, and one of which it takes
  nothing for 5 minutes and 15 seconds is cut.
- With another key file in the place of the first nobody is paired any more, from the next start on, or from the next
  pairing on, before its code is there.
- A log with an event of 33 MiB, and with many large turns, is read whole in pages and as a stream, but for that
  payload; a full queue of control characters is answered whole. Questions that do not fit into the list are all on the
  stream.
- monadd in test mode takes `https://monad-test.example:7443` in `app.json`, and a request on the loopback port that is
  signed for it. One that is signed for another address is refused. Outside test mode monadd makes no link with that
  address.
- When a pairing ends without a device after a phone has asked, `monad device pair` says what to do on the phone, and
  never that the phone shows digits. When monadd was started again it points to `monad device list`. While monadd gives
  no answer it goes on asking until the five minutes are over, and a phone that is paired meanwhile is told as paired.
- `monad device expose` refuses a name outside `ts.net` before it publishes anything. An `app.json` with one can still be
  read, exposed again and unexposed.
- `pair` with the id of a pairing whose device exists gets a signed `pairing_used` until its five minutes are over or the
  next one is opened, and then the unsigned 403.

The app has to hold these. Its own tests in `ios/` are the place for them, and docs/status.md says which were tried how:

- A `clock_differs` more than 30 seconds after the signature is not told as a wrong clock. An event that takes two
  minutes to come does not end a stream, and one that is still coming after 5 minutes does. A log with an event of 30
  MiB is read whole at 1 Mbit/s.
- A Release build takes no link with a host outside `ts.net`: it asks nothing there and stores nothing.
- `paired` leaves a record that another code does not touch, also when the app is ended between the record and the end
  of the item.
- Ended at every step of a pairing, from the reading of the code on, it goes on or needs a new code, and never takes a
  second `random` after `reveal` went out. Nothing goes out before the item is written, no `reveal` before `random` is
  in it, and no approval before its mark. It shows its digits only after a signed `waiting` or `confirmed`, also when
  it was ended, and asks nothing while they are there. `confirmed` before the four digits fitted changes nothing, and
  `paired` before its approval went out ends the code.
- After three entries, and after "The computer shows no code", neither the item nor a key is left, and no approval went
  out. The app being ended after each entry gives no fourth one, and no code lives longer than five minutes without an
  approval, whatever comes back. Three digits, or six, are no entry. A person who does only what the screens say never
  pairs it over a changed link.
- A link whose code ended is refused when it is read again, also after ninety-nine others, a year, and a restart of the
  app. A signed refusal that does not end a code is followed by no request until the person taps.
- Another code read at every step pairs, also after an approval without an answer while the door is closed. The phone
  offers it by itself then, five minutes after it read the first one.

**The phone of monadd's tests** (`apps/daemon/test/fixtures/proof-phone.ts`) speaks HTTP/1.1 with a client of its own
over `node:net`, in the process of the test. It makes the checks of "What the phone makes of an answer" on every answer
and on the first event of every stream, and throws where one fails. `node:http` will not do for it. With its server and
its client in one process, Bun 1.3.10 now and then mixed up the names of headers, in 2 to 4 of 1,800 requests, with the
right bytes on the wire (a smaller program did not show it in 7,200), and its client stopped in the middle of large
answers: in 8 of 2,200 of 40 MiB, and in 9 of 700 machine streams of 35 MiB. Over sockets none was lost. `fetch`
rewrites a target, joins a header that came twice, and cannot stop inside a body. For the same reason monadd itself has
no `node:http` client, and a test holds it to that.

## The command line (`monad device`)

- **`expose`** publishes the app listener with `tailscale serve --bg --https=7443 http://127.0.0.1:<app port>`
  and saves `https://<machine>.<tailnet>.ts.net:7443` in `app.json`. Port 7443 because Funnel can carry only
  443, 8443 and 10000 to the internet. Before it asks (y/N, or `--yes`) it checks what it can see: Tailscale
  running, a MagicDNS name that a phone takes (it ends in `.ts.net`, and no part of it begins with `xn--`), the name
  among the tailnet's certificate domains (otherwise it names the admin console's DNS page, where HTTPS certificates
  are switched on), Funnel off for 7443, and 7443 free or already forwarding to the app port. Then it prints the
  command, runs it on the terminal so that whatever tailscale says or asks is seen, saves the address, and fetches it
  once: the first connection waits while Tailscale gets the certificate, which took 36 seconds when measured. It never
  runs `tailscale cert` or `funnel`. `unexpose` runs `tailscale serve --https=7443 off` only when that port forwards to
  127.0.0.1 and an address is saved here, leaves any other serve alone, and removes the address; paired phones stay
  paired. Without a saved address the forward may be another program's: it names it and the command that ends it.
- **`pair`** needs a terminal on stdin and stdout, opens a pairing through the master listener, draws the link as a QR
  code with the link under it and the minutes left, and reads the pairing's state every second, also after a read that
  got no answer. Once a phone has asked, it shows the phone's name (control characters as text) and asks for the six
  digits; it never prints them. A wrong entry says how many tries are left. Digits can come before the phone is ready
  for them: the command then says so and asks again, and no try is lost. Once the six fit, it shows four for the
  phone, and leaves them there until the phone is paired or the pairing ends. When it ends without a device after a
  phone has asked, it also says what to do on the phone, and when monadd does not know the pairing any more, it points
  to `monad device list` first ("What the computer shows"). Ctrl-C at any point cancels the pairing (exit 130). When
  another pairing is open it says until when, and cancels it only after a yes. `--name` puts the name the phone shows
  for this computer into `app.json`.
- **The code** (`apps/cli/src/qr.ts`) is an encoder of monad's own, byte mode, level L, or M when the link
  fits the same version, versions 1 to 40. A link (about 300 bytes) is version 11: 61 modules, 69
  columns with the standard quiet zone of four, 35 lines in half blocks. In a narrower window the quiet
  zone shrinks to two, and below that only the link is printed. It is drawn black on white from the fixed
  part of the 256-colour palette, so a dark theme does not invert it. While it was written it matched
  python-qrcode module by module in 640 cases (48 random pairing links at every mask, and every version at L
  and M) and segno wherever segno pads by the standard (segno adds a zero codeword after the terminator on
  a byte boundary, which decoders ignore); zxing-cpp decoded its drawings of 24 links, rendered as terminal
  cells of five shapes on a dark surround. The repository keeps eight python-qrcode matrices as fixtures.
- **`list`** and **`revoke <name or id>`**: a name two phones share is asked about, and refused without a
  terminal, with the ids listed.

## What was rejected

- **Registering a folder by picking it.** The right to run a project's own checks, to follow its `CLAUDE.md` and to edit a
  copy without a question comes from a person at the computer who says that the code is theirs. A tap on a name does not
  say that.
- **An own copy and fix mode in a picked folder.** A copy is made by git from what `.git` holds, and a `.git` can point
  elsewhere: one made of links to another repository gave a copy with that repository's files in it, while git named the
  folder itself (measured). In a session that asks about every change a copy adds little.
- **A path on the wire** for a folder, which shows the user's name, and one string with slashes, which two folders can
  share. A place is the area's id and a list of names.
- **A list of picked folders** with rights of its own: a pick would then open every session that somebody shut in the same
  folder. What a session may do stands with the session.
- **Publishing the master listener** through `tailscale serve`: shutdown, reviews with trust and any working
  directory would sit behind a token on the tailnet.
- **Binding the tailnet address:** plain http, so everything in clear on a network that may not be the tailnet when
  Tailscale is off, a firewall rule on Windows, and a failure when monadd starts before Tailscale.
- **Tailscale's identity headers as authentication:** any local program can write them, and they name the user,
  not the device, while every device of one person has the same login.
- **Answering "y/N" on the computer** instead of typing the digits: a careless yes lets the wrong phone in, and
  when someone else took the code, the computer would show that person's digits.
- **A token for each phone,** which is what this record had until 2026-12-22: 32 random bytes, made at the pairing,
  shown with every request and stored on the computer as their SHA-256. Whoever holds the port while monadd is down
  gets it with the first request that comes, and the phone cannot tell him from the computer.
- **Pairing whoever holds the pairing's id and secret:** anyone with a photo of the code and a way into the
  tailnet, or into the home network where that door is open (record 0023), could finish it after the person confirmed. The device is made for the keys the digits came from.
- **The same 404 for everyone** where a route does not exist: whoever has no proof gets the same 401 for every target,
  so only a paired phone learns which routes there are.
- **App Attest** to prove the key is in the Secure Enclave: not in this milestone; see below.

## What this does not protect against

What the proof on both sides leaves open, somebody between the phone and monadd above all, is under "What it does not
solve" there.

- **A program that runs as the user on the computer.** It can read the daemon token, which already opens
  everything, open a pairing through the master listener, write Tailscale's headers on loopback, claim a key
  kind, and confirm digits it computed itself. The door neither widens nor closes that limit of record 0009.
  The person who types the digits is the lock against everyone else, which is why only the person, never an
  agent, confirms a pairing on a real monadd.
- **The key kind is the app's word.** monadd cannot tell a key in the Secure Enclave from one in memory that
  says so; only test mode accepts one that says "software". A later App Attest check would close this.
- **Anyone in the tailnet reaches the port.** Every device of the same Tailscale user has the same login, so
  the request key (and for D4 routes, the approval key) is the whole barrier; the login filter keeps out other users,
  tagged devices and Funnel. A tailnet rule that limits the port to the phone is the owner's to add.
- **Whoever sees the code** has the secret for five minutes. They can take the pairing first, which the person
  notices (the phone says "used", the digits do not fit), but they cannot complete it.
- **A slow sender of headers.** Bun 1.3.10's `node:http` applies neither `headersTimeout` nor `requestTimeout`
  (measured); it closes a connection whose headers stall after about 10 idle seconds. monad's own limits
  cover a body it reads, also one that it refuses, and any other refusal before the body closes the connection. The
  master listener does neither: a local program can keep a refused request's body trickling there. The app listener's
  only client in practice is `tailscale serve` on the same computer.
- **The failure limit is shared.** A flood of requests without a proof makes the phone's own failing ones wait; those
  whose proof fits are always served.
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
  replaces a file is shown as the new text without the old. Since adapter 0.119 Claude's question has the old one too,
  read from the disk up to 1 MiB, also of a file that the model never read. monad takes it out
  (`packages/backends/src/acp-client.ts`, `withoutReadText`): it would go into the log and to the phone, and a card
  that long is cut and cannot be allowed there.
- **Where a command runs.** `folder` is the session's folder, and since 2026-12-22 each command of Claude's starts there
  (decision record 0007). In a git worktree that Claude made it does not, and its request does not say so, so the card
  names both: the folder "or a git worktree of it", from then on also when the session is back. The computer's own
  prompt shows the same card, with this folder and this note. A session that was started through a link which leads somewhere else since: its new cards name
  the new place, and Claude's process still stands in the old one.
- **What is looked up on the disk, and when.** The changes and places of a call are; a path inside a command or among the
  arguments of an MCP tool is not. A yes is checked against the disk as it is given. Whoever can change the folder in the
  moment between that and the agent's write can still move the file; monad's own loop looks once more before it writes,
  Claude's tools are not monad's.
  monad looks in its one thread, and with a limit on the number of paths but not on the time: a file on a network mount
  whose server is gone can stop monadd until the system gives up. A file on a Windows network share or in WSL cannot be
  placed, so a change there can be allowed at the computer only, and so can everything that a session whose folder is
  there asks for, commands included.
- **Numbers of more than 53 bits.** monad reads the agent's JSON as JavaScript does, so a card, and the log, can have
  9007199254740992 where 9007199254740993 was sent, and null for 1e400. Claude's adapter and monad's own loop run in
  JavaScript and round before they ask, so what they show is what runs.
- **A phone in somebody else's hand.** The request key signs without asking the person, so whoever holds the phone
  unlocked can do with it whatever needs no approval: read every session, search, write to interactive ones, cancel and
  close. He answers no question, starts nothing and does not write to a fix session (D4). `monad device revoke` ends it.
- **A registered folder is the person's own code.** A session a phone starts directly in it is trusted, as `monad run`
  there would be. But since 2026-12-22 the vendor loads the user's settings only there, as in every session (decision
  record 0007), and of the project's its `CLAUDE.md`, its rules and what its settings deny or ask about. The same goes
  for a copy of the folder. So whoever registers a repository of somebody else's takes that person's text for their own:
  the model is told to follow it, also in a fix session in a copy, which until 2026-12-25 read every file of the user's
  account without a question, and now asks a person outside the copy (record 0007). The cost of the rest: no skills, agents or commands of the project's in these sessions, and no MCP server
  but monad's own. An interactive session of the computer's in that folder has the user's own of the scope `user` as
  well (decision record 0009). Which session a phone started is what `app_starts` says, so all this holds for older ones
  too, from their next start on.
  A phone can send messages to such interactive sessions without an approval, and they then run only what needs no
  question (D4). That is why a picked folder is not registered by the picking, and why the answer of `monad project add`
  says what registering one means.
- **The names in an area.** Whoever holds the unlocked phone sees the names of the folders there, though none of their
  files, without an approval. He starts nothing.
- **What an agent reads in a picked folder.** In the folder of the session Claude and monad's own loop read every file
  without a question, `.env` too. A rule of the user, or one in the settings of that very folder, keeps Claude from it.
  A rule of a folder above or below it does not count: pick `app/web`, and what `app/.claude/settings.json` denies is
  read. monad's own loop knows no rules at all. In a picked repository the first message is signed and the next ones are
  not, as in a registered folder. And what a stranger wrote there, a README say, can still steer the agent. It asks
  before every command, change and web page, so the person who answers is the lock.
- **A yes to git in a picked folder.** A clone brings no git config, but an unpacked archive or a copied folder can, and
  that can name programs. In the session's own repository monad turns off its hooks, filters and drivers, and everywhere
  what signs, what checks a signature, and the clean-up that git starts by itself after a commit (record 0009). The rest
  stays on, since git has no one switch for it: the filters and drivers of a repository further down or of a submodule,
  and from git 2.54 on the hooks that its config names; what a fetch, a pull or a push runs for the remote; and any other
  program that a config can name for a command. Record 0009 has examples of those, and no full list. So a yes to a git
  command there can run a program that the question does not show. The app is to say so under a picked folder, which a
  session's summary names since `details-v1` (`picked`).
- **Two folders with names that look alike.** The app writes out signs that do not show. A letter of another alphabet that
  looks like a Latin one stays what it is. The start's approval names the folder with the one above it.
- **A folder that is exchanged at the right moment.** Between monadd's last look and the start of the agent's process a
  program of the same user can put another one in its place, and a process has started there. The message is not sent
  when the other one is still there as monadd looks again, which it does after every start of the agent, for the first
  message and for a later one ("The queue"). When the first one is back by then, the message goes to that process: no
  agent says which folder it is in. The same holds for a registered folder.
- **A folder whose content is in iCloud only** can hold monadd up while the system fetches it (not tried).
- **A paired phone reads everything** (milestone 3a): every session whole, what was said, every command with its output,
  the files the agent read, also of sessions outside the folders a phone may write to. That is D4's line, and why the
  request key does not leave the phone.
- **The last line is redacted as a title is**, with the index's limits (decision record 0012): a secret that no
  pattern knows and that does not look random, a token cut in two by a line break, and here also one whose
  start the 8 KiB window cuts off.
- **The 1 MiB of back-pressure counts what waits in monadd**, not what the system's buffers and `tailscale serve`
  hold beyond it.

## Facts this rests on (Bun 1.3.10, measured; those of milestone 3a and of the proof also on 1.3.14)

- **A read that ends at the CR of a chunk's size line hangs Bun 1.3.10 for ever.** `Transfer-Encoding: chunked` in the
  head and `5\r` behind it are enough; the rest need not come. The program takes a whole core and answers nobody any more.
  It happens in the parser of Bun's own server, `node:http` and `Bun.serve` alike, before a token or a proof counts and
  where no code of monadd's could end it: on 1.3.10 a real monadd refused that request with 401 and answered nothing after
  it, on either listener. Of 21 ways to cut a request, 1.3.10 hung at the 8 where a read ended at such a CR (of
  the first, the second or the last chunk, behind an extension, with every byte sent alone, and also when the other side
  then left). It lived when the cut was in the size's digits, in the data or the line end behind it, in the last line end,
  in one of the head or of a trailer, or in the middle of an extension. Bun 1.3.11 fixed it (oven-sh/bun#27669, "harden
  chunked encoding to handle CRLF split across TCP segments"): 1.3.11, 1.3.12, 1.3.13, 1.3.14, 1.4.5 and 1.5.0 live
  through all 21. The HTTP clients of 1.3.10, `fetch` and that of `node:http`, read an answer that was cut there.
- **So monadd opens no listener on a Bun older than 1.3.14.** It looks at `Bun.version` before it writes a file or opens a
  port, and ends with one sentence and the exit code 2. That holds for a compiled monadd, which carries the Bun that built
  it, for one that runs from source, and for both listeners, because only `apps/daemon/src/main.ts` opens them. The
  package scripts that compile a program refuse the older Bun as well, and name its path: turbo takes the first `bun` on
  `PATH`, also when another one started it (without a `node` on `PATH`, the one that started it). What opens no listener
  still works there: `monad exec`, `monad checks`, `monadd --version`.
  - It is 1.3.14 and not 1.3.11 because CI runs that one, and because up to 1.3.13 `node:http` takes a second request out
    of the end of a chunked body (`X:` in the place of the last line end), which 1.3.14 answers with 400
    (oven-sh/bun#29733; measured on 1.3.10, 1.3.11, 1.3.13 and 1.3.14).
  - The three numbers decide, as numbers: 1.10.0 is newer than 1.3.14. A canary calls itself by the bare number of the
    release it leads to and counts as that release. A version that cannot be read is refused, because nobody could say
    that it does not hang.
  - `bench/build.ts` builds in a way of its own, without this check: what it builds runs `monad exec` in a container and
    listens nowhere. The bench's proxy is a `Bun.serve`, so on an older Bun a harness could hang it like this. That is
    left as it is.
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
- `res.end` ends the reading of a body that still comes, and says that the body is over. So a refused body is read first
  (`drainBody`), and what `end` says after an answer counts for nothing.
- Behind an answer with `Connection: close` Bun's server does not close the connection, and it hands on the next request
  that comes there (1.3.10 and 1.3.14). So the socket is destroyed behind such an answer.
- A body's `end` comes before Bun looks at what is behind the body, also when both came in one piece, and with a length
  as with chunks. An answer that is ended there is ended in time for the next request. `end` does not come for a body
  whose sender went away or closed his side: the request says `error`, and the socket `close`.
- Trailers behind the last chunk come after `end`, and Bun reads them as the next request: a bare 400 goes out behind the
  answer, no handler hears of it, and the connection ends. That is so behind a body that was taken, too.
- When a request, its body and the next request come in one piece, Bun hands on the next one also when the connection was
  destroyed behind that body. When the headers came before that piece, it does not. So the listener takes no request
  whose socket is destroyed.
- When the peer is gone, `res.end` does nothing and `writableEnded` stays false, and once the request's body was read no
  event says so. So an answer that did not end destroys its response, which gives the "close" that the door waits for.
- `drain` can come inside `res.write`, before that returns.
- An answer is called finished as soon as `res.end` was called, also when the peer has read nothing of 20 MiB, and its
  `writableLength` is 0 from then on. After `res.write` alone it says what waits. So an answer is written but for its
  last KiB, and that goes out with `res.end` when nothing waits any more (`endWhenTaken`).
- Behind an answer that is out nothing says that the other side went away: no event comes, and `destroyed` stays false.
  Only the socket's `remotePort` is undefined then, so `DeviceConnections` goes by that (macOS and Windows alike, in
  whatever way the other side left). A socket that is destroyed there is closed in order, and the other side can still
  read what the system's buffers had.
- Windows takes a write of any size whole while its buffer has room: 32 MiB in one `res.write` were gone in 2 to 7 ms
  for a peer that read nothing, `writableLength` was 0 and `drain` came at once. They are in the kernel's memory that
  is never paged out, on monadd's account (8 such answers: 257 MiB), and destroying the socket frees nothing: they stay
  until the peer reads them or goes, and it can still read them all. In pieces of 64 KiB, each written when nothing
  waits, 192 KiB went out at once for a peer that read nothing, 450 to 640 after five seconds, and 800 to 1,350 on
  macOS. So what waits can go out although nobody reads, and a revocation does not go by whether something waits.
- A request that comes on a connection before the answer to the one before it was ended closes that connection. So no
  phone may have an answer whole before `res.end`.
- What is given to `res.end` goes out behind the answer to a `HEAD` too. So such an answer is made without a body.
- A connection on which no request ever came is closed by Bun's server after about 12 seconds. One that had a request
  is not (still open after 400 seconds, 1.3.10 and 1.3.14).
- `JSON.stringify` writes a lone surrogate as an escape, `\ud800`, which decodes to the half again.
- `hkdfSync` takes an info text of 1,024 bytes at most and throws for one more (1.3.10 and 1.3.14), so a request's
  target has at most 512. `diffieHellman` keeps the zeros at the front of a shared secret.

## Tests

- `packages/protocol/test/app.test.ts`: the vectors of the signed requests (text, hash, signatures, keys, names), the
  address, `app.json`.
- `packages/engine/test/devices.test.ts` (the rows, whose request it is, new keys of the machine, the audit, a database
  of the time of the tokens), `app-keys.test.ts` (made once, by several monadds at the same moment too, every file that
  is refused, half of a file never seen), `app-config.test.ts`, `master-guard.test.ts`.
- `apps/daemon/test/bun-version.test.ts`: the request cut at that CR against both listeners of a real monadd, the rule for
  the version, and what is refused on an older Bun. On such a Bun every test that starts a monadd fails.
  Run them with `PATH="/path/to/bun-1.3.14:$PATH" bun test`: a path to the program alone leaves the older `bun` to
  whatever a test starts by its name.
- `apps/daemon/test/app-units.test.ts` (filters, nonces, limiter, signatures, connections, test mode),
  `app-pairing.test.ts` (every pairing rule on a hand-moved clock, expiry included),
  `app-server.test.ts` (the listener in process on a real socket: the route table, 404s, filters, Upgrade and
  CONNECT, limits, slow and large bodies, a refusal that leaves a body unread, streams, a signed device route, when the
  listener runs, the taken port).
- `apps/daemon/test/app-door.test.ts`: a real monadd with `--app-port 0`, a temporary `MONAD_HOME` and test
  mode, and the test phone: the whole pairing, a second phone racing for the code, replayed and foreign nonces,
  signatures over another path, body, query or machine, wrong digits three times, five wrong secrets, a revoked device
  with a stream open, the last device leaving and the listener closing, the last one that the computer removed hearing it
  at home, the port taken, the refusal of test mode in the default state directory.
- "Proof on both sides", in the daemon: "The rules that tests hold" names the files. `proof-phone.test.ts` holds the
  test phone itself to its checks, against a small door that can lie in every one of them.
  `app-unplaced-folder.test.ts`: a folder that monad cannot place.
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
  phone's field names). A close while the vendor starts or is opened again: `packages/engine/test/session-close.test.ts`,
  `session-openings.test.ts` (500 random rounds of one session that is closed and opened again, with a gate that holds
  messages and takes them back, messages without a signature, and phones that are revoked),
  `app-writing-monadd.test.ts`, and with the pinned Claude Code `packages/backends/test/vendor-close.test.ts`. That each
  backend asks as it sends: `packages/backends/test/contract.ts` (the ACP client and monad's own loop),
  `session-model.test.ts` (each reason, while Claude's model is set) and `native/provider.test.ts` (the very step, a
  request that is repeated after each kind of failure, also of Anthropic's provider, and what a model can have as monadd
  ends). A switch of the mode that fails, and the end of monadd: `session-writing.test.ts`, `session-model.test.ts` (the
  real client, whose vendor refuses fix mode while it takes a model), `session-close.test.ts` (a git that hangs) and
  `app-writing-monadd.test.ts` (a real monadd).
- `options-v1`: `packages/engine/test/session-options.test.ts` (when a change holds: during a turn, while a vendor starts,
  for messages that wait, after the idle end and a restart, with a second monadd; what can never change; a refused model
  and its message, in fix mode, after a cancel, beside a second monadd and beside a switch of the mode too; what a
  repository that is not trusted adds to the list for starts), `packages/backends/test/session-model.test.ts`
  (what the vendor gets, an effort given back, a list that changed, a vendor that died), `vendor-harness.test.ts` (the
  pinned Claude Code on another model, and in a folder whose settings leave models out), `vendor-asks.test.ts` (it still
  asks for every call on another model and effort, also in a process that starts with them), `native/model-change.test.ts` (the
  whole conversation for the next model of the loop, its key, an address that changed, an entry that is gone, its background commands),
  `apps/daemon/test/app-options.test.ts` (both routes: what is offered, every refusal, two phones, the limit, the log and
  the audit), `app-options-monadd.test.ts` (a real monadd with a chat on Claude and one on the loop, each across a restart,
  a model that loses its efforts, and a folder with fewer models than the others).
- `modes-v1` and `auto-v1`: record 0018, "Tests".
- `details-v1`: `packages/engine/test/not-sent.test.ts` (what becomes of a message that was not sent, for every way that
  leads there, held against the queue and the log of the same step, also with a second monadd; what the held queue waits for
  then, and after each stop, switch, change of who says yes and restart, with its news), `session-writing.test.ts` (the words
  of a denial in the queue, also in a database from before), `store.test.ts` (a database from before that cannot get a column
  now), `apps/daemon/test/app-writing.test.ts` (the session of a used start id, and what a held queue says in each answer and
  on the stream), `app-providers.test.ts` and `app-folders.test.ts`
  (a start with what was shown, right and wrong in each part, with settings or a folder that change while a copy is made, and
  sent again after monadd was stopped before its first message; the news of the lists, also from a real monadd, and how often
  they are read; the summary's `folder` and `picked`), `harnesses.test.ts` (the options in `machine-examples.json`), and
  `packages/protocol/test/app-writing.test.ts` and `app-sessions.test.ts` (the shapes).
- `providers-v1`: `packages/engine/test/session-options.test.ts` (what is asked and written, what is never written, two
  monadds, a database from before, a provider that cannot be used, the company in the place of a server of the owner's),
  `apps/daemon/test/app-providers.test.ts` (both routes:
  signatures, sentences, marks, bodies, every refusal, the limit, two phones, an address that changes, a model that the
  settings do not name, what a phone gets), `app-providers-monadd.test.ts` (a real
  monadd with four strict fake servers: nothing goes out without an agreement, one chat through all of them and back, in
  both modes, across a restart, a message that a busy server did not take, a provider that cannot be used any more, a file that is
  lost while the environment has the company's key, and a monadd that was killed in a turn). A message on its way: the first and the last
  of these, and `packages/backends/test/native/model-change.test.ts` (over HTTP, before the first request, between two, and in
  a later step of the turn).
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
  each POST without a signature, one phone from another, a revocation during a turn, a confirmation
  over a changed preview); the rest is listed in record 0015.
- `packages/protocol/test/app-proof.test.ts`: the bytes of "Proof on both sides", the examples made again and compared
  with the file (`proof-vectors.ts` makes them), a wrong one for each field, everything sealed opened by WebCrypto too,
  a URL parser that changes no address and no target of the right form, the numbers at the edge of the window and with a
  clock that goes back, a stream with an event missing, moved or invented, its count above one byte, the most that an
  answer and an event hold, the commit, the six digits and the four of a pairing written out byte by byte, the shapes of
  both pairing requests and their answers, and somebody who passes everything on. A second implementation, in Swift with
  CryptoKit and written from that section alone, passes the examples as they are now, and both sides agreed on 66,000
  odd inputs with each Bun version. The examples with a byte order mark are there because it took one in front of a
  sealed event. It is not in this repository.
- `apps/cli/test/qr.test.ts`: the encoder against python-qrcode's matrices, its choices, the drawing read
  back module by module.
- `apps/cli/test/device-expose.test.ts`: `expose` and `unexpose` against a fake tailscale program
  (`fixtures/fake-tailscale.ts`), never the real one: the y/N, the exact serve command, the saved address, a name that
  no phone takes, certificates off, Funnel on, the port taken, a failed serve, and where tailscale is looked for.
- `apps/cli/test/device-pair.test.ts`: `pair`, `list` and `revoke` against a real monadd in test mode with
  the test phone (the code, the minutes, a wrong entry, the six digits never printed, the four that are, Ctrl-C while
  waiting, at the digits and at the four, an open pairing kept or replaced, a narrow window, two phones of one name),
  and the endings a real monadd cannot be hurried into on a scripted one.

- `folders-v1`: `packages/engine/test/projects.test.ts` (every refusal of an area in its words, Windows, another user's
  folder and another disk, what a level shows, what cannot be picked, the id that a folder keeps, which sessions a pick
  opens, the last picks, one look for a list), `apps/daemon/test/app-folders.test.ts` (through the listener in process:
  nothing before an area is named, two dozen names that are not there for the list nor for a start, a start in a folder
  that becomes a link meanwhile, a folder that changes while the agent starts for a later message, a start that
  outlasts the close of its session, a refusal that leaves the connection to the next request, an area taken away and
  named again, a session moved to fix mode, signed messages in a folder that is no repository, 5,200 folders; and with
  a real monadd, the fake agent and a fake model server: no checks tool, and what monad's own loop asks there),
  `packages/protocol/test/app-writing.test.ts` (the shapes, and `packages/protocol/src/folder-examples.json` for the
  app's tests), `apps/cli/test/project.test.ts` (`--area` against a real monadd and one that is older, the list, both
  kinds of removal).
- `usage-v1`: `packages/engine/test/usage.test.ts` (what each harness's answer comes to, every way a turn can end, counted once and
  added up against the log, a restart, another monadd that goes on with a session, the orders in which Claude Code says that it worked by
  itself, days of 23 and 25 hours, a log from before, a database that is locked),
  `packages/backends/test/vendor-usage.test.ts` (the pinned Claude Code, Codex and opencode against a server that counts: a helper on
  another model, a command in the background, a restart, a conversation that is shortened or gets long),
  `packages/backends/test/native/loop.test.ts` (steps that nobody counted),
  `apps/daemon/test/app-usage.test.ts` (through the listener: names, a folder spelled another way, a session closed or archived, a folder taken
  off the list, a session of a newer monad, two phones, questions that are refused), `packages/protocol/test/app-sessions.test.ts` (the shapes against `Shapes.swift`).

## Revisit when

- an own copy in a picked folder is wanted: it needs a rule for every part of `.git` that can lead out of the folder;
- Windows is to have areas: it needs the owner of a folder and what makes one hidden there;
- the first development build shows what a signature for each request costs on a phone ("Proof on both sides");
- the app is to ask something while the phone is locked: then the request key has to be usable from the first unlock on;
- a person wants the model to change within a turn: `set_config_option` was not measured during one;
- a vendor tells the efforts of every model at once: then a change of the model has no reason to lose one;
- Bun resolves `..` after links in `realpathSync.native`, or the phone needs a folder spelled with one;
- a computer is to be reached under a name outside `ts.net`: a changed link would then need nothing in the tailnet
  ("Proof on both sides", "Pairing");
- another route needs a signature: it is declared with its kind, and its signed fields are written down here;
- the phone's card gets a field for arguments, or for text that is not the agent's reason: then they leave the title
  and the command; the phone knows a card's fields one by one, so its app has to come first;
- an adapter newer than 0.119.2 is pinned: which fields a permission request has, and which are texts (compared for
  0.119.2 with 37 different calls: the same as in 0.117.1, but for the old text of a write);
- an agent that is not JavaScript is added: a number that monad cannot hold is then `missing`;
- App Attest is added, or a key kind other than the two;
- Bun applies `headersTimeout`, or the listener gets a client other than `tailscale serve`;
- Tailscale changes what `serve` adds or strips (`Tailscale-User-Login`, `Tailscale-Funnel-Request`, Host),
  its command line (`serve --bg --https=<port> <target>`, `serve --https=<port> off`), or the JSON of
  `status --json` (`Self.DNSName`, `CertDomains`) and `serve status --json` (`TCP`, `Web`, `AllowFunnel`,
  `Foreground`) that `monad device expose` reads. The fake in the tests copies their shape as of
  Tailscale 1.106; the serve commands themselves were never run here.
