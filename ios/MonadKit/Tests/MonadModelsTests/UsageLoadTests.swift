import Foundation
import MonadKit
import Testing

@testable import MonadModels

/// How the page asks its computers: all at once, the newest question counts, and no number stands where it does not belong.
@MainActor @Suite(.timeLimit(.minutes(1))) struct UsageLoadTests {
    private typealias Stage = UsageStage
    private static let limits: JSONValue = ["windows": [["id": "five_hour", "name": "5 hours", "usedPercent": .number(62.5)]], "readAt": "2026-12-16T09:00:00Z"]

    /// Used `today` on the 16th, and 1000 on the first of the 30 days.
    private func computer(_ name: String = "Studio", today: Int64 = 5, limits: JSONValue? = nil, isMixed: Bool = false) async -> FakeMachine {
        let machine = FakeMachine(name: name, mixedDemo: isMixed)
        await machine.set(projects: [], usage: Stage.answer([Stage.entry("2026-11-17", input: 1_000), Stage.entry("2026-12-16", input: today)]), limits: limits)
        return machine
    }

    // MARK: The limits of a plan

    /// No computer has them yet. The page asked each one all the same, and the no took away what had been used.
    @Test func whereNobodySaysLimitsNobodyIsAsked() async throws {
        let (studio, tower) = (await computer(), await computer("Tower", today: 70, limits: Self.limits))
        let stage = try await Stage(studio, tower), usage = stage.usage
        await usage.load()
        #expect(usage.total.tokens == 75 && usage.problems.isEmpty)
        #expect(await studio.requests.contains("GET /usage"))
        #expect(await !studio.requests.contains("GET /limits"))
        #expect(await tower.requests.count { $0 == "GET /limits" } == 1)
        #expect(usage.limits.map(\.machine) == ["Tower"] && usage.planProblem == nil)
        await stage.app.end()
    }

    @Test func limitsThatFailTakeNothingFromTheRest() async throws {
        let studio = await computer(limits: Self.limits)
        let stage = try await Stage(studio), usage = stage.usage
        await studio.refuse("GET /limits", 500, "internal")
        await usage.load()
        // A line in red would say that the total lacks this computer.
        #expect(usage.total.tokens == 5 && usage.problems.isEmpty && usage.limits.isEmpty)
        #expect(usage.planProblem == "How much of the plan is used could not be read on Studio.")
        await usage.load()
        #expect(usage.limits.count == 1 && usage.planProblem == nil)
        await stage.app.end()
    }

    /// The other way round, and the no came first. It ended the question for the limits, and nobody said that they were missing.
    @Test func usageThatFailsTakesNothingFromTheLimits() async throws {
        let studio = await computer(limits: Self.limits)
        let stage = try await Stage(studio), usage = stage.usage
        await studio.refuse("GET /usage", 500, "internal")
        let gate = await stage.line.hold("studio limits")
        let load = Task { await usage.load() }
        try await eventually("the no") { !usage.problems.isEmpty }
        await gate.open()
        await load.value
        #expect(usage.problems == ["The computer says internal."] && usage.limits.map(\.machine) == ["Studio"] && usage.planProblem == nil)
        await stage.app.end()
    }

    /// What was used is all there, so nothing says that a computer still has to answer.
    @Test func slowLimitsHoldUpNothingOfTheRest() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(projects: [], limits: Self.limits)
        let stage = try await Stage(studio), usage = stage.usage
        let gate = await stage.line.hold("studio limits")
        let load = Task { await usage.load() }
        try await eventually("the answer") { usage.state == .nothing }
        #expect(!usage.isLoading && usage.limits.isEmpty)
        try await eventually("the slow one is asked") { await gate.isWaitedFor }
        await gate.open()
        await load.value
        #expect(usage.limits.count == 1 && usage.planProblem == nil)
        await stage.app.end()
    }

    // MARK: Several computers

    @Test func oneThatRefusesTakesNothingFromTheOther() async throws {
        let (studio, tower) = (await computer(), await computer("Tower", today: 70))
        let stage = try await Stage(studio, tower), usage = stage.usage
        await studio.refuse("GET /usage", 500, "internal")
        await usage.load()
        #expect(usage.total.tokens == 70 && usage.machines.map(\.name) == ["Tower"] && !usage.isLoading)
        // With several the line says which one is missing in the sum.
        #expect(usage.problems == ["Studio: The computer says internal."])
        for machine in [studio, tower] { await machine.refuse("GET /usage", 500, "internal") }
        await usage.load()
        #expect(usage.problems == ["Studio: The computer says internal.", "Tower: The computer says internal."] && usage.state == .missing)
        await usage.load()
        #expect(usage.total.tokens == 75 && usage.problems.isEmpty)
        // What it said before is not today's sum any more either.
        await studio.refuse("GET /usage", 500, "internal")
        await usage.load()
        #expect(usage.total.tokens == 70 && usage.problems.count == 1)
        stage.addsUp()
        await stage.app.end()
    }

    @Test func oneThatIsSlowHoldsUpNobody() async throws {
        let stage = try await Stage(await computer(), await computer("Tower", today: 70)), usage = stage.usage
        let gate = await stage.line.hold("studio")
        let load = Task { await usage.load() }
        try await eventually("the other one is there") { usage.total.tokens == 70 }
        try await eventually("the slow one is asked") { await gate.isWaitedFor }
        #expect(usage.isLoading && usage.state == .sums && usage.problems.isEmpty)
        await gate.open()
        await load.value
        #expect(usage.total.tokens == 75 && !usage.isLoading)
        await stage.app.end()
    }

    @Test func anOlderComputerIsNamedAndNotAsked() async throws {
        let (studio, tower, attic) = (await computer(), await computer("Tower"), await computer("Attic"))
        await tower.set(usageCapabilities: ["changes-v1"])
        let one = try await Stage(studio, tower)
        await one.usage.load()
        #expect(one.usage.older == "Tower does not say what was used. Its monad is older." && one.usage.problems.isEmpty && one.usage.total.tokens == 5)
        #expect(await !tower.requests.contains("GET /usage"))
        await one.app.end()

        await attic.set(usageCapabilities: [])
        let two = try await Stage(studio, tower, attic)
        await two.usage.load()
        #expect(two.usage.older == "Tower and Attic do not say what was used. Their monad is older.")
        await two.app.end()

        let none = try await Stage(tower)
        await none.usage.load()
        #expect(none.usage.state == .missing && none.usage.older != nil)
        await none.app.end()
    }

    /// Its monad is made newer while the page is open. The line about it goes, and then something has to say that the sum lacks this one.
    @Test func aComputerThatCanSayItNowIsStillToCome() async throws {
        let (studio, tower) = (await computer(), await computer("Tower", today: 70))
        await tower.set(usageCapabilities: [])
        let stage = try await Stage(studio, tower), usage = stage.usage
        await usage.load()
        let before = usage.occasion
        #expect(usage.older != nil && !usage.isLoading && usage.total.tokens == 5)
        await tower.set(usageCapabilities: ["usage-v1", "changes-v1"])
        for machine in stage.app.machines { await machine.refresh() }
        #expect(usage.older == nil && usage.isLoading && usage.total.tokens == 5)
        // That is what the screen asks anew by. The answer itself is no reason, or it would ask without end.
        let after = usage.occasion
        #expect(after != before)
        await usage.load()
        #expect(usage.total.tokens == 75 && !usage.isLoading && usage.occasion == after)
        await stage.app.end()
    }

    /// The page can be open before a computer has said what it can. Then nobody says that it is older, and nobody leaves it out in silence.
    @Test func whatAComputerCanIsAskedFirstWhereItIsNotKnown() async throws {
        let (studio, tower, attic) = (await computer(limits: Self.limits), await computer("Tower"), await computer("Attic"))
        await tower.set(usageCapabilities: [])
        await attic.set(isReachable: false)
        let stage = try await Stage(studio, tower, attic, isOn: false), usage = stage.usage
        #expect(usage.older == nil)
        await usage.load()
        #expect(usage.total.tokens == 5 && usage.limits.count == 1)
        #expect(usage.older == "Tower does not say what was used. Its monad is older.")
        #expect(usage.problems == ["Attic cannot be reached. Is it awake, and is Tailscale on here and there?"])
        #expect(await !tower.requests.contains("GET /usage"))
        await stage.app.end()
    }

    // MARK: Which question counts

    /// Somebody looks at 30 days, and goes to 7 before the answer is there. It comes last, with a sum or with a problem.
    @Test(arguments: [false, true]) func aLateAnswerToAnOlderQuestionChangesNothing(fails: Bool) async throws {
        let studio = await computer()
        let stage = try await Stage(studio), usage = stage.usage
        if fails { await studio.refuse("GET /usage", 500, "internal") }
        let (first, second) = (await stage.line.hold("2026-11-17"), await stage.line.hold("2026-12-10"))
        usage.span = .month
        let month = Task { await usage.load() }
        try await eventually("the first question") { await first.isWaitedFor }
        usage.span = .week
        let week = Task { await usage.load() }
        try await eventually("the second question") { await second.isWaitedFor }
        await first.open()
        await month.value
        // The end of the first one is not the end of the second.
        #expect(usage.isLoading && usage.state == .loading && usage.total.tokens == 0 && usage.problems.isEmpty)
        await second.open()
        await week.value
        #expect(!usage.isLoading && usage.total.tokens == 5 && usage.days.count == 7 && usage.problems.isEmpty)

        // The other way round: the newer one is there already.
        let late = await stage.line.hold("2026-12-16 2026-12-16")
        if fails { await studio.refuse("GET /usage", 500, "internal") }
        usage.span = .day
        let day = Task { await usage.load() }
        try await eventually("the third question") { await late.isWaitedFor }
        usage.span = .week
        await usage.load()
        await late.open()
        await day.value
        #expect(!usage.isLoading && usage.total.tokens == 5 && usage.days.count == 7 && usage.problems.isEmpty)
        await stage.app.end()
    }

    /// Who changes the span ends the load of before. That one was not refused, and nobody has an answer yet.
    @Test(arguments: [false, true]) func aCancelledLoadSaysNothing(isUnreachable: Bool) async throws {
        let studio = await computer()
        let stage = try await Stage(studio), usage = stage.usage
        let gate = await stage.line.hold("2026-12-10")
        let load = Task { await usage.load() }
        try await eventually("the question") { await gate.isWaitedFor }
        load.cancel()
        await gate.open()
        if isUnreachable { await studio.set(isReachable: false) }
        await load.value
        #expect(usage.problems.isEmpty && usage.isLoading && usage.state == .loading && usage.total.tokens == 0)
        // One that is cancelled before it asks says nothing either.
        let early = Task { await usage.load() }
        early.cancel()
        await early.value
        #expect(usage.problems.isEmpty && usage.isLoading)
        await studio.set(isReachable: true)
        await usage.load()
        #expect(!usage.isLoading && usage.total.tokens == 5 && usage.problems.isEmpty)
        await stage.app.end()
    }

    /// Somebody pulls. What is there stays until the new answer comes, and one can see that it is asked for.
    @Test func theSameSpanReadAnewIsLoading() async throws {
        let studio = await computer()
        let stage = try await Stage(studio), usage = stage.usage
        await usage.load()
        await studio.set(projects: [], usage: Stage.answer([Stage.entry("2026-12-16", input: 9)]))
        let gate = await stage.line.hold("studio")
        let again = Task { await usage.load() }
        try await eventually("the question") { await gate.isWaitedFor }
        #expect(usage.isLoading && usage.state == .sums && usage.total.tokens == 5)
        await gate.open()
        await again.value
        #expect(!usage.isLoading && usage.total.tokens == 9)
        await stage.app.end()
    }

    // MARK: Another day

    /// The page was open over midnight. What stands under "Tokens today" was used yesterday, and one computer is slower than the other.
    @Test(arguments: UsageModel.Span.allCases) func whatWasUsedYesterdayIsNotOfToday(span: UsageModel.Span) async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        let entries = [Stage.entry("2026-12-16", input: 1_000), Stage.entry("2026-12-17", input: 7)]
        for machine in [studio, tower] { await machine.set(projects: [], usage: Stage.answer(entries)) }
        let stage = try await Stage(studio, tower, at: "2026-12-16T23:50:00Z"), usage = stage.usage
        usage.span = span
        await usage.load()
        #expect(!usage.isLoading && usage.total.tokens == 2_000)
        stage.clock.set("2026-12-17T08:00:00Z")
        // Nobody has asked for these days yet.
        #expect(usage.isLoading && usage.state == .loading && usage.total.tokens == 0 && usage.days.last == "2026-12-17")
        let gate = await stage.line.hold("tower")
        let load = Task { await usage.load() }
        try await eventually("the first one") { usage.state == .sums && usage.total.tokens != 2_000 }
        // On a busy Mac the first one has answered before this one was asked at all.
        try await eventually("the slow one is asked") { await gate.isWaitedFor }
        #expect(usage.isLoading && usage.total.tokens == (span == .day ? 7 : 1_007) && usage.days.count == span.days)
        stage.addsUp()
        await gate.open()
        await load.value
        #expect(!usage.isLoading && usage.total.tokens == (span == .day ? 14 : 2_014) && usage.days.count == span.days)
        stage.addsUp()
        await stage.app.end()
    }

    /// Nobody pulls at midnight, so the page finds by itself that a day begins: here, or in New York, where the computer is.
    @Test(arguments: [
        ("2026-12-16T23:58:20Z", "2026-12-16T23:59:00Z", "2026-12-17T00:00:00Z", "2026-12-17T00:01:00Z", true),
        ("2026-12-17T04:58:20Z", "2026-12-17T04:59:00Z", "2026-12-17T05:00:00Z", "2026-12-17T05:01:00Z", false),
    ])
    func thePageAsksAnewWhenADayBegins(time: String, last: String, midnight: String, later: String, isHere: Bool) async throws {
        let (studio, pauses) = (FakeMachine(name: "Studio"), Pauses())
        await studio.set(projects: [], usage: Stage.answer([Stage.entry("2026-12-16", input: 5)], in: "America/New_York"))
        let stage = try await Stage(studio, at: time, pauses: pauses), usage = stage.usage
        await usage.load()
        let before = usage.occasion
        #expect(usage.total.tokens == 5 && (usage.elsewhere == nil) == isHere)
        let watch = Task { await usage.watch() }
        try await eventually("until the next minute") { pauses.waiting == [40] }
        stage.clock.set(last)
        pauses.end(40)
        try await eventually("the minute after it") { pauses.waiting == [60] }
        #expect(usage.occasion == before && usage.total.tokens == 5)
        stage.clock.set(midnight)
        pauses.end(60)
        try await eventually("a day begins") { usage.occasion != before }
        // Midnight here is not midnight there: then the numbers are still right, and the days are another matter.
        #expect(usage.total.tokens == (isHere ? 5 : 0) && usage.isLoading == !isHere && (usage.elsewhere == nil) == !isHere)
        let after = usage.occasion
        try await eventually("the minute after that") { pauses.waiting == [60] }
        stage.clock.set(later)
        pauses.end(60)
        try await eventually("one more") { pauses.waiting == [60] }
        #expect(usage.occasion == after)
        watch.cancel()
        await watch.value
        await stage.app.end()
    }

    // MARK: What stands there

    @Test func noNumberStandsUnderAnotherSpan() async throws {
        let stage = try await Stage(await computer()), usage = stage.usage
        #expect(usage.isLoading && usage.state == .loading)
        await usage.load()
        #expect(usage.state == .sums && usage.total.tokens == 5)
        // Before anybody has asked for the 30 days.
        usage.span = .month
        #expect(usage.isLoading && usage.state == .loading && usage.total == UsageModel.Sum() && usage.models.isEmpty && usage.days.count == 30)
        // The 7 are still right.
        usage.span = .week
        #expect(!usage.isLoading && usage.total.tokens == 5)

        // Its answer comes when the title is another one already, and the question for that is not out yet.
        let gate = await stage.line.hold("2026-12-10")
        let week = Task { await usage.load() }
        try await eventually("the question") { await gate.isWaitedFor }
        usage.span = .month
        await gate.open()
        await week.value
        #expect(usage.isLoading && usage.state == .loading && usage.total.tokens == 0)
        await usage.load()
        #expect(usage.state == .sums && usage.total.tokens == 1_005)
        await stage.app.end()
    }

    @Test func nothingUsedIsNoChartOfZeros() async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        let stage = try await Stage(studio, tower), usage = stage.usage
        let gate = await stage.line.hold("tower")
        let load = Task { await usage.load() }
        try await eventually("the question") { await gate.isWaitedFor }
        // One can still say something.
        #expect(usage.state == .loading)
        await gate.open()
        await load.value
        #expect(usage.state == .nothing && usage.problems.isEmpty)
        // Without any answer nobody knows that.
        for machine in [studio, tower] { await machine.set(isReachable: false) }
        await usage.load()
        #expect(usage.state == .missing && usage.problems.count == 2)
        await stage.app.end()
    }

    @Test func aDayThatIsGoneIsNotChosenAnyMore() async throws {
        let stage = try await Stage(await computer()), usage = stage.usage
        await usage.load()
        usage.chosenDay = "2026-12-10"
        await usage.load()
        #expect(usage.chosenDay == "2026-12-10")
        stage.clock.set("2026-12-17T00:30:00Z")
        await usage.load()
        #expect(usage.days.first == "2026-12-11" && usage.chosenDay == nil && usage.total.tokens == 5)
        await stage.app.end()
    }

    /// They are in no count, so the page says it where there can be some.
    @Test func mixedSessionsAreNamedWhereThereAreSome() async throws {
        for isMixed in [false, true] {
            let stage = try await Stage(await computer(isMixed: isMixed), await computer("Tower"))
            await stage.usage.load()
            #expect(stage.usage.uncounted == (isMixed ? "Mixed sessions are not counted here." : nil))
            await stage.app.end()
        }
    }
}
