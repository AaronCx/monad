import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// What failed while the line was away, once it is back: a Stop is still told of, and older rows are asked for again.
@MainActor @Suite(.timeLimit(.minutes(1))) struct BrokenLineTests {
    @MainActor private struct Screen {
        let host: FakeMachine
        let line: Line
        let app: AppModel
        let talk: ConversationModel

        func send(_ text: String) async {
            talk.draft = text
            await talk.send()
        }
        /// How often the computer was asked to stop a turn.
        func stops() async -> Int { await host.requests.count { $0 == "POST /sessions/\(talk.session)/cancel" } }
        func loseTheLine() async throws {
            await host.set(isReachable: false)
            try await eventually("no line") { if case .lost = talk.link { talk.machine.reach != .online } else { false } }
        }
        func findTheLine() async throws {
            await host.set(isReachable: true)
            try await eventually("live") { talk.link == .live }
        }
        func end() async {
            await talk.close()
            await app.end()
        }
    }

    private static let away = Words.of(.unreachable(""), "Studio")
    private static let failed = "Stop may not have worked. Tap it again if the agent goes on."
    /// More than one page of the log, so that there is something further up.
    private static let long = (1...130).map { ("ask \($0)", [FakeMachine.Step.say("answer")]) }

    /// "first" waits for an answer, and everything else is over at once.
    private func open(turns: [(String, [FakeMachine.Step])] = []) async throws -> Screen {
        let host = FakeMachine(name: "Studio") { $0 == "first" ? [.ask(title: "x", kind: "execute", command: "x")] : [.say("ok \($0)")] }
        let session = await host.tell("a", turns: turns)
        let line = Line(host)
        var services = environment([host])
        services.transport = { line }
        let app = AppModel(services)
        let key = SoftwareKey()
        try await app.add(host.device(named: "Duo", key: key), name: host.name, key: key)
        await app.becomeActive()
        try await eventually("online") { app.machines.first?.reach == .online }
        let talk = app.machines[0].conversation(session)
        await talk.open()
        try await eventually("live") { talk.link == .live && talk.canSend }
        return Screen(host: host, line: line, app: app, talk: talk)
    }

    enum Over: CaseIterable, Sendable { case tappedAgain, ended, endedInTheArchive, another }

    /// The line about it was gone with the next connection, while the agent went on. It stays, and nothing is sent again without a tap.
    @Test(arguments: Over.allCases) func aStopWithoutAnAnswerIsToldOfUntilItsTurnIsOver(over: Over) async throws {
        let screen = try await open(turns: Self.long), talk = screen.talk
        // The second one waits behind the first.
        for _ in 0..<(over == .another ? 2 : 1) { await screen.send("first") }
        try await eventually("it asks") { talk.questions.count == 1 && talk.outbox.map(\.state) == (over == .another ? [.queued] : []) }
        let question = try #require(talk.questions.first).question.key
        if over == .endedInTheArchive { #expect(await talk.machine.mark(talk.session, archived: true) == nil) }
        #expect(talk.takeNews() == nil)
        try await screen.loseTheLine()
        await talk.stop()
        #expect(talk.problem == Self.away && talk.takeNews() == Self.away)
        // That nothing older came either does not take its place.
        await talk.loadOlder()
        for isFirst in [true, false] {
            if !isFirst { try await screen.loseTheLine() }
            try await screen.findTheLine()
            // Why no answer came is not true any more. It is said once.
            #expect(talk.problem == Self.failed && talk.takeNews() == (isFirst ? Self.failed : nil))
        }
        try await eventually("all of it is read") { talk.machine.reach == .online }
        #expect(talk.isWorking && talk.problem == Self.failed)
        #expect(await screen.stops() == 0)
        if over == .tappedAgain {
            await talk.stop()
            #expect(await screen.stops() == 1)
        } else {
            // One in the archive is on no list. The phone has to ask how it is, and what is new in it can be here long before the answer.
            let gate = Gate()
            if over == .endedInTheArchive { await screen.line.after("GET \(talk.session)", times: 9) { await gate.wait() } }
            await screen.host.answerAtTheComputer(question, yes: true)
            if over == .endedInTheArchive {
                try await eventually("it is asked for") { await gate.isWaitedFor }
                try await eventually("all that is new in it is here") {
                    let last = await screen.host.log(of: talk.session).last
                    let read = try await talk.machine.store.place(of: talk.session)?.cursor
                    return last?.kind == .turnEnded && read == last?.seq
                }
                #expect(talk.problem == Self.failed)
                await gate.open()
            }
        }
        try await eventually("nothing more is said of it") { talk.problem == nil }
        // From one turn to the next nothing says that it rests.
        if over == .another { #expect(talk.isWorking) }
        await screen.end()
    }

    /// Why the computer said no can be over by the next connection. That the agent goes on is not.
    @Test func ofAStopThatWasRefusedOnlyThatIsKept() async throws {
        let screen = try await open(), talk = screen.talk
        await screen.send("first")
        try await eventually("it asks") { talk.questions.count == 1 }
        await screen.host.refuse("POST /sessions/*/cancel", 429, "too_many_cancels")
        await talk.stop()
        #expect(talk.problem != nil && talk.problem != Self.failed)
        try await screen.loseTheLine()
        try await screen.findTheLine()
        #expect(talk.problem == Self.failed)
        #expect(await screen.stops() == 1)
        await screen.end()
    }

    /// The agent was done while nothing could be heard of it, so there is nothing left to stop.
    @Test func nothingIsSaidOfAStopWhoseTurnEndedMeanwhile() async throws {
        let screen = try await open(), talk = screen.talk
        await screen.send("first")
        try await eventually("it asks") { talk.questions.count == 1 }
        let question = try #require(talk.questions.first).question.key
        try await screen.loseTheLine()
        await talk.stop()
        #expect(talk.problem == Self.away)
        await screen.host.answerAtTheComputer(question, yes: true)
        try await screen.findTheLine()
        try await eventually("it rests") { !talk.isWorking }
        #expect(talk.problem == nil)
        #expect(await screen.stops() == 0)
        await screen.end()
    }

    /// It is on the screen, and its number comes only with its row. That row is no other turn than the one that was meant.
    @Test func aStopOfWhatWasJustSentIsToldOfWhenItsRowComes() async throws {
        let screen = try await open(turns: [("before", [.say("ok")])]), talk = screen.talk
        // The stream of the conversation breaks, and the next one is refused for a minute. Everything else gets through.
        await screen.host.refuse("GET /sessions/*/events", 429, "too_many_requests")
        await screen.host.hangUp()
        try await eventually("no line") { if case .lost(let why) = talk.link { why.hasPrefix("Studio got too many requests") } else { false } }
        await screen.send("first")
        #expect(talk.outbox.map(\.state) == [.sent])
        try await eventually("it runs") { talk.isWorking }
        await screen.host.refuse("POST /sessions/*/cancel", 500, "internal")
        await talk.stop()
        #expect(talk.problem == "The computer says internal.")
        await talk.networkChanged()
        try await eventually("its row") { talk.link == .live && talk.outbox.isEmpty }
        #expect(talk.problem == Self.failed)
        #expect(await screen.stops() == 1)
        await talk.stop()
        #expect(talk.problem == nil)
        #expect(await screen.stops() == 2)
        await screen.end()
    }

    /// Nothing else asks for them: whoever waits at the top has nothing left to scroll. `isUnderWay`: the request hangs on the old line, and is
    /// given up only when the new one is there.
    @Test(arguments: [false, true]) func olderRowsAreAskedForAgainOnceTheLineIsBack(isUnderWay: Bool) async throws {
        let screen = try await open(turns: Self.long), talk = screen.talk
        let first = try #require(talk.items.first).id, gate = Gate()
        #expect(!talk.isAtStart && talk.olderRetries == 0)
        if isUnderWay {
            await screen.line.before("GET events") {
                await gate.wait()
                throw URLError(.timedOut)
            }
            let asking = Task { await talk.loadOlder() }
            try await eventually("it is under way") { await gate.isWaitedFor }
            try await screen.loseTheLine()
            try await screen.findTheLine()
            #expect(talk.olderRetries == 0)
            await gate.open()
            await asking.value
        } else {
            try await screen.loseTheLine()
            await talk.loadOlder()
            #expect(talk.problem == Self.away && talk.olderRetries == 0)
            try await screen.findTheLine()
        }
        #expect(talk.olderRetries == 1 && talk.problem == nil)
        await talk.loadOlder()
        #expect(try #require(talk.items.first).id < first)
        // Nothing is missing now, so the next connection asks for nothing.
        try await screen.loseTheLine()
        try await screen.findTheLine()
        #expect(talk.olderRetries == 1)
        await screen.end()
    }
}
