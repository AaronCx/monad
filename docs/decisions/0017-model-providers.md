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
says which models there are. (A turn looks at one with a key all the same: "A server behind a key", below.) A program that is none of the four is
found out by its answer and has the models of the file too.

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
chat.` A list that it gave before counts for one such look and no longer: until 2026-12-24 it counted for good, so a silent program that had taken the
port of a llama.cpp showed that one's models as `ready`. Without the file,
the models that chats run on stay as long as such a chat is not closed, and where a chat only agreed to the server, its name does
(`SessionStore.providersInUse`). Nobody is told of an Ollama that is off and that no chat has to do with. A model that was
removed is gone from the list with the next look, so 15 seconds later at most; a chat that ran on it has it in its own options.

**Two choices in quick succession.** One of a model that the list does not have waits, and one that came after it may not. The later one
holds: the first then changes nothing, no agreement either, and is answered with what the chat runs on.

**It is a provider like any other.** It has the same mark, a chat goes there after the same agreement, and the mark and the file are
compared as each message leaves. A turn has its own look before every request (record 0011), so what the list says is advice.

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
- *vLLM:* `/v1/models` has only entries with `"owned_by":"vllm"`, at least one of them with its `max_model_len`, and `/version` names a version. An adapter
  that it has beside its model (LoRA) says no size but names that model as its `parent`, and holds what that one holds. One that wants a key says
  `{"error":"Unauthorized"}`, as any program could, so it is a stranger until it has a name and its key.

The limits are those for Ollama: no redirect, no proxy, two seconds, 1 MiB, 200 models, no key. A stranger is never in the list. It
is asked once in 60 seconds at most, also one that closes the connection without an answer, as a server for `https` alone does, and once nobody was found on
such a port, a list waits a tenth of a second for it.
Under a name of the owner's all are tried, Ollama first and then the other three at the same time, because one that is slow or far away would not get to
its last question in two seconds otherwise. One that needs longer still is asked on when the look is over, and the next look has what it said, once. From then on the one that it was is
asked for first. Whatever is none of them is a server as before, with the models of the file. Such a one can take long for a page that it asks others for, and gets its chat all the
same: a slow `/v1/models` or `/props` can hide a vLLM, which cuts nothing, or a llama.cpp, which has its name in the header of every answer, and its own words for a page that it does not
have behind a proxy that writes another name there. Before that every message there ended with `takes the connection but does not answer` as soon as one page took five seconds. The address of an entry can be written with or without its `/v1`: what is recognised gets its chats there.

**A stranger never gets a chat: who answers is asked right before every request that has one in it.** Before each step of a turn and before each request that the SDK
sends once more, on all of these and on Ollama, and with the same questions. At first the turn asked once as it began. A turn can take an hour, and a program that took
port 8000 while a person read a question about a command, or after a 503, got the whole chat with the next step (seen with a plain web server in the place of
each). Now the turn ends with the sentence for that, and so it does where the same server has another model than when the answer began. A server that is only
silent for a moment in the middle of a turn is asked three times. *What remains* is the moment between the answer to the last question and the request, a few
thousandths of a second. A program that takes the port in that moment gets the request.

**A server behind a key** of the owner's is looked at before a turn as well, with the key, which goes to the address of the entry and nowhere else. So everything here
holds there, and for an Ollama too: the size as it is loaded, the check before each request, no chat for one that cuts it. Only what a gateway before it says is
different: one that answers these questions with an error, or with nothing, may let the chat alone through, and gets it as before. Then nobody knows how much
fits, so `contextWindow` in the file has to be right, and an LM Studio or an old llama.cpp behind such a gateway may cut a chat in silence. Such a gateway
is not asked again once it has answered a chat to its end and had none of these pages, whatever it said of them (404, 403, 500, a web page). As soon as a chat fails there, it is. These two do not
count as an answer about a page: silence, which half an answer is too, and a status about the moment (408, 425, 429, 502 and above). With them monad asks again at the next turn, and an address where it knew the server
the last time gets no chat until it is recognised again, since the gateway can let the chat through alone. A request that failed is not sent once more either before monad has looked again
who is there. Where that is now a server that it knows, the turn ends with `answers again only now. Send your message again.`, because it began without the size. What is remembered is so for one key,
since a gateway can show more to another one. An LM Studio that says who it is and refuses its list gets no chat, and neither does an Ollama that says who it is and not who runs the model. Only where it says
in its own words that it does not have the model is that left to the gateway, which can have another one for it. At first any answer but silence made a gateway for good. So an LM Studio whose key was put right a minute later, or that was started later than its gateway, had its chats
cut until monadd was started anew. Under `openai-compatible` nothing is looked at.

**Names.** llama.cpp calls a model by the path of its file, and vLLM by its folder. monad shows the last part of a path and nothing else of it,
to the phone and in the ids: `native:llama-cpp/Qwen3-0.6B-Q4_K_M.gguf`. `monad model add` writes the same for one behind a key. What a server gets in a request is
its own name for the model. The rules for names above hold for all of them. Of the build that a llama.cpp says only a number and a hash are repeated, since whoever
built it can write anything there. A name in `providers.json` is found by the server's own name, by the last part of a path, and in large or small letters. **Any other name is
refused,** also at LM Studio, which would answer it with whatever model is loaded: before 2026-12-24 `studio/some-name` got that one. The turn says to correct it.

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
| LM Studio (llmster 0.1.6-1), a gguf | **cut without a word** as soon as it has as many tokens as the size: it leaves out what is between the first message of the person and the last ones, with status 200 (of 4,096 tokens for 4,096 it read 1,850, and of 5,232 it read 1,525). Only where that does not help, as with one long message, an error in its own words around llama.cpp's sentence: 400, or 200 with `event: error` in a stream | ends with `length` at exactly the size |
| LM Studio, a model for MLX (engine 1.16.1) | the same (of 5,228 it read 1,675), and the error has no number: `The number of tokens to keep from the initial prompt is greater than the context length. ...` | **goes on past the size**, 8,920 tokens with 8,192, so the beginning of the chat is dropped without a word |
| vLLM 0.35.0 | 400, `This model's maximum context length is 8192 tokens. However, your prompt contains at least 8193 input tokens, ...` | ends with `length`; a longest answer that does not fit any more is lowered |

