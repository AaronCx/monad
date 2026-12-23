# 0018: Who says yes in a session: a person, or nothing asks

Date: 2026-12-23
Status: accepted, and built on the computer, the phone's requests with it (`modes-v1`). The app has no screen for it yet.
Context: every interactive session asks a person before each command, each change of a file and each foreign tool (records
0007 and 0014). The owner wants that to stay the usual way, and beside it sessions in which nothing asks.

## Question

How can a session do its work with no question at all, so that only its owner can choose that, so that it is one session and
not a setting, and so that nobody is ever told that such a session asks?

## A field of its own, beside the mode

A session has `permissions`: `ask`, `auto` or `skip`.

- `ask`: a person says yes. Every session starts like that, and every one that the computer starts stays like that.
- `skip`: nothing asks. monad itself says yes.
- `auto`: Claude Code decides for itself what to ask about. The word is there, and every way to choose it answers `The mode in
  which the agent decides by itself is not available yet.`

It is not a fourth `mode`. `interactive`, `review` and `fix` say what a session is for, and many rules compare them; a new
one there would have missed some of them, on the side where nothing asks. A field that is missing, or has a word that this
monad does not know, reads as `ask`.

It stands in the session's row (`sessions.permissions`, with the phone that chose it and the monadd in which it did), and each
change is an event in the session's log, `permissions_changed`, with `from`, `to`, `by`, `reason` and a sentence for people,
written in one step with the row.

## Skip is monad's own yes

The vendor never learns of it. Claude Code stays in its normal mode with monad's rules on top (record 0007), and asks monad about
each call, as ever. monad answers `allow_once` and writes `by: "policy:skip"` to each. The vendor's own way to skip all
questions (`bypassPermissions`) stays removed. So

- the log has every command, every change and every foreign tool of such a session, as in any other;
- it can end at once, also in the middle of an answer, with nothing to switch at the vendor;
- it is the same for monad's own loop, which asks through the same policy.

A question that offers no yes for one time is cancelled, never answered with one that lasts. The plan of Claude Code is
approved with the choice that leads back to its normal mode. What was refused without a question stays refused: a message that
the vendor would act on by itself, a plugin, the user's deny rules, a run of monad's checks whose commands changed since the
yes.

**What it means.** Such a session can do what the account of the person can do on this computer. It can read any file of theirs
and send it away, and it can change monad's own files, its database and its log among them. So its log is a help, and no
proof against it. And what it did outlives it: a changed file, a hook in the repository, a line in `CLAUDE.md`, a program that it
started. The sentences for people say so, and none promises that something is taken back.

## Which sessions

Only an interactive session without a pull request, in the folder itself that is registered on the computer, whose kind of trust is
`trusted`. `whyItAsks` in `packages/engine/src/permissions.ts` is the one function that says it. It can be asked before a session
is made. What the session is comes first, and the phone last, so that nobody is sent to the computer for nothing.

| Reason | When | The sentence |
|---|---|---|
| `not_available` | `auto`, always | The mode in which the agent decides by itself is not available yet. |
| `review` | a review | A review asks for nothing and changes nothing. It stays that way. |
| `fix` | fix mode | Fix mode has rules of its own for what it does without a question. |
| `pull_request` | an interactive session on a pull request | Work on a pull request always asks. |
| `mixed` | a mixed session | A mixed session always asks. |
| `chat` | a plain chat | A plain chat always asks. This is only possible in the project's own folder. |
| `own_copy` | a copy that monad made | A session in a copy that monad made always asks. This is only possible in the project's own folder. |
| `picked_folder` | a folder of an area | A session in a folder that was picked on a phone always asks. This is only possible in a folder that is registered on the computer. |
| `not_trusted` | any other that is not `trusted` | This session always asks: monad does not know whose code is in its folder. |
| `not_registered` | the folder is not on the list, or is not what it was | This is only possible in a folder that is registered on the computer: monad project add <folder>. |
| `allow_on_computer` | this phone may not | The computer does not allow this phone that yet. Type there once: monad permissions allow skip |

