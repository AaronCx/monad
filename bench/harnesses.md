# The harnesses

`harnesses.json` holds one entry per harness: a pinned version, where its model requests come from, and
the literal fragment of Harbor's agent configuration. A value written `$name` is filled in per run by
`lib/job.ts`. Harbor is pinned to 0.28.0 in `pyproject.toml`, so the file and option names below are that
version's (`src/harbor/agents/`).

Everything under "sends by itself" was measured on 2026-12-13, by running each harness through Harbor on
the public hello-world task against a scripted endpoint that recorded request fields. No model was
involved, so the table says what a harness asks for, not how well it works. claude-code came later: its row was read off on
2026-12-30, from a prototype against a made-up server and from a try-out with a real model.

## What is the same for all

- The model name, the context window and (except codex) the output limit of one request, from
  `models/<file>.json`. The proxy then sets the model name and the output limit on every request again, codex
  included.
- The endpoint: the counting proxy (`proxy.ts`). Harnesses in a container reach it at `host.docker.internal`, and
  terminus-2, which runs inside Harbor, at `127.0.0.1`. A proxy that listens on `127.0.0.1` only is
  reachable both ways under Docker Desktop. Docker on Linux has no such name by default; pass the bridge
  address as `containerHost`.
- The agent time cap (`max_timeout_sec`). It lowers a longer task timeout and never raises a shorter one.
- 20 minutes to install. Installing is not part of the timed run.
- No sampling setting in any entry. The proxy sets the `settings` of the model file on every request: sampling,
  reasoning effort and thinking budget. It removes what a harness chose itself for any of these, so whether and
  how long the model thinks is the same for all.
- Only the request fields on the proxy's list reach the server, see below. Any other field is dropped, and the
  report names it per harness.
- No API key. Clients that insist on one get a dummy value.
- No native web search or fetch tool. Every harness has a shell in a container with network access.
- One grading rule. Harbor scans what an agent printed for phrases such as "rate limit" and then voids
  or repeats the trial, which favours harnesses that print more. `lib/job.ts` turns that off: the
  verifier grades every trial whose agent ran.

## The table

| Harness | Version | Reaches the model through | Sends by itself | First request, characters |
|---|---|---|---|---|
| monad-native | a commit, built by `build.ts` | `/v1/chat/completions`, streamed with usage | `max_tokens`, `tool_choice: auto`, from its client's code | not measured yet |
| terminus-2 | 2.0.0, part of Harbor | `/v1/chat/completions`, not streamed, no tools | only the model name | 3,200 |
| opencode | 1.19.6 | `/v1/chat/completions`, streamed with usage | `max_tokens`, `tool_choice: auto` | 9,700 system, 19,500 tools |
| pi | 1.10.0 | `/v1/chat/completions`, streamed with usage | `max_completion_tokens`, `store: false` | 2,400 system, 2,800 tools |
| mini-swe-agent | 2.4.6 | `/v1/chat/completions`, not streamed | `max_tokens` | 3,100 messages, 230 tools |
| codex | 0.177.4 | `/v1/responses`, streamed | `parallel_tool_calls: true`, `reasoning.summary: auto`, `store: false`, `include`, `prompt_cache_key`, `client_metadata` | 19,000 messages, 16,700 tools |
| claude-code | 2.1.355 | `/v1/messages`, streamed | `max_tokens`, `thinking`, `output_config`, `context_management`; whether a sampling value was not recorded | 22,000 bytes in all |

No harness sent a temperature, top_p, top_k, penalty or seed. opencode and pi were also tried with a model
name containing `qwen`, because some clients pick sampling defaults by name; nothing changed.

monad's request was not recorded. Its fields are read from its client, the AI SDK's openai-compatible provider
3.0.105 (`getArgs` and `doStream`): the model, `max_tokens`, the messages, the tools, `tool_choice`, `stream` and
`stream_options` with usage. Other fields come only from settings that nothing in `harbor_monad/` sets. A run of
the adapter through the earlier proxy on 2026-12-16, which passed on every field but the sampling ones, saw only
these at the server, with 4 tools.

## What the proxy passes on

Besides the model name, the output limit and the settings of the model file, which it sets itself, the proxy
passes on only these fields of a request, as the harness sent them (`PASSED` in `proxy.ts`):

- `/v1/chat/completions`: `messages`, `tools`, `tool_choice`, `parallel_tool_calls`, `stream`, `stream_options`,
  `response_format`, `stop`, `store`, `metadata`.
- `/v1/responses`: `input`, `instructions`, `previous_response_id`, `tools`, `tool_choice`, `parallel_tool_calls`,
  `stream`, `text` with only its `format`, `include`, `store`, `metadata`, `prompt_cache_key`, `client_metadata`.
- `/v1/messages`: `messages`, `system`, `tools`, `tool_choice`, `stream`, `stop_sequences`, `metadata`.

Any other field is dropped and counted by name, and the report lists the dropped fields per harness. A sampler
that only llama-server knows, such as `logit_bias`, `grammar` or `dry_multiplier`, cannot reach it from one harness
and not from the others.

Nothing a harness needs is lost, as far as can be known. Every field in the table above, and every field of
monad's client, is on the list or is set by the proxy itself, and a test (`test/proxy.test.ts`, "drops nothing that
a harness sent when it was measured") pins them. Two fields change on the way, as they did before the list:
pi's `max_completion_tokens` reaches the server as `max_tokens`, and codex's `reasoning` is replaced by the
effort of the model file, or dropped when the file sets none; its `summary` is a display option. What a harness
sends only on a path that the hello-world task does not take would show up in the report's list of dropped
fields.