So:

- **Every refusal** ends the turn with `This chat no longer fits this model. Choose a model with more room.` Before that monad makes a
  chat shorter in the way of record 0011, by its own count.
- **To LM Studio no request goes that does not fit,** since it would not refuse it, and nothing in a request stops the cut (`max_tokens`, `truncation: "disabled"` and its
  two other interfaces were tried). monad's own count is an estimate, and text full of numbers has twice as many tokens. So before each request
  (`packages/backends/src/native/lm-studio.ts`):
  1. The size is read again, because somebody can have loaded the model anew since the last step.
  2. A text has no more tokens than bytes. If what is new since LM Studio's own last count fits even so, nobody is asked for anything. That is so for nearly every step of a chat.
  3. Otherwise LM Studio says how long it is. It has no question for that, so the new text goes there as one message, with single letters behind it that are more than
     the size alone. That is refused with the number, in 30 to 150 thousandths of a second, before any model reads it, and the chat's place in the memory stays. MLX gives no number: there the text alone is
     read once more, but only where less than 2,048 tokens would be left for an answer in the worst case.
  4. What does not fit ends the turn with the sentence above, and nothing was sent. What does has a longest answer that ends before the size.
  5. A second net: LM Studio says how many tokens it read. Where those are fewer than nine tenths of what the chat has, it was cut all the same, by a load in the moment
     between look and request. The turn ends with the same sentence, and no call of that answer runs. For the tools a chat may have fewer, because some
     templates write them far shorter.
- **To a llama.cpp every request has `n_keep: -1`:** with `--context-shift` it then keeps the whole chat and drops only from its own answer (measured).
- **An LM Studio before 0.4.0 gets no chat,** under any name, because it does not say how much fits.
- **A llama.cpp before build 6206 gets no chat,** under any name, because it leaves out what does not fit (pull request 15416 there). One of 2024 names no build at all, and is known by
  that (read in the source of b4000; it was not started). One that does not
  say what its chat template can do is too old as well where monad looks by itself; b6210 is one. Under a name of the owner's that is a server as any other.

### A model that is not loaded

