# Mixed-model sessions

Use the CLI or an opted-in paired app to switch models and hand an answer from one model to another.
Every turn names a destination and a role. [Decision record 0015](decisions/0015-mixed-sessions.md)
says what goes where, what is never shared, and why. The session ID stays the same, and the record identifies
the destination, configured backend, role, and provider-reported token counts for each finished turn.

## Configure destinations on the daemon host

Add a `mixedModels` map to the host's `providers.json`. A destination names a native model. For example,
this configuration uses one loopback server and a hosted API.

```json
{
  "mixedModels": {
    "local": "native:openai-compatible/your-local-model@http://127.0.0.1:8080/v1",
    "hosted": "native:openai/your-hosted-model"
  }
}
```

Use the native provider's supported API key configuration for hosted APIs. A host can also configure
`providers["openai-compatible"].baseURL` to an HTTPS gateway and add an alias such as
`"review-gateway": "native:openai-compatible/review-model"`. The loopback alias can remain
in the same map. A configured gateway key goes to that configured endpoint. The destination map
is loaded on the first discovery, preview or turn and stays fixed until the daemon restarts. This path works with
a direct API, so a gateway and gateway account are optional.

`native:ollama/<model>` leads to the Ollama on this computer, with no address in the file. It has to be 0.12.6 or later: an older
one would cut a long text without a word, so it gets none, and the turn says why. Nor does a model that an Ollama passes on to
another company.

Each alias is judged on its own. One that cannot be used (no key for its provider, a name with a dot,
an address without https) stops neither the other aliases nor ordinary native sessions.
`monad mixed destinations` lists it under `unavailable` with the reason. A phone sees only the
aliases that work. Names have 1 to 64 letters, digits, `-` and `_`, and start with a letter or a digit.

A configured API key never goes along in a turn's text: an instruction, excerpt or role that holds one
is refused, and one in an answer is replaced by `[redacted]`. Only a placeholder is left alone, such
as the `ollama` or `not-needed` that a local server is given: letters in one case, under 16 and
without `sk-`, for a provider whose address is on this computer. A password of that kind for a local
server is not protected. For a provider on another machine every key is, a placeholder too, so leave
out the key of a gateway that wants none.

A Monad from before mixed sessions refuses a `providers.json` with `mixedModels` whole, so its native
sessions do not start. Take the map out before you go back to one.

### Options for one model

A turn sends the `providerOptions` that `models` has for its model, as an ordinary native session
does, so a privacy or routing setting of a gateway holds here too:

```json
{
  "models": {
    "openai-compatible/review-model": {
      "maxOutputTokens": 4096,
      "providerOptions": { "store": false, "provider": { "data_collection": "deny" } }
    }
  }
}
```

An OpenAI-compatible endpoint gets the options in its request body as they are. The `openai` and
`anthropic` providers take the options their SDK knows, by its names (`store`, `inferenceGeo`), and
leave out any other, such as `inference_geo` or a gateway's `provider`. A model with one that would be
left out is not offered as a mixed destination, and the reason lists the names that its provider
takes. Only the names at the top are compared. An option with a known name that the chosen model does
not take is left out by the SDK, and monadd's log says so; a wrong name inside an option is not
noticed. The preview does not show the options.

Two more kinds are refused. A name that Monad writes into the request itself (`model`, `messages`,
`input`, `prompt`, `system`, `instructions`, `tools`, `tool_choice`, `functions`, `function_call`,
`stream`, `stream_options` and the token limits) is an error when the file is read, for ordinary
sessions too. A model whose options have `models`, `fallbacks`, `context_window_fallbacks`,
`content_policy_fallbacks`, `route`, `preset`, `mcpServers`, `container`, `plugins`,
`web_search_options`, `thread`, `previous_response_id` or `conversation` cannot be a mixed
destination: another model could answer, or tools or an earlier conversation could join a call that
you previewed without them. Ordinary sessions keep those. The list has the names that Monad knows. A
gateway can have others, so check each option that you give it.

### Limits of a turn

| Limit | Value |
|---|---|
| Output tokens | The model's `maxOutputTokens` in `models`, else 2,048 (or half of a smaller `contextWindow`). A model that thinks uses them for its thoughts too. An Anthropic thinking budget comes on top. |
| Time | 120 seconds from the request to the whole answer. |
| Answer | 24,000 characters, in at most 1 MiB from the endpoint. |
| Instruction, and shared text | 24,000 characters each. |

