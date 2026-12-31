# 0024: Pictures in a message from the phone

Date: 2026-12-30
Status: accepted. The computer's side is built (`photos-v1`), and the app uses it (`ios/README.md`, "Photos in a message"). No iPhone has used it yet.
Context: a person who is not at the computer photographs a screen, a drawing or an error, and wants to ask about it. Until now a phone's message was
text alone.

## Question

How does a picture get from the phone to the agent, where does it stay, and what holds of all that holds for a message?

## Decision

The phone sends each picture alone, and the message names it by the SHA-256 of its bytes. The log of the session has that name and never the bytes. They
are in a folder of monad's, for a while and not for good.

### The two routes

- `POST /app/v1/attachments`: the body is the picture itself, at most 1,500,000 bytes (`ATTACHMENT_MAX_BYTES`), sealed like every body. The answer is
  `{"sha256","kind":"image/jpeg","size"}`. The same bytes again get the same answer and are kept once, so a phone on a bad line may repeat it without asking anybody.
- `POST /app/v1/attachments/read` with `{"sha256"}`: the picture as it was sent, sealed and signed like every answer, or `not_found` where it is gone. It is a POST like
  the search: whoever passes requests on sees their address, and could tell by a hash there that the same picture is looked at again, or that it is one that he has.
  Every paired phone can read every picture whose hash it knows, as it can read every session.

**A whole JPEG and nothing else.** The phone makes a JPEG of whatever a person picks: its longest edge 2,000 points, the quality lowered until it fits, and nothing in it of what the
camera wrote about place, time and device. monadd looks at the first three bytes (`ff d8 ff`) and the last two (`ff d9`), and refuses everything else with `attachment_refused` (415). It never decodes one. The end is what
matters: half a picture is what a line that broke leaves, and neither opencode nor a model's server takes one ("What gets worse").

**The limit** is opencode's: with ten million bytes of base64 in one message it goes on, and with a little more it does not (measured with 2.6.7: five pictures of 1,500 KiB work, five of
1,600 KiB do not). So a message has at most five, of 1,500,000 bytes each. One needs 0.4 Mbit/s to be there in the 30 seconds that a body has.

### The store

`$MONAD_HOME/attachments`, a file for each picture with its hash as the name, mode 0600, written beside its place and moved there (`createOwnFile`). The folder is all there is:
the size and the age are the file's own, and there is no table. It holds two billion bytes at most, and an upload for which there is no room removes the oldest first. A message that names a picture makes it new again.

- Two uploads of the same picture are one file. What a crash left half written has another name, and goes with a later upload.
- A picture is read only from an ordinary file whose bytes have the hash of its name. So a link that somebody put there leads nowhere, and half a file is none. The next upload of that picture takes its place.
- monad removes only what has such a name. Another file in the folder stays.
- `monad gc` does not touch it. Which phone may see which picture is not written down, because every phone reads every session.

So a picture can be gone while the log still tells of it. That is the price of a store that nobody has to look after, and every place says it in words (below).

### The message

`attachments` in a message, and in the first one of a start: one to five of `{"sha256","name"}`, none twice, and not there without any. `text` may be empty beside a picture, and only there; one of blanks alone is taken for empty there. The name is
for people: monad's rule for a name that is shown (no controls, nothing invisible, no other direction), at most 120 letters, and never a path.

- **What a repeat is.** The hash that knows a message again covers its pictures, in their order: the same id with other ones is `prompt_id_reused`. The hash of a message without pictures is what it was. A repeat does
  not need the pictures to be there still.
- **A picture that is not there** is `attachment_missing` (409): "A picture of this message is not on the computer any more. Send it again." monadd looks before it makes anything: at a start before the folder, and once more when git has made
  a copy, because a refusal after the session was made is kept for that id. So the same request goes through once the picture is there. The app says it and waits for a tap: a start is always signed, and nobody is
  asked for a fingerprint without having done something.
- **What is signed.** The request key signs every request with the hash of its body, and that names the pictures. The approval key does the same where a message is signed (a start, fix mode, where nothing asks, a picked folder without git), and not in an ordinary chat that asks,
  as for its words (record 0014, "Signed requests").
- **The rules of a message are the same**: who may write, what waits and is judged again, what is taken back or put back. A waiting message has `attachments` in the queue, each with `kind` and `size` too.
- Mixed sessions (record 0015) stay text only.

**Pictures first, the words last**, in the log and to the agent. Claude Code takes a message for a command by its last block: with a picture behind it `/compact` was words, and the person heard nothing of that. With the picture in
front of it, it runs. opencode refuses a `/compact` with anything beside it, as before (record 0021).

### In the log and to the agent

The prompt event has one block `{"type":"resource_link","uri":"monad-attachment:<sha256>","name","mimeType":"image/jpeg","size"}` for each picture, and behind them the text, if there is one. A picture in the event itself would
make one of two million letters, and every phone that opens the chat would load it again.

