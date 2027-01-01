# 0026: The next AI goes on at a limit

Date: 2027-01-01
Status: accepted. Built at the computer, with the requests for a phone. The app has no screen for it yet.
Context: who works with an agent on a plan reaches its limit in the middle of something: for some hours, or until next week. The
chat then ends with the vendor's sentence, and whoever has another agent, or a model of their own, starts a new chat there and
tells it everything once more. Until now a chat never left its harness (records 0016, 0017, 0020, 0021 and 0025).

## Question

How does another AI go on in the same chat when the first one is at its limit, so that nothing is done twice, nobody gets a chat
that the person did not agree to, and the chat says what happened?

## Decision

The person writes one list, the first one first: for example Claude, then Codex, then a model of their own. Where the AI of a chat
reaches the limit of its plan, the first one of the list that can goes on **in the same chat, in the same turn, with the message
that failed**. Before the message it gets a record of the chat that monad makes from its log. A line in the chat says who goes on
and why. `monad back <session>` gives the chat to its first AI again. Without a list nothing changes, and that is how every
computer begins.

**No real limit of a real account was seen yet.** What is called measured here was measured with the real programs of the vendors
(claude-agent-acp 0.119.2, Codex 0.179.0, opencode 2.6.7) against made-up servers on the same computer.

### What counts as a limit

A limit is one that lasts: the hours or the week of a plan. `LimitReachedError` of the engine is that and nothing else, and it has
the time at which the vendor says that it ends, if the vendor says one (`packages/backends/src/limit.ts`).

| From | What counts | The time |
|---|---|---|
| Claude | ACP's -32003 that names a pool of the plan, or a time more than five minutes ahead | As a rule |
| Codex | The same, and also -32003 alone where its last word on the plan (`quota/status_update`) has a window that is used up | Often only in that last word |
| opencode | `provider.chatgpt-limit`, and -32003 with such a time | Only where its provider says how long to wait |

- **The code alone is not enough.** MEASURED: for a short rush at its servers Claude sends the same -32003, after eleven tries in
  three minutes, and without a pool. Codex sends it for a key without money too. Those are ordinary errors, as before.
- **Claude's monthly limit of paid extra usage counts,** but its time is left out: the plan can work again long before that month
  ends.
- **With an API key Claude has no such limit.** MEASURED: Claude Code then sends another code (-32603), and nobody goes on. Nobody
  does either for an account without money, an overload, and a model of one's own.
- **Claude Code names a limit once.** MEASURED: the next message at the same one gets only an ordinary error, without a plan and without
  a time. So what was named holds for the messages after it, until its time has come, until Claude Code has a new word on the limit, or
  until a model has answered. What Claude Code answers by itself, such as `/usage`, does not end it. The week of one model holds for that
  model alone.
- monadd's log has one line for each error about a limit, also for one that does not count: the code, the kind, and whether there
  was a pool and a time. None of the vendor's words, and nothing of the account. It is there because the first real limit may look
  different from the made-up ones.

### The list

- **Somebody is put on it only at the computer,** with `monad next set <id> ...` in a terminal. It shows of each one who gets the
  chats and what that costs, as record 0017 has it, and what holds for all of them, and takes the word AGREE. It writes into
  monadd's database itself, like `monad permissions` (record 0018): monadd has no request that adds somebody, because every
  program of the person's can read its token. `GET` and `PUT /v1/app/next` read the list, sort it, shorten it and empty it, and
  refuse an id that is not on it. A paired phone can do the same with `GET` and `PUT /app/v1/next` (capability `next-v1`). That needs no
  signature, because the person agreed at the computer to everybody who is on it. Since `next-v2` a phone can say which list it had shown (`was`),
  and then a list that was changed meanwhile stays as it is, and the error that ends a turn at a limit says for an app in `limit` who is at it and why
  nobody went on: nobody else is on the list, none of them could, or the list is not for this chat or message.
- **Another order and a shorter list need no word,** because nobody gets anything by them, unless there is something new to read
  about one that stays: another address, or that it costs money now.
- **Neither taking one off nor switching it off moves a chat.** A chat that another AI has by then stays with that one, with every further
  message and what that costs, until `monad back`. The text before AGREE says so, and so do `monad next set` and `monad next off` as
  they take one off.
- **The agreement is for a receiver, by the mark of record 0017.** One whose mark is another one now is passed over, and the list
  says so, until the person agrees again. With opencode the mark has the provider and how one is signed in there, so a key in the
  place of a ChatGPT plan is noticed. For one's own servers it is the address. Behind both the list has whether it costs money, so
  that a server that got a price or a key since is passed over too.
