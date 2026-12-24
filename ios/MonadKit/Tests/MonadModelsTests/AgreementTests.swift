import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// The page that says who gets a chat, from the tap that opens it to the end of it.
@MainActor @Suite struct AgreementTests {
    private typealias S = SwitchScreen
    private static let changed = "The settings on Studio changed, perhaps only the address. Nothing changed for this chat."
    private static func unsureOn(_ holds: String) -> String { "Not sure whether that counted. By the last news the chat is on \(holds)." }
    private static let unsure = "Not sure whether Studio got your yes. Choose the model again. If it asks once more, the yes did not count."
    private static let reason = "Give this whole chat to Anthropic, paid by use"

    // MARK: Before the yes

    /// The three fields go out as they came, for one signature with the words of the page.
    @Test func aYesIsTheSentenceThatWasRead() async throws {
        let screen = try await S()
        try await screen.opens(S.claude)
        #expect(await screen.count("POST /challenge") == 0 && screen.read.reasons.isEmpty)
        let page = try #require(screen.talk.agreement), provider = try #require(page.entry.provider)
        #expect(page.title == "claude-x" && page.sentence == provider.ask)
        #expect(await screen.talk.agree())
        #expect(screen.talk.agreement == nil && screen.marked == S.claude && screen.talk.optionsProblem == nil && !screen.talk.isChoosing)
        #expect(try await screen.agreements == [["backend": .string(S.claude), "ask": .string(provider.ask), "mark": .string(provider.mark)]])
        #expect(screen.read.reasons == [Self.reason])
        let changes = await screen.log(.optionsChanged).compactMap { OptionsChanged(payload: $0.payload) }
        #expect(changes.map(\.agreed) == [provider.ask] && changes.map(\.deviceId) == [screen.talk.deviceId])
        // The provider has the chat from now on.
        #expect(try await screen.tap(S.other) == .done)
        #expect(screen.marked == S.other && screen.read.reasons.count == 1)
        await screen.end()
    }

    /// What was only partly on screen, or for less than the moment after it, is no page that somebody read.
    @Test func thereIsNoYesBeforeAllOfItWasOnScreen() async throws {
        let screen = try await S()
        #expect(try await screen.tap(S.claude) == .asks)
        let page = try #require(screen.talk.agreement).id
        var reading = Reading()
        #expect(await !screen.talk.agree())
        reading.saw(from: 0, to: 200, of: 300)
        screen.talk.saw(reading, of: page)
        #expect(screen.talk.agreement?.isRead == false && screen.pauses.waiting.allSatisfy { $0 != 1 })
        reading.saw(from: 150, to: 300, of: 300)
        screen.talk.saw(reading, of: page)
        #expect(screen.talk.agreement?.isRead == true && screen.talk.agreement?.canSign == false)
        #expect(await !screen.talk.agree())
        try await eventually("a second") { screen.pauses.waiting.contains(1) }
        screen.pauses.end(1)
        try await eventually("a yes") { screen.talk.agreement?.canSign == true }
        // Something covers it, or the lines break elsewhere.
        screen.talk.saw(Reading(), of: page)
        #expect(screen.talk.agreement?.isRead == false && screen.talk.agreement?.canSign == false)
        #expect(await !screen.talk.agree())
        #expect(await screen.count("POST /challenge") == 0)
        #expect(screen.read.reasons.isEmpty)
        await screen.end()
    }

    /// The moment after the first time it was whole says nothing once it was covered.
    @Test func whatIsCoveredWithinTheMomentHasToBeReadAgain() async throws {
        let screen = try await S()
        #expect(try await screen.tap(S.claude) == .asks)
        let page = try #require(screen.talk.agreement).id
        screen.talk.saw(S.whole, of: page)
        try await eventually("a second") { screen.pauses.waiting.contains(1) }
        screen.talk.saw(Reading(), of: page)
        // Its pause is over, because nobody waits for it any more.
        try await eventually("no second") { !screen.pauses.waiting.contains(1) }
        try await screen.rests()
        #expect(screen.talk.agreement?.canSign == false)
        await screen.end()
    }

