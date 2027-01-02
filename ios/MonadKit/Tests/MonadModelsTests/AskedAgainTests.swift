import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// A sheet of which the pauses last until the test ends them, and the clock goes only where the test has it go.
@MainActor private struct AskedStage {
    let stage: FolderStage
    let new: NewSessionModel
    let pauses = Pauses()
    let clock = AskingRoom.Clock()

    /// A tap, and what came of it.
    @MainActor final class Tap {
        fileprivate(set) var session: SessionItem?
        fileprivate(set) var isOver = false
    }

    /// The first model of these is chosen. Nothing of who gets a message was on screen yet.
    init(_ backends: [JSONValue], capabilities: [String]? = nil, meanwhile: @escaping @Sendable (FakeMachine) async -> Void = { _ in }) async throws {
        stage = try await FolderStage(meanwhile: meanwhile) { [pauses, clock] phone in
            phone.pause = { await pauses.wait($0) }
            phone.now = { clock.now }
        }
        if let capabilities { await stage.host.set(harnessCapabilities: capabilities) }
        await stage.host.set(backends: backends)
        await stage.machine.refresh()
        new = await stage.sheet()
        if new.model == nil { new.model = new.models.first }
        #expect(new.canStart && new.whoLine != nil)
    }

    var looks: Int { get async { await stage.asked("GET /machine") } }
    var reasons: [String] { stage.read.reasons }

    /// The start waits this long and for nothing else.
    func rests(_ seconds: Int64) async throws { try await eventually("a pause of \(seconds) and not of \(pauses.waiting)") { pauses.waiting == [seconds] } }