A copy would be the better place for work without questions, and it is refused all the same: it is no border. A session in it
can write to every other folder too, and a rule that says "only in a copy" would promise what it does not hold.

## Which phones

**The computer names phones, and allows nothing in general.** `monad permissions allow skip` lists the phones that are paired at
that moment, says what it means, and takes the word `ALLOW`. The table `app_may_skip` then has the id of each with its approval
key. A phone that is paired later is not on it, until a person does this again. A phone that is revoked, or that removes itself,
loses it, and pairing it again makes another phone. This is because the daemon token is not a person: every program of the
user can read it, open a pairing with it, confirm the six digits itself and call its own key whatever it likes. With one
switch for the whole computer, such a program could have started a session without questions, with no phone and no
fingerprint. That was tried on a real monadd before any of this was built.

monadd has no request that allows it. The command writes into monad's database itself, and then asks monadd whether it sees
that. It has no flag that types the word, and says no without a terminal.

**What remains.** A program that runs as the user can write into that database as well, or open a terminal and type the word in it. No
rule of monad's stands against a program that has the same rights as monad. What this does stop is one that only has the token. And
since a message needs a signature of its own (below), a row that somebody wrote there runs nothing by itself.

## When monad says yes

`SessionManager.answersItself` decides it at every question. All of this has to be so at that moment:

- an answer to a message runs, the message left monad, and nobody pressed Stop;
- the message was signed, and its signature covered `skip`;
- the phone that sent it may still choose that;
- the session still has `skip`, a phone chose it in this same monadd, and all of the table above still holds;
- neither the session nor monadd is closing.

At every other moment the question goes to a person. Claude Code goes on by itself more often than one thinks: when a command
ends that it had left in the background, it starts to work again with no message from anybody, and then what it wants to do
is a question on the phone. A question that was open as the phone chose `skip` stays a person's, and so does one of a session that
another monadd serves.

While an answer runs, nothing can switch to `skip`: nobody chose it for what that answer does. The session must rest, which
is `turn_running` at the door.

## Which messages

One check for all of them, `SessionManager.keepsBack`, which runs in the step in which a message leaves: in such a session it
leaves only when its signature covered the mode that holds now, and its phone may choose that.

| The message | What becomes of it |
|---|---|
| of a phone, signed for `skip` | starts, or waits its turn |
| of a phone, signed without it | refused: `permissions_changed` |
| of a phone, not signed | refused: `signature_required` |
| of a phone that may not | refused with `allow_on_computer` |
| the words with a denial | the signature covered the question and not the mode, so they count as `ask`: they wait, and the queue is held |
| one that waited since before | is not sent, goes back to the front of the queue, and the log says why |
| signed for `skip`, in a session that asks by now | starts, and a person is asked about all that it does |
| of the command line, an editor (ACP) or the control API | refused: `Nothing asks in this session, so it takes messages only from the phone. To go on here: monad permissions ask <id>` |

A waiting message keeps the mode that it was signed for, in the queue and over a restart.

## At the phone

Capability `modes-v1`. **The word stands in the address**, and so in the third line of the text that the approval key signs (record
0014, "Signed requests"), which has no line of its own for it and needs none. Absent means `ask`. A monadd from before knows no
parameter there and refuses the request with 400 `invalid_request`, so it never starts a session that asks for a person who
signed for one that does not.

| Request | Signed | What it does |
|---|---|---|
| `POST /app/v1/sessions?permissions=skip` | always | a start; nothing asks from its first message on |
| `POST /app/v1/sessions/:id/prompt?permissions=skip` | always | a message for a session in which nothing asks. Where the session asks by now it goes too, and a person is asked |
| `POST /app/v1/sessions/:id/asking?permissions=skip`, body `{}` | always | the session stops asking, between two answers. Where it has already, nothing changes |
| `POST /app/v1/sessions/:id/ask-again`, body `{}` | never | the session asks again (below) |