- **Of Claude, of Codex and of xAI in opencode monad does not see whether there is a plan or a key.** So the sentence that is agreed
  to says both: with an API key, and with Claude and Codex also with paid extra usage, the person pays by use. Whoever agreed with a plan
  and signs in with a key later is not passed over, and pays. Claude cannot be on the list while a setting leads it to another address than
  Anthropic's, because nobody could say who gets the chats. Since 2027-01-01 the same holds where Claude Code does not say that it is signed in with
  Anthropic itself: what the list of harnesses says of who gets a message (record 0016) and this list are about one Claude Code.
- **For that the last look at Claude Code counts that had an answer.** One without (its question failed, or took more than five seconds, as on a busy
  computer) takes nothing back of what was said before, neither "Anthropic" nor "somebody else". Nor does age: whoever asks the list after a week
  still finds Claude there, and it is looked at anew before a chat goes to it. Where no look ever had an answer, as right after a start of monadd,
  nobody can agree to Claude, and one who is on the list already is not ready, with a sentence that says it is not known yet. A takeover asks once more before it
  passes Claude over for that. A program that `MONAD_BACKEND_CMD` put in Claude Code's place is not on the list, whatever it says: nobody knows whom it
  talks to.
- **Each harness is there once for each provider** (`aiOf`), because two models of one provider reach their limit together. So two
  models of one Ollama in monad's own loop cannot both be there, but that model in monad's own loop and the same one in Claude
  Code can.
- Claude and Codex are on it without a model and an effort: each goes on with what it has as its own default.

### Which chats

Those that a person talks with, at the top of a registered folder, in a copy of one, or without a folder, also chats from before the
list. Not in a folder that is not registered or that was only picked on a phone, because the person spoke of their own code as they
agreed. Where only the registering is missing, the error names the command for it. Only the top of a git repository can be registered: in
a folder below it the error says so instead, and the chat has to be started at the top. Not in a review, a fix, a pull request or a
mixed session: those have rules that are written for one harness. And not with a message that is a command, such as `/compact`: it
means something only to the AI that it was for. `monad exec` has no list.

### The takeover

It happens inside the turn that failed (`SessionManager`, `packages/engine/src/takeover.ts`), so the message is in the log once.

1. **The next one is chosen:** not who is at its limit in this chat already, not who was tried for this message, and only who is
   on the list with the same mark and can work now: signed in, there, and able to see the picture where the message has one. Each
   look has 90 seconds. Whoever is passed over is named with the reason.
2. **The first AI is ended before the next one starts,** because two would work in one folder. Its open questions are taken back,
   and a call that had no end gets one that says it was cut off. monad waits until Claude Code itself is gone, and not only its
   adapter (MEASURED: up to 2.1 seconds later). On Windows it cannot see that.
3. **Nothing of the change is written until the next AI takes the message.** In that step the list, the folder and the mode are
   looked at once more, "nothing asks" or "Claude decides" ends, what a phone signed and is still on its way counts no more (record 0018,
   "When it ends"), and one write has both the line in the chat and who has it now. The list is read again in that very write, because
   the command line changes it from a program of its own: who was taken off it a moment before gets no chat. Before this step a Stop, a
   close, another mode or the end of monadd leaves the chat where it was. What the next AI says too early waits for it.
4. **If that one cannot start, is at its limit too, or turns out never to have had the message, the one after it goes on.** Any
   other error after the change ends the turn, as ever.
5. **If nobody can, one error says of each why not,** and the chat stays with whoever had the message last. Messages that wait are
   held.

The chat's line is an `error` event with `notice: true`, as monad's other notices are, and a new field `handover` with who, for
whom, why and until when:
`Claude is at its limit until Thursday 14:00. Codex is not signed in, so opencode goes on here with your message.` An app of today
shows it as what the computer says. Where two on the list, or two that the chat has had, have one name, each has its id behind it, as
in `qwen3:8b (native:ollama)`. `handover` also has `prompt`, the number of the message in the log. Two monadds can have one chat open, and
then a message of the other one can stand behind it. monad's own loop reads the log, so it goes by that number.

`monad run` and `monad attach` add how to go back, and say who speaks. While monad's own loop stands in, a person can choose another
model for it. So monadd tells its clients of each other model or effort that somebody chose, live and in the replay, with the notification
`_monad.sh/options_changed`: the payload of the event, and the session. A client that does not know it drops it.

**It always asks.** What the person gave up with one harness they did not give up with another (record 0018), so a chat in which
nothing asked asks again. A phone can choose anew that nothing asks there, but not for Claude Code on a local model, which always asks
(record 0025). A message that somebody had is never sent a second time without the record of what was done for it, and after a crash
nothing is sent by itself. Waiting messages follow the chat. The tokens of such a turn are said to be too few.