    /// All of it was on screen, above the button or on the page.
    func read(onPage: Bool = false) async throws {
        guard onPage else { return new.seeLine() }
        new.saw(Reading(), ofLine: try #require(new.whoLine))
        new.next()
        try await readPage()
    }
    func readPage() async throws {
        new.saw(.whole, of: try #require(new.page).id)
        try await rests(1)
        pauses.end(1)
        try await eventually("it was read") { new.page?.canSign == true }
    }

    func tap() -> Tap {
        let tap = Tap()
        Task {
            tap.session = await new.start()
            tap.isOver = true
        }
        return tap
    }
    /// What the tap gave. It waits for no pause that the test does not end.
    func end(of tap: Tap) async throws -> SessionItem? {
        try await eventually("the start is over, and not in a pause of \(pauses.waiting)") { tap.isOver }
        return tap.session
    }

    /// What the answers from now on say, one after the other. The last one goes on.
    func answers(_ all: [[JSONValue]]) async {
        for backends in all { await stage.line.before("GET machine") { [host = stage.host] in await host.set(backends: backends) } }
    }
    /// An answer comes that nobody at the sheet asked for.
    func hears(_ backends: [JSONValue]) async {
        await stage.host.set(backends: backends)
        await stage.machine.refresh()
    }
}

/// What stands on the sheet of who gets a message can be minutes old, so the phone asks once more right before the finger. Nothing is signed that was
/// not on screen, and one tap is one question of Face ID at most.
@MainActor @Suite(.timeLimit(.minutes(1))) struct AskedAgainTests {
    private typealias Said = Entry.Said
    private typealias Provider = FakeMachine.Provider
    nonisolated private static let changed = "The settings on Studio changed. Read this once more."
    nonisolated private static let saysNow = "Studio says now who gets this message. Read it before you start."
    nonisolated private static let meanwhile = "Something changed meanwhile. Read it once more."
    nonisolated private static let half = {
        var half = Reading()
        half.saw(from: 50, to: 100, of: 100)
        return half
    }()

    // MARK: The tap

    /// What the person read, where, and what the computer says from the tap on. The last answer goes on.
    struct Row: Sendable, CustomTestStringConvertible {
        fileprivate var read: Entry.Said
        fileprivate var isOnPage = false
        fileprivate var answers: [Entry.Said]
        /// How long each pause between the tap and its end is, in seconds.
        fileprivate var pauses: [Int] = []
        /// What the page says above the sentence. Nil where a finger is asked for.
        fileprivate var notice: String?
        var testDescription: String { "\(isOnPage ? "page" : "sheet"): \(read), then \(answers.map { "\($0)" }.joined(separator: ", "))" }
    }

    /// Six answers without it, of which the sheet had one where it stood there already.
    nonisolated private static let (five, four) = ([2, 2, 2, 2, 2], [2, 2, 2, 2])

    @Test(arguments: [
        // It is as it was, if not at once.
        Row(read: .anthropic, answers: [.anthropic]),
        Row(read: .anthropic, answers: [.nothing, .anthropic], pauses: [2]),
        Row(read: .anthropic, answers: [.nothing, .nothing, .anthropic], pauses: [2, 2]),
        Row(read: .elsewhere, answers: [.elsewhere]),
        Row(read: .elsewhere, answers: [.nothing, .elsewhere], pauses: [2]),
        Row(read: .replaced, answers: [.replaced]),
        Row(read: .nothing, answers: [.nothing], pauses: four),
        // The other one of the two that are one thing for a person. It stands there for a second.
        Row(read: .nothing, answers: [.anthropic], pauses: [1]),
        Row(read: .nothing, answers: [.nothing, .anthropic], pauses: [2, 1]),
        Row(read: .anthropic, answers: [.nothing], pauses: five + [1]),
        // Any other one is read before the finger.
        Row(read: .anthropic, answers: [.elsewhere], notice: changed),
        Row(read: .anthropic, answers: [.nothing, .elsewhere], pauses: [2], notice: changed),
        Row(read: .anthropic, answers: [.replaced], notice: meanwhile),
        Row(read: .nothing, answers: [.nothing, .elsewhere], pauses: [2], notice: saysNow),
        Row(read: .elsewhere, answers: [.anthropic], notice: changed),
        Row(read: .elsewhere, answers: [.nothing], pauses: five, notice: meanwhile),
        Row(read: .replaced, answers: [.anthropic], notice: saysNow),
        Row(read: .replaced, answers: [.nothing], pauses: five, notice: meanwhile),
        // On the page, where the two are two.
        Row(read: .anthropic, isOnPage: true, answers: [.anthropic]),
        Row(read: .anthropic, isOnPage: true, answers: [.nothing, .anthropic], pauses: [2]),
        Row(read: .elsewhere, isOnPage: true, answers: [.nothing, .elsewhere], pauses: [2]),
        Row(read: .nothing, isOnPage: true, answers: [.nothing], pauses: four),
        Row(read: .nothing, isOnPage: true, answers: [.nothing, .anthropic], pauses: [2], notice: saysNow),
        Row(read: .anthropic, isOnPage: true, answers: [.nothing], pauses: five, notice: meanwhile),
        Row(read: .anthropic, isOnPage: true, answers: [.nothing, .elsewhere], pauses: [2], notice: changed),
    ]) func theTapWaitsForIt(row: Row) async throws {
        let sheet = try await AskedStage([row.read.entry]), new = sheet.new, last = try #require(row.answers.last)
        #expect(new.whoLine == row.read.line)
        try await sheet.read(onPage: row.isOnPage)
        await sheet.answers(row.answers.map { [$0.entry] })
        let looks = await sheet.looks, page = new.page?.id
        // The button has the room for these words before anybody waits.
        #expect(new.longestAsking == "Asking Studio" && new.askingWho == nil)
        let tap = sheet.tap()
        for (number, pause) in row.pauses.enumerated() {
            try await sheet.rests(Int64(pause))
            #expect(await sheet.looks == looks + number + 1)
            #expect(new.isBusy && !new.canStart && !new.isReady && new.sending == nil && new.page?.id == page && sheet.reasons.isEmpty)
            #expect(new.changeNotice == nil && new.spokenChange == nil)
            // Another tap does nothing meanwhile, and nothing moves.
            #expect(await new.start() == nil)
            new.next()
            new.notNow()
            #expect(new.askingWho == (pause == 2 ? "Asking Studio" : nil) && new.whoLine == (pause == 2 ? row.read.line : last.line))
            if pause == 1 { new.seeLine() }
            sheet.pauses.end(pause)
        }
        let session = try await sheet.end(of: tap)
        #expect(await sheet.looks == looks + row.pauses.count { $0 == 2 } + 1)
        #expect(!new.isBusy && new.askingWho == nil && new.problem == nil)
        if let notice = row.notice {
            #expect(session == nil && sheet.reasons.isEmpty)
            #expect(await sheet.stage.asked("POST /challenge") == 0)
            let next = try #require(new.page)
            #expect(next.id != page && next.note == notice && next.sentence == last.line && !next.canSign && !next.isBusy)
            // It is read there, and then one tap is one finger.
            try await sheet.readPage()
            #expect(try await sheet.end(of: sheet.tap()) != nil)
        } else {
            #expect(session != nil)
        }
        #expect(new.page == nil && sheet.reasons == [last.reason])
        await sheet.stage.app.end()
    }

    /// Its own sentence and the one of the computer are the same letter for letter, so nobody waits for the second. Any other one is news.
    @Test func codexIsAskedOnce() async throws {
        func codex(_ receiver: JSONValue?) -> JSONValue {
            var fields = Entry.codex().object ?? [:]
            fields["receiver"] = receiver
            return .object(fields)
        }
        let sheet = try await AskedStage([codex(FakeMachine.receiver(of: "OpenAI"))]), new = sheet.new
        #expect(new.longestAsking == nil)
        try await sheet.read()
        sheet.stage.read.isRefused = true
        for receiver in [nil, FakeMachine.receiver(of: "OpenAI")] {
            await sheet.answers([[codex(receiver)]])
            let looks = await sheet.looks
            #expect(try await sheet.end(of: sheet.tap()) == nil)
            #expect(await sheet.looks == looks + 1)
            #expect(new.page == nil && new.problem?.hasPrefix("Not confirmed") == true && !new.needsPage && new.isReady)
        }
        #expect(sheet.reasons == Array(repeating: "Start a session in \u{201C}monad\u{201D} on Studio, with OpenAI", count: 2))
        await sheet.answers([[codex(FakeMachine.receiver(of: "Example"))]])
        #expect(try await sheet.end(of: sheet.tap()) == nil)
        #expect(new.page?.note == Self.changed && new.page?.sentence == "Example gets this message and all that the session reads." && sheet.reasons.count == 2)
        await sheet.stage.app.end()
    }

    /// Of a model whose provider stands above the button the computer compares what was shown, so the phone asks for nothing.
    @Test func whatTheComputerComparesIsNotAskedFor() async throws {
        let sheet = try await AskedStage([Provider("studio", ["qwen"], address: "one", isHere: true).entry("qwen", on: "Studio")])
        try await sheet.read()
        let looks = await sheet.looks
        #expect(try await sheet.end(of: sheet.tap()) != nil)
        #expect(await sheet.looks == looks && sheet.reasons.count == 1)
        await sheet.stage.app.end()
    }

    // MARK: How long

    /// Ten seconds, and then it starts with what is known. An older computer never says it, so nobody waits for it twice, however slow it is.
    @Test func nobodyWaitsForItTwice() async throws {
        let sheet = try await AskedStage([Said.nothing.entry]), new = sheet.new
        sheet.stage.read.isRefused = true
        try await sheet.read()
        await sheet.stage.line.after("GET machine") { [clock = sheet.clock] in clock.go(11) }
        var looks = await sheet.looks
        #expect(try await sheet.end(of: sheet.tap()) == nil)
        #expect(await sheet.looks == looks + 1 && sheet.reasons == [Said.nothing.reason])
        // It was away from the screen for the finger.
        try await sheet.read()
        #expect(new.isReady && !new.needsPage)
        looks = await sheet.looks
        #expect(try await sheet.end(of: sheet.tap()) == nil)
        #expect(await sheet.looks == looks + 1 && sheet.reasons == [Said.nothing.reason, Said.nothing.reason])
        // One that says it after all is worth waiting for.
        await sheet.hears([Said.anthropic.entry])
        try await sheet.read()
        await sheet.answers([[Said.nothing.entry], [Said.anthropic.entry]])
        let tap = sheet.tap()
        try await sheet.rests(2)
        sheet.pauses.end(2)
        _ = try await sheet.end(of: tap)
        #expect(sheet.reasons.last == Said.anthropic.reason && sheet.reasons.count == 3)
        await sheet.stage.app.end()
    }

    /// A computer of today leaves it out of each answer that comes long after its last look, and looks then. Whoever opens the app now and then gets only such
    /// answers, and these do not make it an older one. Six that come soon after each other do, for good.
    @Test func answersFarApartDoNotCountTogether() async throws {
        let sheet = try await AskedStage([Said.nothing.entry]), machine = sheet.stage.machine
        for _ in 0..<8 {
            sheet.clock.go(360)
            _ = await machine.readOffer()
            #expect(machine.saysWhoSoon)
        }
        for _ in 0..<5 {
            #expect(machine.saysWhoSoon)
            sheet.clock.go(5)
            _ = await machine.readOffer()
        }
        #expect(!machine.saysWhoSoon)
        sheet.clock.go(3_600)
        _ = await machine.readOffer()
        #expect(!machine.saysWhoSoon)
        await sheet.stage.app.end()
    }

    /// Or what was chosen is gone by then, and no look at Claude Code brings it back. Why nothing starts stands on the sheet.
    @Test(arguments: [[Entry.model("sonnet", "Sonnet")], [Entry.model("opus", "Opus", ["low"])]]) func whatIsGoneIsNotWaitedFor(models: [JSONValue]) async throws {
        let sheet = try await AskedStage([Said.anthropic.entry]), new = sheet.new
        new.effort = "high"
        try await sheet.read()
        await sheet.answers([[.object((Said.nothing.entry.object ?? [:]).merging(["models": .array(models)]) { $1 })]])
        #expect(try await sheet.end(of: sheet.tap()) == nil)
        #expect(new.page == nil && new.problem == nil && new.modelNotice != nil && !new.canStart && !new.isBusy && new.askingWho == nil && sheet.reasons.isEmpty)
        await sheet.stage.app.end()
    }

    /// No answer signs nothing, at the tap and while the phone waits. The text stays, and the next tap starts.
    @Test(arguments: [false, true], [false, true]) func noAnswerSignsNothing(isOnPage: Bool, isLater: Bool) async throws {
        let sheet = try await AskedStage([Said.anthropic.entry]), new = sheet.new
        try await sheet.read(onPage: isOnPage)
        if isLater { await sheet.answers([[Said.nothing.entry]]) }
        let tap = sheet.tap()
        if isLater { try await sheet.rests(2) }
        await sheet.stage.line.before("GET machine", times: .max) { throw URLError(.cannotConnectToHost) }
        if isLater { sheet.pauses.end(2) }
        #expect(try await sheet.end(of: tap) == nil)
        #expect((isOnPage ? new.page?.note : new.problem)?.hasPrefix("Studio cannot be reached.") == true && (new.page != nil) == isOnPage)
        #expect(!new.isBusy && new.askingWho == nil && new.text == "Look at the build" && sheet.reasons.isEmpty)
        #expect(await sheet.stage.asked("POST /challenge") == 0)
        await sheet.stage.line.forget()
        await sheet.hears([Said.anthropic.entry])
        if isOnPage { try await sheet.readPage() } else { try await sheet.read() }
        #expect(try await sheet.end(of: sheet.tap()) != nil)
        #expect(sheet.reasons == [Said.anthropic.reason])
        await sheet.stage.app.end()
    }

    // MARK: What was not on screen

    /// The new sentence came under the tap, and not all of it has room, or nothing measured it. Nobody starts under it then.
    @Test(arguments: [(Said.nothing, Said.anthropic, saysNow), (.anthropic, .nothing, meanwhile)], [half, Reading(), nil])
    private func theNewOneHasToBeOnScreen(said: (Said, Said, String), seen: Reading?) async throws {
        let (before, after, notice) = said
        let sheet = try await AskedStage([before.entry]), new = sheet.new
        // An older computer, or one that looked: nobody waits for more.
        while sheet.stage.machine.saysWhoSoon { _ = await sheet.stage.machine.readOffer() }
        try await sheet.read()
        if after == .nothing { await sheet.stage.line.after("GET machine") { [clock = sheet.clock] in clock.go(11) } }
        await sheet.answers([[after.entry]])
        let tap = sheet.tap()
        try await sheet.rests(1)
        #expect(new.whoLine == after.line && new.changeNotice == nil && new.spokenChange == nil)
        if let seen { new.saw(seen, ofLine: after.line) }
        sheet.pauses.end(1)
        #expect(try await sheet.end(of: tap) == nil)
        #expect(new.page?.note == notice && new.page?.sentence == after.line && new.page?.canSign == false && sheet.reasons.isEmpty)
        try await sheet.readPage()
        #expect(try await sheet.end(of: sheet.tap()) != nil)
        #expect(sheet.reasons == [after.reason])
        await sheet.stage.app.end()
    }

    /// One more answer, in the second for which the new sentence stands there.
    @Test func stillAnotherOneInThatSecond() async throws {
        let sheet = try await AskedStage([Said.nothing.entry]), new = sheet.new
        try await sheet.read()
        await sheet.answers([[Said.anthropic.entry]])
        let tap = sheet.tap()
        try await sheet.rests(1)
        new.seeLine()
        await sheet.hears([Said.elsewhere.entry])
        #expect(new.whoLine == Said.anthropic.line && new.changeNotice == nil)
        sheet.pauses.end(1)
        #expect(try await sheet.end(of: tap) == nil)
        #expect(new.page?.note == Self.saysNow && new.page?.sentence == Said.elsewhere.line && sheet.reasons.isEmpty)
        await sheet.stage.app.end()
    }

    /// After the phone asked, and before the question of Face ID. One that only got too old says nothing of anybody else, and nothing changes under the finger.
    @Test(arguments: [
        (Said.anthropic, Said.nothing, true), (.nothing, .anthropic, true), (.anthropic, .elsewhere, false), (.elsewhere, .anthropic, false), (.elsewhere, .nothing, false),
    ])
    private func nothingChangesUnderTheFinger(before: Said, after: Said, isAsked: Bool) async throws {
        let under = Under()
        let sheet = try await AskedStage([before.entry], meanwhile: { _ in await under.look() }), new = sheet.new
        under.new = new
        while sheet.stage.machine.saysWhoSoon { _ = await sheet.stage.machine.readOffer() }
        try await sheet.read()
        await sheet.stage.line.after("POST challenge") { [host = sheet.stage.host, machine = sheet.stage.machine] in
            await host.set(backends: [after.entry])
            await machine.refresh()
        }
        #expect(try await (sheet.end(of: sheet.tap()) != nil) == isAsked)
        #expect(sheet.reasons == (isAsked ? [before.reason] : []) && under.lines == (isAsked ? [before.line] : []) && new.page == nil && !new.isBusy)
        if !isAsked {
            #expect(new.problem?.hasPrefix("Not confirmed") == true && new.whoLine == after.line && new.changeNotice != nil && new.needsPage)
            #expect(await sheet.stage.asked("POST /sessions") == 0)
        }
        await sheet.stage.app.end()
    }

    /// What stands above the button while a finger is asked for.
    @MainActor private final class Under {
        var new: NewSessionModel?
        private(set) var lines: [String?] = []
        func look() { lines.append(new?.whoLine) }
    }

    // MARK: One finger

    /// What the person read counts for one question, whoever gets the message. After the first one everything is measured anew, so a second question by
    /// itself would come or not at random.
    @Test(arguments: [
        (Entry.claude(), [], "That took too long. Try it once more."),
        (Entry.claude(), ["modes-v1"], "That did not count: it took too long, or somebody had a session ask again. Try it once more."),
        (Entry.codex(), [], "That took too long. Try it once more."),
        (Provider("studio", ["qwen"], address: "one", isHere: true).entry("qwen", on: "Studio"), [], "That did not count: it came too late. Start once more."),
        (Entry.opencode("ready", [Entry.gpt()]), [], "That did not count: it came too late. Start once more."),
    ] as [(JSONValue, [String], String)]) func oneFingerForEachTap(entry: JSONValue, more: [String], words: String) async throws {
        let sheet = try await AskedStage([entry], capabilities: ["harness-v1", "options-v1", "providers-v1", "details-v1"] + more), new = sheet.new
        try await sheet.read()
        await sheet.stage.host.refuse("POST /sessions", 401, "nonce_refused")
        #expect(try await sheet.end(of: sheet.tap()) == nil)
        #expect(sheet.reasons.count == 1 && new.problem == words && new.page == nil && !new.needsPage && new.isReady)
        #expect(try await sheet.end(of: sheet.tap()) != nil)
        // It is the same message still.
        let starts = try await sheet.stage.starts
        #expect(starts.count == 2 && starts[0] == starts[1] && sheet.reasons.count == 2)
        await sheet.stage.app.end()
    }

    // MARK: What was seen at the tap

    nonisolated private static let whoever = [
        Entry.claude(), Entry.codex(), Entry.opencode("ready", [Entry.gpt()]), Provider("studio", ["qwen"], address: "one", isHere: true).entry("qwen", on: "Studio"),
    ]

    /// At the tap the keyboard goes and what was said of an earlier try too, so the box can get another size, and with very large letters only the end of
    /// the line is in it then. The person has read all of it. After the start what is on screen by then counts.
    @Test(arguments: whoever) func aPartDoesNotTakeItBack(entry: JSONValue) async throws {
        let sheet = try await AskedStage([entry]), new = sheet.new, line = try #require(new.whoLine)
        sheet.stage.read.isRefused = true
        try await sheet.read()
        await sheet.stage.line.after("POST challenge") { await new.saw(Self.half, ofLine: line) }
        #expect(try await sheet.end(of: sheet.tap()) == nil)
        #expect(sheet.reasons.count == 1 && new.problem?.hasPrefix("Not confirmed") == true && new.page == nil)
        #expect(new.needsPage && new.isReady && new.changeNotice == nil)
        new.next()
        #expect(new.page?.note == nil && new.page?.sentence == line)
        new.notNow()
        // All of it is there again before the start is over.
        try await sheet.read()
        await sheet.stage.line.after("POST challenge") {
            await new.saw(Self.half, ofLine: line)
            await new.saw(.whole, ofLine: line)
        }
        #expect(try await sheet.end(of: sheet.tap()) == nil)
        #expect(sheet.reasons.count == 2 && !new.needsPage && new.isReady)
        await sheet.stage.app.end()
    }

    /// Something lies over it: another app, the cover of the lock, a sheet.
    @Test(arguments: whoever, [false, true]) func whatCoversItTakesItBack(entry: JSONValue, isAfterAPart: Bool) async throws {
        let sheet = try await AskedStage([entry]), new = sheet.new, line = try #require(new.whoLine)
        try await sheet.read()
        await sheet.stage.line.after("POST challenge") {
            if isAfterAPart { await new.saw(Self.half, ofLine: line) }
            await new.saw(Reading(), ofLine: line)
            // What comes back is not all of it.
            if isAfterAPart { await new.saw(Self.half, ofLine: line) }
        }
        #expect(try await sheet.end(of: sheet.tap()) == nil)
        #expect(sheet.reasons.isEmpty && new.problem?.hasPrefix("Not confirmed") == true && new.needsPage && new.isReady)
        await sheet.stage.app.end()
    }

    // MARK: With photos

    private static let photo = Photo.tiny(1)

    /// They can be on their way for minutes, and somebody can have set up something else there meanwhile. The line stays as it was read until the phone has
    /// asked, and then the new one is read.
    @Test(arguments: [false, true]) func itIsAskedAfterThePhotos(isHeard: Bool) async throws {
        let stage = try await StartStage(), new = stage.new, gate = Gate()
        await stage.choose(Self.photo)
        new.seeLine()
        await stage.line.before("POST attachments") { await gate.wait() }
        let starting = Task { await new.start() }
        try await eventually("on its way") { await gate.isWaitedFor }
        await stage.host.set(backends: [Said.elsewhere.entry])
        if isHeard { _ = await stage.machine.readOffer() }
        #expect(new.whoLine == Said.anthropic.line && new.changeNotice == nil && new.spokenChange == nil && new.sending != nil && new.askingWho == nil)
        await gate.open()
        #expect(await starting.value == nil)
        #expect(new.page?.note == Self.changed && new.page?.sentence == Said.elsewhere.line && stage.read.reasons.isEmpty)
        #expect(await stage.requests() == ["photo"])
        try await stage.readPage()
        #expect(await new.start() != nil)
        #expect(stage.read.reasons == ["Start a chat on Studio, maybe not with Anthropic"])
        #expect(await stage.requests() == ["photo", "number", "start"])
        await stage.app.end()
    }

    /// The ten seconds are those in which the phone asks. A slow line for the photos takes none of them.
    @Test func thePhotosTakeNoneOfThatTime() async throws {
        let clock = AskingRoom.Clock()
        let stage = try await StartStage { $0.now = { clock.now } }, new = stage.new
        await stage.choose(Self.photo)
        new.seeLine()
        await stage.line.after("POST attachments") { [host = stage.host] in
            clock.go(30)
            await host.forgetsWhoGetsIt(for: 2)
        }
        let looks = await stage.host.requests.count { $0 == "GET /machine" }
        #expect(await new.start() != nil)
        #expect(await stage.host.requests.count { $0 == "GET /machine" } == looks + 3)
        #expect(stage.read.reasons == ["Start a chat on Studio, with Anthropic"] && new.askingWho == nil)
        await stage.app.end()
    }
}