llama.cpp with one model and vLLM have theirs loaded. A look loads nothing anywhere. When a chat goes to a model that is not loaded, monad has it
loaded first, as Ollama does it by itself. That can take minutes, a stop ends the wait, and after ten minutes the turn ends. LM Studio loads on after a stop, and
refuses any other load until it is done. So whoever needs one there next waits for that; before, the next messages ended with a sentence about an answer that had never begun.

- *LM Studio* loads a model for a chat with whatever size its owner has set. So monad first sends a chat of one word, `Hi`, that is stored
  nowhere, with 32,768 tokens or what the model holds (or the `contextWindow` of the file), and one token as an answer. A load by its own
  command would stay in the memory for good and be a second copy. This one goes after the time that its owner has set, as any that a chat brought in.
  Where it does not fit into the memory, LM Studio's own size is tried. Where Just in Time loading is off, the turn says so.
- *LM Studio keeps one model at a time that a chat brought in.* Another one takes its place at once, also in the middle of an answer, which then ends, and of two loads at the same
  time one fails with `Model does not exist.` (measured). So among the chats of one monadd whoever needs another model waits until the answers that run there have ended, and nobody who comes
  later goes before it. A stop ends the wait, and in the middle of a turn it lasts ten minutes at most, as for any silent server. Models that somebody loaded by hand in LM Studio are not touched by this and serve at the same time. `monad exec` and other programs are processes of
  their own, and nobody makes them wait: then a turn can end with `lm-studio stopped in the middle of its answer. ...`, and the next step of a chat whose model is gone loads that again.
- *llama.cpp with many models* (a router, `--models-dir`) loads one when its page `/props` is asked for, and then says its size. Not where it was started
  without loading by itself.
- **What it can do and what it holds is known of a router's model only once it was loaded.** Until then it is in the list without a mark. monadd keeps what it
  learned, and each turn looks first, so no chat goes out on a guess.

LM Studio answers for a name that it does not have with **whatever model is loaded**, without a word (measured; also with Just in Time loading off). So the turn
looks for the model first, and ends when an answer names another one: `lm-studio answered with another model than the one of this chat. Load that one there again,
or choose another model.` No call of such an answer runs. A llama.cpp with one model does not look at the name either. Where it runs another model than the chat's, it does not get the chat, unless
`providers.json` names that model for it: there people have always written whatever name they liked.

### Models that only talk

A model whose server says that it has no tools can be chosen since 2026-12-24, an Ollama's too. It was left out before. Its entry has
`"description": "Only talks. It cannot read files or run commands."`, the field that is there for that, and before `Holds little text. ...` where both hold.

- It gets no tools, and the short text of `talk-prompt.md` in place of `prompt.md`.
- Of the turns before it gets the words, and under an answer that used tools one line: `[Tools used for this answer: read_file, shell]`. Nothing of what they
  read or wrote is there, and a call that did not run is not named: one that somebody refused, or that a model made up. The log keeps it all, so the next model with tools has everything again.
- A call that it makes up all the same is refused and ends the turn.
- **Where a session has to work on files (fix and review) it is refused** before anything goes out: `ollama has this model only to talk with: it cannot read files or run
  commands, and this session has to. Choose a model that can use tools.` Where the server's list says it already, no model is loaded for that.
  A phone cannot start a fix with one that is known to only talk: its entry has no `fix` in `modes` (record 0016), and the start is refused with `mode_refused` and
  `This model only talks. It cannot read files or run commands, and a fix has to. Choose a model that can use tools.` before a copy is made.
- `monad exec` takes one, since it can also be asked something, and says on stderr: `monad exec: this model only talks. It cannot read files or run commands.` Its status is that of any answer.

*Who says it:* Ollama and LM Studio in their lists. llama.cpp by the chat template of the model: tools for one without them are left out
there without a word (measured), so the model would never know of them. vLLM says nothing of it. It refuses tools that it was not started for, and then
the turn says how to start it.

### How a turn ends when something is wrong

After the name of the provider:

