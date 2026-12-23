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
- **Three names are companies and have an address of their own:** `anthropic`, `openai` and `openrouter`
  (`https://openrouter.ai/api/v1`). A `baseURL` in the entry wins over it, and then the name is only a name. Any other name
  needs a `baseURL`, `openai-compatible` among them, which is an ordinary name but for one thing: only its ids can have an
  address in them.
- **The interface.** `anthropic` and `openai` speak their company's own. All others speak the OpenAI-compatible one, chat
  completions. A gateway that speaks Anthropic's stands under `anthropic` with its address.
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
  "ask": "Anthropic gets this whole chat: your messages, the answers, and what the tools read and wrote, files included. You pay by use, with the API key on Mac mini. The whole chat is sent again with every message, often several times for one."
}
```

- `ask` is the whole of what a person has to know before a chat goes there, as finished text of monad's. An app shows it as
  it is and writes none of its own, so that every app says the same. `Mac mini` is the name that a phone has for the
  computer.
- **A company is named only at its own address.** Every entry can have an address of its own, and a gateway would else get a
  chat under Anthropic's name. The exact address counts, with or without a slash at its end; `http` in place of `https` is
  another one.
- `here`: the server is on the computer that monadd runs on (`localhost`, `127.0.0.0/8`, `[::1]`). A program there can still
  pass a chat on.
- `paid`: a real key goes there, or it is a company at its own address; `paid` in the entry wins. A plain word such as `ollama`
  is no key. It errs on the side of "paid", and it is a word on a screen: nothing that monad allows or refuses depends on it.

| The provider | How `ask` begins |
|---|---|
| `anthropic`, `openai` at the company's address | `Anthropic gets this whole chat: ...` |
| `openrouter` at its own | `OpenRouter gets this whole chat and passes it on to whoever runs the model: ...` |
| one of the three at another address | `The server that is set up on Mac mini under the name anthropic gets this whole chat: ...` |
| `openai-compatible` | `The model server that is set up in monad's settings on Mac mini gets this whole chat: ...` |
| any other, here | `The server studio, on Mac mini, gets this whole chat: ...` |
| any other, elsewhere | `The server pc, on another computer, gets this whole chat: ...` |

Each goes on with `your messages, the answers, and what the tools read and wrote, files included.` and ends with
`No price is known for it.` or, where it is paid, with `You pay by use, with the API key on Mac mini. The whole chat is sent
again with every message, often several times for one.` Where the entry says that it is paid and has no key, the words about the key are left out.

Every server on this computer that has a model for a session is looked at by itself, whatever its name, as record 0016 has it
for one: a connection that is closed at once. Two names for one address are one look.

## One agreement for each chat and provider

A provider that a chat comes to gets all of it, also what was said and read long before. So **the first time a person
agrees,** with the sentence above on the screen and a signature (Face ID on an iPhone). After that nothing is asked for this
chat and this provider: not for the way back, and not for another model there.

- **The provider that a chat is on counts.** A start from a phone is signed and names it. Where that provider is, the file
  says at each moment, as record 0011 has it.
- **For every server,** also a free one on this computer. The engine only looks at the chat's own list, so no wrong guess
  about "here" or "paid" ever sends a chat out unasked. And a program on this computer can pass a chat on.
- **For each chat by itself.** Agreeing for one says nothing of the next.

**The mark.** `sessions.agreed` in the database has a JSON object, each provider's name with the mark of where it led when
the person agreed: the first 16 hex digits of the SHA-256 of its base URL without a slash at the end. A provider counts as
agreed only when both fit what the file says now. So a name that was taken out and put back with the same address asks
nothing, with a slash or without one, also after a restart. Another port, `http` in place of `https`, another host or path is
another server, and it is asked again. Another key or model is not. The mark says nothing of where the server is, and it is
not in the session's record, which clients and phones read.

When a chat leaves a provider, that one is written into the list with its mark of that moment, so the way back is open.

**A message goes where the chat is as it is sent,** also one that waited, and one whose request failed and is sent again. A
provider that the chat has left gets no new message, and no second try of the last one. A turn that a model has begun to
answer ends with that model, and its later requests go there: record 0014, "Another provider in a session".

**Where it is judged.** In `SessionManager.setOptions`, in the same step that writes the event, the backend id and the list.
monadd gives the engine `receiverOf`: the mark and the sentence of where an id leads at this moment, or nothing when it leads
nowhere. A manager without it, as `monad exec` has, changes no chat's provider. So the phone's door is only the one that asks
first: a mistake there cannot open more. A second monadd on the same database that moved the chat meanwhile is noticed, and
nothing is written (`WHERE backend = <the one that was judged>`).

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
- **A plain yes, or the signature over the id alone.** It would say nothing about what the person read.
- **One request that is signed only sometimes.** What checks the signature would have to read the body first to know if one is
  due. And no body that an older app can send may reach another provider.

## What this does not cover

- **A new address for the provider that a chat is on.** It gets the chat from the next change of the model or start of
  monadd on, and nobody is asked: the file is the owner's word (record 0011, "Another model"). It is also what is written
  as the chat leaves.
- **Taking an agreement back.** A provider that got a chat has it. An entry that is taken out of the file gets nothing more.
- **What a provider does with a chat, and what it costs.** The sentence says who gets it and that it is paid by use. monad
  counts no money.
- Finding model servers by itself, Ollama's own interface, and a command that writes `providers.json`: until they are there,
  a server is one entry in the file, and `ollama` is a name like any other that needs a `baseURL`.
- Whether the program behind an address is the one that the owner means. monad looks whether something listens there.
- Two companies that refuse the step after a call because they want what the model thought, at an address of their own:
  DeepSeek, unless its thinking is switched off, and Google's Gemini 3 (record 0011, "What a model thought").

## Tests

`packages/protocol/test/backend-id.test.ts` (the names), `packages/backends/test/native/provider.test.ts` (four providers with
three keys and where each goes, the companies at their own and at another address, `paid`, broken names and keys as names),
`native/thinking.test.ts` (OpenRouter by its name), `native/model-change.test.ts` (the key of any entry),
`apps/daemon/test/harnesses.test.ts` (every sentence, a look for each server), `app-providers-monadd.test.ts` (a real monadd, a
phone and four fake servers that take the companies' places). The agreement: `packages/engine/test/session-options.test.ts`,
`apps/daemon/test/app-providers.test.ts` and `app-providers-monadd.test.ts` (record 0014, "Tests", `providers-v1`).
