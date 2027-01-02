# 0025: Claude Code on a local model

Date: 2026-12-30
Status: accepted. The computer's side is built. The app shows it in its list by itself.
Context: Claude Code is a good program around a model, and people want to use it with one of their own. It takes any server that speaks Anthropic's Messages API, and Ollama,
LM Studio, llama.cpp and vLLM do. Pointed straight at one of them it works for a while and then goes wrong in ways that nobody is told of.

## Question

How does Claude Code run on a model of the person's own server, so that the chat goes there and nowhere else, nothing of it is lost in silence, and the sign-in to Claude stays where it is?

## Decision

Two parts: a door in monadd that Claude Code takes for Anthropic's server, and a start of Claude Code that cannot be led around that door. The backend id is
`claude-local:<provider>/<model>`, with the provider names of record 0017. It is the same Claude Code, with the same questions before each command and each change, the same rules, and the person's own
`~/.claude`.

What this is good for, plainly: Claude Code's way of working, with the settings and the instructions that a person has for it, and a model that costs nothing. Below 65,536 tokens monad's own loop is the better choice: its first
request has some 750 tokens, and Claude Code's 4,400, so more of the model's room is left for the work. And **nobody has shown that a model does better in Claude Code than in monad's own loop.** In a first trial with a model
of 27B, before the limits on thinking and pictures below, it solved 2 of 8 tasks, and monad's own loop between two and three of the same on average. With both limits three of the
tasks ran once more, and none was solved within its 15 minutes: a picture and an endless thought no longer ended a chat, and nothing was faster, because the time goes into what the model writes.
In a second trial, on 2026-12-31 with four small tasks over and over, gpt-oss:20b solved 25 of 40 in Claude Code and 35 of 39 in monad's own loop. A model of 12B did everything that it was asked in both.

### The door

`POST /claude/<sessionId>/v1/messages` on monadd's one loopback listener, beside `/mcp/<sessionId>` and with the same rules (record 0009): a token that is derived for this one session opens it, monadd's own
token does not, and no header goes any further. A phone cannot reach it. What it does with a request (`packages/backends/src/native/claude-door.ts`, `apps/daemon/src/claude-door.ts`):

1. **It compares who gets the chat with what the chat agreed to, before each request.** One message can take many requests, over hours, and `providers.json` can change meanwhile. The mark is the one of record 0017.
2. **It takes the session's model**, whatever name the request has. Claude Code asks for Claude's names in places.
3. **It refuses text in which a sign-in or a key of Anthropic's stands as it is** (`sk-ant-oat`, `sk-ant-ort`, `sk-ant-api` and some letters more), without repeating it. Claude Code can read its own login file, and a model that is told to can ask it to.
   The chat ends with that, because the text stays in it. This catches an accident and no more: in another form, such as base64, the same text gets past it.
4. **It gives the request to the client that monad's own loop has for that server.** So who answers there is asked first, the size is set where a request can set it, a chat that is too long is refused by
   the server or by monad and never cut, and a model that an Ollama only passes on gets nothing (record 0017, "Other model servers").
5. **It rewrites what a local server does not know.** A document, also in the answer of a tool, becomes the line `[A document. This model cannot open documents.]`, and so does a picture for a model that cannot see: `[A picture. This model cannot see pictures.]`.
   Claude Code's line on where a picture of a message lies (`[Image: source: <path>]`) is left out, whether the model gets the picture or not: no local model may open that file, and MEASURED: gpt-oss:20b tried to and told the person about missing permissions. Where the same line has the scale of a picture that Claude Code made smaller, and the model gets the pictures of the message, that stays: `[Image 1: original 3000x1500, displayed at 2000x1000. ...]`.
   In the trial one picture ended a chat for good: the server answered 500, Claude Code tried eleven times, and the picture stayed in the chat. Any other model gets it ("Pictures", below). Thoughts of earlier answers, cache marks and the fields that only
   Anthropic has are left out.