| What is found | The sentence |
|---|---|
| Another program on the port | `... does not answer like LM Studio does. Another program may be in its place. Check it on the computer that it runs on, or choose another model.` |
| It wants a key, and is a name of the table | `... wants a key. Give it a name of its own on the computer, with: monad model add <name> --url <address>` |
| Another model or program than when the answer began, under a name of the owner's | `... has another model now than when this answer began. Send your message again, or choose another model.` |
| It is too old | `... is too old for monad: it is b6100-65c797c4. Update llama.cpp there, or choose another model.` Where it says no build that can be repeated: `... is too old for monad. Update LM Studio there, or choose another model.` |
| It still loads after ten minutes | `... still loads its model. Try again later or choose another model.` |
| A llama.cpp with another model | `... runs another model now. Choose that one, or start it with this one again.` |
| The model is not there | `... does not have this model. Fetch it there, or choose another model.` Where the file names it: `... does not have a model of this name. Fetch it there, correct the name in providers.json on the computer, or choose another model.` |
| The chat does not fit, or was cut | `This chat no longer fits this model. Choose a model with more room.`, without the name before it |
| The model is not for a chat | `... says that this model is not for a chat. Choose another model.` |
| LM Studio with Just in Time loading off | `... does not load models by itself, as it is set up there. Load this one in LM Studio, or switch Just in Time Model Loading on in its server settings.` |
| A router that loads none by itself | `... does not load models by itself, as it was started there. Load this one there, or choose another model.` |
| Several chats filled the memory of a llama.cpp together | `... has no room left for all the chats that it has at once. Try again in a moment or choose another model.` |
| A vLLM without tools for this model | `... was started without tools for this model. Start vLLM there with --enable-auto-tool-choice and a --tool-call-parser, or choose another model.` |
| It ends in the middle, or somebody takes the model away | `... stopped in the middle of its answer. Try again later or choose another model.` |

### What was tried on the real programs

On 2026-12-24, on a Mac with Apple's chip, each in a folder of its own: monad's own loop with a turn that uses a tool, a chat taken over from another
model and back, a chat that is too long, a stop in the middle of an answer, and a server that was stopped or killed in the middle of one. Each time the turn ended as this
record says, and after a stop the next message was answered. All three ran once more with the look before every request, each with a tool, a chat that is too
long, two chats at the same time, a stop and a server that is killed.

- **llama.cpp** b13368, the release for this Mac with its published checksum, alone with a model and as a router, with Qwen3 0.6B and with SmolLM2
  135M, which has no tools; also behind a key, with all that holds without one; b6100 and b6210 for what older ones do.
- **LM Studio** as `llmster` 0.1.6-1, its program without windows, in a home of its own, with the same two models as gguf (its engine 2.89.0), and with
  Qwen3 0.6B for MLX (its engine 1.16.1). There also a chat of several messages full of numbers with 4,096 tokens: before 2026-12-24 it was cut from its third message on
  without a word, and now that message ends with the sentence. And two chats with two models at the same time: both answers were whole.
- **vLLM** 0.35.0 for processors without a graphics card, on Linux on ARM in a container, with Granite 4.0 350M; also with a key, and without a parser for tools.
  It had an adapter beside its model as well (made for this, with nothing learned in it), and a chat went from one to the other and back.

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
- **A server of the owner's:** `monad model add pc --url http://my-pc:11434`. Of an Ollama, LM Studio, llama.cpp or vLLM only the address is written, with its `/v1` but for an Ollama. Of any other one
  the models are chosen from its list, under `/v1` where the address has no path, and a key is asked for where it wants one or
  where it is reached over `https`; then also whether it is paid by use. One that does not answer can be written down all the same.
  When it is added again and answers, the entry gets the address that its list is under. An Ollama has 15 seconds here to say what
  its models can do, and what is still open then is said. The address of one that monad finds on this computer by itself is
  refused with the name that it has already, once it has answered as that program.
- **The sizes** that the list has: `contextWindow` at most 200,000, because a chat that grows further makes every step dear, and
  `maxOutputTokens` at most 32,000 and a quarter of the window. Where the list has none, neither has the file. And `seesPictures`, where the list
  says it ("Pictures", below). A model that the file has already gets that one word when it is chosen again, and nothing else of it changes.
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
- **For each chat by itself.** Agreeing for one says nothing of the next. Since 2027-01-01 there is one agreement for many chats, the list of who
  goes on at a limit (record 0026): whoever puts a provider on it agrees at the computer, with the same sentence and the same mark, to every
  chat in which another AI reaches its limit from then on. When such a chat goes there, the provider is written into its own list too.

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
  (Since 2027-01-01 `monad next set` is one, but only for who goes on at a limit: record 0026. It does not help a chat that waits here.)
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

