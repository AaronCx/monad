import MonadKit
import Testing

@testable import MonadModels

/// What a person reads when something fails with a computer that is paired. The words of the pairing itself are in `PairingWordsTests`.
@MainActor @Suite struct WordsTests {
    private nonisolated static let name = "Studio"

    private struct Signed: Sendable {
        var status: Int, code: String, message: String
        /// Nil where the computer's own sentence is good enough.
        var words: String?
        var failure: MachineFailure { .refused(status: status, code: code, message: message) }

        init(_ status: Int, _ code: String, _ message: String, words: String? = nil) {
            (self.status, self.code, self.message, self.words) = (status, code, message, words)
        }
    }

    /// Everything that monadd signs for a phone that is paired, with its own words (`APP_ERRORS` in `apps/daemon/src/app/http.ts` and
    /// `PROOF_ERRORS` in `packages/protocol/src/app-proof.ts`). `device_revoked` is `.removed`, and the others that are missing come without
    /// a signature or only while a phone is being paired.
    private nonisolated static let signed: [Signed] = [
        // Of the way that a request goes. The person never asked for that way, so these are said in another way.
        Signed(
            403, "login_refused", "Requests must come through Tailscale on this computer.",
            words: "Tailscale on this phone has another account than when you paired it with Studio, or none that Studio is told of. "
                + "Sign in to Tailscale on this phone with the account that you used then."),
        Signed(
            429, "too_many_requests", "Too many requests came from this device. Wait a minute and try again.",
            words: "Studio got too many requests from this phone. Wait a minute."),
        Signed(
            401, "clock_differs", "The clocks of this device and this computer differ too much.",
            words: "The clocks of this phone and of Studio differ by more than a minute. Set both to the right time."),
        Signed(
            400, "seal_refused", "The request's content could not be opened.",
            words: "Studio could not open what this phone sent. That is a fault in monad, so trying again does not help. One of the two may "
                + "need an update."),
        Signed(
            409, "request_repeated", "This request came before. Sign it again.",
            words: "It is not certain that this arrived. Look at the session before you do it again."),
        Signed(
            409, "door_changed", "This computer opened its door again. Sign the request again.",
            words: "monadd on Studio was started again just now. Try it once more."),
        Signed(
            401, "signature_invalid", "The request's signature is not valid.",
            words: "Studio could not check your confirmation. Try it once more, and pair this phone again if that does not help."),
        // Those are of a line that broke, and nobody can close them.
        Signed(
            429, "too_many_streams", "This device has too many streams of this kind open. Close one first.",
            words: "Studio still has earlier connections of this phone open. They end by themselves, which can take a few minutes."),
        // Of what was asked for.
        Signed(404, "not_found", "There is nothing here."),
        Signed(413, "body_too_large", "The request is too large."),
        Signed(408, "request_timeout", "The request took too long to arrive."),
        Signed(400, "invalid_request", "The request is not valid."),
        Signed(401, "signature_required", "This message must be signed: the session changes files by itself, or works in a folder that is not a repository."),
        Signed(403, "not_writable", "A phone can read this session but not write to it."),
        Signed(409, "session_closed", "This session is closed."),
        Signed(409, "queue_full", "Too many messages wait for this session already."),
        Signed(409, "prompt_id_reused", "This message id was already used for something else."),
        Signed(409, "agreement_needed", "Nobody has agreed yet that this provider gets this chat as it is set up now."),
        Signed(409, "not_queued", "This message does not wait any more."),
        Signed(400, "command_refused", "This command works only in Claude's own terminal."),
        Signed(404, "project_unavailable", "A phone cannot use that folder now."),
        Signed(409, "folder_changed", "That folder changed while the session was starting. Nothing was sent. Choose it again."),
        Signed(400, "not_registered", "Its own copy and fix mode need a folder that is registered on the computer: monad project add <folder>."),
        Signed(400, "backend_unavailable", "This computer does not offer that agent."),
        // Of these the app knows why they can be right although the list had it, and what became of the change.
        Signed(
            400, "model_unavailable", "That model is not offered here.",
            words: "Studio does not offer that model here. The list can be old, and the settings of a folder can leave models out. Choose another one."),
        Signed(
            400, "effort_unavailable", "That effort is not offered for this model.",
            words: "Studio does not offer that effort for this model. Sometimes it knows the efforts of a model only after the first message to it."),
        Signed(
            429, "too_many_changes", "This device changed the model or effort too often. Wait a minute and try again.",
            words: "This phone changed the model or effort on Studio too often, so this change was not made. Wait a minute and try again."),
        Signed(400, "mode_refused", "A phone starts interactive sessions, or fix sessions in their own copy."),
        Signed(502, "start_failed", "The session's agent could not start."),
        Signed(
            409, "project_rules_unreadable",
            "monad cannot read the permission rules in this project's .claude folder. Fix the file on the computer, then start again."),
        Signed(410, "question_gone", "This question does not wait for an answer any more."),
        Signed(401, "nonce_refused", "That took too long, or was sent before. Look at the question again and answer once more."),
        Signed(409, "card_changed", "The question is not the one that was shown. Look at it again."),
        Signed(400, "choice_unknown", "The question does not offer that answer."),
        Signed(403, "always_refused", "Only the computer can allow or deny something for good."),
        Signed(403, "needs_computer", "This question cannot be shown whole here, so it can only be allowed on the computer."),
        Signed(429, "too_many_cancels", "This device stopped too many turns. Wait a minute and try again."),
        Signed(409, "mixed_busy", "The mixed session changed or is still working. Refresh it before trying again."),
        Signed(503, "mixed_unavailable", "The mixed destination is unavailable."),
        Signed(502, "mixed_provider_failed", "The mixed destination failed."),
        Signed(429, "mixed_preview_limit", "Too many mixed turns or previews are open. Wait before trying again."),
        Signed(500, "internal", "Something went wrong on the computer."),
    ]

