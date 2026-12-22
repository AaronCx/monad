# monad for iPhone

This development build targets iPhone on iOS 27.1 or later. It connects to a paired computer's
`monadd` app API over Tailscale. See [the pairing design](../docs/decisions/0014-app-door.md).
The project's settings and upload script come from the read-only October app (PR #33).

These instructions describe the source tree. Physical pairing, live providers and distribution
still need separate verification. For a local preview without a computer or account, use the
[Debug demo](#build-and-test).

## Pair a computer

1. Follow the [host pairing steps](../README.md#pairing-a-phone) on the computer. Keep the
   pairing link private. On a physical phone the app requires a signed build, a Secure Enclave,
   a passcode and enrolled biometrics.
2. In **Add a computer**, scan the code or tap **Paste the link instead**, paste it and choose
   **Continue**. Only the person pairing the phone should type the six digits on the computer.
3. Tap **I typed them**, authenticate and choose **Show the sessions**. Add another computer
   from **Settings**. If the request or local save fails, retry that step before starting over.

## Ordinary coding sessions

Open **Sessions** to follow or search work across computers. Tap **New session** and enter a
first message in **What should it do?** Choose the computer and a registered project or
**No project**, then check the model, backend and permissions before tapping **Start**.
Ordinary providers can receive conversation context and use workspace tools. A `native:`
backend can be hosted. Its name alone says nothing about where it runs. The computer
advertises its ordinary models separately from mixed destinations.

Select a computer before typing in **Search** to keep the query on that computer. **All**
sends it to each online paired computer. Changing the filter clears the query and results.
If a computer refuses access, its search results disappear. You can still read the ordinary
messages saved on the phone. Check your Tailscale login, select that computer and tap
**Retry pairing** to reconnect. A retry does not resend a failed message.

Check the conversation before retrying an uncertain send.
The demo includes permission cards, changes, usage, plan limits and in-session model controls.
The host has the routes for permission questions, but the app has not answered one on a real
computer yet. The routes for the others are still pending.

## Waiting messages

In an ordinary conversation, tap the session ring at the top right, then **Waiting messages**.
The phone reads that session’s queue from the paired computer. The first message is at the top.
Each row shows the message ID and a preview of up to 200 Unicode scalars with hidden characters
escaped. Long previews may be clipped on screen. Tap **Refresh** to check again.

On a computer advertising `queue-signatures-v1`, **No signature recorded** means the computer
has none on file for this send. This includes older entries without a record. In fix mode,
such a message cannot start when it reaches the front. Later messages wait behind it.
**Signature recorded** applies only to that send and grants no other permission. With only
`prompt-v1`, the phone reads the older queue and shows **Signature status unavailable**.
An unavailable queue or a failed read does not mean the queue is empty.

**On hold** describes the whole queue. A stop, an error or a restart can also leave it on
hold. The computer does not report why. This view only reads the queue while open and active.
It never sends a message or releases a hold. Sending a new message can restart earlier work.
Outside fix mode, taking a message back can do that too. In fix mode the phone needs a signed
send to resume a held queue. Withdrawal alone does not resume it.

**Take back** asks the computer for the message first. When the computer cannot be asked, the text
returns with a warning that the message may still run. The phone asks again before a changed text goes
out, and also once the computer is back, unless that would start other messages that are on hold.

In the Debug simulator, launch with `-demo YES -waitingDemo YES` and open **Waiting in fix mode**,
**Older queue** or **Paused queue** for synthetic examples. The first queue empties when the
demo enters the background.

## Reading a permission card

In the demo, read the whole action and location before deciding. Use **Read on** for long
cards. In a command, a path or a line of a change, `\u{200B}` represents a zero-width space. If
the text actually contains the characters `\u{200B}`, the card shows `\u{5C}u{200B}`. The
`\u{5C}` represents the literal backslash. This display leaves the original card and the
choice unchanged. Only the title and the reason, which stand in quotes, are shown as the agent
wrote them, with just the hidden characters written out: they are what it says about the action. A sign in
them that is drawn like the closing quote, also one for inches, is replaced by a plain `'`.

Everything else that can be taken for another character is written the same way. That includes
signs outside ASCII such as long dashes and curly quotes, letters of another alphabet in a word
that could be a Latin one, digits of other scripts, and an accent that is stored apart from its
letter. Letters with their usual accents stay as they are, as do words that can only be of another
alphabet, East Asian text and emoji. The short list of what stays is in `Render/Exact.swift`.

So some usual names are hard to read there. A Thai or Russian word with a digit or a Latin letter right
beside it is written out whole. An East Asian letter that is like a dash, a slash or an x is written out where
it is the first or the last of a word and touches a digit, a Latin letter or a sign. Behind a slash it stays,
and in a word of katakana most of them stay beside any sign. Every wide comma is written out.

In Thai and the scripts of India one word can be stored in several ways that look the same, for example with
a tone before its vowel or after it: at most one of them stays, so now and then a sign of a correct word is
written out too. In Japanese the he, be, pe and ri of hiragana look like those of katakana, and ten Chinese
characters, like those for one, two, power and mouth, look like other letters of it. What does not fit the
letters beside it is written out, and a Chinese one right beside a word of katakana also where it belongs there.

What stays can still be alike. Some Latin letters differ only in a small mark, like a dot or a comma below
them. For somebody who does not read the script, some Chinese characters and some Korean syllables differ
only in one short stroke, and a few more of the Chinese ones are close to a letter of katakana.

Every blank is a small dot and every tab an arrow, also where a line ends or goes on below:
`~/ build` is two folders, `~/build` is one, and a blank after a backslash ends a command.
A dot or an arrow of the text itself is written out. A long word goes on below without a hyphen,
so a hyphen is always one of the text.

A path, a folder, a tool or a name has a word of the app before it, and a line break in one is
written out, `\u{A}`: none of them can pass for a line of the card. The same holds for the title beside a
command or a change, and there a tab and a second blank in a row are written out too. Several paths have
numbers. Without a command or a change, the card says what kind of action the agent calls it.

A carriage return is written out, `\u{D}`, on every line that has one: after a backslash in a
script it makes the next line a command of its own. In a command of several lines each has a
number, and a long line goes on without one. Where lines of a change are not shown, the card says
how many, and it says when the last line of a new file does not end with a line break. Where the old
text of a change does not end with one, the change can be a part of a longer line, and the card says that
it does not show the rest. Where only the new text ends without one, the next line of the file moves up to the
end of the last one here, and the card says that too.

Until the app has been tried with a real computer, answer its permission questions there.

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

The phone can open only mixed sessions created with the selected pairing. Use **Earlier mixed
pairing** for sessions created by the previous mixed-only app. If access is refused, check
your Tailscale login and retry that pairing. Replacing or forgetting it can cost access to its
sessions. Another pairing with the same computer has a different device identity.

## Parts

- `MonadKit/`: the engine, a Swift package without screens and without dependencies.
  - `Wire`: the event stream parser, and a stream that opens itself again from where it was.
  - `API`: the client with its bodies, the network layer, pairing.
  - `Security`: the signed requests, the key in the Secure Enclave, the Keychain, the pairing code.
  - `Transcript`: from log events to the rows of a conversation, the window a screen holds, the feed of
    one open session. `MixedTranscript` reads pages into memory and resumes from the latest event.
  - `Store` keeps ordinary transcripts, drafts and the outbox in SQLite.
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
make release   # unsigned Release simulator build, checks that the test key is absent
make uitest    # runs the synthetic app UI suite on the simulator
```

Launch the Debug simulator app with `-demo YES` to use in-memory computers. Start at step 2
of the [mixed text walkthrough](#try-a-mixed-text-session) and choose **Studio**. Leave **Project**
at **No project**: the demo has none for mixed sessions. It offers
`synthetic-local` and `synthetic-hosted` without pairing, account access or provider calls.
The instruction `Wait for synthetic cancellation.` keeps a demo
turn open until you stop it. `-gallery export` renders the screen gallery.
`-gallery twins` draws pairs of texts as a card does and says which ones look the same: none may.

`MonadKit/Tests/MonadKitTests/Fixtures` holds a copy of `packages/protocol/src/app-vectors.json`, so that
the phone signs the same bytes as monadd checks, and two conversations as claude-agent-acp 0.117.1 sent
them, with neutral names and paths.

## Security and design rules

- The app keeps pairing credentials in the device-only Keychain. Requests use HTTPS on a port
  Tailscale Funnel cannot use and follow no redirects. The Secure Enclave holds the signing key.
- Mixed-session starts, previews, confirmations and stops require a signature. A confirmation
  covers the digest of the preview the phone received. An unfamiliar preview field blocks sending.
- Start requests, fix-mode messages and permission answers require signatures. The permission
  card UI offers one-time approval only after measuring the visible action and location.
  An incomplete or unfamiliar card cannot be approved. A changed card must be read again.
  A compact strip opens the question on its own screen when space is tight.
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