    /// And it counts for the page that it began on. By the time it is over there can be another screen, or another page for the same model.
    @Test(arguments: [true, false]) func theMomentOfOnePageIsNotThatOfTheNext(isNewScreen: Bool) async throws {
        let screen = try await S()
        #expect(try await screen.tap(S.claude) == .asks)
        let page = try #require(screen.talk.agreement).id
        screen.talk.saw(S.whole, of: page)
        try await eventually("a second") { screen.pauses.waiting.contains(1) }
        if isNewScreen {
            await screen.talk.open()
            await screen.talk.close()
        } else {
            screen.talk.notNow()
            #expect(try await screen.tap(S.claude) == .asks)
        }
        screen.pauses.end(1)
        try await screen.rests()
        let next = try #require(screen.talk.agreement)
        #expect(next.id != page && !next.isRead && !next.canSign)
        try await screen.reads()
        await screen.end()
    }

    /// The computer compares ids by their bytes, and Swift takes the two for the same.
    @Test(arguments: ["native:anthropic/caf\u{E9}", "native:anthropic/cafe\u{301}"]) func twoSpellingsOfOneNameAreTwoModels(backend: String) async throws {
        let screen = try await S([S.Provider("pc", ["qwen"], address: "one"), S.Provider("anthropic", ["caf\u{E9}", "cafe\u{301}"], hasKey: true)])
        let item = try #require(screen.talk.modelGroups.flatMap(\.items).first { $0.backend.utf8.elementsEqual(backend.utf8) })
        #expect(await screen.talk.choose(item) == .asks)
        #expect(try #require(screen.talk.agreement).entry.id.utf8.elementsEqual(backend.utf8))
        await screen.end()
    }

    /// `justGone`: the chat went with its sheet, and its end comes a moment later.
    enum NotThere: CaseIterable { case left, justGone, unread }

    /// Between the tap and the question of Face ID a number is asked for, and by then the phone can be folded or the chat left.
    @Test(arguments: NotThere.allCases) func nobodyIsAskedOnceItIsNotOnScreen(why: NotThere) async throws {
        let screen = try await S()
        try await screen.opens(S.claude)
        await screen.line.after("POST challenge") { @MainActor in
            switch why {
            case .left: await screen.talk.close()
            case .justGone: screen.talk.leave(UUID())
            case .unread: screen.talk.saw(Reading(), of: screen.talk.agreement!.id)
            }
        }
        #expect(await !screen.talk.agree())
        #expect(screen.read.reasons.isEmpty)
        #expect(await screen.count("POST /sessions/*/provider") == 0)
        #expect((screen.talk.agreement == nil) == (why == .left) && screen.talk.agreement?.isBusy != true && !screen.talk.isChoosing)
        #expect(await screen.backend == S.qwen)
        await screen.end()
    }

    /// Nobody takes a text away while it is read. The computer compares, and the yes to an old one does not count.
    @Test func aNewerListDoesNotChangeThePage() async throws {
        let screen = try await S()
        try await screen.opens(S.claude)
        let page = screen.talk.agreement
        await screen.host.set(providers: S.settings(gateway: "a gateway"))
        await screen.talk.lookAgain()
        await screen.machine.refresh()
        #expect(screen.rows.last?.hasPrefix("anthropic, on another computer") == true && screen.talk.agreement == page)
        await screen.end()
    }

    /// After folding the phone the screen is another one, which finds the page and shows it. On that one nobody has read it.
    @Test func aNewScreenFindsThePage() async throws {
        let screen = try await S()
        try await screen.opens(S.claude)
        let before = try #require(screen.talk.agreement)
        await screen.talk.open()
        await screen.talk.close()
        let after = try #require(screen.talk.agreement)
        #expect(after.entry == before.entry && after.id != before.id && !after.isRead && !after.canSign)
        // What the old screen still says of it does not count.
        screen.talk.saw(S.whole, of: before.id)
        #expect(screen.talk.agreement?.isRead == false)
        try await screen.reads()
        #expect(await screen.talk.agree())
        #expect(screen.marked == S.claude)
        await screen.end()
    }

    /// The last screen goes, and with it the page: the next one begins with the chat.
    @Test func leavingTheChatEndsIt() async throws {
        let screen = try await S()
        try await screen.opens(S.claude)
        await screen.talk.close()
        #expect(screen.talk.agreement == nil)
        // One that would open after that does not.
        await screen.talk.open()
        try await eventually("live") { screen.talk.link == .live }
        await screen.line.after("PUT options") { await screen.talk.close() }
        #expect(try await screen.tap(S.claude) == .failed)
        #expect(screen.talk.agreement == nil && screen.talk.optionsProblem == nil)
        #expect(await screen.count("POST /challenge") == 0)
        await screen.end()
    }