The first, third and fourth answer the session's summary, the second what every message gets, `{"id", "state"}`. With `auto` in
its place a start and `asking` are `permissions_refused`. `packages/protocol/src/modes-examples.json` has an example of each, with
what is signed, and is what both sides test against.

| Refusal | When |
|---|---|
| 403 `permissions_refused` | it cannot be so in that session or for that phone. `reason` has a word of the table above, `message` its sentence |
| 409 `permissions_changed` | the message was signed for a session that asks more than this one does |
| 409 `turn_running` | `asking` while an answer runs |
| 409 `prompt_id_reused` | the same start once more with another word: the word belongs to what was asked for |
| 401 `signature_required`, `signature_invalid`, `nonce_refused` | no signature on a message, one for another request, another session or another phone, and one whose number is spent |

- **A start** is judged before anything is made, so a refused one leaves nothing behind. Only where the folder turns out not to be
  the person's own once the session is there, because a pull request was looked at in it, that session is closed. It chooses in the step in which the
  agent begins to start. That can take a minute, every list says so meanwhile, and a person who has it ask again in that
  minute is not overruled by the end of the start: the first message then goes, and what it wants to do is a question. A
  repeat of the start, which a phone sends when no answer came, gives the session as it is by then and never chooses again.
- **What is said of a session.** Its summary has `permissions`, with `permissionsBy` (`{"deviceId", "name"}`, the phone) and
  `permissionsUntil` (the time at which it asks again by itself, absent while an answer runs), and `signsMessages` is true. **Its
  `mode` has the word `skip` too.** An app that does not know `permissions` shows `mode`: `interactive` as "Asks", and a word that it
  does not know as it is. The app in this source tree knows the field, says "Nothing asks", and knows nothing of the
  requests above. Either reads the list and the log as before, cannot send a message there, and is told why by
  `signature_required`. It can stop an answer, and answer the questions that there are.
- **What a phone can choose.** Each backend in the machine's answer and the options of each session have `permissions`:
  the three words, whether this phone can choose each, and `reason` and `message` where not. An app reads that before it
  shows a choice, and need not know the rules.
- **The queue** with `?signatures=true` says of each message which word it was signed for.
- **The audit** has `permissions` in `session_started`, and `permissions_refused` with the session, the word that was wanted and why:
  for each refusal of the table but `turn_running` and `prompt_id_reused`, also for a signature that did not hold, and at most
  ten a minute for one phone, because the request key alone can send them.

## When it ends

By itself, or because somebody wants it. From then on the session asks, from the next question on.

| `reason` | When | The sentence in the log |
|---|---|---|
| `person` | somebody at the computer or on any paired phone wants it to ask | From now on this session asks. What it has already started goes on. |
| `hour` | an hour without a message, counted from the end of the last answer. An answer that runs is never cut | One hour without a message. This session asks again. |
| `restart` | its monadd is gone, ended well or not | monad was restarted. This session asks again. |
| `computer` | the phone lost the right or its pairing, or the folder left its list, at once | The computer does not allow it any more. This session asks again. What it has already started goes on. |
| `mode` | a switch to review or fix begins, also one that fails | The mode of this session is being switched. It asks again. What it has already started goes on. |
| `closed` | the session is closed | This session was closed. When it is opened again, it asks. |

And as it begins, with `person`: `Nothing asks in this session from now on. Only this session: what it changes stays, also for later
sessions, and commands that it has started can go on after it asks again.`

- **To ask again is the safe side.** It needs no fingerprint and works at any moment, from every paired phone. Before it does
  anything it drops every one-time number that is open, of all phones: a signed request for `skip` that got stuck on its way
  would else arrive later and undo it. Also where the session asks already. A question that was open gets a new number as a
  phone reads it again. It is never counted and needs no right to write in the session: nothing may be in its way. So any
  paired phone can take the open numbers of the others whenever it wants, and they sign once more.
- **The hour** is a timer and is checked at every message and question too, so that one that passed while the computer slept
  counts.
- **Two monadds on one database** (record 0014, "Writing"). The row names the process in which it was chosen and the lock file
  that this one holds, as a turn does. A monadd that starts ends it only where that lock is free, or, where there is none,
  no such process runs. So one that starts beside another changes nothing there. Only the monadd that is named says yes. "Ask
  again" in either of them counts in both.
