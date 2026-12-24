# 0017: Providers of models: a name for each server, and one agreement before it gets a chat

Date: 2026-12-22
Status: accepted
Context: the owner wants to go on with a chat on any model that is set up, paid or on a computer of his own. Until now
`providers.json` had room for three providers with one address each, so a server on another computer took the place of the
one here. Record 0011 has monad's own loop and where a key may go, 0016 the list of what a session can run on, 0014 the
phone's door.

## Question

How do several servers stand beside each other in `providers.json`, what does a person on a phone have to know of the one that
gets a chat, without an address, a key or a path, and how does a chat go from one to another without going anywhere that
nobody agreed to?

## A provider is a short name

- **The name.** 1 to 32 characters: small letters, digits and `-`, and no `-` in front (`NativeProviderSchema`). It stands
  under `providers` in `providers.json`, and in the ids of its models: `native:<name>/<model>`. Nothing else has to be set to
  tell two servers apart, and it is the label too. Two entries with one address are two providers.
- **The fields** of an entry are `baseURL`, `apiKey` and `paid`, all three optional. `paid` is `true` or `false` and only
  corrects what a person is told ("What the list says", below). Every other rule for an entry is record 0011's.
  `monad model` writes them ("monad model", below), and by hand is as good.
- **Three names are companies and have an address of their own:** `anthropic`, `openai` and `openrouter`
  (`https://openrouter.ai/api/v1`). A `baseURL` in the entry wins over it, and then the name is only a name.
- **`ollama` has one too,** since 2026-12-23: port 11434 on this computer, where an Ollama is that nobody told otherwise. So it
  needs no entry, and its models are found ("Servers that are found", below). A `baseURL` in the entry wins, with or without the
  `/v1` of its other interface. It is no company: nothing is paid unless its entry has a real key, no variable of the
  environment has a key for it, and in every other way it is a server of the owner's. Any other name
  needs a `baseURL`, but for the four of the next point. `openai-compatible` is an ordinary name but for one thing: only its ids can have an
  address in them.
- **`lm-studio`, `llama-cpp`, `llama-cpp-2` and `vllm` have one each,** since 2026-12-24, on this computer as well ("Other model servers", below).
- **The interface.** `anthropic` and `openai` speak their company's own, and `ollama` Ollama's (record 0011, "Ollama"). All
  others speak the OpenAI-compatible one, chat completions, but for one that a look before the turn finds to be an Ollama (record 0011).
  The questions before a turn are each server's own. A gateway that speaks Anthropic's stands under `anthropic` with its address.
- **The key** of an entry goes to that entry's address alone. The variables of the environment are for the names that monad
  knows: `OPENROUTER_API_KEY` is new, and the key of any other name is in the file only. The keys of all entries are blacked
  out in what a session writes, looked for in every name, and kept from the tools, whichever provider the session is on.
- **The old file** means what it meant. A `providers.json` that uses the new names is refused as a whole by a monad from
  before this record, whose own loop then starts nothing until the file is changed.

A name that breaks the rule, or looks like a key, is refused where it stands under `providers`, with the whole file, as
every mistake there is. Under `models` it is counted (record 0016). Neither prints it. A misspelled name, `opanai/gpt-x`,
is no broken name any more but a provider without an address: an entry in the list that cannot be chosen, and `monad harness`
says where its address would go and which names need none.

### OpenRouter

At its own address it gets two things that no other OpenAI-compatible server gets, both from its documentation:

