# 0011: monad's own agent loop, the native loop v0

Date: 2026-12-16
Status: accepted
Context: R1 Unit 4. Record 0010 is reserved for the benchmark harness (Unit 5).

## Question

Every session so far ran a vendor's agent (`claude-agent-acp`) behind monad's policy. The R1 brief
asks for an agent loop that is monad's own: the one engine a benchmark can score, built for local
models, and reachable from every client the way a vendor session is. How does it plug into the
daemon, which models and keys may it use, what may its tools do, and how does a benchmark container
run it without a daemon and without a human?

## Decision

- The native loop is a backend beside the ACP client adapter: `packages/backends/src/native/`,
  exported as `@aaroncx/backends/native`. It implements the engine's `SessionBackend`, so the
  session manager, the event log, the permission policy, attach and every client treat a native
  session as they treat a vendor one.
- `createBackendFactory` (`packages/backends/src/factory.ts`) is the one place a session's backend
  is chosen, by the id on its record. Nothing changes the kind or the base URL of that id after the record is
  written. The model in it can change between two turns ("Another model", below), and on monad's own loop the provider
  too, once a person agreed (record 0017).
- One model call per step, through the Vercel AI SDK (`ai` 7.1.5) `streamText` with tools that have
  no `execute`, so the SDK never runs a tool. monad runs it, after the session's permission policy
  has answered.
- Everything the loop emits is an ACP v1 `session/update` (`agent_message_chunk`,
  `agent_thought_chunk`, `tool_call`, `tool_call_update`, `usage_update`) appended to the event log.
  The log is the only store of the conversation.
- `monad exec` runs one native session in its own process, for benchmarks: an in-memory store, no
  daemon, one JSON summary line at the end, and an optional `sandbox` policy that allows every call.
  monadd never serves that policy.

## What it is and is not

It is:

- a loop for API-key providers and self-hosted servers: `openai-compatible` (llama.cpp
  `llama-server`, LM Studio, vLLM), since 2026-12-23 `ollama` through its own interface ("Ollama", below), `anthropic` and
  `openai` (which interface: "The paid providers", below);
- four tools of its own (`shell`, `read_file`, `edit_file`, `write_file`) plus the four
  `monad-checks` tools in sessions monadd serves;
- a short system prompt, `packages/backends/src/native/prompt.md`, compiled into the binary, and a shorter one for a model
  without tools, `talk-prompt.md` (record 0017, "Models that only talk");
- a loop that keeps no conversation between turns: each turn rebuilds it from the log.

It is not:

- a way to use a subscription. The native loop never uses a Claude or ChatGPT subscription.
  Subscriptions are reached only through the vendor's own agent over ACP, which keeps auth inside
  the vendor binary. A key shaped like a subscription token (`sk-ant-oat...`, or a JWT) is refused.
- a loader of project configuration. It reads no `AGENTS.md`, `CLAUDE.md`, `.monad.yml` prompt,
  `.mcp.json`, hooks or settings from the session directory, at any trust level, and it ignores the
  `mcpServers` a client sends. Its inputs are the user's prompts, `prompt.md` and `providers.json`.
  The model may still read any of those files with `read_file`; then they are data.
- a backend for `monad review` in v0. Review stays on `claude-acp`.
- a parser of tool calls written as text. A model whose server does not return native tool calls
  ends its turn with that text.
- a cost meter. `cost_usd` is always `null`; Unit 5 prices tokens in `bench/`.
- tuned. Its prompt, tools and control flow change only on a scoreboard result (brief rule 1).

## Backend ids

`claude-acp`, or `native:<provider>/<model>[@<base url>]` (RULE packages/protocol/src/backend.ts,
parseBackendId):

- `<provider>` is `openai-compatible`, `anthropic`, `openai`, since 2026-12-22 `openrouter`, since 2026-12-23 `ollama`, or any
  other short name that `providers.json` gives an address (record 0017).
- `<model>` is everything after the first `/` up to the first `@` followed by `http://` or
  `https://`. It may hold `/`, `:` and `@`; it is 1 to 200 characters with no white space and no
  control character. A model name that contains `@http://` cannot be written.
- `<base url>` is allowed for `openai-compatible` only. It must be http or https, with no user,
  password, query or fragment, and written exactly as the URL parser prints it
  (`http://127.0.0.1:8080/` and not `http://127.0.0.1:8080`); the refusal names the right spelling.
  The id is stored and served as the session's label, so it can carry no credential, and the URL a
  client sees is the URL requests go to.
- Who may name which base URL: `monad exec` takes any (its command line is the person's own).
  monadd takes one only when its host is loopback (`localhost`, `127.0.0.0/8`, `[::1]`) or when it
  equals `providers["openai-compatible"].baseURL`, because any ACP client can send `session/new`. It
  checks this on `session/new` and again at every backend start, so a stored row cannot reach a host
  the current configuration no longer allows.

**Another model.** Since record 0014's `options-v1` a phone can choose another model of the same provider entry for a
session that is there, and since `providers-v1` one of another provider, once a person agreed that it gets the chat (record
0017): the record's id becomes `native:<provider>/<other model>`, and the next turn asks that model with its own settings of
`providers.json`, read anew. It gets the whole conversation from the log, so what was shortened to fit
the last model is whole again before it is made to fit this one. The session's background commands run on. A session whose
id has a base URL keeps its model, because `providers.json` says nothing about the models at that address.

**The file is read before every message,** the provider's address and key with it, and once more as each request leaves
that takes the message out: also after the pause that follows a 503, so no second try goes to an address or with a key
that is no longer in the file. Where the owner put another `baseURL` in `providers.json` since the last message, the new
address gets the whole conversation with the next one, with the key that the file has for it. An entry that was taken out
gets no new message and no second try of the last one, and a key that was put right helps the chat that was refused for
it. `anthropic`, `openai` and `openrouter` need no entry: with a key in the environment they lead to the company without
one, and `ollama` leads to the one on this computer. That is no reason to stop a chat that is there, but one that was on a
server of the owner's under such a name goes to the company, or to the Ollama here, only when a person agrees (record 0017,
"The company itself"). Until 2026-12-23 a session kept the old address
and key until its model changed or monadd started again. While the file cannot be read nothing is sent, because nobody
knows then what it still allows; a phone's message waits (record 0014). Nothing else refuses a new address and nothing
warns: the file is the owner's word on where requests go, for the sessions that are there as for new ones, and a phone can
name no address. The list of harnesses (record 0016) has none, and since 2026-12-22 the error of a model call that failed
is kept free of them too, and that of a session that cannot run ("Errors", below). Who does not want an old conversation
at a new server closes the session first.

The store needed no migration: `sessions.backend` was already a text column. Creating a session is
strict (`BackendIdSchema`); reading one back is lenient (`StoredBackendIdSchema`), so a row naming a
backend this monad cannot run still lists, attaches and replays, and only starting it fails with
`session <id> names backend "<id>", which this monad cannot run`. A monad from before this unit
cannot read a store that holds a native row: its schema had the literal `claude-acp`.

## Where a key may go

