# monad for iPhone

The app for the coding sessions that run on your own computers. It speaks the app API of `monadd`
(decision record 0014) over Tailscale, and nothing else.

State: the engine and the screens are here. The routes for sessions, usage and changes are being built in
monadd, so until then the screens were only seen with the computers of the demo. The October app, which
could only look, is in pull request #33.

## Parts

- `MonadKit/`: the engine, a Swift package without screens and without dependencies.
  - `Wire`: the event stream parser, and a stream that opens itself again from where it was.
  - `API`: the client with its bodies, the network layer, pairing.
  - `Security`: the signed requests, the key in the Secure Enclave, the Keychain, the pairing code.
  - `Transcript`: from log events to the rows of a conversation, the window a screen holds, the feed of
    one open session.
  - `Store`: the phone's copy of a machine, in SQLite. It can always be thrown away.
  - `Render`: Markdown that grows, line diffs, colours for code, and text that shows what it hides.
  - `Fake` (Debug only): `FakeMachine`, a computer that is not there. It answers the routes of the app API
    and checks tokens, numbers and signatures as monadd does.
- `MonadKit/Sources/MonadModels`: what each screen knows and does, without a view.
- `Monad/`: the app. `project.yml` is the source of its project; never edit a generated `.xcodeproj`.
  - `Look`: the colours, the ring, the paint. `Screens`: the views. `Phone`: Keychain, camera, network.
  - `Gallery` (Debug only): the demo, and all screens as pictures.

## Build and test

Needs Xcode 27.1 or later and XcodeGen (`brew install xcodegen`).

```sh
make test      # MonadKit, on the Mac, without a simulator
make build     # the app, for the simulator
make release   # the same as it is released, and that the key of the tests is not in it
```

A Debug build started with `-demo YES` is the whole app on computers that are not there. With
`-gallery export` it draws every screen into pictures; `scripts/gallery.sh` does that on a simulator, and
the workflow "Look" keeps them.

`MonadKit/Tests/MonadKitTests/Fixtures` holds a copy of `packages/protocol/src/app-vectors.json`, so that
the phone signs the same bytes as monadd checks, and two conversations as claude-agent-acp 0.117.1 sent
them, with neutral names and paths.

## Rules of the engine

- A token goes to an https address with a port that Tailscale Funnel cannot use, follows no redirect,
  and is in no file, no log and no backup.
- What starts or allows something is signed by a key that cannot leave the phone, and each signature asks
  for the person. An answer is signed over the bytes of the card that was on screen.
- The phone can allow a thing once, and deny it. It cannot allow something for good, nor what its card
  does not show whole: a card that was cut, or that says something this version has no place for, can
  only be denied. An answer names a choice by its id, so without an id of its own for each, there is none.
- "Allow once" works when every line was between the bars and above the keyboard, measured and not guessed,
  and a moment after that. Where a card has no room for all of itself, there is a line instead, which opens
  it on a screen of its own. What is under a sheet or the cover of the lock does not count as seen.
  Another card, also of the same question, begins unread.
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