    /// Nothing is sent and nothing is remembered, so the next tap asks again.
    @Test func notNow() async throws {
        let screen = try await S()
        try await screen.opens(S.claude)
        let before = await screen.host.requests.count
        screen.talk.notNow()
        #expect(screen.talk.agreement == nil && screen.marked == S.qwen && screen.talk.optionsProblem == nil)
        #expect(await screen.host.requests.count == before)
        #expect(try await screen.tap(S.claude) == .asks)
        #expect(screen.talk.agreement?.isRead == false)
        await screen.end()
    }

    /// Both buttons and the way back are off while it runs, and a second tap is none.
    @Test func whileTheYesIsUnderWay() async throws {
        let screen = try await S(), gate = Gate()
        try await screen.opens(S.claude)
        await screen.line.after("POST provider") { await gate.wait() }
        let yes = Task { await screen.talk.agree() }
        try await eventually("asked") { await gate.isWaitedFor }
        // The page says what it waits for. Nothing is changed before the finger.
        #expect(screen.talk.agreement?.isBusy == true && screen.talk.isChoosing && !screen.talk.isChanging)
        screen.talk.notNow()
        #expect(screen.talk.agreement?.isBusy == true)
        #expect(await !screen.talk.agree())
        // Also when the phone is folded meanwhile.
        await screen.talk.open()
        await screen.talk.close()
        #expect(screen.talk.agreement?.isBusy == true)
        await gate.open()
        #expect(await yes.value)
        #expect(screen.talk.agreement == nil && screen.marked == S.claude && screen.read.reasons.count == 1)
        await screen.end()
    }

    /// The 200 is all that the page waits for. The news of this very yes come first, and whatever is read after them has no answer yet.
    @Test(arguments: [[], ["details-v1"]] as [Set<String>]) func thePageGoesWithTheAnswer(lacks: Set<String>) async throws {
        let screen = try await S(lacks: lacks), gate = Gate()
        try await screen.opens(S.claude)
        await screen.line.after("POST provider") { [line = screen.line, session = screen.session] in
            for read in ["GET options", "GET \(session)"] { await line.before(read, times: .max) { await gate.wait() } }
            try await screen.hears()
        }
        let yes = Task { await screen.talk.agree() }
        try await eventually("the page is gone") { screen.talk.agreement == nil }
        await gate.open()
        #expect(await yes.value)
        #expect(screen.marked == S.claude && screen.talk.optionsProblem == nil && screen.read.reasons.count == 1)
        await screen.end()
    }

    /// The computer looks for the model of the page, up to 2 s. All that time the yes is under way, and nothing else is asked for.
    @Test func thePageIsBusyForAsLongAsTheComputerLooks() async throws {
        let screen = try await S(), llama = try screen.item(S.llama)
        try await screen.opens(S.claude)
        await screen.host.set(providers: [S.Provider("pc", ["qwen", "llama"], address: "one")])
        await screen.host.look(finds: S.settings())
        await screen.host.holdLook()
        let yes = Task { await screen.talk.agree() }
        try await eventually("it looks") { await screen.host.isLooking }
        #expect(screen.talk.isChoosing && screen.talk.agreement?.isBusy == true)
        screen.talk.notNow()
        #expect(await !screen.talk.agree())
        #expect(await screen.talk.choose(llama) == .failed)
        #expect(await !screen.talk.choose(model: "llama"))
        #expect(screen.talk.isChoosing && screen.talk.agreement?.isBusy == true && screen.marked == S.qwen && screen.talk.optionsProblem == nil)
        await screen.host.letLookEnd()
        #expect(await yes.value)
        #expect(screen.talk.agreement == nil && !screen.talk.isChoosing && screen.marked == S.claude && screen.read.reasons.count == 1)
        #expect(try await screen.changes == [["backend": .string(S.claude)]])
        await screen.end()
    }

    @Test func aPhoneWithoutAKeyIsNotAsked() async throws {
        let screen = try await S()
        #expect(screen.talk.whyNoYes == nil)
        let secrets = FakeSecrets(), folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        _ = try await MonadModelsTests.app(with: screen.host, secrets: secrets, folder: folder)
        var phone = environment([screen.host], secrets: secrets, folder: folder)
        phone.key = { _ in throw URLError(.cannotOpenFile) }
        let app = AppModel(phone)
        await app.load()
        let talk = try #require(app.machines.first).conversation(screen.session)
        #expect(talk.whyNoYes == "This phone has no key any more. Pair it again to agree.")
        await app.end()
        await screen.end()
    }