`Attachments.forAgent` puts the bytes in, and it is the one place that does: as the message goes to the agent, behind every check. One that went since then becomes `[The picture Photo 1.jpg is not on the computer any more.]`, and the
turn goes on.

- **A title** is made of words. A session that begins with pictures alone has none until a message has words, and until the first answer its last line is their names.
- **The search** finds the words beside a picture, and neither its name nor its hash.
- **The terminal** shows `[picture Photo 1.jpg, 412 KB]`.

### Which models see

`seesPictures`, on an entry of the machine's list, on a model, where it differs, and in a session's options for what the session runs on now. Not there means that monad does not know it, and then the app offers no picture.
No code refuses one for that reason: a message can wait while the session goes to another model, and each harness has a sentence of its own for a model that cannot see.

- **Claude Code**: yes, every model that it offers. It makes a large one smaller by itself, and keeps a copy of each in its own temporary folder, which only the person's account can read.
- **opencode**: by model, as its own list says it (`capabilities.input`). A model that cannot see gets a sentence of opencode's.
- **Codex**: yes, every model in the list that the pinned version carries (`input_modalities`, a test reads it). monad's gate lets a picture through only as a JPEG in the message itself (record 0019).
- **monad's own loop**: by model, where its server or the file says it (record 0017, "Pictures"). Each of its models is an entry of its own, so the word is there. A request has the ten newest pictures of
  the chat at the most. For any other model `[A picture was here. This model cannot see pictures.]` stands in the place of each.

## What gets worse

- Up to 2 GB more on the disk, with whatever people photograph. Whoever can read the person's files can read them, as the log.
- **An older monadd on the same database** sends a message that waited without its pictures, because it does not know the column. One that has only pictures goes out as an empty text. A
  session's log that has pictures it shows as links. The README says so under "Before you go back to an older monad".
- A picture lasts only as long as there is room. An old chat can lose what it was about.
- A message with photos needs longer until it is out, and the app has to stay open meanwhile. Photos of a message that was taken back before it went out stay on the computer until their room is
  needed: there is no request that deletes them.
- **A picture that the model's server refuses ends a chat with opencode or Codex.** monad sees the beginning and the end of a picture, and nothing of what is broken between them or of what a server does not want. Both send
  the whole chat again with every message, so every later answer fails too, and monad cannot take a picture out of it. Nothing says for certain that it was the picture. So where an answer fails in a chat that has one,
  the log says that too: "If it was a picture, start a new chat: this one sends it again with every message." It says so only until the model has answered since the last picture came, because then it takes them. Claude Code takes such a picture out by itself and answers (seen with the pinned version).
  monad's own loop makes its requests itself, so it sends the message again without pictures (record 0017, "Pictures").
- opencode looks at each picture before it takes a message. One that it cannot read goes to no model, and the chat goes on: "opencode could not read a picture of this message. Send it without that one."
  Codex hands on one that is cut off or damaged in the middle, and puts words in the place of one of which it can read nothing.

## Considered

- **The picture in the message itself**: five photos are 10 MB in one request, which has to come again whole after a line that broke, and every one is in the log for good.
- **A table of which session has which picture**, with an end after 24 hours and a rule for `monad gc`: it protects nothing, because every phone reads every session, and a full store then needs a person at the computer.
- **`attachments_full`**, a refusal when there is no room: nobody who is out can do anything about it.
- **`GET` with the hash in the path**: see above.
- **Looking at width and height**: the phone makes the picture, so they cannot be too large, and nobody reads them.

## Tests

- `packages/engine/test/attachments.test.ts`: the store (twice, half a file, a link, a folder in the place, what a crash left, the oldest first, what a message makes new) and a message with pictures through the session manager: the log, the agent, the queue, a repeat, one that
  went while its message waited, titles and search, a database from before.
- `apps/daemon/test/app-writing.test.ts`: the routes, starts and messages through the door. `app-home.test.ts`: five pictures of the largest size one after the other and all at once, on both ways to the computer.
- `packages/backends/test/vendor-pictures.test.ts` and `opencode/opencode-sessions.test.ts`: five of the largest with the real Claude Code and the pinned opencode against made-up models, and `/compact` with a picture. The second also has a picture that opencode cannot read, and one that the model's server refuses.
- `packages/backends/test/codex/`: what the gate lets through and what not (`gate.test.ts`), five of the largest with the pinned Codex, an address of the web that nobody fetches, a picture that is still in the conversation after a restart, and one that the model's server refuses.
- `packages/backends/test/native/pictures.test.ts`: monad's own loop with fake servers that refuse what the real ones refuse, and `app-providers-monadd.test.ts`: from a phone to the model of an Ollama and on to one that cannot see.
- `packages/protocol/src/photos-examples.json` has the requests and their answers for the app's tests. `apps/daemon/test/app-photos-examples.test.ts` plays them against a real monadd.
- Not tried: a real model, an iPhone, and a line as slow as one on the go.