    private nonisolated static let unsigned: [MachineFailure] = [
        .unreachable("Could not connect to the server."), .timedOut, .busy, .noMonadd, .lineBroke, .lineClosed, .lineTooSlow, .moved, .unpaired, .notThrough,
        .stranger(status: 0), .stranger(status: 404), .removed, .locked, .keyGone, .unreadable("not JSON"), .notConfirmed("cancelled"),
        .startedBefore(session: "s1"),
        // This phone refused it itself, and nothing went out.
        .refused(status: 0, code: "clock_differs", message: "x"),
        .refused(status: 0, code: "invalid_request", message: "This app made a request that cannot be sent."),
    ]
    private nonisolated static var all: [MachineFailure] { signed.map(\.failure) + unsigned }

    /// Every sentence there is for it.
    private func texts(_ failure: MachineFailure) -> [String] {
        let trouble = MachineTrouble(failure, Self.name)
        return [Words.of(failure, Self.name), Words.ofReading(failure, Self.name), trouble.title, trouble.text, trouble.line]
    }

    @Test func noWordIsOnlyForPeopleWhoReadTheContract() {
        for failure in Self.all {
            for text in texts(failure) {
                #expect(!text.isEmpty && !text.contains("\u{2013}") && !text.contains("\u{2014}") && !text.contains("  "), "\(text)")
                let words = Set(text.lowercased().split { !$0.isLetter }.map(String.init))
                #expect(words.isDisjoint(with: ["seal", "sealed", "proof", "proven", "nonce", "door", "unsigned"]), "\(text)")
                // No code, and no number of an answer that nobody can show to be of the computer.
                #expect(text.firstMatch(of: /[a-z0-9]_[a-z0-9]|\b(0|404)\b/) == nil, "\(text)")
            }
        }
    }

