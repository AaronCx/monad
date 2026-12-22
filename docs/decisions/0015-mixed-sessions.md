# 0015: Mixed sessions: several models in one session, on chosen text only

Date: 2026-12-21, for what was built on 2026-12-20 (PR #56) and corrected since
Status: accepted
Context: the owner decided on 2026-12-20 that the app switches models inside one session and lets models work
together, hosted and local ones, and that a person chooses the text that goes from one to the next. Record 0011 has
the calls to a model, 0014 the phone's door. How to use it is in `docs/mixed-sessions.md`; this is what holds, and why.

## Question

Until now a session belonged to one backend. A person who wants a second opinion from another model, or a draft from
a local model and a review by a hosted one, had to copy text between sessions. How does one session hold several
models without one provider quietly getting what was meant for another?

## Decisions

- **A session of its own kind, for text.** A mixed session is a list of turns, and each turn names its destination
  and its role. It has no folder, no tools, no vendor process and no ACP attach. An ordinary session keeps its one
  backend. A coding session in which models take turns would hand a whole worktree and its history to each of them;
  that is another decision, not made here.
- **Every turn starts from nothing.** The model gets one message, with the role, the instruction and at most one
  piece of chosen text. There is no history to forget about: what is not in the preview does not go.
- **Sharing is choosing.** One whole answer that ended well in the same session, or an excerpt that the person
  gives. Never "the conversation so far", never automatic, and an answer never starts another call.
- **The owner names the destinations.** A destination is an alias in `mixedModels` of `providers.json` on the
  computer. A phone picks an alias, never an address; a model and a repository pick nothing.
- **One consent, one call.** A turn is sent once or not at all. Nothing falls back to another destination.
- **A log of their own.** `mixed-models/sessions.db` in the state directory, folder mode 0700. Mixed text is not in
  the ordinary list, stream or search, and neither database opens as the other.

## What goes where

| Who | Gets |
|---|---|
| The model of a turn, and whatever serves it | The role, the instruction, the chosen text if there is one, the model's name, the output limit, the owner's `providerOptions` for that model (0011), and the key configured for that endpoint |
| The computer | All of it, in the mixed database: instructions, excerpts, answers, which destination, model and role, token counts where the provider reports them, the reason of a failure, and the phone that asked. A shared answer is kept by its turn's number |
| The phone that made the session | The transcript of its own sessions, page by page, and each destination's name, model, first hop and scope |
| The device audit | That a phone started, sent or stopped, with the session and the prompt's number. No text |

**What a model never gets:** earlier turns, their instructions, the names of the other models, another provider's
key, the folder or the name of the project that labels the session, the scope's label, the session's id, and a
model's thoughts, which are not even kept. An instruction, an excerpt or a role that holds a configured API key is
refused, and one in an answer is blacked out before it is stored. The exception is a placeholder for a server on this
computer ("ollama", "not-needed"): letters in one case, under 16 and without `sk-`. A key that goes to another machine
is always a secret, whatever it looks like.

A loopback address is only the first hop: a router there can pass the text to another machine. The preview says
"loopback" or "remote", and the owner can give the alias a label for the machines behind it. monad cannot check
either.

## Who sees it and confirms it

- **On the phone, always, in two steps.** The computer makes the preview: destination, model, first hop, scope, role,
  instruction, and the shared text in full. The phone shows it and signs a confirmation that covers the session, a
  reference that works once, and the SHA-256 of the exact bytes of the preview it read. The computer sends what it
  prepared for that preview, not what the phone sends back. A changed, foreign or expired preview is refused, and a
  phone that meets a field it does not know in a preview does not offer to confirm it.
- **At the computer,** `monad mixed turn --confirm` shows the same preview and asks. Without `--confirm`, and with
  `--stdin`, running the command is the consent, as for every other command of the owner's. Sharing an answer still
  needs a grant bound to that destination, text and turn.
- A preview lives five minutes, a grant 30 seconds, both in memory and both once. A new turn, a cancel, a removed or
  re-registered project, a revoked phone or a new token, and a restart end them.
- The person sees which destination, model and role gave each answer, in the transcript and in the receipt.

## Subscriptions

Mixed turns use API keys and model servers of one's own. A Claude or ChatGPT subscription is not a destination: such
a plan is used through the vendor's own agent, in an ordinary session, and a token that looks like one is refused
(0011). So a mixed turn to a hosted model costs money by the token, while Claude in an ordinary session uses the plan.

## One call for one consent

A second send would give the text away twice and can cost twice, so:

- The claim of the session, the prompt in the log and the use of the confirmation are one step. A confirmation that
  comes twice, or two processes at once, make one turn.
- The call goes past the SDK's retries, and past those of Bun's fetch. Bun 1.3.10 sends a POST again by itself when a
  connection it kept from an earlier call drops: the first version of mixed turns sent the text twice in that case and
  recorded one ordinary answer. Every call now has a connection of its own (0011; `one-post.test.ts`).
- A turn that a crash or a dropped connection cut off is recorded as failed and never sent again. Its reason says
  when the endpoint may have the text all the same.
- A phone that loses the answer to its confirmation reads the transcript. It repeats reads only.
- A cancel stops the waiting and drops a late answer. It cannot take back what the endpoint has.

What a gateway does behind its address, its own retries and fallbacks included, is the gateway's. The owner's options
for it go along (`"provider": {"allow_fallbacks": false}`, for one). Options that would bring another model, tools or
an earlier conversation into a call by themselves (`models`, `fallbacks`, `context_window_fallbacks`,
`content_policy_fallbacks`, `route`, `preset`, `mcpServers`, `container`, `plugins`, `web_search_options`, `thread`,
`previous_response_id`, `conversation`) make a model unusable as a destination, because the preview could not say so.
Those are the names that monad knows; what another option does at a gateway is the owner's to know. An option whose
name the SDK of `openai` or `anthropic` does not know makes a model unusable too. What the SDK leaves out later, because
this model does not take a known option, is a line in monadd's log. A wrong name inside an option is not noticed.

## Limits

| What | Limit |
|---|---|
| Output of one turn | the model's `maxOutputTokens` in `providers.json`, else 2,048 tokens; an answer cut there is kept, marked, and cannot be shared |
| Time of one turn | 120 seconds |
| Instruction, chosen text, answer | 24,000 characters each |
| What an endpoint may send | 1 MiB |
| Turns at once | 8 on a computer, 2 for one phone |
| Open previews | 64 on a computer, 8 for one phone |

They bound what one consent can cost and how long it holds the session. The first version took at most 2,048 tokens
whatever the owner had configured, which left a thinking model without an answer; the owner's number counts now. The
time is not a setting: an answer that takes longer belongs in an ordinary session, which streams.

A turn that fails says why in a sentence of monad's own. An endpoint's words are never shown or stored, because they
can name private machines or quote the prompt.

## The phone's door

Off unless the owner starts monadd with `MONAD_APP_MIXED=1`. The routes, their authentication, the signed fields and
the body limit are in record 0014, "Mixed sessions".

## What was rejected

- **Sending the history along,** or offering it as a default: the reason for the whole design.
- **Letting an answer start the next call** (a chain, a debate): nobody would see what goes out, or what it costs.
- **A free address in a turn:** any client could then send the owner's text and key elsewhere.
- **Falling back to another model** when one is down: the person confirmed that one.
- **Showing the provider's error text:** see above.

## What this does not cover yet

- **The host's name is not in the preview.** An alias of `openai` or `anthropic` with a `baseURL` of its own reads like
  the vendor. The phone refuses a preview with a field it does not know, so both sides change together.
- **The transcript names the model that was asked for.** When a server or router reports that another one answered,
  nobody is told. The phone needs a line for it first.
- **The owner's list leaves out the phones' sessions,** also after the phone was revoked. The owner can open one by its
  full id, which is in the device audit. No command deletes a transcript, so it stays until the database is deleted.
- The opt-in counts for every phone that is paired, also before it was set; there is no switch per phone.
- The destinations are read once. A changed `providers.json` needs a restart of monadd.
- No turn has gone to a real provider, gateway or phone: all of this was tested against fakes.

The first three are in `docs/status.md` with their places.

## Tests

`apps/daemon/test/mixed.test.ts` (what goes out, sharing, previews, grants, cancels, a second process, the options, the
limits, every reason of a failure), `app-server.test.ts` (the seven routes, signatures, one phone from another,
revocation), `packages/backends/test/native/one-post.test.ts` (one POST on a raw socket), `provider.test.ts` (the file),
`apps/cli/test/mixed.test.ts`, and the phone's `MixedPairingTests`, `MixedTranscriptTests` and `MachineClientTests`.

## Revisit when

- the preview names the host, or an answer the model that the server reports;
- a mixed turn is to have tools, a folder or a subscription agent: each changes "what goes where";
- the phone gets a build that people use: then a switch per phone, and a delete command.