That the effort means the same on both APIs was checked on 2026-12-16 with llama-server b13171 and the model of
`models/qwen3.8-27b-ud-iq3-s.json`. Its chat template writes the effort into the prompt, so prompts differ in
length: for no effort, low, medium and xhigh, the same question took 65, 53, 23 and 65 prompt tokens on
`/v1/chat/completions` and on `/v1/responses`, and the answers had the same length too. Check it again for another
server or model.

## The chat template

A model's chat template can refuse what a harness sends, and then the harness looks weak for no reason of its own.
That happened in the first try-out, on 2026-12-16: while a command is still running, codex adds a `developer` message
to the conversation, and the template in the Qwen3.8 file raises an error for a system message that is not at the
beginning. The server answered every later request of codex with an error 500.

So the server gets the model's own template with one line changed (llama-server's `--chat-template-file`). Such a
message is written as a system turn where it stands:

```
-        {{- raise_exception('System message must be at the beginning.') }}
+        {{- '<|im_start|>system\n' + content + '<|im_end|>' + '\n' }}
```

Nothing else changes for anyone: whatever reached that line got an error before. The server still reports the same
abilities for the template, and four conversations that worked before give the same prompt to the letter. The report
lists, per harness, the requests that the model server answered with an error. Look there first when a harness does
badly with a new model.

## Notes per harness

**monad-native.** `harbor_monad/agent.py` copies the binary for the container's machine and libc, writes
the model limits to a `providers.json`, and runs `monad exec --policy sandbox`. On a musl image it first
installs `libstdc++` and `libgcc` (`apk add --no-cache`), which Bun's musl build needs, unless they are
there. A binary that cannot be run at all (exit 126 or 127, and no summary file) is an infrastructure
failure, not the agent's. Harbor does not tell an agent its timeout, so the job passes it, and monad stops
itself 60 seconds earlier (or halfway, for a timeout under two minutes) to end with a complete summary.

**terminus-2.** `model_info` tells it the window, or it could not summarize in time. The request timeout
is raised from LiteLLM's default to the trial's own limit. Terminal recording is off; it only adds an
install step.

**opencode.** The provider entry `local` uses its OpenAI-compatible client. The `limit` block is what
makes it compact the conversation; without it the window counts as unknown. Request timeouts are off.
`snapshot: false` stops it from keeping a git copy of the workspace, which is for undo in its own
interface; with snapshots on, version 1.19.6 finished the task and then exited 1 on a broken pipe. Sharing
and the update check are off. It asks the model for a session title in a separate request, which its own
token count leaves out and the proxy's includes.

**pi.** `openai/` in the model name is stripped by Harbor; another prefix would have been sent to the
server as part of the name. `PI_OFFLINE` stops its startup requests. pi starts to compact when 16,384
tokens are left, and keeps 20,000 recent ones. Those are its defaults, Harbor's adapter cannot change
them, and they fit a 32k window badly. Its client gives up after 300 seconds without an answer.

**mini-swe-agent.** Runs its packaged `mini.yaml`. It does not shorten a conversation: when the window is
full, the run ends. It stops any command after 30 seconds. Both are how it ships, and both are left alone.

**codex.** Speaks only the Responses API. It gets its own provider entry, because the built-in `openai`
one tries a WebSocket several times before it falls back. Analytics, feedback and the update check are off. It has no
setting for the output limit; the proxy adds it. **Known fault, to be mended before the next run with codex:** it does not
know that the model takes only text. When the model calls its `view_image` tool, codex sends a picture, the
server answers 500 to that request and to every later one, because the picture stays in the conversation, and
codex gives up. This ended 7 of its 72 trials in the run of 2026-12-16. codex has a setting for it
(`features.view_image = false`), which has not been tried here yet. A tool call that is cut at the output limit
does the same: its broken arguments stay in the conversation. That is codex with this server, and is left alone.

**claude-code.** Speaks only the Messages API, which llama-server has as `/v1/messages`. Every model name that it knows by
itself is set to the one of the run, and the context window and the output limit are told to it, because it does not know the
model. It gets six tools: Bash, Read, Edit, Write, Glob and Grep. The rest is switched off (`disallowed_tools`), because with
all of them its first request was 12,145 tokens long, a quarter of the window, and with six it is 4,404. llama-server reads the thinking budget of this API only in
Anthropic's own field (`thinking`), so the proxy puts it there. **Known fault, to be mended before a run that counts:** its Read
tool sends a picture as a picture. The server answers 500 to that request and to every later one when the model takes only text, and the
harness gives up, as codex does. It was tried on part of the dev suite on 2026-12-30, and has no result yet.

## Who may have to be left out

- **codex**, if the model server has no working `/v1/responses` with tool calls. Try it on hello-world
  with the real server first. It prints "Model metadata not found" for a model it does not know and uses
  fallback settings.
- Any harness whose install fails in the task images. Each one except monad and terminus-2 downloads Node
  or Python packages into every container.

A harness that is left out is named in the report with the reason. It does not get a row of zeros.

## Differences that remain

- monad gives up the last 60 seconds of the cap. The others use them.
- After a timeout Harbor drops its connection but does not stop the agent. A harness in a container keeps
  working while the tests run. terminus-2 runs in Harbor and does stop. The proxy refuses the model to it from
  that moment, but its shell commands go on.
- Two harnesses do not stream. When such a request is cut off by a timeout, its tokens are known only if the
  server can say how far it got, which llama-server can (`/slots`).
- Only the harness itself is pinned. The Node and Python packages it depends on are resolved at install
  time (mini-swe-agent: LiteLLM, for one), so a row is comparable to rows of the same week, not of next
  year.

## Changing a version

Edit `harnesses.json`, run the harness on hello-world, and check this page and the fields pinned in
`test/proxy.test.ts` against what it sends. Old rows keep the old version in `harness_version`, and the two do not
mix in one table.