An answer cut at the token limit is kept with the outcome `max_tokens` and cannot be shared. The
other limits fail the turn. For a slower model or a longer answer, use an ordinary
[native session](../README.md#the-native-loop).

A failed turn says why, in Monad's own words: the endpoint refused the credentials, could not be
reached, has a certificate that is not trusted, answered an HTTP status, or broke the connection (it
may then have the text); no answer came in time; or the model wrote no text before its limit. A reason
that Monad does not know is named as that, with the error's code. The endpoint's own message is never
shown, since it can name private machines or quote the prompt. The reason is in the reply and in
`monad mixed show`.

### Optional loopback fleet endpoint

A host can add a named alias for a trusted OpenAI-compatible router. The alias specifies the exact
model to request. Keep a separate direct alias if you also want to run on this computer.

```json
{
  "mixedModels": {
    "fleet": {
      "backend": "native:openai-compatible/your-local-model@http://127.0.0.1:9090/v1",
      "scope": { "kind": "pool", "label": "Approved local machines" }
    },
    "local": "native:openai-compatible/your-local-model@http://127.0.0.1:8080/v1"
  }
}
```

Use `--to fleet` to opt into that destination for a turn. Although Monad connects over loopback,
the router and the inference machine it selects can see the submitted text. Monad sends the
requested model, role and prompt, plus one explicitly selected answer or literal excerpt if
supplied. The endpoint receives no automatic conversation history, worktree data, or credentials
for a separately configured hosted provider.

A scope label identifies the host-configured pool or pinned machine for an alias. Use
`"kind": "machine"` for an endpoint configured to enforce one pin. The label appears in the
preview and stays with the recorded turn. Monad never sends the label as a routing instruction.
Only the router can enforce the pin or attest to which machine served the request.
Use this alias only for a router whose eligible machines you have approved. The router owns
node selection and reservation enforcement. Expanding the eligible set requires your approval.
If the endpoint refuses the request, including when it returns HTTP 503, Monad reports a failed
turn without retrying or falling back to another destination. A scoped route's HTTP 503 is
reported as unavailable, without exposing the router's response body. Choose a destination
explicitly for the next attempt. A failed turn cannot be shared.
Direct aliases work without a router or monitor.

## Switch and share

Mixed commands require a running daemon. Run `monad daemon start` if needed, then
start a text session with `monad mixed start`. To keep a registered project on the session,
use `monad mixed start --project <full-id>` with the ID from `monad project list`.
The computer stores the association separately and checks the folder before a turn.
Neither the path, the project label nor any files go to a model. If the project becomes
unavailable, you can still read the session and stop a running turn. Registering the folder
again requires a fresh preview for any previously prepared handoff.

Use `monad mixed destinations` to see the configured choices before sending. The catalog does
not contact model endpoints, so `unavailable` names only what the configuration rules out, not a
server that is down. It shows the first hop and
any host-configured pool or machine label.

Use `monad mixed turn <id> --confirm --to <name> --role <name>` from an interactive
terminal. Type a one-line instruction at the prompt or give it with `--text`. You can
review the exact outgoing instruction and any selected context before sending. Add
`--share-turn <turn-id>` to preview one earlier answer. The daemon retains the preview for five
minutes. Confirm it once to send. Another turn, cancellation, or restarting can invalidate it.
The direct commands below treat submission itself as consent. Use them for scripts and stdin.

Use the full session ID printed by `start`. The CLI prints the reply on stdout and status, attribution,
and a numeric turn ID on stderr. Replace `42` with the ID of the successful draft.

```sh
session=$(monad mixed start)
monad mixed turn "$session" --to local --role drafter --text 'Draft a short migration plan.'
monad mixed turn "$session" --to hosted --role reviewer --text 'Review this plan for gaps.' --share-turn 42
monad mixed turn "$session" --to local --role drafter --text 'Suggest a rollback checklist.'
monad mixed show "$session"
```

`--share-turn` selects the recorded answer from one successful turn in that session. The destination
and selection are approved together for that call. The grant is used once, expires after
30 seconds, and is cleared by cancellation or restart. The host discards an unused grant and
its prepared text when it expires. The recipient gets the selected answer as context
and the new instruction, with the role name. A failed, cancelled, truncated, missing or foreign
turn cannot be selected. To share a literal excerpt, use `--share` in place of `--share-turn`.
Use `show` to read the ordered transcript after reconnecting or restarting. To recover a
session ID, use `monad mixed list`. This lists up to 32 host-created sessions with their
status and optional project. When available, `lastTurn` shows the latest destination, backend,
role, outcome and time. The list omits instructions, selected context, replies and error
messages. Pass the returned `before` value to `monad mixed list --before <id>` for the next page.

For sensitive content, pass `--stdin` and pipe one UTF-8 JSON object from a trusted input source.
The fields are `destination`, `role`, `text`, and optionally `shareTurn` (a number) or `context` (literal text).
The CLI rejects repeated field names before connecting to the daemon.
This keeps prompt content out of the CLI arguments. Use an input source that keeps the content out
of your shell history as well. Piped input submits directly. For interactive review, omitting
`--text` keeps the instruction out of arguments. The terminal still displays what you enter,
and a literal `--share` value is a command argument. Both paths record the text on the host.
If the entire instruction or excerpt is itself an option such as `--confirm`, use JSON
input. The argument parser refuses option names as values.

If a connection drops during a send, check `mixed show` before deciding whether to send
another turn. An interrupted turn is recorded as failed, with the note that the endpoint may have the
text, and stays out of the shareable answers.

While a terminal turn is waiting for a reply, Ctrl-C requests a stop for that turn only.
The CLI uses the prompt number from its own submission. It never guesses from the latest
session state. It exits with status 130 if you withdraw the submission during discovery or
the daemon confirms cancellation, including for a piped turn stopped from another terminal.
If an answer finishes first, the CLI shows it.
If the result is still uncertain after five seconds, use `mixed show` to check the session.
Closing the terminal alone does not request a stop.

For a separate stop, including a piped or `--stdin` turn, read `activePrompt` from
`mixed list` or `mixed show`, then run
`monad mixed cancel "$session" --prompt <number>` from a second terminal. A stale number
cannot stop a newer turn. The shorter `monad mixed cancel "$session"` targets whatever is
running when it arrives and invalidates pending approvals even while idle. The writer
remains busy until the call settles. Cancellation discards a late reply. Once a request
reaches an endpoint, cancelling cannot recall it or undo any provider charge.

Only the daemon running a turn can stop it. If another process has its runner ID, Monad
leaves the session busy until that process exits. This also applies if the operating
system reuses the ID after a crash. The next read can recover an abandoned turn once
the runner is gone. Recovery never resubmits it.

## Paired app

Hosts can opt into the paired mixed-session API with `MONAD_APP_MIXED=1` in the daemon's
environment. The machine then advertises `mixed-v1`. A paired device can create and read
its own mixed sessions. It cannot read another device's mixed sessions or the ones created
through the host CLI. The list includes the latest turn details described above. The paired
computer's name and short ID appear in the list, transcript and outgoing preview. The app discovers
named destinations and can associate a session with a registered project. Loading projects
asks the host for its ordinary project list, including folder status. Choose the role and
destination for the turn, then select no context, one complete, successful answer from this
session or a literal excerpt. Changing the destination clears that selection. Returning from
the background requires another preview before sending.
The app checks the returned route and selected answer against what was on screen before
offering a signed confirmation. The signature covers the session, one-use confirmation
and a digest of the exact preview the phone read. The client refuses unfamiliar or duplicate
preview fields. A changed or expired preview
requires a fresh review. At most eight previews and two active turns per device can be open,
with a limit of eight active turns across all clients of one daemon.

An accepted turn runs independently of that HTTP response. The open session follows active
turns in bounded event pages. On returning, the app catches up from the last event it saw.
If a send is uncertain, refresh the transcript before deciding whether to send again.
The app sends a start or a confirmation again by itself only when the computer says that
it did not run. Stop targets the specific running turn. The host audits
signed starts, submissions and stops by device, session and applicable prompt number.
It keeps the text in the transcript and out of the device audit.

Revocation invalidates outstanding approvals. The daemon checks
authorization again before dispatch and before accepting a reply. A request that already
reached a provider may still run there. When the computer removed the phone, the app closes
its mixed sessions. That is final, and going on needs a new pairing. A new pairing gets a new
device ID and cannot open the old device's mixed sessions. When the phone is signed in to
Tailscale with another account than at the pairing, the computer refuses it until you sign in
with that account again. Then the app goes on by itself.

## Scope

Each call starts with fresh model context and has no tools, worktree, vendor session state, or
automatic forwards. A model's response cannot start another call. The daemon's own local bearer
interface accepts the request and stores its transcript in a separate private SQLite database under
the host state directory. Paired mixed sessions use that same private store, with a device
ownership check on every app session request. The computer's master interface is trusted
and can open a mixed session by its full ID. Pairing records, ordinary sessions, their listings
and search use the original store. Share only text you want that destination to receive.
Gateway behavior and retention are controlled by the configured gateway.

The host keeps every transcript, failed turns included. No command deletes one yet, and revoking a
device leaves its transcripts in place. They live in `mixed-models/sessions.db` in the state directory.
`monad mixed list` leaves out the sessions that a phone made.

Mixed sessions have text replies and transcript replay through `mixed show` and the opt-in app API.
Live ACP attach, workspace tools and subscription-agent collaboration are outside this path.
Normal sessions continue to use their selected backend, model and effort. Mixed turns use
native APIs or local serving with token counts when the provider reports them.