Who reached its limit in a chat is not chosen there again, also when its time is over, until a person brings the first AI back. It
would be a way back that nobody asked for. This is known of each chat alone: in the next one Claude is asked first again, and says
at once that it is at its limit.

### The record

The next AI has a conversation of its own and knows nothing of the chat. So it gets one block of text before the message
(`packages/engine/src/story.ts`), which monad makes from its log and no model writes: what the person wrote, what was answered,
and each call with its result, by whom.

- **It says what was done for the message below it,** and of what was cut off that nobody knows how far it came. It also says that
  no permission from before holds, and that a command that detached itself may still run. MEASURED: what Claude's own tool has in
  the background ends with Claude, and what was started with `&` or `nohup` does not.
- **Nothing in it can pass for a word of monad's or the person's.** monad's sentences stand outside, each thing from the log is
  one line of JSON, and the last line has a number that fits only this record.
- **What it leaves out:** the thinking, the plans but the last one, pictures, and the vendor's sentence about its limit. Of a picture or a
  text file that was sent with an earlier message it has the name and the size at most, and nothing of what is in it.
- **Passwords and keys** that monad knows by their form, and the keys of its own models (`providers.json`), are taken out of the record
  before anything is cut. Any other goes along, and the word AGREE is for that too.
- **The message that failed goes out as it was written,** with its pictures and text files. Nothing is taken out of it, so a key in it gets to
  the next company also where monad knows it as one. The same holds for every message after it, as with any AI.
- **Its sizes:** 60,000 characters for Claude, Codex and opencode, 24,000 for monad's own loop and for Claude Code on a local
  model. What was done for the message comes first, then the first message, then the last turns. Of a call's output there are
  1,000 characters. It says how much is missing.
- **It comes with every message until one was answered** that had it, so a Stop or a crash loses nothing. The log never has it.
  Whoever had the chat before gets only what came since.

monad's own loop has no conversation of its own, but reads the log for each message. It gets the same record in the place of all
that was before the change, in the same words every time, so that a server that keeps the beginning of a chat can go on using it
(`logForLoop`).

**A model that is too small is passed over.** The loop counts a chat that was another AI's with at least 0.4 tokens for each
character. With a full record, its own text and room for the answer that makes about 18,000 tokens. A model with 16,384 takes a
short chat and not a long one, one with 32,768 has room, and the line says "has no room for this chat".

### The way back

`monad back <session>` gives the chat to the AI that it began with: in its own conversation, with the model and the effort that it
had there. Nothing is sent. Its next message brings what the person wrote meanwhile, the answers, and what the tools read and wrote, or
the whole chat where its conversation is gone. So its company gets that too, also what was written to a model of the person's own. It
works before the limit is over too, and then the next message can be passed on again. "Nothing asks" ends with it, and so does a
review or a fix that the first AI cannot do. What a phone signed for the other AI and is still on its way counts no more, as at the
takeover. While an answer runs it is refused. Done twice, it does no harm.

A paired phone can do it with `POST /app/v1/sessions/:id/back` where it may write to the chat, so never in a review. That needs no
signature either, because the first AI had the chat already, and asks.

monad never does this by itself. Another harness cannot be chosen for a chat otherwise, as before. Where somebody stands in, the
refusal says how to go back.

## The choices that can still change

The owner can still decide each of these otherwise:

- **Somebody is added at the computer alone,** also from a terminal on a phone, but by no button in the app.
- **No going back by itself,** also where the vendor said when its limit is over.
- **The next one always asks,** where nothing asked before too. Whoever sleeps through a limit finds a question in the morning and
  not the work.
- **The sizes of the record.** 60,000 characters are some 15,000 tokens of English text, which stay in the new conversation.
  Nobody measured how much better an AI goes on with more.
- **A model with less than about 18,000 tokens is passed over for long chats.** A shorter record would let it in, and it would
  know less.

## What it does not do

- **Nobody goes on while the account can still pay beside its plan:** with Claude while paid extra usage is on and not used up, and with
  Codex while there are credits beside the ChatGPT plan. No limit is reported then, and the person pays. Neither was seen: both follow
  from what was read in the vendors' programs. `monad next` says it of both, and that with an API key nobody goes on for either.
- **Not every used-up plan in opencode counts.** MEASURED: opencode has one error (`provider.quota`) for a key without money and for a used-up
  plan, one form of ChatGPT's among them, and it came without a time. Only a wait of more than five minutes makes a limit of it, and
  otherwise the chat stops. What the servers of GitHub Copilot and xAI send was not seen. `monad next` says this too.
- It does not know that two programs use one plan. Codex and opencode with the same ChatGPT account reach their limit together,
  and the second one says so after its first try.