    /// A failure that is new here has to get its sentence, or this does not compile.
    private func sentence(_ failure: MachineFailure) -> String {
        switch failure {
        case .noMonadd: "Studio is on, but monadd does not answer there. Run \"monad daemon start\" on the computer."
        case .lineBroke, .lineClosed, .lineTooSlow, .moved: "The answer of Studio did not come through. The connection broke, or it is too slow."
        case .busy: "Studio did not answer in time. It can be busy, or the connection is too slow."
        case .unreachable: "Studio cannot be reached. Is it awake, and is Tailscale on here and there?"
        case .unpaired: "This phone is not paired with Studio any more."
        case .notThrough: "That did not get through. It was too large, or the connection is too slow."
        case .stranger:
            "Something else answers at the address of Studio. Nothing that it says is shown here. If monad was set up anew there, pair this phone again."
        case .removed: "Studio removed this phone. You can still read what is saved here."
        case .locked: "Nothing was sent, because this phone is locked. Unlock it and try again."
        case .keyGone: "This phone has lost its key for Studio. Pair it again."
        case .refused(_, let code, let message): Self.signed.first { $0.code == code }?.words ?? message
        case .unreadable: "Studio answered in a way that this app does not understand. One of the two may need an update."
        case .notConfirmed: "Not confirmed, so nothing was sent. If Face ID or Touch ID was changed on this phone, pair it with Studio again."
        case .startedBefore: "Studio got this message before and made a session for it. Nothing new was started."
        }
    }