- what a model thought in the running turn goes back to it (`reasoning_details`; record 0011, "What a model thought");
- for a model whose name begins with `anthropic/`, `cache_control: { "type": "ephemeral" }` at the top of the request
  ([prompt caching](https://openrouter.ai/docs/guides/best-practices/prompt-caching)). Without it every step of a chat with
  Claude is paid in full. That page also says that OpenRouter then chooses only among those that can do it. `providerOptions`
  of the model win over it.

The usual size of its models is taken as 128,000 tokens. They have every size, and monad does not ask: `contextWindow` says it
for one that holds less or more. No real request was sent to OpenRouter: this is built from its pages and tried against a
fake server that refuses what they say is refused.

## What the list says

Each entry of monad's own loop in `GET /app/v1/machine` and `GET /v1/harness` has a `provider`, where that has an address:

```json
{
  "id": "anthropic", "name": "Anthropic", "here": false, "paid": true,
  "ask": "Anthropic gets this whole chat: your messages, the answers, and what the tools read and wrote, files included. You pay by use, with the API key on Mac mini. The whole chat is sent again with every message, often several times for one.",
  "mark": "company"
}
```

- `ask` is the whole of what a person has to know before a chat goes there, as finished text of monad's. An app shows it as
  it is and writes none of its own, so that every app says the same. `Mac mini` is the name that a phone has for the
  computer.
- **A company is named only at its own address.** Every entry can have an address of its own, and a gateway would else get a
  chat under Anthropic's name. The exact address counts, with or without a slash at its end; `http` in place of `https` is
  another one.
- `here`: the server is on the computer that monadd runs on: `localhost`, `127.0.0.0/8`, `[::1]`, `0.0.0.0` and `[::]`
  (`isHereUrl`). Everything else counts as another computer, also this one's own name and its own address in a network.
  monad asks no name server whose a name is, and such an address can be another computer's tomorrow, when the agreement
  still counts. The sentence then says too much and not too little. The same function says in front of which servers no
  proxy may stand (record 0011, "Where a key may go"), so none gets a chat that goes to one "on Mac mini". A program here
  can still pass a chat on.
- `mark` stands for the address, which `ask` does not say ("The mark", below). At a company's own address it is the word
  `company`, and at those that Ollama and the other model servers have by themselves always the same 16 digits for each. It is never shown, and an app sends it back as it is.
- `paid`: a real key goes there, or it is a company at its own address; `paid` in the entry wins. A plain word such as `ollama`
  is no key. It errs on the side of "paid", and it is a word on a screen: nothing that monad allows or refuses depends on it.

| The provider | How `ask` begins |
|---|---|
| `anthropic`, `openai` at the company's address | `Anthropic gets this whole chat: ...` |
| `openrouter` at its own | `OpenRouter gets this whole chat and passes it on to whoever runs the model: ...` |
| one of the three at another address | `The server that is set up on Mac mini under the name anthropic gets this whole chat: ...` |
| `openai-compatible` | `The model server that is set up in monad's settings on Mac mini gets this whole chat: ...` |
| any other, here, `ollama`, `lm-studio`, `llama-cpp`, `llama-cpp-2` and `vllm` among them | `The server studio, on Mac mini, gets this whole chat: ...` |
| any other, elsewhere | `The server pc, on another computer, gets this whole chat: ...` |

Each goes on with `your messages, the answers, and what the tools read and wrote, files included.` and ends with
`No price is known for it.` or, where it is paid, with `You pay by use, with the API key on Mac mini. The whole chat is sent
again with every message, often several times for one.` Where the entry says that it is paid and has no key, the words about the key are left out.

A server on this computer that has a key, or that is `openai-compatible`, is looked at by itself where it has a model for a session:
a connection that is closed at once (record 0016). Every other one is asked for its models, which is the next section. Two names
for one address are one look.

## Servers that are found

Since 2026-12-23 a model that a server has is in the list without a line in `providers.json`, and gone when the server has it no
more, with no restart. The owner's wish was that a local model is plug and play. An address is still never found: monad looks
where Ollama, LM Studio, llama.cpp and vLLM are on this computer by themselves, and where the file says. It searches no network. This section
has what holds for all of them, with Ollama as the example, and the next one what is different at the others.

**Which servers.** Those four on this computer, and every entry under `providers` that has an address and no key, here or elsewhere.
Not the three companies' names, also at another address, not an entry with a key, and not `openai-compatible`: for these the file
says which models there are. A program that is none of the four is found out by its answer and has the models of the file too.

**What they are asked.** Their lists, and nothing else, until a person has chosen one of their models:
`GET /api/version`, `GET /api/tags`, and once for each model and digest `POST /api/show` (`packages/backends/src/native/found.ts`).
No key goes along, no redirect is followed, and no proxy of the environment gets a question about this computer. Where an old version
is named, `GET /` says whether it is an Ollama at all (record 0011, "Ollama"). The look has two seconds and an answer 1 MiB, not
compressed. The questions about models go on when the look is over, each for five seconds at most and four at a time, and what they bring is in
the next one. Of a longer list the first 200 names count, the newest ones, and the rest is a number: monadd compares and shows no more.

**What comes into the list.** Every model for a chat, as an entry like any other: `ready`, with the provider's sentence and mark, and
with `Holds little text. ...` where Ollama says that it holds less than 16,384 tokens. What the file says of a model wins, its
name and its settings, whichever way the name is written (`qwen3` is `qwen3:latest`).

- *One without tools* has a mark ("Models that only talk", below). One for embeddings is left out without a word.
- *What nobody can choose* is one entry together, `native:<provider>`, with the numbers: `monad leaves out 1 model of ollama: 1 runs at another company.`
- *One that another company runs,* by `remote_host` or by its tag (`cloud`, `-cloud`), is counted there too, and is refused as well when
  the file names it: nobody agreed to that company (record 0011, "Ollama").
- *One of which the server has not said yet* what it can do is no missing model and no broken one. While there is any, the server's entry is
  `unknown`: `pc has not said yet what 16 of its models can do. Open the list again in a moment.` The next look begins at once then.
- *A name* is somebody else's text. It has to be one that Ollama itself takes, without a port, without the host of a private
  network, without an address in any other place of it (`192.0.2.7:11434` has the form of a model with a tag), and without what
  looks like a key. Any other is counted and not repeated, also not at the computer.

**When.** Once as the app listener starts, which a computer that nobody paired does not have, and then only for somebody who asks: a
phone that wants the list, or `monad harness`. A look counts for 15 seconds. After that a phone waits for
a new one, half a second at most, whatever the server said the last time. What comes later is in the next answer. A look that found nobody
counts for nothing on this computer, where a connection is refused at once. Elsewhere it counts for 3 seconds, and so does one at a
server that takes the connection and says nothing, since each of these takes the half second. At first one that was off kept nobody
waiting, and then it was not asked again for the 15 seconds. Both times whoever read "Start it there", and did, read the same once more.
(Windows tries a refused connection for two seconds. There a list takes the half second as long as no Ollama runs, and the tenth of a second
of the other ports beside it.) A start, a change and an agreement that name a model which the list does not
have wait for a look at its server that begins after they came, two seconds at most, because the model can be there since a moment
ago, and monadd too.
What the request asks for is judged after that: the chat can be closed by then, the folder taken off the list, the phone removed
and the address another one.

**A server that is off, asleep, busy, too old, or another program.** An entry that the file names stays, with the reason. One that takes
the connection and says nothing in time is not called off: `mlx takes the connection but does not answer. It may be busy with another
chat.` It keeps its models as they were if the last that answered there was another program than an Ollama (record 0011, "One that does one
thing at a time"). Without the file,
the models that chats run on stay as long as such a chat is not closed, and where a chat only agreed to the server, its name does
(`SessionStore.providersInUse`). Nobody is told of an Ollama that is off and that no chat has to do with. A model that was
removed is gone from the list with the next look, so 15 seconds later at most; a chat that ran on it has it in its own options.

**Two choices in quick succession.** One of a model that the list does not have waits, and one that came after it may not. The later one
holds: the first then changes nothing, no agreement either, and is answered with what the chat runs on.

**It is a provider like any other.** It has the same mark, a chat goes there after the same agreement, and the mark and the file are
compared as each message leaves. The turn has its own look before it (record 0011), so what the list says is advice.

**What remains: whoever has the port gets the chat.** The mark stands for an address and not for a program. Any program of this
computer can listen at port 11434 while Ollama does not, name a version and a model, and it gets every chat that agreed to
"The server ollama, on Mac mini" and whose person sends the next message. The same holds at another computer's address, for
whoever has it by then in that network. Ollama has nothing by which it could prove itself, and a key would have to be set in it.
Until a person has chosen one of its models, such a program learns that monad runs here, and no more. A program that takes the port
already runs as somebody on this computer, and could read more than that. Whoever wants proof puts a server with `https`
and a key in front.

## Other model servers

Since 2026-12-24 LM Studio, llama.cpp's server and vLLM are found on this computer as Ollama is, and recognised under any name of the
owner's (`packages/backends/src/native/servers.ts`). Each has a name of its own in the list and needs no entry in `providers.json`:

| Name | Program | Port | Why this one |
|---|---|---|---|
| `lm-studio` | LM Studio | 1234 | its server's own |
| `llama-cpp` | llama.cpp | 9931 | its own since October 2026 (pull request 30159 there) |
| `llama-cpp-2` | llama.cpp | 8080 | its own before that, and still that of its containers |
| `vllm` | vLLM | 8000 | its own |

An entry with a `baseURL` or a key under one of these names is the owner's word, and then the name is only a name. Where an entry of any name has the
address of such a port on this computer, that name has its models, and the name of the table is not in the list a second time.
`MONAD_LM_STUDIO_PORT`, `MONAD_LLAMA_CPP_PORT`, `MONAD_LLAMA_CPP_2_PORT` and `MONAD_VLLM_PORT` are for tests, as `MONAD_OLLAMA_PORT`
is: where that one is set and one of these is not, monad does not look there at all.

**How each is told from a stranger.** On 8000 and 8080 any developer's own program answers. So a program counts only by what it alone
says, and for a name of the table only the questions of that one program are asked, all of them `GET`:

- *LM Studio:* `/lmstudio-greeting` says `{"lmstudio":true}`. Then `/api/v1/models`, its documented list, which it has since 0.4.0.
- *llama.cpp:* `/props` has its build, its size and the abilities of the model's chat template, and `/v1/models` says `"owned_by":"llamacpp"`.
  While it loads its model it answers everything with 503, and is known then by its name in the `Server` header.
- *vLLM:* `/v1/models` has only entries with `"owned_by":"vllm"` and their `max_model_len`, and `/version` names a version. One that wants a key says
  `{"error":"Unauthorized"}`, as any program could, so it is a stranger until it has a name and its key.

The limits are those for Ollama: no redirect, no proxy, two seconds, 1 MiB, 200 models, no key. A stranger is never in the list and never gets a chat:
the turn asks the same questions again right before it, and ends with a sentence where the answer is not that of the program that the name says. It
is asked once in 60 seconds at most, and once nobody was found on such a port, a list waits a tenth of a second for it.
Under a name of the owner's all are tried, Ollama first, and whatever is none of them is a server as before, with the models of the file.

**Names.** llama.cpp calls a model by the path of its file, and vLLM by its folder. monad shows the last part of a path and nothing else of it,
to the phone and in the ids: `native:llama-cpp/Qwen3-0.6B-Q4_K_M.gguf`. What a server gets in a request is its own name for the model.
The rules for names above hold for all of them.

**Companies behind a local server.** LM Studio had no model of another company in any answer that was seen. One without a file on that
computer is left out, as one of Ollama's `cloud` is. With LM Link it can have models that run on another computer of
its owner, and its answers do not say so.

### The size, and a chat that is too long

Each says how much a model holds as it is loaded, and the loop goes by nine tenths of that, or of the `contextWindow` of the file where
that is less. The longest answer is a quarter of the size, 8,192 tokens at most.

What each does with a chat that is too long was measured on the real programs on 2026-12-24:

| Program | A chat that is longer than the size | An answer that reaches the end of it |
|---|---|---|
| llama.cpp b13368 (1.2.0) | 400, `request (18108 tokens) exceeds the available context size (8192 tokens), try increasing it`, with and without `--context-shift` | ends with `length`. With `--context-shift` it goes on, and **the beginning of the chat is dropped without a word** |
| llama.cpp b6210 | the same without `--context-shift`. With it, **cut without a word** | |
| llama.cpp b6100 | **cut without a word**: of 18,108 tokens 3,772 were read, with status 200 | |
| LM Studio (llmster 0.1.6-1) | an error in LM Studio's own words around the same sentence: 400, or 200 with `event: error` in a stream | ends with `length` at exactly the size |
| vLLM 0.35.0 | 400, `This model's maximum context length is 8192 tokens. However, your prompt contains at least 8193 input tokens, ...` | ends with `length`; a longest answer that does not fit any more is lowered |

So:

- **Every refusal** ends the turn with `This chat no longer fits this model. Choose a model with more room.` Before that monad makes a
  chat shorter in the way of record 0011, by its own count.
- **To a llama.cpp every request has `n_keep: -1`:** with `--context-shift` it then keeps the whole chat and drops only from its own answer (measured).
- **A llama.cpp before build 6206 gets no chat,** under any name, because it leaves out what does not fit (pull request 15416 there). One that does not
  say what its chat template can do is too old as well where monad looks by itself; b6210 is one. Under a name of the owner's that is a server as any other.

### A model that is not loaded

llama.cpp with one model and vLLM have theirs loaded. A look loads nothing anywhere. When a chat goes to a model that is not loaded, monad has it
loaded first, as Ollama does it by itself. That can take minutes, a stop ends the wait, and after ten minutes the turn ends.

- *LM Studio* loads a model for a chat with whatever size its owner has set. So monad first sends a chat of one word, `Hi`, that is stored
  nowhere, with 32,768 tokens or what the model holds (or the `contextWindow` of the file), and one token as an answer. A load by its own
  command would stay in the memory for good and be a second copy. This one goes after the time that its owner has set, as any that a chat brought in.
  Where it does not fit into the memory, LM Studio's own size is tried. Where Just in Time loading is off, the turn says so.
- *llama.cpp with many models* (a router, `--models-dir`) loads one when its page `/props` is asked for, and then says its size. Not where it was started
  without loading by itself.
- **What it can do and what it holds is known of a router's model only once it was loaded.** Until then it is in the list without a mark. monadd keeps what it
  learned, and each turn looks first, so no chat goes out on a guess.

LM Studio answers for a name that it does not have with **whatever model is loaded**, without a word (measured; also with Just in Time loading off). So the turn
looks for the model first, and ends when an answer names another one: `lm-studio answered with another model than the one of this chat. Load that one there again,
or choose another model.` A llama.cpp with one model does not look at the name either. Where it runs another model than the chat's, it does not get the chat, unless
`providers.json` names that model for it: there people have always written whatever name they liked.

### Models that only talk

A model whose server says that it has no tools can be chosen since 2026-12-24, an Ollama's too. It was left out before. Its entry has
`"description": "Only talks. It cannot read files or run commands."`, the field that is there for that, and before `Holds little text. ...` where both hold.

- It gets no tools, and the short text of `talk-prompt.md` in place of `prompt.md`.
- Of the turns before it gets the words, and under an answer that used tools one line: `[Tools used for this answer: read_file, shell]`. Nothing of what they
  read or wrote is there. The log keeps it all, so the next model with tools has everything again.
- A call that it makes up all the same is refused and ends the turn.
- **Where a session has to work on files (fix and review) it is refused** before anything goes out: `ollama has this model only to talk with: it cannot read files or run
  commands, and this session has to. Choose a model that can use tools.`

*Who says it:* Ollama and LM Studio in their lists. llama.cpp by the chat template of the model: tools for one without them are left out
there without a word (measured), so the model would never know of them. vLLM says nothing of it. It refuses tools that it was not started for, and then
the turn says how to start it.

### How a turn ends when something is wrong

After the name of the provider:

| What is found | The sentence |
|---|---|
| Another program on the port | `... does not answer like LM Studio does. Another program may be in its place. Check it on the computer that it runs on, or choose another model.` |
| It wants a key, and is a name of the table | `... wants a key. Give it a name of its own on the computer, with: monad model add <name> --url <address>` |
| It is too old | `... is too old for monad: it is b6100-65c797c4. Update llama.cpp there, or choose another model.` |
| It still loads after ten minutes | `... still loads its model. Try again later or choose another model.` |
| A llama.cpp with another model | `... runs another model now. Choose that one, or start it with this one again.` |
| The model is not there | `... does not have this model. Fetch it there, or choose another model.` |
| The model is not for a chat | `... says that this model is not for a chat. Choose another model.` |
| LM Studio with Just in Time loading off | `... does not load models by itself, as it is set up there. Load this one in LM Studio, or switch Just in Time Model Loading on in its server settings.` |
| A router that loads none by itself | `... does not load models by itself, as it was started there. Load this one there, or choose another model.` |
| Several chats filled the memory of a llama.cpp together | `... has no room left for all the chats that it has at once. Try again in a moment or choose another model.` |
| A vLLM without tools for this model | `... was started without tools for this model. Start vLLM there with --enable-auto-tool-choice and a --tool-call-parser, or choose another model.` |
| It ends in the middle | `... stopped in the middle of its answer. Try again later or choose another model.` |

### What was tried on the real programs

On 2026-12-24, on a Mac with Apple's chip, each in a folder of its own: monad's own loop with a turn that uses a tool, a chat taken over from another
model and back, a chat that is too long, a stop in the middle of an answer, and a server that was stopped or killed in the middle of one. Each time the turn ended as this
record says, and after a stop the next message was answered.

- **llama.cpp** b13368, the release for this Mac with its published checksum, alone with a model and as a router, with Qwen3 0.6B and with SmolLM2
  135M, which has no tools; b6100 and b6210 for what older ones do.
- **LM Studio** as `llmster` 0.1.6-1, its program without windows, in a home of its own, with the same two models.
- **vLLM** 0.35.0 for processors without a graphics card, on Linux on ARM in a container, with Granite 4.0 350M; also with a key, and without a parser for tools.

After a stop LM Studio and vLLM were idle within about half a second. llama.cpp stops an answer at once, and notices a stop later while it still reads the chat.

*Not tried:* the LM Studio with windows, its setting that wants a token (read in its documentation), its LM Link, any of the three on Windows or on another computer,
one with a graphics card of NVIDIA's, and a large model. **SGLang, KoboldCpp, MLX's server, Jan and any other program are not found by themselves,** because none of
them was tried. They work as a server with a name and an address, whose models the owner chooses: `monad model add <name> --url <address>`.

## `monad model`

`monad model add` and `monad model remove` change `providers.json` for a person who does not want to (`apps/cli/src/model.ts`). What is set up
is shown by `monad harness`. They need no monadd: that reads the file for each request.

- **A company:** `monad model add anthropic`, `openai` or `openrouter` asks for the key, tries it with a question that no model gets
  (`GET /v1/models`, and at OpenRouter `GET /api/v1/key` first, because its list is for everybody), and shows the models. The person
  narrows them by a part of the name and chooses by number. At OpenRouter those without tools and the `:batch` variants are not shown,
  and at OpenAI those whose name says that they are for something else than a chat, because its list does not say it.
  An address that the file has for such a name stays, and gets the key and the question. It is shown before the key is asked for, and gets
  a missing `/v1` where the list is under that.
- **A server of the owner's:** `monad model add pc --url http://my-pc:11434`. Of an Ollama, LM Studio, llama.cpp or vLLM only the address is written. Of any other one
  the models are chosen from its list, under `/v1` where the address has no path, and a key is asked for where it wants one or
  where it is reached over `https`; then also whether it is paid by use. One that does not answer can be written down all the same.
  When it is added again and answers, the entry gets the address that its list is under. An Ollama has 15 seconds here to say what
  its models can do, and what is still open then is said. The address of one that monad finds on this computer by itself is
  refused with the name that it has already, once it has answered as that program.
- **The sizes** that the list has: `contextWindow` at most 200,000, because a chat that grows further makes every step dear, and
  `maxOutputTokens` at most 32,000 and a quarter of the window. Where the list has none, neither has the file.
- **The key** is asked for in a terminal, without showing it or its length. It is no argument, so the shell's history does not have it,
  and an argument too many is refused without repeating it. No error has it, and none has the words of the provider, which can
  quote it. While a server is asked, nothing that is typed or pasted is shown or taken for the next answer, since people paste a key
  twice when nothing happens. A label of a model that has the key in it is left out. A subscription's token is refused, and so is any key
  for another computer over plain `http`, before it is asked for.
- **Nothing is half done.** Everything is written at the end, in one step (`changeProviders`): the file is read again, judged, changed in
  its text and replaced, with mode 0600. Every byte that is not of the entry stays, comments being no JSON anyway. A file that
  monad does not read is left alone. If the entry's address changed while the person typed, nothing is written: the key was
  asked for another one. Two commands at the same moment go one after the other, with a lock beside the file (`providers.json.lock`),
  which counts for two seconds if its command was killed. An editor knows nothing of it. Windows lets nobody replace a file that another
  program has open, and monadd reads this one for each list and message. So there it is tried again for a fifth of a second
  (`replaceOwnFile`), and a lock that cannot be taken away for that reason makes no written change a failed one. This was read and tried
  with a stand-in, not on Windows.
- **`monad model remove pc/<model>`** takes the settings of a model out. Where that is found on a server it stays in the list, and the
  command says so before it asks. A chat that is on it goes on, there and at any other server, with the usual size. Only one whose
  provider was taken out waits until somebody chooses another model for it.
- **What is refused:** `--url` for `anthropic`, `openai`, `openrouter`, `ollama` and `openai-compatible`, for the four names of "Other model
  servers" unless the file has an address for one, and another address for a name that
  exists: chats agreed to the old one, and its owner may think so too. `monad model remove` first.
- It ends with the advice to set a spending limit at the provider, which is the only hard stop, and says so when plain `http`
  leaves this computer. That is not refused, because inside a private network such as Tailscale's it is safe.

## One agreement for each chat and provider

A provider that a chat comes to gets all of it, also what was said and read long before. So **the first time a person
agrees,** with the sentence above on the screen and a signature (Face ID on an iPhone). After that nothing is asked for this
chat and this provider: not for the way back, and not for another model there.

- **The provider that a chat is on counts.** A start from a phone is signed and names it. Where that provider is, the file
  says at each moment, as record 0011 has it. When it names no address any more, that is another matter ("The company itself").
- **For every server,** also a free one on this computer. The engine only looks at the chat's own list, so no wrong guess
  about "here" or "paid" ever sends a chat out unasked. And a program on this computer can pass a chat on.
- **For each chat by itself.** Agreeing for one says nothing of the next.

**The mark** stands for the address behind a name (`addressMark`). For a company's own address it is the word `company`, also where
the file names that address: it is public, so nothing has to hide it, and which company it is the provider's name says. For the
address that Ollama has by itself, under the name `ollama`, it is `6f6c6c616d610000` for the same reason (`OLLAMA_MARK`): it has
the form of any server's mark, so an app needs to know nothing of it, and it stays when the token is another one. For any
other it is the first 16 hex digits of an HMAC-SHA-256 of the base URL, without a slash at its end, under the token of this
monadd. The list has it, and a person's agreement names it beside the
sentence. The sentence alone is not enough: "The server pc, on another computer" is the same for every address, and the
address can change while the sheet is open. A plain hash could be found by trying the few addresses of a home. Nobody can
do that without the token.

`sessions.agreed` in the database has a JSON object, each provider's name with the mark of an address: the one where the
chat was started or that a person agreed to, and from the first message on the one that this message went to. A provider
counts as agreed only when both fit what the file says now. So a name that was taken out and put back with the same
address asks nothing, with a slash or without one, also after a restart, and also when the chat left it while it was out.
Another port, `http` in place of `https`, another host or path is another server, and it is asked again. Another key or
model is not. The list is not in the session's record. When the file `token` in monad's state directory is deleted, monadd
makes a new one, every keyed mark is another one, and each chat asks once more for each provider that has an address in
the file, but for the one that it is on. A company's mark is still the same, and so is that of Ollama's own address.

A chat that was started before there was such a list has none. The provider that it leaves is then written into it with its mark
of that moment, so the way back is open there too.

**The company itself.** The file can stop naming an address: the entry is taken out, or the file is moved, lost, or a link to a
disk that is not there. For a name of the owner's own that is the end of the way. But `anthropic`, `openai` and `openrouter` then
lead to the company, which takes the chat when monadd's environment has its key, and monadd has the environment of whoever
started it. A person who agreed to "The server that is set up on Mac mini under the name openai" agreed to nothing of the kind,
and a file that is missing is nobody's word. So **a chat comes to a company's own address only where it was started there, or a
person agreed to that for this chat.** Where the last mark of the chat for its provider is another one than `company`, and that is
the mark now:

- A message is not sent. A phone's waits, like one whose provider cannot be used, and the log says: `Nobody has agreed yet
  that openai gets this chat as it is set up now. To agree, choose its model again. The message waits: choose another
  model, and it is sent.`
- Naming that model again, or another one of this provider, gets `agreement_needed`, and the sheet then says "OpenAI gets
  this whole chat". The agreement sends the message. After a restart or a cancel a message is needed too.
- When the address is back in the file, naming the model again sends the message, and nobody is asked.
- A prompt from the computer does not wait. It gets the reason as its error, and with it the three ways on: the address back in
  the file, an agreement on a phone, or a new session. There is no command at the computer that agrees.
- `monad exec` is one run, and nobody can agree in it: it ends with that error, and the company got nothing.
- A chat that was started on the company itself is never asked for it, at the computer as on a phone, nor after a new `token`.

**Ollama on this computer** is the same case. When the file stops naming an address for `ollama`, the name leads to port 11434
here. A chat that was with an Ollama on another computer waits then until a person agrees to the one here, in the same way
and with the same sentence. At the computer the reason says `nobody agreed that this chat goes to Ollama on this computer`.
The names of "Other model servers" are the same case, each with a mark of its own (`hereMark`).
The agreement also covers the case that the file names that very address, since the mark is the same.

The other way round the rule of record 0011 holds: a chat is on the company, and the file then names a server for that
name. That is the owner's word, and the server gets the next message unasked. From then on the chat is that server's. When
its address is taken out again, the chat is asked before it goes to the company, also one that began there: only the last
mark is kept, and one touch too many is the safe side.

**A message goes where the chat is, and where the file says, as it is sent,** also one that waited, and one whose request
failed and is sent again. The loop reads `providers.json` before every message. In the step in which the message leaves,
for each request, the mark is compared once more, and so is the file with what the loop had read: when either is another
one, the message goes round again, through every check. So a provider that the chat has left gets no new message, and no
second try of the last one. The same holds for an entry that was taken out and for a key that was replaced, also in the
pause after a 503. And a key that was put right helps at once. A turn that a model has begun to answer ends with that model, at the address and with
the key with which it began: record 0014, "Another provider in a session".

**The way back to a model that the file does not name.** At the computer a session can be started on any model of a provider,
not only on those under `models`, and one can be taken out there while a chat runs on it. The options of such a session have
the model as an entry of their own (`own`), with who gets the chat there, so that a phone can bring the chat back to it.

**Where it is judged.** In `SessionManager.setOptions`, in the same step that writes the event, the backend id and the
list. monadd gives the engine `receiverOf`: the mark and the sentence of where an id leads at this moment, or nothing when
it leads nowhere. A manager without it changes no chat's provider. So the phone's door is only the
one that asks first: a mistake there cannot open more. A second monadd on the same database that moved the chat meanwhile
is noticed, for a change to another model of the same provider as well: nothing is written (`WHERE backend = <the one that
was judged>`), and the change is judged once more from where the chat is then. Whether the company itself, or the Ollama
here, may have the chat is judged there and before each message, by one function (`comesUnasked`).

**What goes nowhere:** a session on Claude Code, whose program keeps to its own models, one whose id has an address of its
own, and any chat to either of these.

The requests of a phone, the code `agreement_needed` and the event are in record 0014, "Another provider in a session".

## What no provider gets

**No pictures.** The loop turns a picture in a message, and every other block that is no text, into a short note
(`[image omitted]`; `Block` in `packages/backends/src/native/history.ts`), for a local model as for a paid one. The model is told
that something was there, and cannot see it. A chat with Claude Code is another matter: its own program reads what it is sent.

**No thoughts of another model,** and no key of another provider: record 0011.

## What was rejected

- **A field for the kind of the server, and one for a label.** Each is one more thing that can be wrong, and the name is
  label enough.
- **A table of providers in the database.** Then there would be two places that say where a key goes.
- **The facts alone, with the sentence made by the app.** Every version of an app would write its own.
- **Ranges of addresses for "here", "mine" and "internet".** A name in a private network can lead anywhere.
- **No question for a free server on this computer.** One touch less for each chat, and the check of the address would be
  part of what keeps a chat in. It can be added later as one condition.
- **The name alone in the list.** Taking `pc` out and adding it with another address would move every chat that agreed.
- **The address itself in the list.** The mark is enough, and nothing can show it by mistake.
- **A mark in the database alone, and only the sentence signed.** That is how it was first built. A signature then counted for
  another server when the address changed while the sheet was open.
- **The old address until somebody chooses again.** Also how it was first built: a server whose entry was gone went on getting
  the chat, and a corrected key did not help the chat that needed it.
- **To search the network for servers.** It would knock at every computer of a home or an office, and find other people's.
- **A list of ports without a proof of who is there.** Until 2026-12-24 this said that no other server than Ollama is looked for, because none of
  them could be tried. Three were tried since, and each has something that only it says. A program without that stays out.
- **LM Studio's own command to load a model.** A model that came in so stays in the memory until somebody takes it out, beside a second copy that a
  chat brought in (measured).
- **To ask whoever is at 8000 or 8080 which program it is,** with the questions for all. A stranger there would hear from monad five times in place of
  once.
- **A look all the time.** Nobody may be there who wants to know.
- **To send the found models with the marks of their digests,** and to ask again when a model is another one under the same name.
  The agreement is about who gets a chat, and not about what answers.
- **A new file each time, written from the settings.** That loses the layout, and puts names that are numbers first.
- **To tell the company by the settings,** a word from the loop that the file names no address. The engine would then have to read
  two answers that belong together, and a new `token` would ask every chat on a company again, also those at the computer, where
  nobody can agree.
- **A plain yes, or the signature over the id alone.** It would say nothing about what the person read.
- **One request that is signed only sometimes.** What checks the signature would have to read the body first to know if one is
  due. And no body that an older app can send may reach another provider.

## What this does not cover

- **A new address in the file for the provider that a chat is on.** It gets the chat with the next message, and nobody is asked:
  the file is the owner's word (record 0011, "Another model"). A chat is on a provider from the agreement on, so this holds for
  one that was agreed to and has no message yet, too. An address that is gone is no new one ("The company itself").
- **The address between the list and a start** of an app that does not say what it showed: such a chat begins where the file
  leads then. Since 2026-12-23 a start can carry the sentence and the mark (`shown`, record 0014, "What the person saw"), and
  is refused when they are not those of that moment. While its agent then starts, the file is the owner's word as ever.
- **A chat from before the list** has no mark until its next message. It goes where the file leads at that moment, also to the
  company, because nothing says where it was before.
- **Taking an agreement back.** A provider that got a chat has it. An entry that is taken out of the file gets no message more;
  a turn that it has begun to answer goes on to its end, unless somebody stops it. A chat that is on a company's own address
  goes on there without an entry too, as long as the environment has the key: the entry said nothing but the key.
- **What a provider does with a chat, and what it costs.** The sentence says who gets it and that it is paid by use. monad
  counts no money.
- Whether the program behind an address is the one that the owner means ("Servers that are found", what remains).
- The models of a server that is none of the four do not come and go by themselves: `monad model add <name>` again.
- What the model of a llama.cpp router can do and holds, before it was loaded for the first time ("A model that is not loaded").
- Whether a vLLM's model can use tools, before the first message says it; and on which computer a model of LM Studio's LM Link runs.
- What a gateway passes on: an Ollama says of a model that another company runs it, and a program that lies does not. Behind a key, and
  under `openai-compatible`, only the tag of such a model is seen (record 0011, "Ollama").
- Two companies that refuse the step after a call because they want what the model thought, at an address of their own:
  DeepSeek, unless its thinking is switched off, and Google's Gemini 3 (record 0011, "What a model thought").

## Tests

`packages/protocol/test/backend-id.test.ts` (the names), `packages/backends/test/native/provider.test.ts` (four providers with
three keys and where each goes, the companies at their own and at another address, `here`, `paid`, broken names and keys as names),
`native/thinking.test.ts` (OpenRouter by its name), `native/ollama.test.ts` (the name `ollama`, its address and its mark), `native/model-change.test.ts` (the key of any entry, the address
and the key at every message, an entry that was taken out, and both in the pause before the next try),
`apps/daemon/test/harnesses.test.ts` (every sentence, the mark, a look for each server), `app-providers-monadd.test.ts` (a real monadd, a
phone and four fake servers that take the companies' places). Servers that are found: `native/found.test.ts` (what is asked, and what a
stranger on the port can send), `native/servers.test.ts` and `native/servers-turn.test.ts` (the other model servers: how each is told, the sizes, the loads, every
sentence, the models that only talk), `harnesses-servers.test.ts` (their entries, strangers on their ports), `harnesses.test.ts` (the list, its waits and its reasons), `app-providers.test.ts` (what can change while a
request waits) and `app-providers-monadd.test.ts` (an Ollama that comes, gets a model, loses one and goes, without a restart). `monad model`:
`apps/cli/test/model.test.ts` (the dialog, also on a pseudo terminal, and a running monadd), `native/catalog.test.ts` (the lists) and
`native/json-edit.test.ts` (3,000 random files in which only the one entry changes). The agreement: `packages/engine/test/session-options.test.ts`,
`apps/daemon/test/app-providers.test.ts` and `app-providers-monadd.test.ts` (record 0014, "Tests", `providers-v1`), and
`apps/cli/test/exec.test.ts` (a file that is lost during a run of `monad exec`).