- **An idle vendor** ends after 30 minutes as before, and comes back with the next message. That ends nothing here.

## At the computer

| Command | What it does |
|---|---|
| `monad permissions` | the phones that may, and the sessions in which nothing asks, with their phone and when they ask again |
| `monad permissions allow skip` | lets the phones that are paired now |
| `monad permissions forbid skip` | takes it from all of them, and every session asks again at once |
| `monad permissions ask <session>` | one session asks again |
| `monad ls` | shows `skip` in place of `interactive` |

| Request on the control API | Answer |
|---|---|
| `GET /v1/app/permissions` | `{"phones": [...], "sessions": [{"id", "title", "permissions", "by", "until"?}]}`; `until` is absent while an answer runs |
| `DELETE /v1/app/permissions/skip` | `{"phones": [...], "sessions": 1}`: who had it, and how many sessions ask again |
| `POST /v1/sessions/<id>/permissions` with `{"permissions": "ask"}` | `{"changed": true}`, false where it asked already |
| the same with `skip` | 403 `phone_only`: `Only a phone can choose that nothing asks in a session, with its approval key. Here a session can only be made to ask again.` |
| the same with `auto` | 403 `not_available` |

The audit has `skip_allowed` and `skip_forbidden` for each phone, and `permissions_changed` for each change in a session.

## What was rejected

- **The vendor's own mode without questions.** monad would hear of nothing, and could not end it in the middle of an answer.
- **One switch for the whole computer.** See "Which phones".
- **A second phone allowed by the signature of the first.** It is a good way, and it is left for later.
- **A request for `allow`.** It would give a program with the token what this keeps from it.
- **A yes for as long as the session has `skip`.** It would answer for a person who pressed Stop, and for one who is asleep.
- **A setting that every new session starts with.** Asking is what happens when nobody chose.
- **`skip` in a copy only.** See "Which sessions".
- **An eighth line in the signed text.** Every phone signs seven, and the address is one of them.
- **Only the new field in the summary, and `mode` as it was.** Every app of before would then have said that such a session asks.

## What this does not cover

- What a session did while nothing asked. There is no list of it but the log, and nothing takes it back.
- Other sessions that read what it wrote. A later session in that folder follows a `CLAUDE.md` that this one changed.
- A command that ends in the middle of the next answer and makes Claude go on by itself: what it does then counts as that answer.
- What needs no signature elsewhere needs none here: every paired phone can stop an answer, close the session, choose its
  model and take a waiting message back.
- An older monad on the same database. It does not know the field, so every session asks there. It does not know the event
  either, and cannot open a session that has one in its log.
- `monad exec --policy sandbox`, which is another thing: one run in a container that is thrown away, with no session in monadd (record
  0010). It works as before.

## Tests

`packages/engine/test/permissions.test.ts` (which sessions, which phones, when monad says yes, every message, every end, two
monadds with real locks and one that is killed), `apps/daemon/test/app-permissions.test.ts` (the door: the computer's requests; the
phone's, with every refusal, repeats, a start that somebody has ask meanwhile, the one-time numbers, the queue, the audit; a phone
that does not know of it; the words of a denial; and every request of `modes-examples.json` against its answer),
`app-permissions-monadd.test.ts` (a real monadd: a program that pairs itself, one that writes into the database, a kill and a new
start; and a phone that begins a session in monad's own loop, whose files are real ones, another phone that has it ask in the
middle of the answer, and requests that were signed before that), `packages/protocol/test/app-modes.test.ts` (the shapes, and that the
examples are what they say), `checks-question.test.ts` (a run
of monad's checks), `packages/backends/test/vendor-asks.test.ts` (the pinned Claude Code against a fake model: every call that acts,
and what it does by itself after an answer), `native/nothing-asks.test.ts` (monad's own loop), `apps/cli/test/permissions.test.ts`
(the commands, a real monadd among them).