    // MARK: What the computer says to the yes

    /// The settings are others by now, perhaps with the same words. The new ones stand there unread, and nothing is signed for them by itself.
    @Test func theSettingsChangedMeanwhile() async throws {
        let screen = try await S(S.settings(gateway: "one"))
        try await screen.opens(S.claude)
        let before = try #require(screen.talk.agreement)
        await screen.host.set(providers: S.settings(gateway: "two"))
        #expect(await !screen.talk.agree())
        let after = try #require(screen.talk.agreement)
        #expect(after.entry.provider?.ask == before.entry.provider?.ask && after.entry.provider?.mark != before.entry.provider?.mark)
        #expect(after.note == Self.changed && !after.isRead && !after.canSign && !after.isBusy && after.id != before.id)
        #expect(screen.read.reasons.count == 1 && screen.talk.optionsProblem == nil)
        #expect(await screen.backend == S.qwen)
        // The next yes is another tap, under what holds now.
        try await screen.reads()
        #expect(await screen.talk.agree())
        #expect(screen.marked == S.claude && screen.read.reasons.count == 2)
        await screen.end()
    }

    /// And the entry is gone by then.
    @Test func theModelIsGoneMeanwhile() async throws {
        for (isGone, words) in [(true, "Not offered on Studio now. Nothing changed."), (false, "Studio did not say who would get this chat. Nothing changed.")] {
            let screen = try await S()
            try await screen.opens(S.claude)
            if isGone {
                await screen.host.set(providers: [S.Provider("pc", ["qwen"], address: "one")])
            } else {
                await screen.host.set(providers: S.settings(gateway: "one"))
                await screen.line.after("POST provider") { await screen.host.set(providers: [S.Provider("pc", ["qwen"], address: "one")]) }
            }
            #expect(await !screen.talk.agree())
            #expect(screen.talk.agreement == nil && screen.talk.optionsProblem == words && screen.marked == S.qwen)
            await screen.end()
        }
    }

    /// Whatever keeps the yes from counting there, the page stays and is read once more, and nobody is asked a second time by itself.
    @Test(arguments: [
        ("nonce_refused", "That did not count: it came too late. Agree once more."),
        ("signature_invalid", "Studio could not check your confirmation. Try it once more, and pair this phone again if that does not help."),
    ]) func aYesThatDidNotCount(code: String, words: String) async throws {
        let screen = try await S()
        try await screen.opens(S.claude)
        let before = try #require(screen.talk.agreement)
        await screen.host.refuse("POST /sessions/*/provider", 401, code)
        #expect(await !screen.talk.agree())
        let after = try #require(screen.talk.agreement)
        #expect(after.note == words && after.entry == before.entry && !after.isRead && !after.canSign && !after.isBusy && after.id != before.id)
        #expect(screen.read.reasons.count == 1 && screen.talk.optionsProblem == nil && !screen.talk.isChoosing)
        #expect(await screen.count("POST /sessions/*/provider") == 1)
        await screen.end()
    }

    /// It did not go out: the person said no to Face ID, or there was no line for the number.
    @Test(arguments: [true, false]) func aYesThatDidNotGoOut(isAway: Bool) async throws {
        let screen = try await S()
        try await screen.opens(S.claude)
        if isAway { screen.finger.isAway = true } else { await screen.line.before("POST challenge") { throw URLError(.notConnectedToInternet) } }
        #expect(await !screen.talk.agree())
        let page = try #require(screen.talk.agreement)
        #expect(page.note?.hasPrefix(isAway ? "Not confirmed, so nothing was sent." : "Studio ") == true, "\(page.note ?? "")")
        #expect(!page.isRead && !page.canSign && !page.isBusy && screen.talk.optionsProblem == nil)
        #expect(await screen.count("POST /sessions/*/provider") == 0)
        screen.finger.isAway = false
        try await screen.reads()
        #expect(await screen.talk.agree())
        await screen.end()
    }

