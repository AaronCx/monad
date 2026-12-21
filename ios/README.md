# monad for iPhone

This development build targets iPhone on iOS 27.1 or later. It connects to a paired computer's
`monadd` app API over Tailscale. See [the pairing design](../docs/decisions/0014-app-door.md).
The project retains the settings, scripts and icon from the read-only October app (PR #33).

## Try a mixed text session

1. On the computer, [configure named destinations](../docs/mixed-sessions.md#configure-destinations-on-the-daemon-host).
   Start `monadd` with `MONAD_APP_MIXED=1` in its environment. The host advertises `mixed-v1`.
2. Use a signed build on an iPhone for pairing. Follow the [host pairing steps](../README.md#pairing-a-phone).
   Paste the private link into **Pairing link** and tap **Request pairing**. On the computer,
   enter the six digits shown on the phone. Tap **Collect pairing** on the phone. This requires
   a Secure Enclave, a passcode and enrolled biometrics. The app saves one pairing.
3. Open **Mixed sessions** and choose **Start mixed session**. For each turn, pick a destination
   and enter a role and instruction. Tap **Review outgoing message**, check the text and
   destination, then tap **Confirm and send**.
4. For a second opinion, choose a different model and enter the new role and instruction. Under
   **Share context**, select a successful, complete answer from this session. Review the selected
   answer and the new instruction together before confirming.

The list shows the latest model, role and outcome without a message preview. The transcript shows
reported token counts and lets you stop a particular turn. Mixed sessions belong to the device
pairing that created them. A new pairing cannot recover the old pairing's sessions. The host keeps
the transcript. No folder contents or earlier messages go to a model automatically. A local endpoint
may forward the selected text to other machines.

The ordinary session API supports reading and writing coding sessions. Its general screens,
permission questions and in-session model changes are separate work. The mixed workflow has
synthetic client and provider coverage. Physical pairing, live providers and distribution
require separate verification.

## Parts

- `MonadKit/`: the engine, a Swift package without screens and without dependencies.
  - `Wire`: the event stream parser, and a stream that opens itself again from where it was.
  - `API`: the client with its bodies, the network layer, pairing.
  - `Security`: the signed requests, the key in the Secure Enclave, the Keychain, the pairing code.
  - `Transcript`: from log events to the rows of a conversation, the window a screen holds, the feed of
    one open session. `MixedTranscript` reads pages into memory and resumes from the latest event.
  - `Store`: the phone's copy of a machine, in SQLite. It can always be thrown away.
  - `Render`: Markdown that grows, line diffs, colours for code, and text that shows what it hides.
  - `Fake` (Debug only): `FakeMachine`, a computer that is not there. It answers the routes of the app API
    and checks tokens, numbers and signatures as monadd does.
- `MonadKit/Sources/MonadModels`: what each screen knows and does, without a view.
- `Monad/`: the app. `project.yml` is the source of its project; never edit a generated `.xcodeproj`.
  - `Look`: the colours, the ring, the paint. `Screens`: the views. `Phone`: Keychain, camera, network.
  - `Gallery` (Debug only): the demo, and all screens as pictures.

## Build and test

Run these commands from `ios/` on a Mac. MonadKit targets macOS 26 or later for tests.
The app build uses Xcode 27.1 and XcodeGen (CI uses 2.45.4).

```sh
make test      # MonadKit, on the Mac, without a simulator
make build     # the app, for the simulator
make release   # unsigned Release simulator build, checks that the test key is absent
```

A Debug build started with `-demo YES` is the whole app on computers that are not there. With
`-gallery export` it draws every screen into pictures; `scripts/gallery.sh` does that on a simulator, and
the workflow "Look" keeps them.

`MonadKit/Tests/MonadKitTests/Fixtures` holds a copy of `packages/protocol/src/app-vectors.json`, so that
the phone signs the same bytes as monadd checks, and two conversations as claude-agent-acp 0.117.1 sent
them, with neutral names and paths.

## Security and design rules

- The app keeps pairing credentials in the device-only Keychain. Requests use HTTPS on a port
  Tailscale Funnel cannot use and follow no redirects. The Secure Enclave holds the signing key.
- Mixed-session starts, previews, confirmations and stops require a signature. A confirmation
  covers the digest of the preview the phone received. An unfamiliar preview field blocks sending.
- For planned ordinary permission screens, a person may allow a request once or deny it. A truncated
  or unfamiliar card, or one without a distinct ID per choice, cannot be approved.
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