- It does not take another model of Claude's where only the week of one model is used up. The next on the list goes on.
- A limit that comes while no answer runs moves nothing. The next message meets it.
- It shows no percentages of a plan, and tells nobody when the first AI can work again.
- It does not stop a command that detached itself.
- It sends no picture and no text file of an earlier message again.
- The app shows nothing of it yet but the line in the chat. monadd has the rest for a phone: the requests for the list and for the way back,
  and `standsIn` in a session's summary, which says who stands in for whom and until when (record 0014). Nobody is put on the list by a phone.

## What gets worse

- **More companies get a chat,** each with what the others did and read in it. A person agrees to that once for all chats to come,
  and not for each chat, as in record 0017.
- **A program that runs as the user can write such a list into the database,** or type the word in a terminal. That is as with the
  rights of record 0018 ("What remains").
- **The work can be worse.** The next AI knows what was done and not why, reads files again, and can be a much smaller model.
- **The message that failed stays in the vendor's conversation.** MEASURED with all three. After a return the vendor sends it once
  more, before the next one. So the record says first whether it was answered.
- **An older monadd on the same database** goes on with whoever has the chat, brings no record, and has no way back. So before going
  to an older one wait until the limit of the first AI is over, run `monad back` and send a message: only with that it hears what was done
  meanwhile. While the limit holds still, that message is passed on again, or fails where there is no list.
- The first message after a takeover takes longer: the look at the next AI, the end of the first and the start of the next, and
  the record as input.

## Not measured

- What the vendors' real servers send at a limit: the first real one will show it, and monadd's line in the log is for that.
- Paid extra usage of Claude, in use and used up, credits beside a ChatGPT plan, and limits of an organization: read in the programs,
  and not seen.
- What real models make of the record: 60,000 characters with each vendor, 24,000 with a local model of 32,768 tokens, and whether
  a model follows an order that stands in it as somebody's words.
- How often the search for passwords takes out something that is none.
- A conversation that is opened again days after its limit.
- A takeover by or from the real opencode: its limit was measured, and the change with a stand-in for it. The real Claude Code,
  Codex, Claude Code on a local model and monad's own loop have gone on.
- Windows and Linux: what was measured with the real programs was measured on a Mac.

## What was rejected

- **A new chat for the next AI,** with the record as its first message. The person would have two, and the queue, the questions
  and the phone would stay with the wrong one.
- **The vendor's own conversation for the next AI.** Each has a form of its own, and Claude Code signs the thoughts in it.
- **A summary by a model.** The one that knows the chat is at its limit, and nobody could check what another one left out.
- **A new kind of event, or `options_changed`.** An app of today would leave out the first, and show the second as a choice that
  somebody made.
- **The change written first and taken back if the next AI does not start.** A crash in between would leave a chat with somebody
  who never had its message.
- **To ask in the chat before each takeover.** The person is often away just then. That is why the list has the agreement.
- **A request to monadd, or a button on the phone, that adds somebody.** See "The list".
- **To end all processes of the first AI's group.** Its adapter is in monadd's own, and what a command detached can be the
  person's server.
- **Claude Code's own setting to wait and go on** (`autoContinueAtUsageLimit`). MEASURED: it did nothing. monad sets it to false
  while there is a list, so that no later version goes on beside the next AI.

## Tests

`packages/backends/test/acp-client.test.ts` (what is a limit and what is none, with Claude's errors as its real adapter sent
them), `codex/codex-life.test.ts` and `opencode/opencode-sessions.test.ts` (the same with the real programs),
`next-at-limit.test.ts` there (with the real programs: Codex goes on for Claude Code and Claude Code on a local model for Codex,
the way back, a conversation that is gone, a limit that still holds), `native/goes-on.test.ts` (monad's own loop, its sizes, a
server that refuses the chat for its length), `packages/engine/test/next-at-limit.test.ts` (every step above, with a Stop, a
close, another mode and a crash in each, and the way back), `next-tables.test.ts` (the list, who has the chat, an older monadd),
`story.test.ts` and `handovers.test.ts` (the record: each vendor's log, forged lines, secrets, sizes, random logs),
`next-record.test.ts` (when it is sent, and when not), `apps/daemon/test/next.test.ts` (the sentences, the marks, which chats, the
routes), `app-next.test.ts` (the phone's requests, each of `next-examples.json` against its answer), `next-monadd.test.ts` (a whole monadd
with the real Claude Code and Codex, also one that is killed before and after the chat changes hands), `apps/cli/test/next.test.ts` and
`back.test.ts` (the commands, also with a real monadd), `packages/protocol/test/next-examples.test.ts` (the shapes, and that the builds 7 and
8 of the app can read the log).