    /// In the words that a tap gets.
    @Test(arguments: [
        (400, "model_unavailable", "Not offered on Studio now. Nothing changed."), (403, "not_writable", ""), (404, "not_found", ""), (409, "session_closed", ""),
        (429, "too_many_changes", "This phone changed the model or effort on Studio too often"),
    ]) func aRefusalEndsThePage(status: Int, code: String, words: String) async throws {
        let screen = try await S()
        try await screen.opens(S.claude)
        await screen.host.refuse("POST /sessions/*/provider", status, code)
        #expect(await !screen.talk.agree())
        #expect(screen.talk.agreement == nil && screen.marked == S.qwen && screen.talk.optionsProblem?.hasPrefix(words) == true, "\(screen.talk.optionsProblem ?? "")")
        #expect(screen.read.reasons.count == 1)
        await screen.end()
    }

    // MARK: No answer

    @Test(arguments: [true, false]) func aLostAnswer(didCount: Bool) async throws {
        let screen = try await S()
        try await screen.opens(S.claude)
        if didCount { await screen.line.after("POST provider") { throw URLError(.networkConnectionLost) } }
        else { await screen.line.before("POST provider") { throw URLError(.networkConnectionLost) } }
        #expect(await screen.talk.agree() == didCount)
        #expect(screen.talk.agreement == nil && screen.marked == (didCount ? S.claude : S.qwen))
        #expect(screen.talk.optionsProblem == (didCount ? nil : Self.unsure) && screen.read.reasons.count == 1)
        // It says itself what it is about.
        #expect(screen.talk.choiceProblem == screen.talk.optionsProblem)
        // The next tap settles it.
        #expect(try await screen.tap(S.claude) == (didCount ? .done : .asks))
        #expect(screen.talk.optionsProblem == nil)
        await screen.end()
    }

    /// Neither the options nor the news say it, only the log, and there somebody else can have chosen since. The mark goes by that, and so does what
    /// VoiceOver hears of it. Then the chat does not go on at the model of this yes, although that counted.
    @Test(arguments: [true, false]) func onlyTheLogSaysThatItCounted(isChosenSince: Bool) async throws {
        let screen = try await S(), name = isChosenSince ? "claude-y" : "claude-x"
        try await screen.opens(S.claude)
        await screen.host.withhold("event", "session")
        await screen.line.before("GET options") { throw URLError(.networkConnectionLost) }
        await screen.line.after("POST provider") {
            if isChosenSince { try await screen.airAgrees(to: S.other) }
            throw URLError(.networkConnectionLost)
        }
        #expect(await screen.talk.agree() == !isChosenSince)
        #expect(screen.talk.agreement == nil && screen.marked == (isChosenSince ? S.other : S.claude))
        #expect(screen.talk.optionsProblem == (isChosenSince ? Self.meanwhile("claude-y (Anthropic)") : nil))
        #expect(screen.talk.spokenChoice == "\(name) is chosen, Anthropic, paid by use")
        await screen.end()
    }

    /// Somebody chose before this yes came there, and that is all that the news have said. The log knows the later one, and it is this yes.
    @Test func theLogIsNewerThanTheNews() async throws {
        let screen = try await S()
        try await screen.opens(S.claude)
        await screen.line.before("POST provider") {
            _ = try await screen.air.choose(backend: S.llama, in: screen.session)
            try await screen.hears()
            await screen.host.withhold("event", "session")
        }
        await screen.line.after("POST provider") { [line = screen.line, session = screen.session] in
            for read in ["GET options", "GET \(session)"] { await line.before(read, times: 2) { throw URLError(.networkConnectionLost) } }
            throw URLError(.networkConnectionLost)
        }
        #expect(await screen.talk.agree())
        #expect(screen.talk.agreement == nil && screen.marked == S.claude && screen.talk.optionsProblem == nil)
        await screen.end()
    }

    /// The chat is at Anthropic by a gateway, for which this phone agreed. Then the name leads to the company itself, and "go" waits for a yes.
    private func atTheCompany(isKnown: Bool = true) async throws -> SwitchScreen {
        let screen = try await S(S.settings(gateway: "one"))
        try await screen.opens(S.claude)
        #expect(await screen.talk.agree())
        try await screen.isRefused(with: S.settings(), isKnown: isKnown)
        await screen.talk.lookAgain()
        try await screen.opens(S.claude)
        #expect(screen.talk.agreement?.entry.provider?.mark == "company")
        return screen
    }