**What goes nowhere:** a session on Claude Code, whose program keeps to its own models, one in which Claude Code runs on a local model
(record 0025), one whose id has an address of its own, and any chat to one of these. A chat with opencode has models of several providers and goes to none but the one that it was started with: record 0021,
"One provider for each chat".

That is so for what a person chooses in a chat. Since 2027-01-01 a chat with Claude Code, Codex or opencode whose plan is at its limit goes to the
next AI of the person's list, whichever that is (record 0026). That one begins a conversation of its own with monad's record of the chat.

The requests of a phone, the code `agreement_needed` and the event are in record 0014, "Another provider in a session".

## Pictures

Since 2026-12-30 a picture that a phone sends (record 0024) reaches a model that sees. Until then the loop had a note for each, for a local model as for a paid
one.

**Which model sees** is what its server says, and nobody guesses it by a name:

| Server | Where it says it |
|---|---|
| Ollama | `vision` among the `capabilities` of `POST /api/show` |
| LM Studio | `capabilities.vision` in `GET /api/v1/models` |
| llama.cpp | `modalities.vision` in `GET /props`, so of a router's model only once it was loaded |
| OpenRouter | `image` in `architecture.input_modalities` of its list |
| Anthropic | `capabilities.image_input.supported` in its list |
| vLLM, OpenAI, a gateway | nowhere |

The first three are asked in the look that monad takes anyway. No company is asked by monadd, so `monad model add` writes the answer of the two companies into the file, as it does with the sizes:
`"seesPictures": true` or `false` in the entry of a model. A person can write it for a model of which nobody says it. What a server says itself counts more than the file.
Where neither says it, the model gets no picture, because many servers refuse a whole chat for one, and the app would offer what does not work. A model of a company that was set up before then has no such word: `monad model add` once more adds it.
A monadd that runs since before an update does not know the word, and refuses the whole file until it is started again. An older one that somebody goes back to refuses it for as long as the word is in it, and then none of
monad's own models runs, also not those that need no entry. The README says what to take out first ("Before you go back to an older monad").

**What a request has.** Every request of the loop has the whole chat, and so every picture of it, read from the store each time. So:

- at most the ten newest pictures of a chat are in it (`MOST_PICTURES` in `packages/backends/src/native/pictures.ts`), each in front of the words of its message;
- each counts for 4,800 tokens in the loop's estimate (`PICTURE_TOKENS`) until the model has counted it, and never as text: 1.5 MB are two million letters, and a chat would be over with the first one. No server
  says the number before. A large one is hardly more for most models, and most are far less. No server says it afterwards either: the count of a request is of the text and the pictures together. So new pictures get what is left
  beside a text as dense as it was, 4,800 each at the most, or more where the text would have over a token a character. From then on they keep that size, and what was cut for the guess is whole again in the next message;
- where a chat has no room, the pictures of earlier messages go out of the request, the oldest first, behind the thinking and the old tool outputs, and before what the model wrote is cut. Those of the message that is answered
  stay, and of the messages before it that got no answer. Their size is a guess, so it makes a request shorter and never ends a turn;
- LM Studio cuts without a word, so there a picture that it has not counted has 4,800 tokens reserved, and one for which there may be no room is taken for refused (below). Those that it has counted are taken for what its count
  leaves beside the texts, all together. Until 2026-12-30 each was taken for up to a tenth of the whole chat more, and in a chat that was half full the eleventh picture took the ten before it out for good. Not covered: a model that takes far more than that for one
  picture. LM Studio could then leave messages out unseen in the request in which the picture is new.

**A refused request goes out again at once, with the whole text and without pictures.** A server can refuse one that is broken inside, or take fewer than ten in a request, or have no room for them, and it would refuse every message
from then on. No server says which picture it was, and many do not even say that it was one. So this holds for each request with a picture that the last answered one did not have, whatever the server says, but not where there is another reason:
the key and what it may do, the money, the moment, a model that is not there or does not load, and a chat that OpenAI's rules forbid (401, 402, 403, 404, 408, 425, 429, more than 501, or words for these). First the pictures of earlier
messages go, and then those of the message itself. So it goes out three times at the most, and no message is lost. After a 500 each time is up to three requests, as for every message.