6. **It keeps the thinking within half of the longest answer** where a server can be told a number (llama.cpp's `thinking_budget_tokens`), and turns it off for the request that shortens a chat, on Ollama, llama.cpp and vLLM.
   Four answers of nothing but thoughts ended a turn, and two summaries took 272 and 480 seconds. What the person has set in `providerOptions` stands above the half.
7. **It answers at once**, with the header and a sign of life, and one more every ten seconds: a server that loads a model says nothing for minutes. After ten silent minutes of the server it ends.
   It ends an answer of more than 4 MiB too, as monad's own loop does: a server need not keep to the longest answer that it was told, and each piece is a row in monad's log. MEASURED: the next message works.
8. **It calls every failure a wrong request** (`invalid_request_error`), so that Claude Code asks once and not eleven times. What goes away by itself was tried again before. Only `prompt is too long` has another meaning
   there: Claude Code shortens the chat then and asks again. A request of more than 32 MiB is called that as well. It is so large by its pictures, and MEASURED (with a lower limit): Claude Code leaves the old ones out and goes on, where
   after a sentence of monad's own every later message failed.
9. **It asks again where the model wrote a tool call that nobody can read,** by the rules of monad's own loop (record 0011, "Retries"). Claude Code has the beginning of the answer by then, so the next one goes on in it behind a blank line. The tokens of the answer that broke off are not in what Claude Code
   counts, and the count of the turn does not say so.

A request without tools is refused before a model hears of it. Those are Claude Code's own small ones, such as one for a title, and a server with one place for a chat forgets the big one for it.

### Pictures

Since 2026-12-30 (`feat/local-pictures`) a model that sees gets pictures here too. Until then there was a line for each, for every model. **Which model sees** is what its server says, or `providers.json` where the server says nothing: the look before each request finds it out, as
for monad's own loop (record 0017, "Pictures"). Not known is no, and then every request is what it was before.

- **What is one:** what a person sends with a message, and what Claude Code's Read tool makes of a picture file, as JPEG, PNG, GIF or WebP. The pinned Claude Code makes a large one smaller, and a JPEG of it. No list says which server takes which of the four: one that does not refuses it. A
  PDF or another document stays a line, and so does a picture that has only an address, which monad would have to fetch.
- **Where it stands.** Each server gets it as from monad's own loop: `images` beside the text on an Ollama, `image_url` on the others. Both know pictures only in a message of the person, so one that Read found comes behind the results of the calls. The
  result says `[A picture. It is in the next message of the user.]`, and between the two stands `(The picture comes next.)` as the model's words, because some chat templates refuse a message of the person right behind a result.
- **How many and how large:** the ten newest of the chat, each for 4,800 tokens and never as text, in the room for the chat as in what Claude Code hears of its size. Then the server's own count holds, on LM Studio for the rest of the chat. An older one is `[An older picture was here. It is not sent again.]`.
  LM Studio cuts a chat without a word, so monad holds a request back there that may be too long. Then the oldest pictures stay out of that one request, as many as have to, with the same line. The next one has them again, and by then the others are counted.
- **A server that refuses one does not end the chat.** The rules are those of monad's own loop and use the same function for what a refusal is: any refusal of a request with a picture that the server has not taken yet, in whatever words, a 500, or an error in the answer before it begins, but not a
  key, money, a crowd or a server that is away. The client's own tries come first, so a hiccup is none. Then the request goes out again, first without the pictures that the server had taken before, so that one that takes only so many still shows the model the new ones, and then without the new
  ones too: three times at the most, and never once an answer has begun. Where monad knows of none that the server took, as after a restart, the new ones are those of the newest message that has any. What went last is `[A picture was here. The server refused a request with it.]` from then on, and
  what went before that is back with the next request. After a 500 the person's next message has it once more, and only a second time it stays out. MEASURED: words of the person after a turn that they stopped stand behind the result of the stopped call, in one message, and so does what
  Claude Code says there itself, such as the size of a large picture. All that was seen of the latter begins with `<` or `[`, so other words are the person's.
- **The person hears it once,** in front of the answer that came without them, as a notice and not an error: `The model gets this chat without its pictures, because a request with them was refused: ` and the server's words, or `the earlier` in the place of `its`. Where they only had no room, it ends with `because it has no room for them.`: without them the chat fits. Where there is no answer without them either, the
  log has that reason alone, and nothing is remembered.
- What a chat has learned lasts until it is closed or monadd ends. monad knows a picture by its bytes, and the same one twice by its number, because Claude Code leaves out what is old and none keeps its place. One that has left the chat and comes again is a new one, and so is each once the chat was
  shortened, which monad sees by its first words: there may be room for it now, and "look at it again" has to work.

### The start

It is the start of a session with Claude (record 0007), and beside it:

**In the environment of the process, and never in its arguments,** which every account of the computer can read: `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST=1`, the address of the door, the session's token, and the model's name in
the place of each of Claude's. MEASURED: the adapter starts Claude Code a second time to ask who is signed in, and all that monad sets for the session stands in the arguments of that start. The switch is made for programs that run Claude Code inside themselves. It takes the server, the keys, the headers and the cloud providers that the person's settings name out of the way. MEASURED: with an address and a token of its own Claude Code
never sends the person's sign-in. With the address alone it does.

**In its settings for this start,** which stand above the person's, and only below an administrator's:

| Setting | Why |
|---|---|
| No tool reads `~/.claude/.credentials.json`, `~/.claude.json` and the copies that Claude Code makes of the latter in `~/.claude/backups`, also through a link | The sign-in and the account |
| No tool that reads or searches gives a chat with Claude (`~/.claude/projects/**/*.jsonl*`), what was typed or pasted in one (`history.jsonl`, `paste-cache`), or what else has text of one (`jobs`, `usage-data`, `feedback`, `debug`), came with one or was changed in one (`uploads`, `file-history`), this chat's own included. Nor the keys of the sessions that run (`sessions`) | The person agreed to give this server one chat, and not those. A command that would asks first: see "Consequences" |
| No tool that reads or searches gives a picture of a message, or what ran in the background of a chat, out of the folder where Claude Code keeps those for a while (`claude-<number of the user>` in the system's temporary folder: `images` and `tasks` in it), this chat's own included | MEASURED: Claude Code lets each session of a project read there without a question, so a picture of a chat with Claude was open to a model that knew the number of that chat. The pictures of its own messages come to the model in the message: see "Pictures" |
| To read anything else below `~/.claude` asks. A search that begins above that folder does not: see "Consequences" | The memory is there, and long results. Claude Code puts one of this chat there too, for the model to read, so it cannot be closed |
| No tool that reads or searches gives anything of monad's own folder (`~/.monad`), but for the copy or the folder in which the session works | monadd's token, the keys of the phone's door, and each picture and text file that a phone sent to any chat are there. Claude Code asks about no read below the session's folder, and that can be the home folder. See "Consequences" |
| `NO_PROXY` for this computer | A proxy of the person's would get the chat |
| Telemetry off, by both of its switches (`CLAUDE_CODE_ENABLE_TELEMETRY` and `ENABLE_BETA_TRACING_DETAILED`), and what is not needed off | Either can send the messages to a server that collects such things |
| `model: "default"`, an empty `ANTHROPIC_MODEL`, `availableModels: []` | With a model of the person's in their settings the requests named that one, and Claude Code took 200,000 tokens for its size |
| `agent: ""`, no memory, no MCP servers, no command in the background | Each adds to the first request, or goes on when nobody looks |
| `workflowKeywordTriggerEnabled: false` | With the word `ultracode` in a message Claude Code tells the model to use its tool for workflows, which is not among the six |
| No other model where one fails | The door has one |
| What the model holds, its longest answer (a fifth of that, 10,000 to 16,000 tokens), shortening on | Claude Code guesses 200,000 otherwise |
| At most 8,000 tokens of a file at once | One file filled the chat |

**Six tools:** Bash, Read, Edit, Write, Glob and Grep. With them the first request has 4,400 tokens, and 12,000 with all.

**A command gets none of these names.** A `claude` that a command starts would have the address without the token, and its sign-in would go to the door. monad's file that runs before each command takes them out, and
gives back what the person had set for `NO_PROXY`.

**It does not start under an administrator's settings that lead elsewhere:** an address, a key, a helper for keys, a proxy, a cloud provider or telemetry in `managed-settings.json`, its folder or
`remote-settings.json`. These stand above all that monad can set. Since 2027-01-01 so do the same in what a device management of a Mac keeps, and a program that
says at each start what else is set (`policyHelper`), whatever it says (record 0018).

### What such a session is not

- It is interactive only: no review, no fix mode, no pull request, no ultracode, no choice of an effort.
- **It always asks.** "Nothing asks" and "Claude decides" are refused with a sentence (record 0018). A small model does odd things, and the judge of "Claude decides" is Claude.
- **It keeps its model.** A chat with Claude does not go to a local model or back, because the first message of a chat has the person's address and what their settings say, and Claude Code signs the thoughts in it. It does not go to another local
  model either: Claude Code is told a size as it starts.
  Since 2027-01-01 such a model can go on for an AI that is at its limit, where the person has put it on their list (record 0026). That is a new conversation with
  monad's record of the chat in it: neither that first message of Claude Code's nor a signed thought goes along.
- It is not there on Windows yet: nothing of it was measured there.
- `/usage`, `/cost` and `/stats` are refused in it. They show a price that Claude Code makes up.

### In the list

One entry for each model that monad's own loop has from an Ollama, LM Studio, llama.cpp or vLLM without a key, if the server answers now, the model has tools, and it holds at least 49,152 tokens.
The trial ran at that size, and it is the least: Claude Code began to shorten the chat at 30,000 there. An Ollama is asked for 65,536 with each request, and an LM Studio as it loads the model, where the model
holds that. llama.cpp and vLLM keep the size that they were started with. The numbers of `providers.json` (`contextWindow`, `maxOutputTokens`) stand above these. Nobody has to write a file or be signed in to Claude.
The entry has the `seesPictures` of the same model in monad's own loop, and so have the options of its sessions (record 0024), so an app offers pictures there and needs nothing new for it.

The harness has an id of its own, `claude-local`, and the name "Local model" with a line that it runs Claude Code. The app in the store keeps one row for each harness id, and would have shown these in the place
of Claude's. The name says nothing of Claude because Anthropic does not want its names in those of other programs' features. What runs is said below it.

**Who gets the chat** is agreed to as for monad's own loop, with the same mark and the same sentence, and one more behind it: `Claude Code does the work here, with this model in the place of Claude. Your Claude plan is not used.`
Tokens are counted under the id of the backend and the model's name, without a price.

What an answer that failed says is monad's sentence for that server, or one of its own for what only Claude Code does: a chat that it cannot shorten, or an answer that came to no end.
Where the message that failed so has files, it names them and not the chat: "This message is too long for the model with its files. Send it again with a part of them, or start a new chat with another model." MEASURED with 65,536 tokens: a first message with a file of 120 KB is answered, and one of
160 KB goes to no server. The next message of the chat goes without it.

## Consequences

- monad follows one more part of Claude Code, whose settings change with its versions. `packages/backends/test/claude-local.test.ts` runs the pinned one with every bad setting at once, and with a model that tries for the sign-in by
  Read, Grep and Bash. A new version of the adapter has to pass it before it is taken.
- **The question before a command is what protects the sign-in from commands.** Claude Code refuses a simple one that names the file, such as `cat`. One that reaches it in another way, by a pattern or in a program of its own, or
  that wants the keychain of a Mac, asks the person, and a yes is a yes, here too. The door then refuses the text only where the sign-in stands in it as it is. A command that encodes it gets it past the door, to the model's server.
- **A yes to a command can give the model every chat with Claude as well.** MEASURED: a `cat` of one such file is refused, and so is a `tail` after a `cd` to its folder. `grep -rh word ~/.claude` and `cat ~/.claude/projects/*/*.jsonl` ask, and after a yes the
  model has the chats and what was typed in them. The door does not catch those: nothing in them tells it what they are.
- **A search can show lines of the rest of `~/.claude`.** Claude Code asks about the folder in which a search begins, not about each file that it finds. So where a session's folder is the home folder, or where the person allows
  searches, one that begins above `~/.claude` shows the memory, the plans, the lists of tasks and the long results of other chats without a question. The sign-in, the account and the chats themselves stay out of it. MEASURED: a long text that somebody
  pastes into a chat is in `paste-cache` and not in the history. That `jobs`, `usage-data`, `feedback` and `debug` have text of chats is known from the names in the program alone: nobody saw it write there.
- **Of monad's own folder the copies and chat folders of other sessions are open to a session that works in one itself.** Claude Code asks about each, as about every folder outside its own, and asks nothing where the person allows reads. MEASURED: a rule that refuses knows no exception, so
  one for all of the folder would refuse the session its own copy too. With Claude it is a question to read in that folder (record 0018). Here it is refused, because a question would not hold for a search that begins above it. An import in the person's own instructions was not (record 0018), and is left out since. A session anywhere else gets none of them. A yes to a command can still give the model what is in monad's folder. So can a database that `monadd --db` has in another place: that is a file like any other.
- **An older monadd on the same database** lists such a chat, shows it and closes it, and cannot go on with it: a message is taken, and ends with an error. With the newer one the chat goes on.
- **What another chat of the same project has put into its `scratchpad` in the temporary folder stays open to a model that knows the number of that chat.** To look for such numbers asks, unless the person allows reads. The rule cannot close all of `claude-<number of the user>`, because a session's folder can lie below it. Once a chat was shortened, the
  model cannot get an earlier picture of a message back by its path either: the person sends it again.
- `DISABLE_COMPACT=1` in the environment of the person's settings cannot be undone. Such a chat ends when it is full, with a sentence.
- An LM Studio that has loaded a model with less than 49,152 tokens has no entry for it until it is unloaded.
- **On LM Studio the whole 4,800 tokens are kept free for each picture that it has not counted yet.** So a new one can stay out of a chat that has less room than that, though it would take less, and the person hears that there is no room for it. After a restart of monadd none is counted: with a
  model of 49,152 tokens and a chat of 20,000 the first request has five, and the next one all ten. The answer to that first request can be cut short.
- Not known: what a real model makes of the two sentences around a picture of the Read tool. Everything about pictures was tried with made-up servers.

## What was rejected

- **Claude Code straight at the server.** No request can set the size, most servers cut a chat in silence, a picture ends it, and nobody asks who answers.
- **A listener of its own for the door.** One more port to hold, and record 0014 says one.
- **The model's name in the settings of the start.** They are in the arguments.
- **A copy of `~/.claude` without the sign-in.** Then it would not be the person's Claude Code, and links in it lead back.
- **A picture in the result of a call itself.** The form of OpenAI's that these servers speak has only text there, and Ollama's client in monad too.
- **`prompt is too long` where a chat does not fit with a new picture.** MEASURED: Claude Code then shortens the whole chat and keeps the picture, but with a server that says so of each picture every such message costs the chat, and the first message of one fails. Without the picture the message
  is answered, and Claude Code shortens the chat when it is full by the server's count.
- **Models of other companies behind Claude Code.** Nobody asked for that yet, and each would need its price and its own rules.