    /// The model stays the one that it was, so only the log can say that it counted, also while the news of it are behind. The earlier yes is in that
    /// log too, and is not this one.
    @Test(arguments: [true, false], [true, false]) func aLostAnswerWhereTheModelStays(didCount: Bool, isBehind: Bool) async throws {
        let screen = try await atTheCompany()
        if isBehind { await screen.host.withhold("event") }
        if didCount { await screen.line.after("POST provider") { throw URLError(.networkConnectionLost) } }
        else { await screen.line.before("POST provider") { throw URLError(.networkConnectionLost) } }
        #expect(await screen.talk.agree() == didCount)
        #expect(screen.talk.agreement == nil && screen.marked == S.claude && screen.talk.optionsProblem == (didCount ? nil : Self.unsure))
        try await screen.rests()
        #expect(await screen.log(.prompt).count == (didCount ? 2 : 1))
        await screen.end()
    }

    /// Also before the row came that says why it waits.
    @Test(arguments: [true, false]) func aYesSendsWhatWaitedForIt(isKnown: Bool) async throws {
        let screen = try await atTheCompany(isKnown: isKnown)
        #expect(await screen.talk.agree())
        #expect(screen.talk.waitsFor == nil && screen.talk.heldNotice == nil)
        await screen.host.withhold(nil)
        try await screen.wentOut()
        #expect(screen.read.reasons == ["Give this whole chat to anthropic, on another computer, paid by use", Self.reason])
        await screen.end()
    }

    /// The chat is too long for the model that it is on. What nobody got goes out once more only after another choice, and an agreement is one.
    @Test func aYesLetsWhatWasTooLongGoOutOnceMore() async throws {
        let screen = try await S()
        await screen.host.endNext(.tooLong("This chat is longer than its model takes."))
        screen.talk.draft = "go"
        await screen.talk.send()
        try await eventually("nobody got it") { screen.talk.items.contains { screen.talk.lost($0.id) == .chooseFirst } }
        let row = try #require(screen.talk.items.first { screen.talk.lost($0.id) == .chooseFirst }).id
        try await screen.opens(S.claude)
        #expect(screen.talk.lost(row) == .chooseFirst)
        #expect(await screen.talk.agree())
        try await eventually("it can go out") { screen.talk.lost(row) == .again }
        await screen.talk.sendAnew(row)
        try await screen.wentOut()
        #expect(await screen.log(.prompt).count == 2 && screen.read.reasons == [Self.reason] && screen.talk.problem == nil)
        await screen.end()
    }

    /// The log could not be read with the lost answer. Its row comes later, and then nobody has to wonder, also when somebody chooses another one
    /// after that. `isRowFirst`: it was there before.
    @Test(arguments: [true, false]) func theRowOfTheYesEndsTheDoubt(isRowFirst: Bool) async throws {
        let screen = try await atTheCompany(), rows = screen.talk.items.count
        if !isRowFirst { await screen.host.withhold("event") }
        await screen.line.after("POST provider") { [line = screen.line] in
            // The queue asks for it too, because "go" went out.
            await line.before("GET events", times: .max) { throw URLError(.networkConnectionLost) }
            if isRowFirst { try await eventually("its row") { await screen.talk.items.count > rows } }
            throw URLError(.networkConnectionLost)
        }
        #expect(await screen.talk.agree() == isRowFirst)
        #expect(screen.talk.optionsProblem == (isRowFirst ? nil : Self.unsure))
        await screen.line.forget()
        await screen.host.withhold(nil)
        await screen.host.hangUp()
        await screen.app.networkChanged()
        try await eventually("its row") { screen.talk.optionsProblem == nil }
        try await screen.airAgrees(to: S.llama)
        try await eventually("the other one") { screen.marked == S.llama }
        try await screen.rests()
        #expect(screen.talk.optionsProblem == nil)
        await screen.end()
    }

    // MARK: Two phones

    /// The page stays when the other one agrees, and the yes under it is one more to the same.
    @Test func theOtherPhoneAgreesMeanwhile() async throws {
        let screen = try await S()
        try await screen.opens(S.claude)
        let page = screen.talk.agreement
        try await screen.airAgrees(to: S.claude)
        try await eventually("the news") { screen.marked == S.claude }
        #expect(screen.talk.agreement == page)
        #expect(await screen.talk.agree())
        #expect(screen.talk.agreement == nil && screen.marked == S.claude)
        #expect(await screen.log(.optionsChanged).count == 1)
        await screen.end()
    }

    private static func meanwhile(_ name: String) -> String { "Somebody chose another model meanwhile: \(name)." }

