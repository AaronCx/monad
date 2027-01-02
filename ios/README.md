# monad for iPhone

This development build targets iPhone on iOS 27.1 or later. It connects to a paired computer's
`monadd` app API over Tailscale, straight to it [in the same network](#at-home-and-on-the-go), or
[through a relay of your own](#through-a-relay-of-your-own).
See [the pairing design](../docs/decisions/0014-app-door.md).

Phone and computer prove themselves to each other in every request and answer, and there is no token.
[Record 0014](../docs/decisions/0014-app-door.md#proof-on-both-sides) says how. One real iPhone has been
paired so far, on 2026-12-26, and a session with Claude Code was started from it. Everything else was tried in
simulators, with keys in software.

The project's settings and upload script come from the read-only October app (PR #33).

These instructions describe the source tree. Physical pairing, live providers and distribution
still need separate verification. For a local preview without a computer or account, use the
[Debug demo](#build-and-test).

## Pair a computer

1. Follow the [host pairing steps](../README.md#pairing-a-phone) on the computer. Keep the
   pairing link private. On a physical phone the app requires a signed build, a Secure Enclave,
   a passcode and enrolled biometrics.
2. In **Add a computer**, scan the code or tap **Paste the link instead**, paste it and choose
   **Continue**. The code on the computer's own screen is the safe way. A link that came through
   a chat can have been changed. A computer that is not in Tailscale has a code and no link.
3. The phone shows whom you are pairing with, and six digits. Type them on the computer. Then the
   computer shows four digits. Type those on the phone and tap **Continue**. Take them from that
   terminal and from nowhere else. You have three tries.
4. Confirm with Face ID or Touch ID and choose **Show the sessions**. Add another computer from
   **Settings**.

**Pairing without Tailscale.** The phone and the computer have to be in the same network, such as your Wi-Fi at home.
Run `monad device expose --home` on the computer first, then `monad device pair`, and scan the code with the camera.
iOS asks once whether monad may use the local network. Allow it, because the computer is there. Such a code works only
in front of the camera. A pasted one is not taken, because a link can have come from anybody.

At home the phone names the computer by its address, and that address stands below the code on the computer too.
Compare the two. When the code has a name in Tailscale as well, the phone shows it and says that nobody checked it.
Only an answer through Tailscale shows that such a name is true. Until somebody has answered, also after the app was
started again, the phone names every place that the code leads to.

When the phone says that no answer came, look first whether it is in the same network. A guest network or the firewall of
the computer can be in the way. Then look at the computer: the code has to be there still, and below it stand the
addresses for which the code had no room. Once you have confirmed with Face ID or Touch ID, it can be gone because the
computer has the phone already. Then make no new one: back in the network, the phone goes on by itself. A VPN into your
network at home is not enough. Where iOS keeps monad out of the local network the phone says that, with a button to
Settings, and goes on once it is allowed.

**Pairing through Tailscale.** After `monad device expose` on the computer, and with Tailscale on and signed in at both,
the phone can be anywhere, and there is a link to paste.

A code works for five minutes. A pairing that began goes on when its screen is closed, and after
the app was ended. A computer that is paired already stays as it is until the new pairing is done.

**When a code ended,** the phone says why and is ready for the next one. It does not take the same
code again.

| What the phone says | What to do |
|---|---|
| The code is too old, or the computer ended the pairing | Run `monad device pair` again. The six digits can be wrong twice, and the third time ends the code |
| The three tries for the four digits are used up, or you tapped **The computer shows no code** | Look at the computer. If it still shows four digits, press Ctrl-C there and make a new code: most likely they were mistyped. If it says that the pairing ended, make a new code. If it never showed four, and above all if it did not take the right six, the link may have been changed on its way: scan the new code from the computer's own screen |
| The answer did not come from your computer | The link may have been changed. Scan a new code from the computer's own screen |
| Another device used the code first, or this phone in an earlier try | Look at the computer before you make a new code, because that ends what the other device began |
| The code does not work | Make a new one. If that does not work either, check that Tailscale on the phone is signed in with your account |
| The computer does not know the code any more | Make a new one, and leave `monad device pair` running until the phone is paired |
| The code says that it is the one from before, and it is not the same | One of the two was changed on its way. Make a new code and scan it from the computer's own screen |
| The computer removed this phone | Make a new code if you want to pair it |
| The phone lost the pairing, or its key for it | Make a new code |

**While it pairs,** the phone tries again by itself when nothing answers, when `monadd` is not running
and when something else answers at the address. It waits for a tap when it would only hear the same
again: the clocks differ by more than a minute, or the computer does not take the phone's Tailscale
account. When the answer to your confirmation is lost, the computer may have paired the phone. The phone
goes on asking and says so after the five minutes, and `monad device list` on the computer shows whether
it is there. If you scan another code then, take that entry off with `monad device revoke`.

**When the phone knows the computer already,** it asks before anything else happens. A new pairing takes the place
of the old one, and what the phone has saved stays. The computer's own list keeps the old entry until you take it off
with `monad device revoke`. When the code has other keys than the computer had, the phone says that instead and names
each address that the code leads to: if monad was not set up anew there, somebody changed the link on its way, so scan
the code on the computer's own screen. If you pair anyway, what the phone has saved of that computer is deleted when
the pairing is done, also drafts and messages that were not sent. Nothing of it goes to the other one.

**Once it is paired,** the phone says of a computer that

- it cannot be reached: it is off or asleep, Tailscale is off here or there, or its address was taken back with
  `monad device unexpose`. Of one that can be reached without Tailscale at home, the phone says what stood against
  [that way](#at-home-and-on-the-go), and of one with [a relay](#through-a-relay-of-your-own) that this did not
  answer either. Of a computer that can be found only at home it speaks of no Tailscale: on the go it says "can be
  reached only at home", and that is no fault. Where a computer without Tailscale does not answer in a network that could
  be its own, nor through a relay that it has, you can also pair it again, because the router may have given it another
  address, or the phone may have been taken off the list there;
- `monadd` does not answer there: the computer is on, and `monadd` is not running or listens for no phone now. After
  a restart it starts by itself only where `monad daemon install` was run, once somebody has signed in there.
  Otherwise run `monad daemon start`: that changes nothing about the pairing. If it does not help, this phone may have been taken off the list there: pair it again;
- something else answers at its address: whoever it was could not show that it is your computer, and nothing
  that it said is believed or shown. If monad was set up anew there, pair the phone again;
- it removed this phone: the computer said so itself and signed it. That is final. You can still read what is
  saved on the phone, and pair it again;
- this phone has lost its key for it, as after a change of Face ID or Touch ID: pair the phone again. After
  such a change it can still read ordinary sessions until then, write to those where messages are not signed, and
  stop a turn. See [the two keys](#security-and-design-rules).

After a removal and with a lost key only a new pairing helps. In the other cases the phone keeps the pairing and
tries again. Where it cannot know whether something that you sent arrived, it says that. When you revoke the only
phone that is paired, `monadd` stops listening for phones a minute later. That phone hears that it was removed only when
it asks something by then, as it does with the app open. Otherwise it says that the computer cannot be reached, or
that `monadd` does not answer there.

**Deleting the app does not end a pairing.** iOS keeps the Keychain of an app that is deleted. After a new install
the computers are there again, and the app asks who you are if it did before. Drafts and messages that were not sent
are gone. To end a pairing, remove the computer in **Settings** before you delete the app, or run
`monad device revoke` on the computer. On a new iPhone neither the computers nor that question are there: pair again,
and switch the question on again.

## At home and on the go

In the same network as a computer the app can reach it without Tailscale. For that, run
`monad device expose --home` on the computer: it opens a door there for the phones that are paired. No phone is
paired anew. The phone has to hear of it once, through Tailscale or at home. Open **Settings** and leave it open until the line
under the computer says "In the same network, without Tailscale". From then on Tailscale can be off at home, and
on the go everything goes through it as before, or through [a relay](#through-a-relay-of-your-own).
`monad device unexpose --home` closes the door again. A computer with an older `monadd` has no such door. Then nothing
is looked for, and **Settings** has no such line.

**A phone that was paired without Tailscale** finds the computer only at home until it hears of another way. Run
`monad device expose` or `monad device expose --relay <host>:<port>` on the computer, and open **Settings** on the phone
while it is at home. It needs no new pairing. For the first of the two the phone needs Tailscale as well, in the same
Tailscale network. If the router gives the computer another address while the phone is away, the phone looks for its
name in `.local` in a network where it has found it before. When that does not help either, tap **Pair again**, or
give the computer a fixed address in the router. A new router often has a new range of addresses, and that is another
network to the phone: it says "can be reached only at home" there too. Then add the computer once more in **Settings**.

In a house with two routers the line says "Through Tailscale" for as long as Tailscale works. Switch Tailscale off
once to see whether the way at home works.

iOS asks once whether monad may use the local network, the first time that the phone is in one network with such a
computer. After a no everything goes through Tailscale, and a computer that can be found only at home cannot be
reached. **Settings** says so at the computer, with a button to where it can be allowed.

**Settings** also says when the computer named an address in the network of the phone and did not answer there. At
home its firewall may keep the phone out. While **Settings** is open the phone asks the computer for its addresses
again and knocks once more.

**How the way is chosen.** The phone knocks at the addresses of the computer that are in its own network, and looks
whether whoever answers has the key of the pairing. Only then do requests go there, and nothing of one is sent
before that. Without a yes they go through Tailscale after a quarter of a second, or after one second where the
phone was at home right before. Once Tailscale has reached nobody either, they wait up to three seconds for a yes.
The phone looks again when the network changes, when the app comes to the front, when you tap **Try again**, when
the computer names other addresses, and before the request that follows a broken connection. Nothing looks by the
clock, except **Settings** while it is open. Where home is the only way, requests wait for the whole look, and
nothing of what follows goes anywhere else.

A computer that shows its key at home can still bring nothing there, or nothing that is large. What did not come twice
in a row, as a page of a conversation whose time was over, or a stream of news that came no further than its
beginning, the phone asks for through Tailscale. When it does not come that way either, both ways are asked in turn
for that one thing, and all else stays at home, so nothing else fails while Tailscale is off. When it does, everything
goes through Tailscale until the phone has a reason to look again. That Tailscale loses the same thing twice in a row
is one of those.

The other addresses of the computer are asked only when nobody could be reached through Tailscale, or when home is the
only way. Its name in `.local` is asked for only in a network where the phone has found it before, because everybody in a
network hears such a question. A network with the same addresses as the one at home counts as that one.

**When the phone leaves the house** the open conversation goes on from the last event, and nothing is said of it. A
message whose answer was still to come can stand there with "Not sure whether it arrived", as after any connection
that broke. **Again** does not start it twice.

**A lost phone** has to be taken off with `monad device revoke` on each computer. Taken out of the tailnet it
still reaches those that opened their door at home, while it is unlocked and in that network, and those with a relay
from anywhere, while it is unlocked.

No real iPhone has used this way yet. [Decision record 0023](../docs/decisions/0023-home-door.md) has the design of the door.

In the Debug simulator, launch with `-demo YES -home YES`: **Studio** is in the network of the phone, and **Leave
home** takes the phone out of it.

### Through a relay of your own

With a relay the phone reaches the computer on the go without Tailscale, and nobody needs an account. The relay is one
program, `monad relay`, on a machine of yours that can be reached from outside: a small server, or a computer at home
behind a port that your router passes on. `monad relay install <me@server>` on the computer sets one up on a rented
server. For any other machine run `monad device expose --relay <host>:<port>`, which asks, and then prints the line to run
there. [Pairing a phone](../README.md#pairing-a-phone) has both.

The phone hears of it the next time that it reaches the computer. Open **Settings** and leave it open until the line
under the computer names the relay. The phone knows of the relay then, and not yet whether anybody answers there: on the
computer, `monad device list` says whether its line to the relay stands. To try the whole way, switch Wi-Fi and Tailscale off
once and open the app. Nobody pairs through a relay: that goes at home or through Tailscale.
`monad device unexpose --relay` switches the relay off.

At home the phone goes straight to a computer that opened its door there, and asks no relay while that works.
Everywhere else Tailscale is asked first. The relay is asked when Tailscale says no, or says nothing for two seconds,
and both at once where the relay was used last. Of a computer that is not in Tailscale only the relay is asked. The
phone looks again for the same reasons as [above](#at-home-and-on-the-go), and when Tailscale answers then, it takes
over again. Where that part says that something goes through Tailscale, it goes through Tailscale or the relay here.
So in a house with two routers the way at home shows only while neither of the two answers.

Whoever runs the relay sees the addresses of the phone and the computer, a name that is always the same, when they talk
and how much. What they say he cannot read or change. A lost phone is shut out by `monad device revoke`, on every way.

Some networks let only a few ports out. A relay on port 443 gets through more of them, and `monad relay install` takes that
one where it is free. By hand, name it in `expose --relay`, and the line for the other machine has it too. On Linux a port
below 1024 needs more rights than the example gives. Give the relay a name in DNS and not only an IPv4 address: some mobile networks have no IPv4.

No real iPhone has used this way yet. In the Debug simulator, launch with `-demo YES -home YES -relay YES`: **Leave
home** then takes the phone away from Tailscale too, and **Studio** is reached through a relay.

## Ordinary coding sessions

Open **Sessions** to follow or search work across computers. Tap **New session** and enter a
first message in **What should it do?** Choose the computer and [the folder](#the-folder-of-a-session),
then check [what it runs on](#the-model-of-a-session) and the permissions before tapping **Start**.
Above **Start** stands [who gets your message](#the-model-of-a-session). The computer
advertises its ordinary models separately from mixed destinations.

Select a computer before typing in **Search** to keep the query on that computer. **All**
sends it to each online paired computer. Changing the filter clears the query and results.
If a computer removes the phone, its search results disappear. You can still read the ordinary
messages saved on the phone. To go on, pair it again. A computer also refuses a phone that comes through
Tailscale with another account than at the pairing. Sign in with that account again, and the app
goes on by itself. In the same network and through a relay nobody asks for that account, but the app does not change
to a relay for that by itself: Tailscale answers, so it has to be off first. Of a phone that was paired at home no
account is known, so none is compared. The app does not resend a failed message.

Archiving takes a session off the list. Where the session asks a person it does nothing else: its agent goes on, an
open question still waits for an answer, and what you typed and did not send stays on the phone, with its photos and files. The
search finds the session again. [Where not everything asks](#when-a-session-does-not-ask) the computer also has it ask again.

Check the conversation before retrying an uncertain send.
Older messages that did not load while the computer was away are asked for again when it is back.
The demo includes permission cards, changes, usage and in-session model controls.
The host has the routes for permission questions and for the model of a session. In a test the app's code
answered some questions of a real `monadd`, with a stand-in for the agent; no iPhone has yet. The host has the route for
usage too, and the app asks it where a computer says that it has it. Those for changes and plan limits are still
pending, so the app asks no real computer for them yet.

## The model of a session

**Harness** is the program that runs the session, such as Claude Code, Codex or monad's own loop. The sheet of a
new session names them where the computer has more than one, or one on which nothing can be started. That one is
grey, and a tap on it says why in the computer's words. The first of the computer is chosen, or monad's own loop
where that is grey, with its first model that is not paid by use, else its first, and the effort **Default**,
which is the vendor's own. Any other agent you choose yourself: it can be another company, on another bill. What
you chose stays. When the computer does not offer it any more, the sheet says so, and you choose another one before
you can start. An effort that another model does not have is **Default** again, and the app says so where that
model has efforts at all. **Ultracode** is one more effort of Claude Code, where the computer offers it: Claude plans larger tasks as workflows with several
agents, which takes longer and uses many more tokens. The app says that below the efforts, and before a start that it does not go with
**Fix by itself**, with **Claude decides** or with a folder that is not registered. An older
`monadd` names no harness, and all of its models are in one list.

The models of an Ollama that runs on the computer, and of each server without a key that its owner named, are
among them by themselves, and they come and go with that server. A server that has no model for monad is
nothing to choose, however it stands: the computer says what to do there. No event says that the list changed,
so the phone reads it when a screen with it opens and when you pull that down, and once more 2 s later, because
the computer looks meanwhile. A new session looks again also when you tap a grey harness, when you come back from
one of its pages and when you come back to the app, so what you put right at the computer shows there.

**Local model** is Claude Code on a model of an Ollama, LM Studio, llama.cpp or vLLM, in the place of Claude, and no
Claude plan is used for it. The computer lists those that answer now, can use tools and hold enough text for Claude
Code. Such a session has no efforts, no **Fix by itself**, and always asks.

Where the computer says who gets a chat on a model, that stands above the models as a title, such as
"pc, on another computer" or "Anthropic, paid by use", and it stays there while they scroll under it. With very
large letters each model has it below its name. What does not work of it is below them, with the computer's
words for why. A tap on that chooses nothing and looks again.

When a harness has more than eight models, the sheet of a new session shows the chosen one and, as an example,
**All 30 models**. That opens the whole list on a page of its own, and a tap on a model there goes back to the
sheet with it. **Search models** above the list leaves those that have each of your words in the name or the id,
in any order: `opus copilot` finds Claude Opus 5.6 (GitHub Copilot). It does not look at the titles, and it chooses
nothing by itself. What you typed stays until you take a model, or go to another harness or computer.

**Who gets your message** stands right above **Start**, for every AI, and the question of Face ID or Touch ID names
them too. For Claude Code and Codex it is the computer's own sentence, such as "Anthropic gets this message and all
that the session reads." Where something on the computer may lead Claude Code to another address, that sentence
says so. The computer looks at Claude Code only now and then. When its last look is old, or on an older `monadd`,
the app says "Claude Code sends this message and all that the session reads to the company that it is set up with,
usually Anthropic.", and asks again for up to ten seconds. Right before the finger it asks once more. When the
answer names Anthropic, it stands there for a second and the finger follows, but on the page (see below) you read it
first. When it is any other one than you read, nothing is signed, and you read the new one first. For a model of a
server on the computer itself it is what the computer says of that server. Where it says something longer besides,
that stands under the chosen model. When somebody else stands there than you read, a sentence above it says so, and
the button is **Next**.

When the provider is paid by use or runs elsewhere, and on a `monadd` without `details-v1`, the button of the sheet
is **Next** and starts nothing: it opens a page with the computer's words. **Start** is there, once all of them
were on screen. It is the same for every AI where the sentence has no room above the button, as with very large
letters. **Not now** goes back to the sheet, where nothing has changed. What went wrong stands on the sheet once
the page is gone, or on the page when you can try again there. The name of a model alone, also one with `native:`,
says nothing about where it runs.

On an agent such as opencode the model decides **who gets the chat**, so the app marks none by itself. After a
tap on that agent the sheet asks you to choose one, and until then nothing can start. The models stand under who
gets the chat and how that is paid, in the computer's words. What the computer says of the whole list, such as
that it leaves some models out, stands with it. The sentence of your model stands once more right above the place
and **Start**, and the question for your finger has its name. Where there is no room for all of it, or where the
computer says something else since your tap, the button is **Next** and opens the page with it. Here too the phone
reads the sentence once more before it asks for your finger. When you come back to that agent, your model is
marked again, as long as the computer still says the same of it.

Your plan can lack a model of that list, as with GitHub Copilot, and only a start finds that out. The sheet then
says why in the computer's words, with some of the models that your plan has. The list is without that model from
then on, and the reason stays until you choose another one.

**In a conversation** the model stands below the message field, with the effort if it is not **Default**. It is
what the next message runs on. Tap it to choose another one. The harness is the title of that sheet and stays as
it is for the whole session. A choice counts from the next message on, also while a turn runs. The sheet stays
open and shows what came of it. What the computer did not take is said there, or above the message field when
you closed the sheet before the answer came. The phone sends no choice a second time by itself. While you
choose, the list stays as it is, and a tap right after something in it moved does not count. The first row can
be one that you cannot choose: the harness uses its own model, or the model of now is not offered any more. A
tap on it looks again.

A chat on monad's own loop can go to a model of any provider that the computer has. Where the computer wants an
agreement first, the same page as before a start says who gets the whole chat. **Agree for this chat** comes
when all of it was on screen, and asks for a face or a finger. **Not now** leaves everything as it was. The page
cannot be pulled away, and it is there again after you folded the phone. The conversation keeps the sentence that
was agreed to. Where the model is paid by use, **, paid** stands behind its name below the message field. A chat
on any other agent has only the models of that, and the sheet says so where another one can be chosen.

A chat on a **Local model** keeps that model. When the computer wants a new agreement, because the model is on another
server now, the next message waits. A tap on the model opens the same page, and the yes there sends what waits.
While the computer does not offer the model, as when its server is off, the sheet says so, and so does the line above
the message field when a message waits. A tap on the model looks again then. For another one you start a new session.

A chat on an agent such as opencode stays with the one that gets it: another one would get all of it, so the
computer refuses the models of any other. Only at a limit can [another AI go on](../README.md#another-ai-goes-on-at-a-limit)
in it, if you made a list for that at the computer. The sheet shows the marked model under who gets the chat, with its
efforts. More than eight models are on a page there too, with the search. A tap on that page goes back to the
sheet, where you see what came of it. The page cannot be pulled away, and it is there again, with what you typed,
after you folded the phone. When the list lacks the model of the chat, nothing is said of its efforts.

On an older computer and while the computer is away, the model is only text. Each change is a row in the
conversation with who made it, also when that was on another device. The harness and the provider are also in the
sheet that the session ring at the top right opens, and under **Model** who gets the chat, where the model
decides that. It is read anew when that sheet opens, because by then somebody can have signed in at the computer in
another way.

## The folder of a session

**Folder** in a new session has the folders that were used last, and **No folder** for a chat. The one with
the check mark is where the session starts, and it is on screen above **Start** too, with what the agent can
read or change there. A tap on that line goes to the folders.

- **A registered folder** gets a copy of its own on a new branch, unless you switch that off. Only there is fix mode,
  and only with an agent and a model that take it. Where the computer says that one does not, as of Codex, of opencode,
  of a local model in Claude Code and of a model that only talks, **Fix by itself** is not on the sheet, and a session
  asks. When you had chosen it, the app says above **Start** that it went back to **Ask me**, and stays there until you
  choose the fix again.
- **Other folder** leads to what else there is, on a computer with `folders-v1` that names an area:
  `monad project add ~/Developer --area`. In an area a tap on a row only opens it. **Use this folder** takes the one
  whose whole path stands on the page, and only once all of it was on screen. **Read on** shows the rest of a long one.
  The search looks at the names on the page and not into the folders.
- In a folder that is not registered every command, change and web page asks first, and the agent works on your
  files and not on a copy. **More** says what else is so there. When it is no repository, each message to such a
  session [is signed](#waiting-messages), because most agents read all of it without asking. The sheet says so of
  Claude Code, of opencode and of monad's own loop. Codex asks for each read, so there it says only that the folder
  is no repository. An older computer does not say which agent reads, and then the sheet says that some do.

**Start here first** chooses the marked place in each new session with this computer, also a chat. Only this phone
knows it. Without it the registered folder that was used last is chosen, and never one that is not registered.

A page is read once, and again when the computer says that its folders changed or when you pull it down. When a
folder cannot be used any more it stays marked, the line above **Start** says so, and nothing starts until you tap a
place. The phone takes no other one by itself. An older `monadd` has only the registered folders.

## Waiting messages

In an ordinary conversation, tap the session ring at the top right, then **Waiting messages**.
The phone reads that session’s queue from the paired computer. The first message is at the top.
Each row shows the message ID and a preview of up to 200 Unicode scalars with hidden characters
escaped. Long previews may be clipped on screen. Tap **Refresh** to check again.

On a computer advertising `queue-signatures-v1`, **No signature recorded** means the computer
has none on file for this send. This includes older entries without a record. Where messages are
signed, such a message cannot start when it reaches the front. Later messages wait behind it.
Messages are signed in fix mode, in a session [in which not everything asks](#when-a-session-does-not-ask), and
where a session was started from a phone in a folder that is neither registered nor a repository, because most
agents read all that is in it without asking. The computer says of each session whether it is one.
**Signature recorded** applies only to that send and grants no other permission. With only
`prompt-v1`, the phone reads the older queue and shows **Signature status unavailable**.
An unavailable queue or a failed read does not mean the queue is empty.

**Take back** at a message asks the computer for it and puts its text into the message field, also when it was sent
from another device. When something else stands in the field, the message stays in the conversation instead, and
**Again** sends it. Where phones may only read there is no such button.

**On hold** describes the whole queue. It says what the messages wait for where the computer said
that. A stop, an error or a restart can also leave it on hold, and then this view does not say why. With
a computer that has `details-v1` the conversation can say more.
It only reads the queue while open and active.
By itself it never sends a message or releases a hold. Sending a new message can restart earlier work.
Where messages are not signed, taking a message back can do that too. Where they are, as in fix mode,
that starts nothing: the phone needs a signed send to resume a held queue.

When the model or the effort of a message was not accepted, the agent did not get that message. It waits on
the computer again as the first one, and the queue is on hold. The conversation has a row that says so, on
monad's own loop and on an agent such as opencode with the computer's reason. Where you write it says what is
needed: another choice, and where messages are signed a message after it. **Waiting messages** says the same.
**Choose** beside these words, and at the message itself, opens the models and efforts. When the queue is
still on hold after the choice, for example because the computer started again, a message is needed there too.
A computer with `details-v1` says itself what a queue on hold waits for. From an older one the phone goes by
the refusal, and where it does not know what helps it says only that messages wait. A message from this phone
is **Queued** again. It can be taken back, and the phone does not send it a second time by itself. If its text
was in the field already, the phone asks the computer for it, with the limits below.

The agent can miss a message for another reason too: the computer started again first, or somebody
stopped the turn. The computer's log says so. From a computer with `details-v1` it also says what becomes
of the message, and from an older one the phone asks the queue. When the message waits there, it is
**Queued** again, and sending a message lets the queue go on.

A message that the agent did not get and that is not **Queued** here stays where it was in the conversation, for
example one that you took back, or one from another device. It is pale, with **The agent did not get this.**, and
below it stands how its turn ended. As long as no other message came after it and nothing sends it any more, it has
**Send again**. The phone then asks the computer first what became of it, and it runs once, however often and on
however many phones you tap. When the chat is too long for its model, **Restore** and **Choose** stand there until another
model is chosen, because the same one would not take the message either. **Restore** puts it back into the field where
that is empty, with its photos and files, so that you can send less of it. A message with a file of a kind that this app
does not know, from a later app on another device, has none of these: this app would send it without the file, and it
says so. A row that says that a message had to wait has **Take back** while that waits, unless the message stands below
the conversation, where it has its own.

Messages of one conversation go out one after the other. One that still waits on the phone has not
gone out, so **Take back** in the conversation returns it at once. When the app ends before its turn,
it stays there and goes out only when you tap **Again**.

A message that did not get through is also said in the list, at its session: **The agent did not get a message.** or
**Not sure whether a message arrived.** That stays, also after a new start of the app, until you send the message again
or take it back, or until the open conversation shows that it arrived.

**Stop** also keeps back what waits on the phone, because sent later it would start again what you stopped.
Each of these messages stays in the conversation and goes out only when you tap **Again**. It says that it
was not sent, or that an earlier try may have arrived. Only a message whose request is out goes on, because
it can be on the computer already. One that still needs your confirmation, or waits until another one was
taken back, is not out. When the turn was stopped elsewhere, or failed, the phone keeps back a message
whose turn comes, if it knows by then that the messages on the computer are on hold. After a stop it also
asks for nothing more that was taken back, because that can let them go on too.

When a **Stop** did not get through, the conversation says so until that turn is over, or until you tap **Stop**
again or do something else there, also when the connection is back, and when you leave the conversation and come back.
The phone does not send the stop again by itself.

The words that go with a no do not wait in this line. They go out with the no, ahead of messages that still
wait on the phone, because a no must never wait behind a message. Where not everything asks they are
[a message of their own](#when-a-session-does-not-ask).

For a message that may be on the computer, **Take back** asks the computer first. When the computer
cannot be asked, the text returns with a warning that the message may still run. The phone asks again
before a changed text goes out, and also once the computer is back, unless that would start other
messages that are on hold. Sent again unchanged after another message, the text also runs after it: the
phone asks for the first one before the other message goes out.

In the Debug simulator, launch with `-demo YES -waitingDemo YES` and open **Waiting in fix mode**,
**Older queue** or **Paused queue** for synthetic examples. The first queue empties when the
demo enters the background. With `-demo YES -refuses YES` the model of **Names for a sourdough starter** is not
accepted any more, so a message there comes back and waits for another choice.

## Photos in a message

Tap the button with the picture where you write, and choose up to five photos. Where the computer takes
[text files](#text-files-in-a-message) too, it is a paper clip, and **Photos** is in its menu. iOS shows your library and
gives the app only the ones you choose, so the app asks for no permission. They stand above the field until you send.
Tap one to see it large or to take it out. A message can also be photos alone, and a new session can start with
photos too.

Nothing leaves the phone before **Send** or **Start**. The app sends a smaller copy, at most 2,000 pixels on its
longest edge, without the place, the time and the device that the camera wrote into the original. What the photo
shows is not changed, so look at it before you send it.

The photos go to the computer first, one after the other, and the message only when all of them are there. Keep the
app open until then, because iOS stops an app that is not on screen. Where a message in a conversation needs your
fingerprint, it is asked for after the last photo, and only once you could see what you sign: each photo was on
screen in this conversation, at least half of it and as a picture, and at least half of the place of the photos is
on screen at that moment. They need not all fit at once: scroll to each, then tap **Again**. The keyboard closes
when you send such a message, to make room. While a photo is still loading, or did not load, the app says so and
asks for no fingerprint. Tap a photo that did not load, and the app loads it again. When a photo cannot be shown on
this phone at all, or is neither here nor on the computer any more, take the message back, take that photo out, and
send the rest.

A new session asks for your fingerprint after the last photo too, while its sheet, or its page about who gets
your message, is on screen. Until the message is out **Take back** gives you words and photos back, and in a new
session **Stop** ends it before anything has started. When a photo does not get through, the message was not
sent, and **Again** goes on with what is missing. A message behind it waits for you too, also after you took the
one with the photos back.

The agent gets the photos before the words. They are in a folder of monad's on the computer, and every phone
paired with it can see them. Photos that were there before you took their message back stay there; the app
cannot delete them. When 2 GB are full the oldest go, and the conversation says that a photo is not there any
more. The phone keeps a photo on its own disk only until the computer has its message. What you did not send
stays on the phone with its photos, also in a session that you archive. A phone without room for the photos has
them only until the app ends or you archive the session. The photos in the conversation come from the computer,
so while it is away their places stay empty until it is back. The words are there all the time.

The computer needs `photos-v1`; without it there is no button. The button is pale where the model cannot see
photos or the computer does not know whether it can, before a model is chosen, before the computer has said what
it can do, while the server of a local model is off, and with five photos in the field. A tap says which it is. The paper
clip is pale only with five photos and files in the field, and **Photos** in its menu says the rest.
When you change the model, the photos stay and **Send** waits until you choose another model or take them out. A
chat that keeps its model cannot get another one, so there the app tells you to start a new session for photos.
When the model is changed while the photos are on their way, to one that cannot see them, to one of which that is
not known, or to one that somebody else gets, the message stays on the phone and says so. It stays there too when
no answer came to your change of the model, and **Again** sends it. Mixed sessions have no photos.

## Text files in a message

Where the computer has `files-v1`, the button where you write is a paper clip with two entries, **Photos** and **Files**.
**Files** opens the browser of iOS, and the app sees only what you choose there. A log, code or a table goes as text in
UTF-8, and a text in another encoding is turned into that. Of a PDF the app takes the text and sends it as a text file, so
pictures and layout stay behind. It is all the text in the PDF, also what its pages do not show, such as white letters on
white. A picture goes as a photo. Anything else cannot go, and neither can a PDF that needs a password, does not allow
its text to be copied or has more than 100 MB. The app says which it is.

The files stand above the field beside the photos. Tap one to read all that is sent of it, or to take it out. A message has
room for five photos and files, and for 256 KB of words and text files together. Of a longer file the app offers the
beginning or the end, and the name then says that it is a part. It offers only the beginning of a PDF, and of a file of
more than 512 KB that is not in UTF-8 or whose end cannot be read, as after a computer lost its power. It takes nothing of a
shorter file with such an end. On the screen of a file in the field **Keep a part** makes one of 2 KB or more shorter. The app also asks before it loads a file of more than
20 MB that is not on this phone yet, and whether the pages of a PDF with little text or none should go as photos. What it
could not read, or had to guess, stands below the field for as long as the file does.

Every model reads files, also one that sees no photos. Mixed sessions have none. On the way a file is what a photo is: it
goes to the computer before its message, the phone keeps it until the computer has that message, and what you take back
has it again. What stays at the computer, and for how long, is the same too.

Where a message in a conversation needs your fingerprint, the card of each file has to have been on screen there, with its
name, its size and how it begins, and one of the cards, or the photos, at that moment. Not all of the text: what you
sign is the file that a tap on its card shows. A new session is signed on its sheet. The same cards stand on it, but the
app does not check that you scrolled to each.

## What you send is what you see

A text from a web page or a mail can have letters that nobody can see, and an agent reads them. When your message has
some, the app says so above **Start** or below the field and offers **Remove them**. It does not remove anything by
itself. If you leave them in, the first tap on **Start** or Send opens your text with each of them written out, as in
`pay\u{200B}pal`, and sends nothing. Close it, and the next tap goes. Joined emoji, line ends, every kind of blank, and
what Hebrew, Arabic, Persian, Hindi or Thai are spelled with are no such letters. Two things are not found: a single
variation selector behind each of many Chinese characters, and a single joiner behind each of many letters of Arabic
or of a script of India. A text file is never changed: the app says it of the file, and its text has them written out
when you open it.

A text that is longer than its field says how long it is, such as **41 lines, 8 are shown**. A tap shows all of it. The
card of a text file says how many lines the file has.

## Who says yes

Every new session asks you. Under **Permissions**, on the sheet of a new session, stand two more choices below **Ask me** and
**Fix by itself**, where the computer has them (`modes-v1`, `auto-v1`): **Claude decides**, only with Claude Code, and
**Nothing asks**. The [README](../README.md#a-session-in-which-nothing-asks) says what they mean and what they do not
protect against. **Change** in the line above **Start** leads there. In a session that is there, tap the ring, then
**Permissions**.

**A row that you cannot tap says why.** First comes what the computer says, such as the command that allows this phone the
choice. You can copy it, and **Look again** asks the computer once more and says what came of it. Then comes the copy:
neither works in one, and **Switch off the copy** in the row does that and nothing else. With **Fix by itself** choose
**Ask me** first. In a session that is there you can choose only between two answers, and not while the computer is away or
has not said yet that the session asks. In a chat and in a folder that is not registered a line says where it is possible.

**A tap on a row opens a page and chooses nothing.** The page says what the session can do then, and its last button comes when
all of it was on screen. At a start that button needs no fingerprint: **Start** asks for it, once, and names what you chose.
In a session the button on the page does. Above **Start** stands "Claude decides there." or "Nothing asks there."

**The app never keeps the choice.** The next sheet begins with **Ask me**. When you take another computer, folder or
program, a model of which there is more to read, a copy or the fix, or when the computer offers or says something else, the
choice is gone too, and the sheet says so above **Start**. It does not come back by itself. In a session that is there the
choice ends with **Ask me**, at any time and with no fingerprint: the session goes on, and asks you. To go from one of the
two to the other, tap **Ask me** first.

**When no answer comes to a start** the app does not know whether the session began. Tap **Start** again with the same message:
the computer makes one session of it, also when you choose another one of **Ask me**, **Claude decides** and **Nothing asks**
by then. With another message, folder, model or effort, or once a copy or the fix is on or off, it is another start, and there
can be two sessions: look at the list. When the first try had made one that does not ask and you start again under **Ask me**,
the app has it ask at once and says so. When nothing came of the first try, your message stays on the sheet with the reason,
and the next **Start** is a new one. When no answer comes to a choice in a session, **Ask me** makes sure that it asks.

## When a session does not ask

A session can be one in which not everything asks a person. A line above the place to write says so for as
long as it is so: **Claude decides**, **Nothing asks**, or **May act without asking** where this version does
not know the word. **Ask me** has the session ask, and needs no fingerprint. Where Claude decides and an
answer runs it is called **Stop and ask me**, because that answer is stopped. The line says how many waiting
messages start by it. The app goes on with it, for as long as it is on screen, until the computer says that
the session asks. After more than five minutes in the background it needs another tap. "As last heard" means
that the computer has not said it since the app is connected to it.

**A message** to such a session is signed for the word that stood in the line when you sent it, and the question
for your fingerprint names it. When somebody chose the other one meanwhile, the message stays on the phone, and
**Again** sends it for what stands there then. When the session asks by then, it goes out and you are asked. The
computer says which phones may write there at all. On any other one **Send** is grey until the session asks.

**What waits there** starts only when it was signed for that very word, on a phone that may still choose it.
**Waiting messages** says at each message whether it was. The first one that was not holds up all that stand behind
it, also what you would send now, so **Send** is grey. Take that one back, or tap **Ask me**: then each of them
starts, and you are asked. Taking one back starts nothing.

**A no can have words** there too. The no goes first. When the computer has said that it counted, your words go as
the next message, so you are asked for your fingerprint twice. When the no did not count, or nobody knows, they stay
in the conversation, and **Again** sends them. In **Needs you** there is only the no, because the words need the
conversation. Where this phone may not write there are none either.

**The list and the search** say it at each such session, also at rest, and the order of the list does not change by it.
Where no question waits, **Needs you** counts them, such as "Nothing asks in 2 sessions." The sheet behind the session
ring says on which phone it was chosen. When this phone may not choose it, the computer's sentence stands there, with
the command to type at the computer.

**Archiving** has the session ask again. When that stops what Claude is doing or starts messages that wait, the app
says it and asks first.

## What a command printed

Tap a step to open it. What a command printed stands there to the letter and line by line, with what is hidden
in it written out: no line of it is a heading, a list or a link. Each step of a progress bar is a line of its
own, so nothing is hidden by what came later. Only the last lines are on screen, also when the command has
ended, so nothing below moves when more comes. **Show the lines above** brings the others, and the copy button
takes all that the phone has. A step that you opened stays open until you leave the conversation.

Where the command, its changes or what it printed is higher than about half of a folded screen, it scrolls in a box
of its own, so a step with thousands of lines does not grow by many screens. What was printed begins there at its
end, all else at its top. Once you scrolled up or down in such a box, more of the output or of the answer below does
not move what you read. Only the first lines of a command of Codex can still push it down when the command ends.

A conversation goes along with what comes while you are at its end. When you scroll up, also by a few lines, it
stays there until you come back to the end or tap **To the newest**.

Claude Code sends all of it at the end, as one block of code. That is shown whole, without **Show the lines
above**, and with the steps of a progress bar on one line: the carriage return between them is written out, as
`\u{D}`. A command that never got a yes printed nothing. What stands there then is what the agent or the
computer says of it.

Where an agent sends the lines while the command runs, as Codex does, they are there at once. Below them the app
says when they may not be all. That is so while the command runs, also when the rest comes only with its end, and
for good when no end told the phone what was printed, as when you stop the turn. Codex says only at the end what
came first. Of a very long output the middle is left out.

In the Debug simulator, launch with `-demo YES -prints YES` and open **Count the tiles** for a command that
prints for about 20 seconds.

## Reading a permission card

Read the whole action and its place. **Read on** shows what is further down, and **Allow once** comes when
all of it was on screen. What cannot be shown whole can only be denied here, and the card says why.
In a session that a phone may only read, it has no buttons.

**Whose words.** Only what runs a command is asked as **Run this command?** Other calls show their arguments
in that place, and the card says what the agent calls them, like reading. It also says so of a delete or a
move that comes with a change. A bar stands beside the title and the reason, because the agent can have
written them: whatever looks like a line of the app there is not one. The reason can also be the computer's,
as with Codex: there it says that a yes counts outside the sandbox too. The computer adds to the title what
stands nowhere else, like where a link leads, so it is as exact as a path. Several lines or paths have
numbers, and a row without one goes on from above. **Allow once** and **Deny** are called so whatever the agent
calls them. Where its own name says more, like "No, and tell Codex what to do differently", the card has that
too. The name of the no is right above the buttons, because a no needs nothing read.

**The same once more.** After a yes Codex can ask about the same command again, when it failed in the sandbox. Only
the reason on that card is another one, so above it the card says that this is a new question, for which your
earlier yes does not count. It says so of whatever else is asked once more right after your yes to it here.

**Signs.** Only the reason is prose, with its hidden characters written out and signs like the closing quote
made plain. In all the rest of what a yes is about every blank is a small dot and every tab an arrow: `~/
build` is two folders, `~/build` is one. What shows nothing or can be taken for something else is written out,
like `\u{200B}`, a space without a width. Where a text really has these characters, the card shows
`\u{5C}u{200B}`. `\u{D}` is a carriage return: after a backslash in a script it makes the next line a command
of its own. A hyphen is always one of the text.

These stay: Latin letters with their usual accents, words that can only be of another alphabet, East Asian
text, and emoji of one character. Long dashes, curly quotes, wide commas, colons and round brackets, flags,
coloured question marks and the like are written out. So is what joins several emoji, as in a family, or
makes one of a sign, as in a heart. The list is in `Render/Exact.swift`. Some usual names are hard to read by it:

- a Thai or Russian word with a digit or a Latin letter right beside it;
- an East Asian letter like a dash, an x or a T at the edge of a word, beside a digit, a Latin letter or a
  sign. Behind a slash it stays, but one that is like a slash itself only in words like that for a note. Those
  like `<`, `^` or Z are written out only beside a digit or a Latin letter, and alone;
- words of Thai and of India that can be stored in several ways, of which at most one stays;
- in Japanese the he, be, pe and ri, and ten Chinese characters that are like katakana, where they do not fit the
  letters beside them. The ri of katakana needs one beside it that nothing else is like: in the words for
  release and directory it is written out.

What stays can still be alike for somebody who does not read the script: Latin letters with another small mark
below, Chinese characters and Korean syllables with one more short stroke, and some Japanese letters.

**A change.** An agent sends a part of a file, and nothing says where that begins and ends. So the card says
that it can be a part of longer lines, unless the computer sent whole lines of the file. The first line of the
part can go on before it, and a last line without a line break can go on behind it. A line that comes to such
a place, or leaves it, is drawn as another one. With Codex and opencode the computer says which change is one place in
a longer file, with whole lines around it, and the card says only that. One file can have several such places. The
numbers count from the start of the part. The card also says how many lines are not shown, what can happen to the
last line break, and when the old text is not known. When it is not known for a part of a file, the change can only
be denied.

**After a no** the agent goes on, or its answer ends, as with Codex and opencode. The conversation then has what
the computer says of that, as a quiet row: nothing failed. So stands whatever else the computer only tells, such as
that a command still runs after the answer. An older one does not say which of its rows are no failure, so there only
the one after a no is quiet.

Until this has been tried on a real iPhone, answer permission questions at the computer.

## Try a mixed text session

1. On the computer, [configure named destinations](../docs/mixed-sessions.md#configure-destinations-on-the-daemon-host).
   Start `monadd` with `MONAD_APP_MIXED=1` in its environment. The host advertises `mixed-v1`.
2. Open **Mixed sessions**, choose a paired computer and tap **Start mixed session**.
   Choosing a registered project labels the session without granting access to the folder.
3. Choose a local destination, set the role to `drafter` and enter `Draft a plan` in **Instruction**.
   Leave **Share context** at **None**. Tap **Review outgoing message**, check the destination,
   first hop, role and instruction, then tap **Confirm and send**.
4. After the reply, switch to a hosted destination. Replace the role with `reviewer` and enter
   `Review the plan`. Under **Share context**, choose the numbered draft from this session.
   Review the outgoing message and check the selected text before confirming.
5. Switch back to the local destination, set the role to `verifier` and enter `Verify the rollback`.
   Check that **Share context** is **None**. Review and confirm this fresh turn. The local model
   gets no earlier text, including the reviewer's answer.

After a successful send, the app clears the instruction and keeps the role. Changing
destination clears the selection.
You can share a complete, successful answer from this session or enter a literal excerpt.
No other history, files, approvals or tools go to the model. Returning from the background
requires a fresh preview. A gateway is optional. A compatible endpoint can forward approved
text to another computer, even with a loopback first hop.

The list shows the latest model, role and outcome without a message preview. The transcript shows
reported token counts and lets you stop a specific turn. Refresh it after a connection loss or
uncertain send. Stopping cannot recall text already sent. The computer keeps the transcript.

The phone can open only mixed sessions created with the selected pairing. Another pairing with the
same computer has a different device identity, so pairing anew costs access to the earlier ones.

## Parts

- `MonadKit/`: the engine, a Swift package without screens and without dependencies.
  - `Wire`: the event stream parser, and a stream that opens itself again from where it was.
  - `API`: the client with its bodies, the network layer, and [the ways to a computer](#at-home-and-on-the-go).
  - `Security`: the signed requests, the keys in the Secure Enclave, the Keychain.
  - `Proof`: the bytes of [the proof on both sides](../docs/decisions/0014-app-door.md): what each
    side signs and seals, the link and its digits.
  - `Pairing`: from the code to the record of the computer, as a value that knows no network and no view.
  - `Transcript`: from log events to the rows of a conversation, the window a screen holds, the feed of
    one open session. `MixedTranscript` reads pages into memory and resumes from the latest event.
  - `Store` keeps ordinary transcripts, drafts, the outbox and the photos and files of messages that were not sent in
    SQLite.
  - `Render`: Markdown that grows, line diffs, colours for code, and text that shows what it hides.
  - `Fake` supplies signed in-memory computer fixtures for Debug builds.
- `MonadKit/Sources/MonadModels` holds screen state and actions without SwiftUI.
- `Monad/` contains the screens, phone integrations, shared visual design and Debug gallery.
  Generate the project from `project.yml`. Never edit a generated `.xcodeproj`.

## Build and test

Run these commands from `ios/` on a Mac. MonadKit targets macOS 26 or later for tests.
CI uses Xcode 27.1 and XcodeGen 2.45.4. The UI suite needs an installed iPhone Duo simulator runtime.

```sh
make test      # MonadKit, on the Mac, without a simulator
make build     # the app, for the simulator
make release   # unsigned Release simulator build, checks that nothing of the tests and the demo is in it
make uitest    # runs the synthetic app UI suite on the simulator, without the tests of the next line
make realtest  # the app against a real monadd on this Mac, with Claude Code, Codex, opencode and a local model
```

`make realtest` starts a computer of its own, with a home folder that goes at the end. The agents are the real, pinned programs. The
models behind them are pretend servers on loopback that do what the test says, so nobody is signed in anywhere and nothing leaves the
Mac. The app pairs by the link and the digits as a person would. The commands that the tests have the agents run are real ones, in a
made-up project: each writes one small file. One test comes in through monad's own relay, which runs on the same Mac,
and one pairs with a computer that is not in Tailscale, where the code comes from the environment.

Launch the Debug simulator app with `-demo YES` to use in-memory computers. Start at step 2
of the [mixed text walkthrough](#try-a-mixed-text-session) and choose **Studio**. Leave **Project**
at **No project**: the demo has none for mixed sessions. It offers
`synthetic-local` and `synthetic-hosted` without pairing, account access or provider calls.
The instruction `Wait for synthetic cancellation.` keeps a demo
turn open until you stop it. **Studio** also names an area with made up folders, for **Other folder** in
a new session, and it can run Claude Code, Codex and monad's own loop. With `-pairs YES` as well, **Add a computer**
has the terminal of a computer that is not paired below it, to go through a pairing. With `-pairsAtHome YES` too, that
computer is not in Tailscale: its code is for the camera only, and **Leave home** takes the phone out of its network.
`-allowsHome NO` is an iPhone on which monad may not use the local network. A Debug build without the demo takes
`MONAD_APP_CODE` from its environment for what the camera sees, because a simulator has no camera.
`-gallery export` renders the
screen gallery, and with `-only 2` those pictures whose names begin with "2".
`-gallery 90-opencode-picked` opens a new session on a computer whose opencode has 184 models, and
`-gallery 112-asking-keyboard` a conversation in which Claude decides. `-gallery 138-who-from-the-list` opens a new session
on a computer that allows the phone both choices of [who says yes](#who-says-yes). `-gallery 186-written` opens one with
[letters that nobody can see](#what-you-send-is-what-you-see) in its text, and `-gallery 183-who-claude` with `-failsFirst YES`
one on a computer that refuses the first start.
`-gallery twins` draws pairs of texts as a card does and says which ones look the same: none may.
`-handsIn 3` has **Photos** in the menu of the paper clip add three [drawn ones](#photos-in-a-message), without the picker of
iOS, and `-handsInFiles log,report` has **Files** there add a made-up build log and the text of a
[PDF](#text-files-in-a-message). `Monad/Gallery/DemoFiles.swift` has the names of the others. With `-demo YES` the
conversation **Read the whiteboard** has photos and a file already, and with `-signs YES` as well each message there is
signed, and in the long one of `-long YES` too. With `-onlyPhotos YES` **Studio** takes no text files. With `-losesPhoto YES`
the next photo for **Studio** does not get through, so its message waits with **Again**. The picker of iOS and its browser
have a test each that runs only with `TEST_RUNNER_MONAD_PICKER=1` in front of `make uitest`.

`MonadKit/Tests/MonadKitTests/Fixtures` holds a copy of `packages/protocol/src/app-vectors.json`, so that
the phone signs, seals and checks the same bytes as monadd, one of `packages/protocol/src/machine-examples.json`,
whole answers about what a computer can run sessions on, one of `packages/protocol/src/folder-examples.json`, the
same for the folders in which one can start, one each of `packages/protocol/src/modes-examples.json` and
`packages/protocol/src/auto-examples.json`, the same for sessions in which nothing asks and for those in which Claude
decides, one of `packages/protocol/src/ways-examples.json`, how a computer says where it is at home and at which
relay, and the certificate that it has there, one of `packages/protocol/src/pairing-examples.json`, codes, wrong
ones, and a whole pairing at home, one of `packages/protocol/src/codex-examples.json`, starts, refusals,
questions and the log of a command with Codex, one of `packages/protocol/src/opencode-examples.json`, the same with
opencode, one each of `packages/protocol/src/photos-examples.json` and `packages/protocol/src/files-examples.json`,
messages with photos and with text files and what the computer answers to them, two conversations as
claude-agent-acp 0.117.1 sent them, and the permission cards that monadd makes for each tool, with neutral names
and paths.

## Security and design rules

- For each pairing the phone makes two keys in the Secure Enclave. The request key signs every request and
  asks nobody, but only while the phone is unlocked. It is enough to read, to write to a session where messages are
  [not signed](#waiting-messages) and to stop a turn of an ordinary one, so none of these asks for a face or a finger.
  The approval key signs what can change the computer or show an agent a whole folder, after Face ID or Touch ID. A
  simulator has both in software, and `monadd` takes such an approval key in its test mode only.
- When the enrolled faces or fingers change, the approval key is void. Until it is paired again the phone starts
  nothing, answers no question, and sends nothing where messages are signed or in a mixed session. The request key
  goes on, so whoever holds the unlocked phone can still do all that it is enough for. `monad device revoke` on the
  computer ends that.
- The app asks for a face or a finger for a message only while the conversation that it belongs to is open and the app
  is in front. When its turn comes while you are elsewhere, it is not sent. The message says so, and so does a notice
  where you are by then. **Again** at the message sends it. Messages that waited behind it stay too, each with its own
  **Again**, so that none goes out before it by itself. It is the same while a sheet, the app's own lock or, on an
  unfolded phone held upright, the list of sessions lies over the conversation.
- Every request is signed for one computer, one address and one moment, and is good once. What has a body
  is sealed in both directions. The method, the path and the length of a request are not hidden.
- An answer or an event counts only when it shows, by the keys that were in the code, that the computer made it for
  this very request. Of anything else nothing is believed or shown, not its error text either. One refusal counts
  without that: while the phone pairs at home, an empty one from whoever showed the key ends the code.
- What is in the Keychain stays on this device and can be read only while it is unlocked. Of a computer: its name,
  address and id, the phone's id there, the computer's two public keys, the id of its door, its addresses at home and
  the networks in which it answered there, its relay, its place in Tailscale where that is not the address of the pairing,
  and what the Secure Enclave needs to find the phone's two keys again. Of a pairing that is under way: the code with its
  secret, when it was read, the random number of each side, how often the four digits were entered, the door, and the
  same for the two keys. That goes when the pairing is done or the code ended. Of codes that ended, the last 100: a hash
  of the code's id and when it was read. And that the app asks who you are when it opens, if it does.
- Requests use HTTPS on a port Tailscale Funnel cannot use, to a host in `ts.net`, and follow no redirects. That host is
  the one of the code, or one that the computer named later in a signed answer. They also go to the addresses
  [at home](#at-home-and-on-the-go) that the computer named in a signed answer: only private ones and a name in
  `.local`, over TLS 1.3, and only to whoever shows the key that the computer has had since the pairing. No name, date
  or issuer of the certificate counts there. While the phone pairs they go to the private addresses in the code, by the
  same rule: nothing is sent there before the key of the code was seen. They also go through
  [the relay](#through-a-relay-of-your-own) that the computer named in a signed answer, over TLS 1.3 to whoever shows
  that same key. The relay itself is told nothing but the name of the computer there. What is signed is the same on
  every way. No answer is cached, and no cookie or password is kept. Only a Debug build takes another host, or connects
  to a `monadd` in test mode on the same device.
- Mixed-session starts, previews, confirmations and stops need the approval key. A confirmation
  covers the digest of the preview the phone received. An unfamiliar preview field blocks sending.
- Start requests, messages where they are signed, an agreement to a provider and permission answers need it
  too. The permission card UI offers one-time approval only after measuring the visible action and location.
  An incomplete or unfamiliar card cannot be approved. A changed card must be read again.
  A compact strip opens the question on its own screen when space is tight.
- The app has no access to the photo library. iOS shows it, and gives the app copies of what the person chose. The app
  removes each once its smaller copy is made.
- The app reads a file where it lies, and gives the access back once it has its bytes. The text that it will send stays on
  the phone until the computer has the message, or until you take the file out. Of a file in UTF-8 that is the file
  itself, or the part of it that you kept.
- A signed message counts for its photos and files too, by the hash of each. The app shows the very bytes that it signs, not
  cut. For a message in a conversation it asks for the finger only once each of its photos was drawn and at least half
  of it on screen, on that screen of the conversation, and while at least half of their place is on screen. A spinner or
  a sign in the place of a photo does not count, and what one screen showed does not count for another. Of a text file
  it is the card that counts, with the whole name, the size and the first lines, because a file can have thousands of them
  and nobody would read those at a finger. A tap on the card shows all of it. Of the cards one has to be on screen at that
  moment, since five of them can be higher than the screen. For a start the sheet in which they were chosen has to be open,
  and photos and cards can be scrolled away there or behind the page that says who gets the message.
- What it does not know stays visible: unknown events, states and kinds are kept as they came. What it
  cannot read is shown as such, with its place in the conversation, and takes nothing else with it.
- The same log gives the same rows, by whichever way it came: live, in pages, or with the app ended
  anywhere between. This needs two things of monadd: an answer names its question (`requestSeq`), and no
  page begins within a message.
- What was allowed is what was asked. A call that is about another command or more files later says so,
  and an answer of which nobody can say what it meant is not shown as a yes.
- Text of an agent can be hostile. With every word only the last part of a message is read again, which
  is never longer than 8 KB, or an open block of code. A command shows the characters that hide, and a
  link names the host it leads to.

## TestFlight

`scripts/upload-testflight.sh` archives, uploads and waits for processing (app `6824323496`, bundle ID
`com.aaroncx.monad`). It runs only on the Mac that holds the signing identity and the App Store Connect
key. Bump `CURRENT_PROJECT_VERSION` in `project.yml` before each upload.