- From the environment (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`,
  `MONAD_OPENAI_COMPATIBLE_API_KEY`) or, for these and for every other name, from `$MONAD_HOME/providers.json`, which `monad model add` writes too (record 0017). A non-empty variable wins over the file. Keys are trimmed. The
  daemon has the environment of the CLI that first started it, so for daemon sessions the file is
  the place.
- Only to the base URL it is configured for: `providers.<provider>.baseURL`, or the provider's
  default for `anthropic`, `openai` and `openrouter`. An `openai-compatible` session whose id names another URL
  sends no key, and a compatible key with no configured base URL is never sent.
- Never over plain http to a host that is not loopback: the backend does not start.
- Never in the clear through a proxy. With `HTTP_PROXY` set and `NO_PROXY` not naming the host, a
  session whose base URL is plain http on this computer (loopback, `0.0.0.0` or `[::]`: what record 0017 calls `here`)
  does not start (Bun reads these variables once, and a request cannot opt out), and a checks call fails the same way.
- Never after a redirect: requests are sent with `redirect: "error"`.
- Never on the record, in an event, in a tool's environment, in argv, on stdout or in the summary
  file. Both `apiKey` and `baseURL` are always passed to the SDK, so it reads neither from the
  environment, and model ids are never resolved through a gateway.

`providers.json` decides where keys go, so it is judged on the open file (POSIX): owned by another
user, refused; writable by group or others, refused; readable by them while it holds a key, refused.
On Windows there are no mode bits; a file outside the user profile gets a warning. monad never writes
the file, reads it at every backend start and before every message, refuses a setting it does not know (a misspelling is an
error, not a default), and quotes no value in an error. Its shape:

```json
{
  "providers": {
    "openai-compatible": { "baseURL": "http://127.0.0.1:8080/v1" },
    "anthropic": { "apiKey": "<key>" }
  },
  "models": {
    "openai-compatible/<model>": {
      "contextWindow": 32768,
      "maxOutputTokens": 8192,
      "providerOptions": { "temperature": 0.6, "top_k": 20 }
    }
  },
  "loop": { "maxSteps": 100, "wallClockMs": 3600000 }
}
```

Defaults: a context window of 200,000 tokens for `anthropic`, 128,000 for `openai` and `openrouter`, 32,768 for
`ollama`, `openai-compatible` and any other name; `maxOutputTokens` the smaller of 8,192 and half the window, and for
`ollama` a quarter. `contextWindow` must match the server's context size, but for Ollama, which is
asked for that size, and for LM Studio, llama.cpp and vLLM, which say it themselves: there it can only make the
size smaller, and the longest answer is a quarter too (record 0017, "Other model servers"). An `openai-compatible`
server gets `providerOptions` in its request body as they are. What monad writes into a request itself
is refused there when the file is read, for every provider: `model`, `messages`, `input`, `prompt`,
`system`, `instructions`, `tools`, `tool_choice`, `functions`, `function_call`, `stream` and
`stream_options`, and the token limits, for which `maxOutputTokens` is the setting (without case, `_`
and `-`, so `toolChoice` too). Over the body they would send other text, or ask another model, than the
session shows. A mixed turn sends the same options (record 0015).

### The paid providers

Since 2026-12-22 the loop asks the two companies as their documentation of today wants it, and only at their own
address: the default, or the same one written in `providers.json`. A gateway behind an `anthropic` or `openai` `baseURL`
may know nothing of it and is asked as before.

- **OpenAI: the Responses interface, with `store: false`.** Its
  [guide to reasoning](https://developers.openai.com/api/docs/guides/reasoning) says to use it for function calling, and
  that Chat Completions "does not support function calling with GPT-6 Astra or GPT-6.1 Sol". Every request of the loop
  has the whole chat, so nothing has to stay at OpenAI for the next one, which is what `store` would do for at least 30 days.
- **Anthropic: `cacheControl: { type: "ephemeral" }`,** one mark at the top of the request ([automatic
  caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching#automatic-caching)). Without it Claude
  reads, and charges, the whole chat in full at every step. The mark holds for five minutes from the last use. After a
  long turn it finds nothing, even within those: what was thought in the turn is not sent again, so all that was kept
  since the turn's first call is of no use, and Claude looks [at most 20 positions
  back](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) for something older. A step has two or
  three of them (words, calls, results). So after a turn in which the model thought and that had more than five steps,
  or more than eight without words between the calls, the next message reads the whole chat anew, once, at 1.25 times
  the price of input in place of a tenth of it or less. A second mark, on the message that began the last turn, would
  prevent it. It is not there: what is sent changes only where a provider refuses it or its page forbids it.

What the owner sets in `providerOptions` wins over both, `{ "store": true }` for one. Any `store` of the owner's counts:
with `null` nothing is said about it, and then OpenAI stores. Two options are left out at OpenAI, and monadd's log says so
when it starts: `conversation` and `previousResponseId` would put a conversation that is kept there before the chat, which
every request has whole. The older interface never had them. A mixed turn (record 0015) is one
call without tools or a history and is asked as before, through one parameter of `buildNativeModel` (`oneCall`): it reads
the counts of the older interface, and there is nothing for a cache.

A model that thinks counts its thinking as output, so 8,192 tokens can be too few for it: give a paid model a
`maxOutputTokens` of its own, as the README's example does. All of this is built from documentation and tested against
fake servers that refuse what it says is refused. No real paid model has been tried.

### What a model thought

A model that thinks before it calls a tool should get its thinking back with the result. Anthropic
[calls that required](https://platform.claude.com/docs/en/build-with-claude/thinking/reference/blocks#send-thinking-blocks-back)
within a turn, OpenAI [asks for it](https://developers.openai.com/api/docs/guides/reasoning), and Google's Gemini 3
[refuses the next step](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/thought-signatures) without the mark
on its calls. Since 2026-12-22 `thinking.ts` does it, one wrapper around the model at Anthropic's, OpenAI's and
OpenRouter's own address (`reasoning_details` there). It also knows Google's form, for when there is a provider that
uses it; an `openai-compatible` one gets nothing new, so a local model is asked as before.

- **Within the running turn only.** The next request has each step of the turn as the provider gave it: thinking,
  redacted thinking and signatures in their order, and the calls under the provider's own ids, for the call and its
  result alike. The words and the calls are compared with what the loop has, and the inputs are the loop's. A new
  message of the person ends it. Leaving out what was thought in earlier turns is allowed.
- **All or nothing.** Current Claude models answer 400 when anything before a thought changed since, or when one before
  it was left out
  ([prefix checks](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks)). So when the
  loop shortened a result or cut a text in the middle of a turn, or changed the words of a step because a key was in
  them, or a step failed, all of it is dropped, and what the next step thinks is kept again. Neither Anthropic's pages
  nor OpenAI's name an error for sending none of it; the model loses the thread of its own thinking.
- **In memory alone.** The log has the thinking as text, as before, and no signature and nothing sealed. After a restart
  there is none. Another provider or another model never gets any of it, and the loop's own messages do not have it.
- **It takes room, and it goes first.** In the running turn it counts as input at its full length, also where its text is
  empty ([context and caching](https://platform.claude.com/docs/en/build-with-claude/thinking/reference/context-and-caching)),
  and no message of the loop has it. So the loop counts it apart from them (Limits, below). Near the budget all of it is
  dropped before any tool output is shortened, since a shortened output would end it too.

Two limits. DeepSeek's own API, an `openai-compatible` one, wants the thinking of all turns back as `reasoning_content`
in every request with tools, and answers 400 without it
([thinking mode](https://api-docs.deepseek.com/guides/thinking_mode)). It thinks unless told not to, so there the step after a call
fails until its model has `"providerOptions": { "thinking": { "type": "disabled" } }`. And at Google a mark that is
missing in the running turn is an error, so after the thinking was dropped in the middle of a turn a Gemini model would
end that turn; its page has a word to send in place of a mark, which is not used.

The `openai` and `anthropic` providers take only the options that their SDK knows, by its names
(`inferenceGeo`, `serviceTier`), and leave out any other without an error: a wire name such as
`inference_geo`, or an option for a gateway behind that provider's `baseURL`. The two interfaces of OpenAI know different ones
(`reasoningSummary` only Responses, `logitBias` only the older one). An ordinary session runs all
the same, so check a privacy setting there. monadd says so in its log when it starts, a mixed destination
with such an option is not offered, and a gateway that needs options of its own belongs under
`openai-compatible` or a name of its own. A `providers.json` that monad refuses is in that log too, since a
phone's list of models only goes empty.

### After a cut answer

This was experiment 4 of the benchmark, and its rule kept it (`bench/JOURNAL.md`): of 38 trials with such an answer 9 passed that would have
ended there, on 5 tasks, the fewest that can pass the rule. A turn that goes on costs more tokens and time, and not every one ends well.

An answer can end at the output limit before any call, not even a begun one, mostly in the middle of a thought. The turn ended there
(`max_tokens`). Where the server is known to go on from an answer that was begun for the model, the turn goes on now: the next request is the
one that was cut, and behind it the model's own message with what it had thought (`reasoning_content`) and written. Where it had written
nothing, "Let me" stands there, because without a word the server lets it think on. The model writes on right behind that, so the log, the
screen and every later request have one whole answer. Only the last line of a session in the phone's list is what came after the cut, because a
token count ends a message there. Nothing is different before such an answer.

- At most three times in a row. A step with a call begins the count anew. Each time is a model step, and an answer that is cut again is one
  message with what it goes on from: llama.cpp refuses two of the model's at the end.
- The thought is in these requests alone: in no later one of the turn, in no later turn, and on the disk only where the log has thoughts anyway.
- The turn ends as before when the thought has a mark of the chat template (`</think>`, `<tool_call>`), when there is no room for all of it and the longest
  answer, and when the server refuses the request with a 4xx. Only monadd's own log has that refusal. The room is known: the server has counted the
  request that was cut and its answer, and the next one is both. The loop's own estimate stands in only for a server that counts nothing.
- It ends as cut, and not as done, when the model has nothing to say behind "Let me".
- How dense the chat is (Limits, below) is not learned from such a request. The thought in it is thinner than code and numbers, and the next
  request, which does not have it, would be made shorter too late.
- With tools in the request llama.cpp sends the line breaks at the end of a begun text once more, two at the most. The loop takes them off.
- Known to go on: a llama.cpp that monad recognises, and a server of the owner's with OpenAI's older interface whose model has `"continuesAnswers": true` in
  `providers.json`. With `false` a llama.cpp does not. Measured with llama.cpp b13171 alone. Newer Claude models refuse a begun answer,
  and Ollama, LM Studio and vLLM were not looked at, so there the turn ends as before.
- A llama.cpp that was started with `--no-prefill-assistant` begins a new answer instead and does not say so on any page. The loop sees it when that answer
  begins with a thought, and does not go on a second time. Write `"continuesAnswers": false` for a model there.
- Not known: how a model does that writes its calls elsewhere than its words. With the template of gpt-oss "Let me" stands in the part for the
  person (`final`), so a cut thought may end there as a sentence and not as a call. Only the form was looked at, with no such model.
- `monad exec` counts such answers everywhere, also where the turn ends with one: a line on stderr for each, with the tokens so far, and
  `diagnostics.cutAnswers` and `diagnostics.atFirstCut` in the summary file. `bench/compare-cut.ts` reads these two by name.

### Ollama

Since 2026-12-23 the name `ollama` is asked through Ollama's own `POST /api/chat` (`packages/backends/src/native/ollama.ts`). The owner
does not have to set anything in it, and in monad only what is to be another way than usual. Its models are found (record 0017,
"Servers that are found"); a line is for a size or an option:

```json
{ "models": { "ollama/qwen3:8b": { "contextWindow": 65536 } } }
```

**Why not the OpenAI-compatible address.** Ollama loads a model with the size of text that a request asks for. Its
OpenAI-compatible address takes no such number, so a chat there has what the server was started with, which can be 4,096
tokens, and a longer one loses its oldest messages without a word (both seen on Ollama 0.21.2). The owner would have to set
a variable of Ollama's first.

**An Ollama under another name,** such as `pc`, gets the same. No name says what such a server speaks, so it is asked before each
turn: it is an Ollama when it names a version and can show the model, or when its first page says `Ollama is running`. Others have
some of Ollama's pages for programs that know nothing else. KoboldCpp always names version 0.7.0, which is not its own, and calls
itself something else on its first page (read in its source, 2026-12-23), so it is no old Ollama. Any other server gets the
OpenAI-compatible form as before, after these questions and those by which LM Studio, llama.cpp and vLLM are recognised (record 0017,
"Other model servers", which has the look before a turn there too). Its trouble is still for the request to say, but for silence (the table below)
and for a gateway that cannot reach it. Where the first page gets 502 or above, nobody has said what the server is, and the turn ends at once with
the gateway's words. At first the chat went on in the other form there. An Ollama that is started again behind `tailscale serve` or another proxy gives
502 for some seconds, and the second try of the chat then came to it in that form, in which it can be cut or passed on to another company.
500 and 501 count as an answer: simple servers say them of a page that they do not have. A `llama-server` that loads its model says
503 to everything (measured 2026-12-24). It is known by its name in the answer's `Server` header, and the turn waits for it.
At an Ollama the model's `providerOptions` go into Ollama's own `options`, so one of the other form, such as
`reasoning_effort`, does nothing there; `think` says it. `openai-compatible` is never asked: it keeps to the form that it is
called after, and an Ollama behind it has the size that it was started with.

**One that does one thing at a time** says nothing to these questions while it has a chat. `mlx_lm.server` was so up to its version 0.28.3 (read in
its source). So monadd remembers, as long as it runs, at which addresses another program was the last that said what it is. If one of these takes
the connection and lets the 5 seconds of the first question pass, the chat goes there all the same and waits for its turn. An
Ollama that came into its place and is silent as well would get that chat in the other form, in which it can be cut or passed on (above); its first answer to a question ends that. Under the name
`ollama` it gets nothing, and the sentence for another program.

**The address** of `ollama` is `http://127.0.0.1:11434/`, unless the file has another one under `ollama`; that may end in the `/v1` of the other
interface. In the file an address without a path needs no slash at its end, whatever the provider (`http://my-pc:11434`).
`MONAD_OLLAMA_PORT` names another port on this computer. It is for tests, which must not ask the Ollama of whoever runs them,
and it can name no other host.

**What goes with every request:**

- `options.num_ctx`, the size of the text: `contextWindow` of the model, or 32,768, and never more than the model holds. Ollama
  would lower a larger number without a word.
- `truncate: false` and `shift: false`. A chat that is too long is refused with 400, where Ollama would leave out messages, and
  an answer that gets too long ends, where it would drop the beginning of the chat to go on. The refusal has the sentence of
  any chat that no longer fits.
- `options.num_predict`, the longest answer: a quarter of the size, so that whole files fit beside it into a small one. The
  person's own `maxOutputTokens` counts up to half of the size.
- The model's `providerOptions`, in `options`, but for `think` and `keep_alive`, which Ollama wants beside them. `num_ctx` and
  `num_predict` are refused there when the file is read, for this name alone: `contextWindow` and `maxOutputTokens` say it.

The loop goes by nine tenths of the size, because its count of tokens is an estimate and a refusal costs a turn. That is
also the size that a session reports to its clients. Calls of tools have their arguments as an object, their results have
the name and the id of the call, and calls that a model made at once stand one by one as for any server of the owner's. What
a model thought is shown and does not go back.

**The look before a turn, and before every further request of it.** Each question has 5
seconds and may bring 1 MiB. Nothing of the chat is in them, no redirect is followed, and a stop ends them. Until 2026-12-24 only the turn had one. The next
step and a second try then went to whatever had the port by that time (record 0017, "Other model servers").

1. `GET /api/version`. Before 0.12.6 an Ollama does not know `truncate` for a chat, and would cut without a word.
2. `POST /api/show` with the model's name, for who runs the model, what it can do and what it holds. **A chat goes out only after an
   answer to this one.** At first the turn went on without it, with the size of the file, and then the chat of a model that Ollama
   passes on went to that company whenever this question failed: some versions leave out what they know nothing of, and some find
   a name for a chat that they do not find for this question.
3. `GET /`, only where the first two leave it open whether this is an Ollama.

| What the look finds | How the turn ends |
|---|---|
| Nobody takes a connection, or one breaks | `ollama does not answer. It may be off or asleep. Try again later or choose another model.` |
| It takes the connection, and one of the questions gets no answer in its time | `ollama takes the connection but does not answer. It may be busy with another chat. Try again later or choose another model.` Where a proxy gets the requests, the sentence above: that took the connection |
| A gateway before it cannot reach it (502 and above) | In the gateway's words, such as `Bad Gateway` |
| Another program, under the name `ollama` | `ollama does not answer like Ollama does. Another program may be in its place. Check it on the computer that it runs on, or choose another model.` |
| An old one | `ollama is too old for monad: it is version 0.11.4. Update Ollama there to 0.12.6 or later, or choose another model.` |
| The model is not there (404) | `ollama does not have this model. Fetch it there with: ollama pull <model>. Or choose another model.` |
| Another company runs it | `ollama runs this model at another company, and nobody agreed that it gets this chat. Choose another model.` |
| No answer that says who runs it | `ollama does not say who runs this model, so it gets no chat. Try again later, or choose another model.` |
| It cannot use tools | The turn goes on without them, but for one in fix or review (record 0017, "Models that only talk"). Until 2026-12-24 every one ended here |

In all of these the message stays in the chat, no other provider is asked, and monad changes no model by itself. Since 2027-01-01 there is
one exception: where this model was to take the message over from an AI at its limit, the next one of the person's list gets it (record 0026).

**What goes wrong with the chat itself.** A model that was removed since the look has the sentence of the table. Where the program that runs
the model ends, or never comes, a turn says `ollama could not run this model. It may need more memory than there is. Try again later or choose
another model.` Ollama's own words name no server and nothing to do; they are in monadd's log. A real 0.21.2 said two of them, and the others are in its
source (`NOT_RUN` in `provider.ts`); they count at every address, since an Ollama can be behind any. A failure with status 500 is tried
twice more first. Whatever else a server says of a failure reaches the phone in its own words, as from every provider.

**A model that Ollama passes on to another company** gets no chat, because the agreement of record 0017 is for the server ollama, and
that company has other prices. Three things say so of one:

- `remote_host`, in the answer to the look.
- Its tag, `cloud` or one that ends in `-cloud`. Such a model is not even asked about: Ollama passes that question on as well, and the
  answer then says nothing of it (read in its source, and seen on 0.21.2 with a server in the company's place). Whichever interface
  asks, the chat would be passed on, so the tag counts under every name but a company's at its own address: also behind a key, and
  under `openai-compatible`. A gateway with such a tag for a model of its own has to give that another name.
- `remote_host` in a line of the chat's own answer, if the model became another one after the look. That company has the one
  request then. The turn ends, no call in the answer is run, and it gets no more.

An Ollama behind a key is looked at with that key, since 2026-12-24. The gateway before it may let the chat alone through: where it answers
these questions with an error or with nothing, the chat goes out as before, once with each message and without further questions. There nobody checks
the version, the size is that of the file, and a model without the tag that such a one passes on is not noticed. The same holds
behind `openai-compatible`, which is never looked at.

**How an answer is read.** An answer is asked for as it is, not compressed: Bun unpacks one as a whole before anybody can count it, and
405 bytes became more than a gigabyte. One that comes compressed all the same is no answer of Ollama's. The answer to a chat is
over with its last line or with an error, whatever the server does with the connection. And whoever leaves an answer closes its
connection, which Bun would keep and go on reading. A connection that breaks in the middle ends the turn with `ollama stopped in the
middle of its answer. Try again later or choose another model.`, which is the sentence for every other server too.

**A mixed turn** (record 0015) on an `ollama/...` model is asked the same way, with the look first. Its failures read like those
of any endpoint: `the endpoint could not be reached`, `the endpoint takes the connection but does not answer. ...`, `the endpoint is too old
for monad: ...`.

**No turn is refused only because the model is small.** The loop's own check ends one that does not fit. A model whose
`contextWindow` is under 16,384 tokens has `Holds little text. Good for short tasks.` in the list (record 0016).

**What was tried on a real one,** 0.21.2 on a Mac with `qwen3:0.6b` and `qwen2.5:0.5b`, on 2026-12-23: turns with calls of tools, a chat that
came from another provider, the size with which the model was loaded (32,768, 8,192, 4,096 and 40,960 where the file asked for
more than the model holds), a chat that is too long, a stop while the model is loaded and in the middle of an answer, models that
were fetched, copied and removed while monadd ran, a server that was stopped and one that was frozen, `keep_alive`, `think`, and a
mixed turn. All of it was as this record says. Not tried: an Ollama older than that, one on another computer, a larger model, and the
company itself, for which a server of the tester's stood in.

**After a stop Ollama reads on.** The turn ends at once, and Ollama closes the connection, but it reads the text of the chat to its end before
it does anything else. The next message, in whatever chat on that server, waits for that without a word. With the smallest
model it was 44 seconds for 20,411 tokens and 66 for 24,730, and a larger model takes longer. After 600 seconds without a word monad
gives up. Nothing that monad could send ends it earlier.

Tests: `packages/backends/test/native/ollama.test.ts` (each request and answer, the name, the address, the sizes),
`ollama-turn.test.ts` (whole turns: the look, a chat that is too long, a stop while the model is loaded, old, strange, silent and
absent servers, a proxy), and on a real monadd `apps/daemon/test/app-providers-monadd.test.ts` and `apps/cli/test/exec.test.ts`. The
fake server (`packages/backends/test/fixtures/fake-ollama.ts`) does with a size, with a chat that is too long and after a stop what an Ollama
0.21.2 did.

## What it shares with a vendor session

- The session record, the event log, `session/load` replay, multi-client attach, the hold of a
  permission request when nobody is attached and its delivery to the next client, cancel from any
  client, the mode switch (read by the policy at the next request), the control API, and
  `GET /v1/status`, where the id is the label.
- Every tool call goes through `session/request_permission` into the session's
  `ModeAwarePermissionPolicy`, one call at a time, each asked and run before the next is asked.
- The ACP shapes: an initial `tool_call` with `status: "pending"`, `rawInput: {}`, `content: []` (and
  `locations: []` for file tools); a `tool_call_update` with no status carrying the title, the input
  and the locations; the permission request; then a final `tool_call_update` with `completed` or
  `failed` and the result text. Each step's chunks carry one `messageId`. A prompt result carries
  ACP's unstable `PromptResponse.usage`, as the vendor's does.
- The options offered: `allow-once` ("Yes", `allow_once`) and `reject` ("No", `reject_once`), the
  vendor's two for a Bash call.
- A start failure reads `could not start the session: <cause>` in the CLI, as for the vendor.
- What the CLI prints, through the same renderer. Since this unit, every model-written string the
  CLI prints (titles, agent text, errors), for either backend, has its control and text-reversing
  characters shown as `\u{..}`, so a command cannot redraw the question about it.

## Differences kept on purpose

- No `allow_always` option. monad keeps no "remember this" state for native calls.
- No diff or text content on permission requests, no `rawOutput`, and no `in_progress` update.
- No `available_commands_update`, `current_mode_update`, `config_option_update`,
  `session_info_update` or `plan`, because there are no vendor commands or modes; no `_meta` on any
  update or option (the vendor's `_meta.claudeCode`, and `_meta.quota` on prompt results).
- Tool call ids are monad's: `call_` and 32 hex digits, not the vendor's `toolu_`. Providers repeat
  their own ids, and the policy joins on the id for the whole session. A request has a shorter form of
  it ("A history that every provider takes", below).
- An interactive native session asks about every read, and the policy answers a read whose every
  location is surely inside the session directory itself (`by: "policy:interactive"`). A vendor
  asks about no read in its working directory, so asking a human would tell the two apart. A read
  outside, through a link that leaves, or with no location reaches the human, as the vendor's do.
  `permission_*` events never reach ACP clients, so a client cannot see the difference.
- An interactive native session asks about every shell command. The vendor runs some it considers
  read-only without asking (decision 0009). This is the constrained direction. Where a person chose that nothing asks
  (decision 0018) it asks too, and monad says yes.
- In fix mode a native shell command is never allowed without a human, allowlisted or not: the
  allowlist applies to the vendor's tool named `Bash` only (decision 0009). A later change may
  extend it to the native `shell`, which runs exactly the `rawInput.command` the policy judged; it
  must make the trusted name depend on the session's backend and pass the verify pass.
- The native `run_checks`, `list_checks`, `check_config` and `show_diff` are recognized by the policy only when
  the record says the session is native, the request has no `_meta` and no legacy rule target, the
  kind is `other`, and the name is one of the four. A model-supplied tool name never produces a
  request: an unknown name is an invalid call, answered without asking. Since 2026-12-22 a recognized
  `run_checks` that would start a command of the repository asks a person in an interactive session,
  as a vendor's does (decision 0007).
- A replay labels the agent's lines `agent:` for a native session and `claude:` for a vendor one.
- `monad run --backend` checks the backend monadd names in its `session/new` answer, and stops before
  any prompt when it differs (an older monadd ignores the request and opens `claude-acp`).
- A cancelled permission question is a denial, and the turn goes on. Measured once in this unit with
  `claude-agent-acp` 0.117.1 against a fake local model API: a vendor question answered `cancelled`
  gave the model an error tool result, the tool did not run, and the turn went on to `end_turn`. A
  native session does the same: the model gets `The permission request was cancelled; the call did
  not run.` (packages/backends/test/native/acp.test.ts, loop.test.ts). The CLI answers `cancelled`
  when the user presses q and when nobody can answer (piped input with no line loop, `monad exec`
  off a terminal). Since 2026-12-22 it says which of the two it was, and for the second the model gets
  `Nobody could answer the permission request, so it was cancelled; the call did not run.` This is parity, not a difference; it is recorded here because the design asked
  for the measurement.
- The model is not told why a policy refused: it gets `Permission denied; the call did not run. Do
  not retry it unchanged.`, as a vendor model gets its own fixed text.

## History across a restart

The native backend stores no conversation. At the start of every turn it rebuilds the model's
messages from the session's `prompt` and `update` events (`messagesFromLog` in `history.ts`, reached
through the engine hook `BackendHooks.replayLog`), and within the turn it builds them with the same
functions, so the live messages equal a rebuild, but for the words of an answer that broke off and was asked for again ("Retries", below) where a call
without words came next: a rebuild has those with the call (packages/backends/test/native/loop.test.ts, "a
rebuild from the log equals what the loop built, in this backend and in the next"; at the commit it
reviewed, a reviewer's fuzz run also rebuilt every prefix of 450 generated logs, every place monadd
could die, into well-formed requests). For an `openai-compatible` server, calls made at once are then taken apart ("A
history that every provider takes", below).

- A prompt that was never let out is left out, for good: the event that ends its turn names it
  (`notSent`, decision record 0014, "The queue"). It may be of a phone that was revoked. So the model
  knows as much as a vendor's agent would, and after a start that failed the message is sent again, not
  "try again". A prompt whose request failed, or found no server, stays, so "try again" does there. So
  does one of a turn that a crash ended.
- Prompt blocks become text: text as it is, an embedded resource as its URI and text, a resource link
  as `[resource link: <uri>]`, anything else as `[<type> omitted]`. A picture from a phone is a picture for a model that
  sees, and else a sentence (record 0017, "Pictures").
- Reasoning text is in no message that the loop builds, live or rebuilt. Within a turn a wrapper around the model gives
  it back to Anthropic and OpenAI ("What a model thought", above), and the request right after a cut answer has it ("After a cut answer", above).
- A tool name that is not in the table becomes `unknown_tool` in the messages, because providers
  refuse a history with a malformed name and the log would replay it into every later request.
- A call with no final update gets `The call did not complete.`: a turn cancelled mid-call, a daemon
  that died mid-turn, a held request lost at shutdown. Nothing in the log is ever run again.
- A background shell started by an earlier backend gets a note that it was stopped and that its pid
  may now belong to another process.
- What a restart loses: which old outputs were elided, the measured tokens per character, and a
  lowered limit on what the model wrote (see Limits). All are worked out again from the log, which
  can cost the server one prompt-cache miss.

Attach is unchanged: `session/load` replays the log and starts no backend. The next prompt after a
daemon restart starts one from the stored record, and the model sees every earlier turn.

### A history that every provider takes

Added on 2026-12-22, for a chat that goes on at another provider than the one it began with. Five things in a request
are other than in the log (and half an emoji, which a cut can leave in anybody's words, is a replacement character in
every request: as an escape in JSON, strict servers refuse the whole request for it):

- A call has an id of nine letters and digits, made from monad's own by a hash (`requestId`). The log, the policy and
  every client keep the long one, and the same call has the same short one in the running turn, in the next and after
  a restart. Only Anthropic and OpenAI get their own ids within a turn ("What a model thought", above).
- Messages of the person with no answer between them, as after a turn that failed, are one message with an empty line
  between them.
- Between a tool result and the person's next message, where a turn was stopped, came to a limit or died with monadd,
  stands `(The turn ended here.)` as the model's answer.
- An `openai-compatible` server gets the calls that a model made at once in an earlier turn one by one, each with its
  result behind it (`callsApart`). The chat templates of Llama 3.1 to 3.3, vLLM's own for them among these, end a request
  with "This model only supports single tool-calls at once!". So a chat in which Claude had once made two calls failed
  there at every message. Anthropic and OpenAI get them together: Anthropic's page on
  [parallel calls](https://platform.claude.com/docs/en/agents-and-tools/tool-use/parallel-tool-use) says that results
  apart teach Claude not to make any. In the running turn they stay together for every server, because a one-shot run
  must send what it sent before. A Llama model that itself makes two calls at once still fails there at the next step,
  and the message after that is taken.
- The keys that `providers.json` and the environment have at the start of the turn are taken out of all of it once more,
  before anything is cut, the person's own messages included. One that somebody typed before it was set up is in the
  log as it was typed, and the next provider would have got it. A key that is set up while a session is open is known
  from its next turn on, in what its tools print too. While the file cannot be read no turn begins ("Another model", above).
  One thing stays: a long output was cut before it went into the log, and a key that nobody knew then and that the cut went through has left
  a part of itself there, which no later look finds. A placeholder of a server on this computer ("ollama") is left in what
  was said, as in a mixed turn (record 0015).

This is no tuning, which rule 1 of the brief leaves to the benchmark: each repairs a request that fails today or that
should never be sent. [Mistral Nemo's published chat template](https://huggingface.co/mistralai/Mistral-Nemo-Instruct-2407/blob/main/tokenizer_config.json)
ends a request with an error when a call's id has not nine characters, and when messages of the person and answers do
not take turns, calls and results left out. So no turn with a call ran on a server with that template, and no message
after a failed or stopped turn did. The documentation of Anthropic and OpenAI allows all of it. The instructions, the
tools and the flow of the loop are what they were, and a one-shot `monad exec` on a local model sends the same bytes as
before but for the ids (`other-provider.test.ts` has them written down).

The same goes for the last step of the shortening (Limits, below): it runs only where the turn ended before.

`packages/backends/test/fixtures/strict-servers.ts` has fake servers that refuse what these pages say is refused. They
are made from documentation. No real paid model has been tried.

## Tools and their limits

Each tool's schema and description live in one file under `native/tools/`, so a scoreboard result
can be attributed to one tool. The order is fixed (shell, read_file, edit_file, write_file, then the
checks tools) and the texts are constants, so a server's prompt cache stays valid.

`shell`: `bash -c <command>` in the session directory, `/bin/sh` where there is no bash, Git for
Windows' bash on Windows (found from `git` on PATH, never one under `%SystemRoot%`, which is the WSL
launcher). Each call starts fresh, with stdin closed and stdout and stderr in one log file in the
session's private scratch directory.

- `timeout_ms` 1,000 to 900,000, default 120,000. At the timeout, a cancel or the end of the turn the
  process group gets SIGTERM, then SIGKILL after 2 s (Windows: `taskkill /T /F`).
- When the shell exits, whatever it left in its group is killed. `background: true` is the only way
  to keep a process: the call returns at once with the pid and the log path, and says to stop it
  with `kill -- -<pid>`. At most 8 background processes run per session. A cancelled turn leaves
  them running; closing the session kills them in monadd.
- Output: at most 16,000 bytes; longer output keeps the first and the last 8,000 with a line saying
  how many bytes were cut. The result ends with the exit code, the timeout, or the signal.
- Environment in monadd and in `monad exec` without the sandbox: `HOME`, `PATH`, `USER`, `LOGNAME`,
  `SHELL`, `TMPDIR`, `TZ`, `LANG`, `LC_ALL`, `LC_CTYPE` (on Windows also the system variables the
  vendor gets), with every relative `PATH` entry and every entry inside the session directory
  removed, plus `PAGER=cat`, `GIT_PAGER=cat`, `GIT_EDITOR=true`, `GIT_TERMINAL_PROMPT=0` and `TERM=dumb`,
  because nobody types there: git takes a text as it is and opens no editor, also none that a repository's
  `core.editor` names (MEASURED before: a plain `git commit --amend` ran it). In the sandbox: the whole
  environment less the three key variables and any variable that holds a configured key, and the same five.
- The title is the whole command, newlines included, as the vendor titles Bash.

`read_file`: numbered lines, 2,000 by default from `start_line`; a line is cut at 2,000 characters;
the output stops at the last whole line within 16,000 characters and says where to continue. A NUL in
the first 8,000 bytes is a binary file and is not shown; a directory is refused with a hint to use
`ls`.

`edit_file`: exactly one occurrence of `old_string`, replaced byte for byte. None, or more than one,
fails and says so (with up to five line numbers).

`write_file`: creates or overwrites, and makes missing parent directories.

The file tools share one set of path rules, applied before any question is asked, in every mode, the
sandbox included:

- Refused: anything under `/proc`, `/dev` or `/sys`; a path containment cannot place (a dangling
  link, an unreadable directory, Windows device names and `\\.\`, `\\?\` and UNC forms); and
  anything inside monad's state directory (`providers.json`, the daemon token, the database), with two
  exceptions: `read_file` of the session's own scratch directory, where background logs are, and the
  session's own directory when it lies in the worktree, the copy or the chat folder that monad made for it there.
- What is opened is the resolved path, with `O_NOFOLLOW` and `O_NONBLOCK`, and only a regular file;
  a file over 20 MiB is not read at all (the call fails and says to use `head`, `tail` or `grep`).
- The title names what will really be touched: relative inside the session directory, absolute
  outside it, and `<as asked> -> <real path>` when a link leads elsewhere. After the answer the title
  is computed again, and a call whose target changed while it waited does not run.
- `~` is not expanded: `write_file("~/x")` writes `<cwd>/~/x`.

The `monad-checks` tools reach the session's own mount (`/mcp/<sessionId>`) with that session's mount
token, as a vendor session does, with a 300 s limit per call. They are offered only where the mount
listens, that is in sessions monadd serves; `monad exec` offers none.

A call whose arguments do not fit the schema, or that names no tool, runs nothing and asks nothing:
the model gets the reason and may try again (tool-call repair). A call whose arguments hold a
configured key is neither asked about nor run.

## Untrusted sessions

A native session keeps every promise decision 0009 makes for an untrusted session; that record's
section "R1 Unit 4: native sessions" lists them. The native-only parts: its shell gets the same git
settings as an untrusted vendor (no hooks, fsmonitor, filter, diff or merge drivers of the worktree,
no planted bare repository), and on a git older than 2.38 the session does not start; and it loads no
project configuration at all, which is less than the vendor loads in its most constrained setting.

## The sandbox policy, and every place that refuses it

`createSandboxPolicy` (`apps/cli/src/sandbox.ts`) answers every request with its `allow_once` option,
never an `allow_always`, and `cancelled` when none is offered; it logs `permission_requested` and
`permission_resolved` with `by: "policy:sandbox"` and never holds a request. The refusals of the file
tools and of calls holding a key still apply, because they come before any request. It exists only
for `monad exec` in a disposable container. Refused:

1. By `monad exec`: `--policy sandbox` needs `MONAD_SANDBOX` exactly `1`. Otherwise it exits 2 with
   `--policy sandbox allows every tool call without asking and runs only with MONAD_SANDBOX=1, inside
   a disposable container`, prints nothing on stdout and runs nothing.
2. By `createSandboxPolicy` itself, with the same check, for a caller that skips exec's.
3. By monadd at start: with `MONAD_SANDBOX` set to any value it exits 2 before it creates anything.
   This closes `monad run` or `monad acp-stdio` inside a sandbox container starting a daemon with
   the container's environment.
4. By monadd's `session/new`: `_meta["monad.sh/policy"]`, any value, is invalid params, before a
   record is stored. No control API route takes a policy, and monadd builds its session manager
   without one.
5. By structure: the policy lives in `apps/cli`, which monadd does not import; only `exec.ts` imports
   `sandbox.ts`, and `main.ts` loads `exec.ts` with a dynamic import inside the `exec` case only. A test
   walks monadd's whole import graph and the modules the CLI loads at start
   (apps/daemon/test/sandbox-structure.test.ts).
6. By the compiled binaries: they load no `.env` from the directory they start in, so a repository
   cannot set `MONAD_SANDBOX` for them. `monad` run from source with `bun` does load `.env`; it still
   needs the explicit `--policy sandbox`.

Under the sandbox the shell gets the inherited environment, background processes outlive `monad
exec` (a task may ask for a service that its checker reads after the agent ends), and the session is
trusted, since the container's tree is the person's own.

## The `monad exec` contract

```
monad exec --backend native:<provider>/<model>[@<base url>] [--policy sandbox]
           [--max-steps 1..1000] [--timeout <n>[ms|s|m|h]] [--summary-file <path>]
           [--thoughts] [--instruction-file <path>] [--] <instruction | ->
```

- Exactly one instruction: the text, `-` for stdin, or `--instruction-file`. `claude-acp` is refused:
  a vendor's score is the vendor's. `--timeout` is at most 2^31-1 ms (596 h).
- In-process: an in-memory store, the real session manager and policy, a scratch directory
  `monad-exec-XXXXXX` in the OS temp directory (not deleted). Nothing is written under `MONAD_HOME`;
  `providers.json` is read. No daemon, no token, no checks tools.
- Without the sandbox the policy is the mode-aware one in interactive mode: reads inside the
  directory are answered by the policy, every other question asks for a key on a TTY and is answered
  `cancelled` otherwise.
- stdout: the transcript, rendered as `monad run` renders it, then one JSON line, always last, with
  these keys in this order:

  ```json
  {"status":"end_turn","steps":2,"input_tokens":200,"output_tokens":20,"cache_tokens":0,"cost_usd":null,"wall_ms":284,"scaffold_tokens":92}
  ```

  `status` is `end_turn`, `max_steps`, `timeout`, `max_tokens`, `context_exhausted`, `refusal`,
  `cancelled` or `error`. Token fields are `null` until a step reports usage; `cost_usd` is always
  `null`; `wall_ms` runs from process start to the line and includes closing the session.
  Diagnostics, the sandbox banner and the reason a backend could not start go to stderr.
- `scaffold_tokens`: the input tokens the provider reported for the first request, less
  `ceil(instruction characters / 4)`, at least 0. The first request is the system prompt, the tool
  definitions and the instruction, so this is the scaffold as the model's own tokenizer counts it,
  with no extra request. When the first step reported no usage it is `ceil((prompt + JSON tool
  definitions) / 4)`, marked `scaffoldEstimated` in the summary file, with a line on stderr. `null`
  when the backend never started.
- `--summary-file`: written at start (`running`, 0 steps, `null` tokens), when each model answer is
  in (before its calls run), after each step, and at the end; always to `<path>.tmp`, then renamed.
  It holds the eight keys plus `diagnostics`: `scaffoldEstimated`, `cutAnswers`, and `atFirstCut` (`input_tokens`, `output_tokens` and
  `wall_ms` as they were then, or `null`; "After a cut answer", above). A harness that kills exec still finds
  the last one.
- Exit codes: 0 `end_turn`; 3 `max_steps`, `timeout`, `max_tokens`, `context_exhausted` or `refusal`;
  130 `cancelled` by a signal; 1 `error` (a backend that could not start, a provider error, an internal
  error); 2 when nothing ran (a usage error, the sandbox refusal, an empty or unreadable instruction,
  a summary file that cannot be written at start, or a signal while the instruction is read). Exit 2
  prints no JSON line.
- Signals: the first SIGINT or SIGTERM cancels the turn, which closes the request to the model server
  at once and ends on the normal path. A second signal, or 5 s without the turn ending, sends SIGKILL
  to the foreground process group (and, outside the sandbox, to the background ones), then prints the
  summary with `cancelled` and exits 130.
- Time: `--timeout` is one deadline from process start that ends everything, a permission wait
  included, and it also sets the turn's wall clock. Without it there is no deadline, only the turn's
  wall clock (`loop.wallClockMs`, else 60 minutes).
- Linux builds: `build:linux-x64`, `build:linux-arm64` and their `-musl` variants in
  `apps/cli/package.json`, each with the two no-autoload flags. The x64 binary ran `monad exec` in a
  bare `debian:bookworm-slim` amd64 container (no node, bun, git or ps) under Rosetta. The musl
  binaries need `libstdc++` and `libgcc` in the image; without them the loader exits 127 before monad
  runs, which a harness must not score as an agent failure.

## Limits

- Silence: 600 s to a step's first output (a long prompt is read in it) and 600 s between chunks.
  The design had 120 s between chunks; Ollama sends nothing while a model writes a tool call, which
  at a local model's speed ends any long `write_file`. A stalled server is noticed after 10 minutes;
  a cancel still works at once. Bun's own 300 s fetch limit is off.
- A server that is off: one on another computer without a key gets a connection test before each turn, which sends nothing,
  and then, unless it is `openai-compatible`, the questions which server it is ("Ollama").
  A computer that is asleep neither takes a connection nor refuses one, and a request would wait for that as long as for a
  slow model. After 5 seconds the turn ends with the sentence for no answer. One that refuses the connection is asked as
  before, with the two further tries, and so is one whose network says at once that nobody is there: Bun gives both the
  same code. A server on this computer needs no such test, only those questions, one with a key gets it only where it is known to be one of the four, and none is made where a proxy gets
  the request, because the way past it can be shut. `ollama` has a look of its own ("Ollama"). Test: `silent-server.test.ts`.
- Steps: 100 per turn by default (`loop.maxSteps`, `--max-steps`). The calls of the last step still
  run.
- Wall clock in monadd: 60 minutes of model and tool time per turn (`loop.wallClockMs`). It stops
  while a human is being asked, so a request held for hours still runs when it is approved, as in a
  vendor session.
- Step size: at most 4 MiB per step, counting text, thoughts and arguments, 1 KiB per call and 16
  characters per streamed part. Every delta is a row in the log and a server need not honor
  `maxOutputTokens`. A step over it fails the turn, and none of its calls run.
- Retries: the SDK retries a failed request twice (408, 409, 429, 5xx, and a connection that fails
  before any answer; a 410 or 400 is final), also when such an error is the first thing in an answer with
  status 200. A stream that fails after the model has begun to answer is not retried, with one exception: a
  tool call that nobody can read. A local model writes one now and then, and Ollama says `error parsing tool call`
  of it, with a 500 or, behind the first words or thoughts, in the stream. MEASURED 2026-12-31 (Ollama 0.40.26,
  gpt-oss:20b): the second form ended 3 of 5 turns of one trial and 1 of 10 of the next, and one such request, sent 8
  more times, was answered well each time. So the same request goes out again as a step of its own, at most twice in a
  row, with the look before it, to the model that has begun to answer the message; the words of the answer that broke
  off are in no later request of the turn, and in a later turn only where a call without words came next. With the client's
  own tries such an answer can take nine requests in its three steps, where a server gives both forms by turns. A turn with such a step says that its count of tokens lacks some. After the third the person reads that the model wrote a call that cannot be
  read, and no picture is left out for it, whatever the model wrote there. Behind a whole call nothing is asked again: the turn goes on from that. Each request of a
  turn's first step asks whether the message may go out (decision record 0014, "The queue"). Each
  model call has a connection of its own (`keepalive: false` in `nativeProviderFetch`): on one kept
  open from an earlier call, the fetch of Bun 1.3.10 sends the POST again by itself when it drops,
  also after the answer began, and the loop glued both answers together. Bun 1.3.14 no longer does
  (both measured on a raw socket, which `one-post.test.ts` keeps watching). After a failure the turn goes on only if a whole
  call (arguments that parse as JSON) had arrived; the failure is then logged. A call with no
  argument text at all counts as cut off and does not run. An answer the provider marks `interrupted`
  is an error.
- Context: the next request's size is estimated from the provider's last count (tokens per character, never
  below 0.25). What a model got back of its thinking in the running turn is counted beside it, and is gone with the
  turn: it is what a request and its answer have more than their text has at the number so far. It cannot be more than
  the server says that the model thought since it last got none of it back
  ([`thinking_tokens`](https://platform.claude.com/docs/en/api/messages/create) at Anthropic, `reasoning_tokens` at
  OpenAI), or than the model wrote, where that is not said. What is above that is text denser than the turn began with,
  and the number goes up: tool outputs of that kind were taken for thinking before, and when "the thinking" was dropped
  near the budget, the next request was refused. What is shortened by a count with thinking in it is whole again at the
  next message. The input budget is the window less `maxOutputTokens`. Above 90% of it, the oldest tool outputs become
  one line each, down to 60%, never the last two. Still over: the pictures of earlier messages go, the oldest first, and then the text files
  for which there is no room beside the newer ones (record 0017, "Pictures" and "Text files"). Still over: the most of the model's own text per step and of each call
  argument that requests hold is halved, from 64,000 characters down to 500. Still over: the last two outputs become a
  line too, if the person has written since they came; those of the running turn never do. A chat with two large outputs
  ended at once on a small model before, also at "hello". Still over: the turn ends (`max_tokens` in ACP,
  `context_exhausted` in exec), under the condition that follows. Messages are never dropped, prompts are never cut, and
  the log keeps everything.
- A turn ends for its size without a request only after its first one and by this model's own count, or when it is too
  long at 0.25. A wrong number would never be corrected otherwise, and the chat would be over. The count in the log, for
  the first request after a restart or on another model, can have thinking in it, and is taken for one token a character
  at the most. This model's own count of an earlier turn can be too high too, where the person has sent another kind of
  text since: after 16,000 Chinese characters a log in English looked nearly twice as long as it was. Both shorten and
  end nothing. What the log's count shortened is whole again at the next message, once the model has counted, and so is
  what its own count shortened where the turn would have ended for it. That costs the server one prompt-cache miss.
  Anything else that its own count shortened stays so.
- So a chat that really is too long is sent at every message, and the server's refusal says so. At its OpenAI-compatible
  address Ollama does not refuse it but leaves out the oldest messages until the rest fits (`chatPrompt` in
  [its source](https://github.com/ollama/ollama/blob/main/server/prompt.go)), and the model answers without them. monad
  does not notice that and says nothing. Under the name `ollama` it is refused ("Ollama"). What LM Studio, llama.cpp and vLLM do with one
  was measured, and is in record 0017 ("The size, and a chat that is too long").
- When a server refuses a request as too long and the turn fails with that, nobody knows how far it was over. A character
  is then taken for at least two budgets divided by the characters of that request: the next message finds half of the
  chat at the most, if that much can go, and it stays so. With one budget a chat in dense text was refused up to five
  times, once for each halving. That can be more than one token a character, since the server's window can be smaller than
  `contextWindow` says: the chat then goes on after one refusal each time that it is full. A text far denser than 0.25
  can still take a second turn. After a whole call the turn goes on as it always did and nothing is learned, so that a
  one-shot run sends the same bytes.
- Errors: a provider's message is scrubbed and cut to 500 characters. Seven failures have a sentence of monad's
  instead (`providerErrorText`): an Ollama that is too old and a program that is none ("Ollama"), no answer, no money or a
  spending limit (402, and the codes and words that the providers' pages have for it under other statuses), a key that is refused (401), a request that the key may not make
  (403), and a chat that is longer than the model takes. A phone reads them, so none has the provider's words, which
  can quote a part of the key. Where the words about length name the room for the answer too, the sentence does as well:
  vLLM refuses even "hi" when `maxOutputTokens` is its whole window. A code counts only in the field for one, and words
  about money only where a message begins, because a server may quote what it was sent. Words for length count anywhere
  in a message: one that quotes a text about it shortens the chat for nothing. OpenRouter puts what the provider
  behind it answered into one string, `metadata.raw`: that one is read like an answer, and a code in any other string is
  a quote. LM Studio's source is not public, so its words for length are those that its public bug tracker shows.
- An address in any other error is written as `[address]`. Words that still name a place (numbers of an address, a host, a
  port, a path, as in `dial tcp 100.64.0.1:11434`, `my-pc port 11434` or `open /home/...`) are left out whole, and a
  sentence points to monadd's log. It says that a request failed, not that the turn did, which goes on after a whole
  call. What is a place goes by its form: a computer's bare name in a sentence that says nothing else about it is not
  recognized, and `a.b.c` is taken for a host. monadd's own log has every failure with the server's address, and with the
  words but for a 401.
- A session that cannot run as its provider is set up now, or because `providers.json` cannot be read, has one of two
  sentences in its log, which phones read: `monad cannot use <name> as it is set up now. On the computer run: monad
  harness` and `monad cannot read its providers.json, so none of its own models can run. On the computer run: monad
  harness`. Where a phone's message waits for it, what sends it follows: `The message waits: choose another model, and it
  is sent.`, or `The message was not sent. It waits: send a message, and both are sent.` (record 0014). The second also
  follows for a session whose id has an address of its own: it keeps its model, so no choice helps. A third sentence is
  there for a chat that came to a company without an agreement (record 0017, "The company itself"): `Nobody has agreed yet
  that <name> gets this chat as it is set up now. To agree, choose its model again`. The reason can name the path of the
  file, or an address to which no key goes in the clear. It is in monadd's own log, `monad harness` says it, and whoever
  asked at the computer gets it as the answer (`BackendSetupError`).
- Redaction: every configured key of every provider is replaced by `[redacted]` in text, thoughts,
  titles, inputs, results, tool names and errors. A key split across streamed deltas is caught; up to
  7 of its characters can show when something interrupts it or the answer ends there. What was logged before a
  key was set up keeps it in the log, and requests leave it out ("A history that every provider takes"). Keys under 8
  characters and encoded copies are not caught, and background logs on disk hold raw output. What
  keeps keys out of a tool's reach is upstream: no key in the shell's environment, and the file tools
  refuse the state directory.

## Size

The brief asks for roughly 1,500 lines of source, tests excluded, and the design estimated 1,566.
By the design's own measure (added lines in non-test files under `apps/` and `packages/`, manifests
excluded) the unit adds 2,601 lines against `main` and removes 60: 1,915 in
`packages/backends/src/native/`, 290 in `apps/cli/src/exec.ts` and `sandbox.ts`, 396 elsewhere. The
largest files are `loop.ts` (391), `shell.ts` (289), `exec.ts` (253), `native/index.ts` (197) and
`provider.ts` (194). Accepted, with the reason: the design's own security list could not be cut (key
binding and file checks, scrubbing, path refusals, process groups and crash reaping), and the build
added what the design did not foresee: the stall and cut-off handling, token accounting and context
recovery for small windows, the exec contract a harness needs (summary file, signals, exit codes), and
27 review findings, each fixed with a test. Cut to save lines: cost and a price table,
top-level `temperature` and `topP` (they go through `providerOptions`), the text-tool-call and
error-after-output counters, the truncation warning, a directory listing in `read_file`, a scaffold
calibration request, and the checks tools in `monad exec`.

## Left open

- A server or proxy that sends the whole answer and `data: [DONE]` but keeps the connection open makes
  the step wait until the deadline or the silence limit, so a complete answer ends as `timeout` with
  `null` tokens. Unit 5's proxy must close its response after `[DONE]`.
- Closed 2026-12-25: review and fix reads reached any path but monad's state directory and device files, for both
  backends. A review reads in its own folder only, and in fix mode a read elsewhere goes to a person, one of the
  log of a background command too, as in an interactive session. Record 0007, "What a review can read".
- Returning the policy's reason to the model, a native backend for `monad review`, and fix-mode
  auto-allow of native allowlisted commands are later changes, each with a verify pass.
- After a restart or a change of the model, a tokenizer denser than 0.25 tokens per character can make the first request
  larger than estimated. A server that refuses it costs the person that turn (Limits). Trying again at once with less
  would change the flow of the loop, which waits for a benchmark result.
- A non-sandbox `monad exec` killed with SIGKILL on a host leaves its process groups running; nothing
  reaps them. Scratch directories accumulate, in `$MONAD_HOME/scratch` and in the temp directory.
- On Windows nothing is reaped after a crash, and what a finished call left running is not killed
  (there are no process groups; `taskkill` needs a live parent).
- Nothing refuses a second monadd on one `MONAD_HOME`. The crash reaping spares the first one's
  commands only while `monadd.json` names a live pid (docs/architecture.md, "The native loop in
  monadd").
- Inside a sandbox container the agent can read the key from its parent process or from a mounted
  `providers.json`. Paid runs need a dedicated key with a provider-side limit, rotated after the run;
  local runs need no key.
- A key that begins with another configured key is only partly redacted. A `providers.json` saved
  with a byte order mark is refused as invalid JSON. SDK warnings go to stderr at every step, up to the first `{` of
  each text: one can quote a part of the request, with thinking that OpenAI sealed.
- Where a server does not say how much of an answer was thinking, a model that writes long files in a text denser than
  the turn began with can still have the next step refused near the budget. Anthropic and OpenAI, the only ones that get
  any thinking back, document that they say it.
- How Groq, xAI, Google, Mistral and others say that a chat is too long has not been looked up. Where they say it in words
  of their own, also behind OpenRouter without its code for it, the chat is not shortened and is refused at every message.
  monadd's log then has OpenRouter's "Provider returned error" and not what `raw` says.
- No request has gone to a real Anthropic or OpenAI endpoint; the 600 s silence limit rests on reading Ollama's source. A
  real provider can have a rule that its pages do not name. A trial of `POST /api/chat` ran on a real Ollama 0.21.2 before it
  was built: what is here has been run against the fake one only.

## Revisit when

Unit 5's scoreboard runs (scaffold size, malformed tool calls, the silence limit against real
servers), a Unit 6 experiment changes the prompt, the tools, reasoning (an experiment that turns
thinking on for a local model must carry it, as `thinking.ts` does within a turn for two providers) or project
instructions (gated on `vendorMayLoadProjectInstructions`, with a verify pass), or a new provider is added.