    /// The computer looks for the model of the page, and another choice is taken before that is over. The page goes, the chat is at the other one, and
    /// nobody has agreed to anything by this yes.
    @Test(arguments: [true, false], [[], ["details-v1"]] as [Set<String>]) func aYesThatWasOvertaken(isNewsFirst: Bool, lacks: Set<String>) async throws {
        let screen = try await S(lacks: lacks), claude = try screen.item(S.claude)
        try await screen.opens(S.claude)
        #expect(try await screen.isOvertaken(asking: "claude-x", by: S.llama, isNewsFirst: isNewsFirst) { await screen.talk.agree() } == false)
        #expect(screen.talk.agreement == nil && screen.marked == S.llama && !screen.talk.isChoosing)
        #expect(screen.talk.optionsProblem == Self.meanwhile("llama (pc)") && screen.talk.spokenChoice == "llama is chosen, pc, on another computer")
        await screen.host.withhold(nil)
        try await screen.rests()
        #expect(screen.talk.optionsProblem == Self.meanwhile("llama (pc)"))
        // The next tap asks again, and nothing was signed twice for it.
        #expect(await screen.talk.choose(claude) == .asks)
        #expect(screen.talk.agreement?.canSign == false && screen.talk.optionsProblem == nil && screen.read.reasons == [Self.reason])
        try await screen.reads()
        #expect(await screen.talk.agree())
        #expect(screen.marked == S.claude && screen.read.reasons.count == 2)
        await screen.end()
    }

    /// It counted, and another choice came before its answer did.
    @Test(arguments: [true, false], [[], ["details-v1"]] as [Set<String>]) func aLaterChoiceBeforeTheAnswerToAYes(isBack: Bool, lacks: Set<String>) async throws {
        let screen = try await S(lacks: lacks), later = isBack ? S.qwen : S.llama
        try await screen.opens(S.claude)
        await screen.line.after("POST provider") {
            _ = try await screen.air.choose(backend: later, in: screen.session)
            try await screen.rests()
        }
        #expect(await !screen.talk.agree())
        #expect(screen.talk.agreement == nil && screen.marked == later)
        #expect(screen.talk.optionsProblem == Self.meanwhile(isBack ? "qwen (pc)" : "llama (pc)"))
        await screen.end()
    }

    /// Whether the lost yes counted, only the log says. That another choice holds, the computer says in any case. `isBack`: that is the model of
    /// before, and where the yes is not in the log it holds because nothing changed.
    @Test(arguments: [true, false], [true, false]) func aLostAnswerAndAnotherChoice(didCount: Bool, isBack: Bool) async throws {
        let screen = try await S(), later = isBack ? S.qwen : S.llama
        try await screen.opens(S.claude)
        await screen.host.withhold("event", "session")
        let lose: Line.Event = {
            _ = try await screen.air.choose(backend: later, in: screen.session)
            throw URLError(.networkConnectionLost)
        }
        if didCount { await screen.line.after("POST provider", lose) } else { await screen.line.before("POST provider", lose) }
        #expect(await !screen.talk.agree())
        #expect(screen.talk.agreement == nil && screen.marked == later)
        #expect(screen.talk.optionsProblem == (didCount ? Self.meanwhile(isBack ? "qwen (pc)" : "llama (pc)") : isBack ? Self.unsure : Self.unsureOn("llama (pc)")))
        await screen.end()
    }

    /// The options and the log are asked for at once after a lost answer, and somebody chooses between the two. The later one of them counts.
    @Test(arguments: [true, false]) func theLogAndTheOptionsAreNotOfOneMoment(isLogLater: Bool) async throws {
        let screen = try await S(), gate = Gate()
        try await screen.opens(S.claude)
        await screen.host.withhold("event", "session")
        let (first, second) = isLogLater ? ("GET options", "GET events") : ("GET events", "GET options")
        await screen.line.after("POST provider") {
            if isLogLater { _ = try await screen.air.choose(backend: S.qwen, in: screen.session) }
            await screen.line.after(first) { await gate.open() }
            await screen.line.before(second) {
                await gate.wait()
                _ = try await screen.air.choose(backend: isLogLater ? S.claude : S.qwen, in: screen.session)
            }
            throw URLError(.networkConnectionLost)
        }
        #expect(await screen.talk.agree() == isLogLater)
        #expect(screen.talk.agreement == nil && screen.marked == (isLogLater ? S.claude : S.qwen))
        #expect(screen.talk.optionsProblem == (isLogLater ? nil : Self.meanwhile("qwen (pc)")))
        await screen.end()
    }
}