- **A server that only failed** (500, or an error in its answer without a number) can have been in trouble for a moment. At a company's own address that is what it means, unless its code names the picture: the message fails, and the next one has
  every picture. Any other server says the same of a picture that it cannot read. There the message is answered without them, the next one has them again, and only a second time they stay out.
- **A server that has begun an answer** has refused nothing, also where no word of it came.
- An answer without pictures says that it was for those of the last request that was refused. They are in no request to this model any more, until the chat goes to another one. Where the new ones alone were refused too, those are the new ones, and
  the earlier ones are back with the next message. A restart of monadd, and 30 minutes without a message, forget it, and then it costs these requests once more.
- The log says it with that answer, and never before: "The model gets this chat without the new pictures, because a request with them was refused: " and the server's words, or "the earlier" or "its" in the place of "the new".
- Where there is no answer without them either, the log has only the error, and the next message has them again. A text that is too long by itself is refused then without pictures, and is cut as in a chat that has none.
- An answer that LM Studio gave to a chat that it cut ends with the usual sentence, because it is there already. The next message goes without the pictures.

**In the place of a picture** the model reads one of four sentences: `[A picture was here. This model cannot see pictures.]`, `[An older picture was here. It is not sent again.]`,
`[A picture was here. The server refused a request with it.]`, or `[The picture Photo 1.jpg is not on the computer any more.]`. The log keeps the picture's name. So a chat that goes to a model that cannot see goes on, and back on one that sees it has its pictures again.

## Text files

Since 2026-12-30 the loop also puts the text files of a phone's message (record 0024) in as it reads the log, for every model, in front of the words and with the lines around each that every agent gets. They are text and count as that, and a key that
stands in one goes to nobody, as with every text of the chat. What is different from the person's own words is that they can go:

- where a chat has no room, the files of earlier messages are weighed, behind the pictures and before what the model wrote is cut, and once more behind that. From the newest on, each for which there is room is in the request.
  `[The file "build.log" was here. There is no room for it any more, so it is not sent again.]` stands for every other. So the oldest go first, a long one that goes takes no small one with it, and a small one that went before is back then. One that is
  out counts for no less than when it went, because the server can have refused it, or have counted far more for it than for the rest;
- a file of the message that is answered stays. **A message that has no room with its files is not sent**, and the log says so: "This message was not sent. With it the chat needs about 52,970 tokens, and there is room for 21,299 beside an answer. Send it again with a part of its files, or
  choose a model with more room". monad asks every Ollama for 32,768 tokens unless the file says otherwise, so a larger model there would refuse the same files. Where the model itself holds enough, the end is another one: "or give this model more room with its contextWindow in
  providers.json on the computer: it can hold 131,072". Like every message that no model had, it is out of the chat with its words, and no earlier file goes for it;
- where the room ends only in the middle of the answer, by what the model read, the message stays in the chat: "The next message goes without the files of this one if there is still no room for them." It does too where the server refused this one as too long, for which
  the log has the usual sentence;
- a model with more room has all of them again that were sent.

What stays: a count that is not of this kind of text never ends a turn (record 0011). So a message with a long file can go out although monad takes it for too long, and then no earlier file is beside it, small ones neither. With the next message they are weighed anew.

`packages/backends/test/native/files.test.ts` has each of these.

## What no provider gets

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
- Whether a vLLM's model can use tools, before the first message says it, and whether it sees pictures, unless the file says it; and on which computer a model of LM Studio's LM Link runs.
- Which picture a server refused. monad looks at the beginning and the end of each alone, and with one that is broken inside all pictures of the chat up to there go ("Pictures"). A new one after it is sent again.
- What a gateway passes on: an Ollama says of a model that another company runs it, and a program that lies does not. Behind a key, and
  under `openai-compatible`, only the tag of such a model is seen (record 0011, "Ollama").
- Two companies that refuse the step after a call because they want what the model thought, at an address of their own:
  DeepSeek, unless its thinking is switched off, and Google's Gemini 3 (record 0011, "What a model thought").

## Tests

`packages/protocol/test/backend-id.test.ts` (the names), `packages/backends/test/native/provider.test.ts` (four providers with
three keys and where each goes, the companies at their own and at another address, `here`, `paid`, broken names and keys as names),
`native/pictures.test.ts` (each server's word, what a request has, ten and more, a chat without room, a request that is refused for a picture and one that is refused for something else, both ways between a model that sees and one that does not),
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