    /// What the computer signed is shown as it is, unless it is about the way and not about what was asked for, or the app knows more of it.
    @Test func everyFailureHasItsSentence() {
        for failure in Self.all { #expect(Words.of(failure, Self.name) == sentence(failure), "\(failure)") }
        let own = Self.signed.compactMap(\.words)
        #expect(own.count == 11 && Set(own + Self.unsigned.map(sentence)).count == own.count + 14)
        #expect(Words.of(.refused(status: 418, code: "new_code", message: ""), Self.name) == "Studio said no.")
    }

    /// The app knows more only than the two sentences that say no more than their code. Any other one has the reason, whatever agent it is of.
    @Test func theComputersReasonIsShown() {
        func words(_ code: String, _ message: String) -> String { Words.of(.refused(status: 400, code: code, message: message), Self.name) }
        let reason = "GitHub Copilot does not offer your account the model \"github-copilot/claude-opus-5.6\" (offered: github-copilot/gpt-6.2-luna and 26 more)."
        let stock = ["model_unavailable": "That model is not offered here.", "effort_unavailable": "That effort is not offered for this model."]
        for (code, sentence) in stock {
            #expect(words(code, reason) == reason && words(code, "\(sentence)\u{200B}") == "\(sentence)\\u{200B}")
            #expect(words(code, sentence) == words(code, "") && words(code, "").hasPrefix("Studio does not offer that "))
        }
    }

    /// A sentence of the computer can have words of others in it, as the name of a folder or what an agent said.
    @Test func whatTheComputerSaysShowsWhatItHides() {
        for message in ["Not \u{202E}that\u{202C} one.", "No \u{5D0}\u{5D1} here.", "One\u{200B}line.\nAnother one."] {
            #expect(Words.of(.refused(status: 418, code: "new_code", message: message), Self.name) == Exact.shown(message) && Exact.shown(message) != message)
        }
    }

    /// Whoever reads that looks whether it is awake. One that said something, or that lost its line in the middle, is.
    @Test func onlyAComputerThatIsOutOfReachCannotBeReached() {
        for failure in Self.all {
            let says = texts(failure).map { $0.lowercased().contains("cannot be reached") }
            #expect(failure.isOutOfReach == [.unreachable("Could not connect to the server."), .timedOut].contains(failure), "\(failure)")
            #expect(says == [failure.isOutOfReach, false, failure.isOutOfReach, false, failure.isOutOfReach], "\(failure)")
            #expect((MachineTrouble(failure, Self.name).symbol == "moon.zzz") == failure.isOutOfReach, "\(failure)")
        }
        // The ring of a session has the same words for all of these.
        #expect(Words.nothingComes == "Nothing comes from this computer")
    }

    /// Where the computer named an address at home, Tailscale is only one of the things that can be wrong. Nothing else that is said speaks of the ways.
    @Test func whatToLookAtDependsOnTheWays() {
        func way(home: Bool = true, refused: Bool = false, silent: Bool = false) -> WayNow {
            var way = WayNow()
            (way.hasHome, way.isRefused, way.isSilent) = (home, refused, silent)
            return way
        }
        let texts = [
            (way(home: false), "Is it awake, and is Tailscale on here and there?"),
            (way(), "Is it awake? If it is, switch Tailscale on here and there."),
            (
                way(silent: true),
                "It did not answer in this network. Is it awake, does monadd run there, and does its firewall let monadd take connections? "
                    + "Or switch Tailscale on here and there."
            ),
            (way(refused: true), "This phone does not let monad use the local network. Allow that in Settings, or switch Tailscale on here and there."),
        ]
        for (way, text) in texts {
            for failure in Self.all {
                let (trouble, before) = (MachineTrouble(failure, Self.name, way: way), MachineTrouble(failure, Self.name))
                #expect([trouble.title, trouble.line, trouble.symbol] == [before.title, before.line, before.symbol], "\(failure)")
                #expect(trouble.text == (failure.isOutOfReach ? text : before.text), "\(failure)")
                let words = Words.of(failure, Self.name, way: way)
                #expect(words == (failure.isOutOfReach ? "Studio cannot be reached. \(text)" : Words.of(failure, Self.name)), "\(failure)")
                // Beside "Try again", where the sentence speaks of it.
                #expect(trouble.canOpenSettings == (failure.isOutOfReach && way.isRefused) && trouble.canTryAgain == before.canTryAgain, "\(failure)")
                // Silence at home says nothing there: in Tailscale the computer can still say itself that it took this phone off its list.
                #expect(trouble.canPairAgain == before.canPairAgain, "\(failure)")
            }
        }
    }

    /// The same for a computer that is not in Tailscale, whatever its ways are. Nobody is told to look at that, and only one that is out of reach has other words.
    @Test func withoutTailscaleNobodyIsToldToLookAtIt() {
        for bits in 0..<32 {
            func has(_ bit: Int) -> Bool { bits >> bit & 1 == 1 }
            var way = WayNow()
            way.hasTailnet = false
            (way.hasHome, way.hasRelay, way.isHome, way.isRefused, way.isSilent) = (has(0), has(1), has(2), has(3), has(4))
            for failure in Self.all {
                let (trouble, before) = (MachineTrouble(failure, Self.name, way: way), MachineTrouble(failure, Self.name)), isOut = failure.isOutOfReach
                let isHouse = isOut && way.hasHome && !way.hasRelay && !way.isHome && !way.isRefused && !way.isSilent
                #expect(
                    [trouble.title, trouble.line, trouble.symbol]
                        == (isHouse ? ["Studio can be reached only at home", "Can be reached only at home", "house"] : [before.title, before.line, before.symbol]),
                    "\(failure), \(way)")
                let isLost = isOut && way.isSilent
                #expect(trouble.canPairAgain == (before.canPairAgain || isLost) && trouble.canTryAgain == before.canTryAgain, "\(failure), \(way)")
                #expect(trouble.canOpenSettings == (isOut && way.isRefused), "\(failure), \(way)")
                if isOut { #expect(!trouble.text.contains("Tailscale on"), "\(way)") } else { #expect(trouble.text == before.text, "\(failure), \(way)") }
            }
        }
    }

    /// When the only phone is taken off a computer, its door closes, and nobody there can say so any more. A phone that hears nothing of it
    /// may still be paired or not.
    @Test func nobodyPromisesThatThePairingIsStillGood() {
        for failure in Self.all where failure != .unpaired {
            for text in texts(failure) {
                for promise in ["still paired", "is paired", "goes on by itself", "comes back"] { #expect(!text.contains(promise), "\(text)") }
            }
        }
    }

    /// What can be tapped beside each reason.
    @Test func whereAnotherPairingCanHelpItIsOffered() {
        for failure in Self.all {
            let trouble = MachineTrouble(failure, Self.name)
            switch failure {
            case .noMonadd, .stranger: #expect(trouble.canTryAgain && trouble.canPairAgain, "\(failure)")
            // The same again would come of it.
            case .removed, .unpaired, .keyGone: #expect(!trouble.canTryAgain && trouble.canPairAgain, "\(failure)")
            case .refused(_, "seal_refused", _): #expect(!trouble.canTryAgain && !trouble.canPairAgain)
            default: #expect(trouble.canTryAgain && !trouble.canPairAgain, "\(failure)")
            }
        }
    }

    /// After a restart of the computer monadd only has to be started, and another pairing is work for nothing. So what starts it comes first. And
    /// nobody is told to start it where something else is wrong.
    @Test func monaddIsStartedBeforeAnybodyPairsAgain() throws {
        for failure in Self.all {
            let isNamed = [MachineTrouble(failure, Self.name).text, Words.of(failure, Self.name)].map { $0.contains("\"monad daemon start\"") }
            #expect(isNamed == [failure == .noMonadd, failure == .noMonadd], "\(failure)")
        }
        let text = MachineTrouble(.noMonadd, Self.name).text
        let start = try #require(text.firstRange(of: "monad daemon start"))
        let pair = try #require(text.firstRange(of: "pair it again"))
        #expect(start.upperBound < pair.lowerBound)
    }

    @Test func theListSaysWhatIsWrongWithAComputer() {
        func trouble(_ failure: MachineFailure) -> [String] {
            let trouble = MachineTrouble(failure, Self.name)
            return [trouble.title, trouble.text, trouble.line]
        }
        #expect(
            trouble(.unreachable("x")) == ["Studio cannot be reached", "Is it awake, and is Tailscale on here and there?", "Cannot be reached"])
        #expect(
            trouble(.noMonadd) == [
                "Studio is on, but monadd does not answer there",
                "Run \"monad daemon start\" on the computer. That changes nothing about the pairing. "
                    + "If it does not help, this phone may have been taken off the list there: pair it again.",
                "On, but monadd does not answer there",
            ])
        #expect(
            trouble(.stranger(status: 401)) == [
                "Something else answers at the address of Studio",
                "Nothing that it says is shown here. If monad was set up anew there, pair this phone again.", "Something else answers at its address",
            ])
        #expect(
            trouble(.removed) == [
                "Studio removed this phone", "You can still read the saved conversations.",
                "Studio removed this phone. You can still read what is saved here.",
            ])
        #expect(trouble(.keyGone)[0] == "This phone has lost its key for Studio")
        let clocks = MachineFailure.refused(status: 401, code: "clock_differs", message: "")
        #expect(
            trouble(clocks) == [
                "The clocks of this phone and of Studio differ", "They are more than a minute apart. Set both to the right time.",
                "Its clock and the one of this phone differ",
            ])
        // Each of these has a title and a line of its own, and the whole sentence below.
        let own = ["login_refused", "too_many_requests", "too_many_streams", "seal_refused"].compactMap { code in Self.signed.first { $0.code == code } }
        let troubles = own.map { MachineTrouble($0.failure, Self.name) } + [MachineTrouble(.unreadable("x"), Self.name)]
        #expect(Set(troubles.map(\.title) + trouble(clocks).prefix(1)).count == 6 && Set(troubles.map(\.line) + trouble(clocks).suffix(1)).count == 6)
        #expect(troubles.map(\.text) == (own.map(\.failure) + [.unreadable("x")]).map { Words.of($0, Self.name) })
    }

    /// The transcript of a mixed session is asked for again by itself, but some things are not over before a person did something.
    @Test func aMixedSessionSaysWhatAPersonHasToDo() {
        for failure in Self.all {
            let words = Words.ofReading(failure, Self.name)
            switch failure {
            case .refused(_, "login_refused", _), .refused(_, "clock_differs", _), .refused(_, "too_many_requests", _),
                .refused(_, "too_many_streams", _), .refused(_, "seal_refused", _), .stranger, .keyGone:
                #expect(words == Words.of(failure, Self.name), "\(failure)")
            default: #expect(words != Words.of(failure, Self.name), "\(failure)")
            }
        }
    }

    // MARK: On the screens

    /// A reason that a computer gives for as long as it is so.
    private enum Reason: CaseIterable, Sendable { case away, clocks, login, tooMany, somebodyElse, noMonadd, badLine }

    @Test(arguments: Reason.allCases) private func aComputerThatIsNotThereSaysWhyEverywhere(_ reason: Reason) async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        #expect(machine.trouble == nil && machine.absence == nil && machine.stateLine.hasPrefix("Online") && machine.symbol == "desktopcomputer")
        let (failure, reply): (MachineFailure, Between.Reply?) =
            switch reason {
            case .away: (.unreachable(""), nil)
            case .clocks: (.refused(status: 401, code: "clock_differs", message: ""), nil)
            case .login: (.refused(status: 403, code: "login_refused", message: ""), nil)
            case .tooMany: (.refused(status: 429, code: "too_many_requests", message: ""), .computer(429, Between.refusal("too_many_requests")))
            case .somebodyElse: (.stranger(status: 200), nil)
            case .noMonadd: (.noMonadd, nil)
            case .badLine: (.lineBroke, .lost)
            }
        switch reason {
        case .away: await studio.set(isReachable: false)
        case .clocks: await studio.set(clockOffset: .seconds(-90))
        case .login: await studio.set(login: "somebody@example.com")
        case .somebodyElse: await studio.set(standIn: .somebodyElse)
        case .noMonadd: await studio.set(standIn: .tailscale)
        default: if let reply { for request in ["GET /stream", "GET /machine"] { await between.next(request, Array(repeating: reply, count: 500)) } }
        }
        await studio.hangUp()
        let trouble = MachineTrouble(failure, "Studio")
        #expect(!trouble.text.hasPrefix(trouble.title), "the same sentence twice, one under the other")
        try await eventually("it says why") { machine.trouble == trouble }
        #expect(machine.stateLine == trouble.line && machine.absence == Words.of(failure, "Studio") && machine.symbol == trouble.symbol)
        #expect(app.nothingWaits == "Studio \(reason == .away ? "cannot be reached" : "sends nothing"), so a question can still wait there.")
        // Nobody taps anything when it is over.
        if [.somebodyElse, .noMonadd].contains(reason) {
            await studio.set(standIn: nil)
            try await eventually("it is there again") { machine.reach == .online }
        }
        await app.end()
    }

    /// The computer was restarted, and later somebody starts monadd there. The app says how, and goes on with the pairing that it had.
    @Test func onceMonaddIsStartedThePhoneIsBackWithTheSamePairing() async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, machine, _) = try await appWithSomethingBetween(studio)
        await studio.set(standIn: .tailscale)
        try await eventually("it says how to start it") {
            machine.absence == "Studio is on, but monadd does not answer there. Run \"monad daemon start\" on the computer."
        }
        #expect(machine.trouble?.text.hasPrefix("Run \"monad daemon start\" on the computer. That changes nothing about the pairing.") == true)
        // It has another door after a start.
        await studio.openDoor()
        await studio.set(standIn: nil)
        try await eventually("it is there again") { machine.reach == .online }
        #expect(machine.trouble == nil && machine.absence == nil && app.machines.count == 1)
        #expect(await studio.deviceList == ["Duo"])
        await app.end()
    }

    /// There are rows on the screen, so only one line says how it is with the news. That this phone keeps trying is enough for a line that broke,
    /// and too little where a person has to do something, or to wait.
    @Test(arguments: [
        (403, "login_refused", true), (401, "clock_differs", true), (429, "too_many_requests", true), (429, "too_many_streams", true),
        (503, "internal", false),
    ])
    func aConversationSaysWhyItWaits(status: Int, code: String, isSaid: Bool) async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a", turns: [("ask", [.say("answer")])])
        let app = try await app(with: studio)
        let talk = app.machines[0].conversation(session)
        await talk.open()
        try await eventually("live") { talk.link == .live && talk.items.count == 2 }
        await studio.refuse("GET /sessions/*/events", status, code, times: 500)
        await studio.hangUp()
        let words = Words.of(.refused(status: status, code: code, message: "The computer says \(code)."), "Studio")
        try await eventually("refused") { talk.link == .lost(words) }
        #expect(talk.isWorthSaying == isSaid && talk.items.count == 2)
        await talk.close()
        await app.end()
    }

    // MARK: One that is there and takes its time

    private static let isLate = "Studio did not answer in time. It can be busy, or the connection is too slow."

    /// Its stream is open all the while. A start can take longer than this phone waits, and nobody has to look whether it is awake then.
    @Test func whatTakesTooLongIsNotOutOfReach() async throws {
        let studio = FakeMachine(name: "Studio", mixedDemo: true)
        let session = await studio.tell("Tidy up", turns: [("ask", [.say("answer")])])
        await studio.ask(["title": "x", "folder": "/w", "choices": [["id": "n", "name": "No", "kind": "reject_once"]]], in: session)
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        let new = NewSessionModel(app)
        await new.load()
        new.text = "Try this"
        await between.next("POST /sessions", .late)
        #expect(await new.startInSight() == nil)
        #expect(new.problem == "\(Self.isLate)\nThe session may have started all the same. Check the list of sessions.")

        await between.next("PATCH /sessions/\(session)", .late)
        #expect(await machine.rename(session, to: "Another") == Self.isLate)

        try await eventually("a question") { app.questions.count == 1 }
        let item = app.questions[0]
        await between.next("POST /sessions/\(session)/permissions/\(item.question.key)", .late)
        _ = await machine.answer(item, yes: false)
        #expect(app.notice == "Tidy up: \(Self.isLate) Not sure whether your answer arrived.")

        await between.next("GET /sessions/\(session)/events", Array(repeating: .late, count: 500))
        let talk = machine.conversation(session)
        await talk.open()
        try await eventually("it says why") { if case .lost = talk.link { true } else { false } }
        #expect(talk.link == .lost(Self.isLate))
        #expect(machine.reach == .online && machine.stateLine.hasPrefix("Online"))
        #expect(await between.count("GET /stream") == 1)
        await talk.close()
        await app.end()
    }

    /// The list does not come, and the stream stays open. Once that is gone too, nobody knows whether the computer is awake.
    @Test func aListThatComesTooLateIsNotOutOfReach() async throws {
        let studio = FakeMachine(name: "Studio")
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        await between.next("GET /sessions", Array(repeating: .late, count: 500))
        await machine.refresh()
        try await eventually("it says why") { if case .off = machine.reach { true } else { false } }
        #expect(machine.trouble?.title == "Studio did not answer in time" && machine.trouble?.symbol == "exclamationmark.triangle")
        #expect(machine.trouble?.text == "It can be busy, or the connection is too slow." && machine.stateLine == "Did not answer in time")
        #expect(machine.absence == Self.isLate && app.nothingWaits == "Studio sends nothing, so a question can still wait there.")
        #expect(await between.count("GET /stream") == 1)
        await between.next("GET /stream", Array(repeating: .late, count: 500))
        await studio.hangUp()
        try await eventually("nobody answers") { machine.trouble?.title == "Studio cannot be reached" }
        for request in ["GET /stream", "GET /sessions"] { await between.forget(request) }
        try await eventually("it is there again") { machine.reach == .online }
        await app.end()
    }

    /// The key that a finger unlocks is void, and the one that signs the requests is not. So it says what does not go, and all the rest goes.
    @Test func aPhoneThatCannotConfirmSaysSoAndDoesTheRest() async throws {
        let studio = FakeMachine(name: "Studio") { _ in [.ask(title: "x", kind: "execute", command: "x")] }
        let asks = await studio.tell("asks")
        let changes = await studio.tell("changes files", mode: .fix)
        var services = environment([studio])
        services.key = { _ in throw VoidKey.Gone() }
        let app = AppModel(services)
        let key = SoftwareKey()
        try await app.add(studio.device(named: "Duo", key: key), name: "Studio", key: key)
        let machine = app.machines[0]
        #expect(machine.stateLine == "Connecting" && machine.absence == "Connecting to Studio" && machine.symbol == "key.slash")
        await app.becomeActive()
        try await eventually("online") { machine.reach == .online }
        #expect(machine.trouble?.title == "This phone cannot confirm anything on Studio" && machine.stateLine == "Cannot confirm: pair it again")
        #expect(machine.trouble?.text == "Its key for that is gone, as it is after a change of Face ID or Touch ID. What needs no confirmation still works.")
        #expect(machine.symbol == "key.slash" && machine.trouble?.canPairAgain == true && machine.trouble?.canTryAgain == false && machine.absence == nil)
        let talk = machine.conversation(asks)
        await talk.open()
        try await eventually("it can be written there") { talk.link == .live && talk.canSend }
        #expect(talk.whyNotSend == nil)
        talk.draft = "go"
        await talk.send()
        try await eventually("it works on that") { talk.isWorking && talk.questions.count == 1 }
        await talk.stop()
        #expect(await studio.summary(of: asks)?.state == .idle && talk.problem == nil)
        #expect(await machine.rename(asks, to: "Another name") == nil)
        #expect(await studio.summary(of: asks)?.title == "Another name")
        await talk.close()
        // Only where each message has to be confirmed is the key the reason.
        let alone = machine.conversation(changes)
        #expect(!alone.canSend && alone.whyNotSend == "This phone has no key any more. Pair it again to write here.")
        #expect(machine.conversation("elsewhere").whyNotSend == "Studio has not said yet what this session is, so nothing can be sent.")
        await studio.revokeAll()
        try await eventually("removed") { machine.reach == .unpaired }
        #expect(machine.trouble == MachineTrouble(.removed, "Studio") && machine.absence == Words.of(.removed, "Studio"))
        await app.end()
    }

    /// The computer's sentence for this one is about a question, and whoever started a session was asked none. Where a session can be had to ask, that takes
    /// every number back, and nothing says which of the two it was.
    @Test(arguments: [
        (["harness-v1", "options-v1", "providers-v1", "details-v1"], "That took too long. Try it once more."),
        (["harness-v1", "options-v1", "providers-v1", "details-v1", "modes-v1"], "That did not count: it took too long, or somebody had a session ask again. Try it once more."),
    ])
    func whatTookTooLongIsNotAlwaysAQuestion(capabilities: [String], words: String) async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(harnessCapabilities: capabilities)
        let app = try await app(with: studio)
        let new = NewSessionModel(app)
        await new.load()
        new.text = "Try this"
        // The app asks for the finger once more by itself.
        await studio.refuse("POST /sessions", 401, "nonce_refused", times: 2)
        #expect(await new.startInSight() == nil)
        #expect(new.problem == words)
        await app.end()
    }
}
