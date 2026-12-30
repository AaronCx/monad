import Foundation
import MonadKit
import Testing

@testable import MonadModels

/// The days of the page, its sums and its parts (decision record 0014, "What the sessions used").
@MainActor @Suite(.timeLimit(.minutes(1))) struct UsageSumTests {
    private typealias Stage = UsageStage
    private typealias Sum = UsageModel.Sum

    // MARK: Days

    /// It is Wednesday in New York and Thursday on Kiritimati. Each has a day on which something was used that the other one does not have yet, or
    /// not among its seven any more.
    @Test(arguments: [
        ("America/New_York", "Pacific/Kiritimati", ("2026-12-10", "2026-12-16"), ("2026-12-11", "2026-12-17")),
        ("Pacific/Kiritimati", "America/New_York", ("2026-12-11", "2026-12-17"), ("2026-12-10", "2026-12-16")),
    ])
    func theDaysAreThoseOfTheComputer(phone: String, computer: String, guess: (from: String, to: String), own: (from: String, to: String)) async throws {
        let studio = FakeMachine(name: "Studio")
        let entries = [Stage.entry(own.from, input: 1), Stage.entry("2026-12-14", input: 20), Stage.entry(own.to, input: 300)]
        await studio.set(projects: [], usage: Stage.answer(entries, in: computer))
        let stage = try await Stage(studio, phone: phone), usage = stage.usage
        // Until it has answered they are the phone's.
        #expect(usage.days.first == guess.from && usage.days.last == guess.to && usage.days.count == 7 && usage.elsewhere == nil)
        await usage.load()
        #expect(await stage.line.asked == ["studio \(guess.from) \(guess.to)", "studio \(own.from) \(own.to)"])
        #expect(usage.days.first == own.from && usage.days.last == own.to && usage.days.count == 7)
        #expect(usage.total == Sum(input: 321, turns: 3) && usage.perDay.map(\.sum.tokens) == [1, 0, 0, own.from == "2026-12-10" ? 0 : 20, own.from == "2026-12-10" ? 20 : 0, 0, 300])
        #expect(usage.elsewhere == "The days are those where Studio is.")
        stage.addsUp()
        // Its zone is known from now on.
        await usage.load()
        #expect(await stage.line.asked.dropFirst(2) == ["studio \(own.from) \(own.to)"])
        for (span, from) in [(UsageModel.Span.day, own.to), (.month, own.to == "2026-12-17" ? "2026-11-18" : "2026-11-17")] {
            usage.span = span
            await usage.load()
            #expect(await stage.line.asked.last == "studio \(from) \(own.to)" && usage.days.count == (span == .day ? 1 : 30), "\(span)")
            #expect(usage.problems.isEmpty && usage.total.tokens == (span == .day ? 300 : 321), "\(span)")
            stage.addsUp()
        }
        #expect(await stage.line.asked.count == 5)
        await stage.app.end()
    }

    /// Another zone with the same day is no reason to ask again, and when its day is another one, the first question is right already.
    @Test func whereTheDayIsTheSameItIsAskedOnce() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(projects: [], usage: Stage.answer([Stage.entry("2026-12-16", input: 5)], in: "Pacific/Honolulu"))
        let stage = try await Stage(studio, at: "2026-12-16T15:00:00Z")
        await stage.usage.load()
        #expect(stage.usage.elsewhere == nil && stage.usage.total.tokens == 5)
        stage.clock.set("2026-12-17T03:00:00Z")
        await stage.usage.load()
        #expect(await stage.line.asked == Array(repeating: "studio 2026-12-10 2026-12-16", count: 2))
        #expect(stage.usage.elsewhere == "The days are those where Studio is." && stage.usage.days.last == "2026-12-16")
        await stage.app.end()
    }

    /// Whatever a computer names, it is asked twice at most, and what is shown is what it was asked for last.
    @Test func aComputerThatMovesIsNotAskedWithoutEnd() async throws {
        let studio = FakeMachine(name: "Studio")
        let entries = ["2026-12-10", "2026-12-11", "2026-12-16", "2026-12-17"].map { Stage.entry($0, input: 1) }
        await studio.set(projects: [], usage: Stage.answer(entries, in: "Pacific/Kiritimati"))
        let stage = try await Stage(studio, phone: "America/New_York"), usage = stage.usage
        await stage.line.after { [studio] asked in await studio.set(projects: [], usage: Stage.answer(entries, in: asked % 2 == 1 ? "America/New_York" : "Pacific/Kiritimati")) }
        await usage.load()
        #expect(await stage.line.asked == ["studio 2026-12-10 2026-12-16", "studio 2026-12-11 2026-12-17"])
        #expect(usage.days.last == "2026-12-17" && usage.total.tokens == 3)
        stage.addsUp()
        await usage.load()
        #expect(await stage.line.asked.count == 4)
        stage.addsUp()
        await stage.app.end()
    }

    @Test func computersInTwoZonesHaveTheDaysOfBoth() async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        await studio.set(projects: [], usage: Stage.answer([Stage.entry("2026-12-10", input: 1), Stage.entry("2026-12-16", input: 2)], in: "America/New_York"))
        await tower.set(projects: [], usage: Stage.answer([Stage.entry("2026-12-16", input: 4), Stage.entry("2026-12-17", input: 8)], in: "Pacific/Kiritimati"))
        let stage = try await Stage(studio, tower, phone: "America/New_York"), usage = stage.usage
        await usage.load()
        #expect(usage.days == (10...17).map { "2026-12-\($0)" } && usage.perDay.map(\.sum.tokens) == [1, 0, 0, 0, 0, 0, 6, 8])
        // The other one has those of the phone.
        #expect(usage.elsewhere == "For Tower the days are those where it is.")
        stage.addsUp()
        usage.chosenDay = "2026-12-16"
        #expect(usage.total.tokens == 6)
        stage.addsUp()
        await stage.app.end()

        let far = try await Stage(studio, tower, at: "2026-12-16T10:30:00Z", phone: "Pacific/Pago_Pago")
        await far.usage.load()
        #expect(far.usage.days.last == "2026-12-17" && far.usage.elsewhere == "The days are those where Studio and Tower are.")
        #expect(UsageWords.partlyElsewhere(["Studio", "Tower"]) == "For Studio and Tower the days are those where they are.")
        await far.app.end()
    }

    @Test func aZoneThatNobodyKnowsIsThePhones() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(projects: [], usage: Stage.answer([Stage.entry("2026-12-17", input: 5)], in: "Mars/Olympus_Mons"))
        let stage = try await Stage(studio, phone: "Pacific/Kiritimati")
        await stage.usage.load()
        #expect(await stage.line.asked == ["studio 2026-12-11 2026-12-17"])
        #expect(stage.usage.elsewhere == nil && stage.usage.total.tokens == 5)
        await stage.app.end()
    }

    /// A computer counts the years as ISO 8601 does, whatever the phone is set to. And where the clocks change, no day comes twice or is left out.
    @Test func daysAreWholeDaysOfOneCalendar() async throws {
        let studio = FakeMachine(name: "Studio")
        for (time, first) in [("2026-11-02T04:30:00Z", "2026-10-03"), ("2027-03-15T03:30:00Z", "2027-02-13")] {
            let stage = try await Stage(studio, at: time, phone: "America/New_York", calendar: .buddhist)
            stage.usage.span = .month
            let days = stage.usage.days
            #expect(Set(days).count == 30 && days == days.sorted() && days.first == first && days.last == (first == "2026-10-03" ? "2026-11-01" : "2027-03-14"))
            await stage.app.end()
        }
    }

    /// On 28 March 2026 there is no hour after eleven in the evening in Nuuk. Whoever looked at that time of another day had the 29th twice instead.
    @Test func aDayThatLacksTheHourOfNowIsADay() async throws {
        let studio = FakeMachine(name: "Studio")
        let entries = [Stage.entry("2026-03-28", input: 1_000), Stage.entry("2026-03-29", input: 20), Stage.entry("2026-03-31", input: 3)]
        await studio.set(projects: [], usage: Stage.answer(entries, in: "America/Nuuk"))
        let stage = try await Stage(studio, at: "2026-04-01T00:30:00Z", phone: "America/Nuuk"), usage = stage.usage
        await usage.load()
        #expect(usage.days == (25...31).map { "2026-03-\($0)" } && usage.total.tokens == 1_023)
        stage.addsUp()
        // The first of the seven was not even asked for.
        stage.clock.set("2026-04-04T00:30:00Z")
        await usage.load()
        #expect(await stage.line.asked.last == "studio 2026-03-28 2026-04-03")
        #expect(usage.days.first == "2026-03-28" && usage.days.count == 7 && usage.total.tokens == 1_023)
        stage.addsUp()
        await stage.app.end()
    }

    // MARK: Sums

    @Test func theWordsOfAnAmount() {
        for (sum, words) in [
            (Sum(), "0"), (Sum(input: 1_000_000, output: 200_000, turns: 3), "1.2M"), (Sum(input: 1_000_000, output: 200_000, turns: 3, unknownTurns: 1), "At least 1.2M"),
            (Sum(input: 900, output: 99, turns: 1, partialTurns: 1), "At least 999"), (Sum(turns: 2, unknownTurns: 2), "Not known"),
            // It was used beside another model, in a turn that counts there.
            (Sum(input: 500), "500"),
            (Sum(input: 500, turns: 1, unknownTurns: 1), "At least 500"),
            // The nearest number can be more than anybody knows of.
            (Sum(input: 1_996_000, turns: 1), "2M"), (Sum(input: 1_996_000, turns: 2, unknownTurns: 1), "At least 1.99M"),
            (Sum(input: 999_600, turns: 1, partialTurns: 1), "At least 999K"),
            (Sum(input: 1_000_000, output: 235_900, turns: 2, unknownTurns: 1), "At least 1.23M"), (Sum(input: 9_996, turns: 2, unknownTurns: 1), "At least 9.99K"),
        ] { #expect(UsageWords.amount(sum) == words) }
        // The cache is a part of what was read, and is in no sum of its own.
        #expect(Sum(input: 100, output: 10, cached: 90).tokens == 110)
        #expect(UsageWords.inAndOut(Sum(input: 100_000, output: 1_000, cached: 90_000, turns: 1)) == "100K read, of them 90K from the cache. 1K written.")
        #expect(UsageWords.inAndOut(Sum(turns: 1, unknownTurns: 1)) == nil)
        // The two lines stand below each other, and what was read is never more than all of it.
        #expect(UsageWords.inAndOut(Sum(input: 1_246_000, turns: 1, partialTurns: 1)) == "1.24M read, of them 0 from the cache. 0 written.")
    }

    @Test func whatTheNumbersLack() {
        for (sum, words) in [
            (Sum(input: 1, turns: 40), []), (Sum(input: 1, turns: 40, unknownTurns: 2), ["2 of 40 turns did not say what they used."]),
            (Sum(input: 1, turns: 1_240, unknownTurns: 1), ["1 of 1,240 turns did not say what it used."]), (Sum(turns: 1, unknownTurns: 1), ["1 turn did not say what it used."]),
            (Sum(input: 1, turns: 9, partialTurns: 3), ["3 turns may have used more than they said."]),
            (Sum(input: 1, turns: 9, unknownTurns: 9, partialTurns: 1), ["9 of 9 turns did not say what they used.", "1 turn may have used more than it said."]),
        ] as [(Sum, [String])] { #expect(UsageWords.gaps(sum) == words) }
    }

    /// Every number follows the same rule: the large one, each part and each bar.
    @Test func eachNumberSaysWhatItLacks() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(
            projects: [],
            usage: Stage.answer(
                [
                    Stage.entry("2026-12-14", "opus", project: "p", session: "a", input: 1_000_000, cached: 900_000, output: 200_000, turns: 3, partial: 1),
                    // A helper of the same turns.
                    Stage.entry("2026-12-14", "haiku", project: "p", session: "a", input: 40_000, turns: 0),
                    Stage.entry("2026-12-15", "qwen", session: "b", turns: 2, unknown: 2),
                    Stage.entry("2026-12-16", "opus", session: "c", input: 4_000, turns: 1),
                ], projects: ["p": "atlas"]))
        let stage = try await Stage(studio), usage = stage.usage
        await usage.load()
        #expect(usage.total == Sum(input: 1_044_000, output: 200_000, cached: 900_000, turns: 6, unknownTurns: 2, partialTurns: 1))
        func words(_ parts: [UsageModel.Part]) -> [String] { parts.map { "\($0.name): \(UsageWords.amount($0.sum))" } }
        #expect(UsageWords.amount(usage.total) == "At least 1.24M")
        #expect(words(usage.models) == ["Opus 5.5: At least 1.2M", "haiku: 40K", "qwen: Not known"])
        #expect(words(usage.projects) == ["atlas: At least 1.24M", "No project: At least 4K"])
        #expect(words(usage.perDay).suffix(3) == ["2026-12-14: At least 1.24M", "2026-12-15: Not known", "2026-12-16: 4K"] && words(usage.perDay).first == "2026-12-10: 0")
        usage.chosenDay = "2026-12-15"
        #expect(UsageWords.amount(usage.total) == "Not known" && UsageWords.gaps(usage.total) == ["2 of 2 turns did not say what they used."])
        await stage.app.end()
    }

    /// No computer used that much. One that is out of order can say so, and the page ended the app by adding it up.
    @Test func numbersThatNobodyCanHaveUsedEndNothing() async throws {
        let (studio, most) = (FakeMachine(name: "Studio"), Int64(9_007_199_254_740_991))
        let entries = [
            Stage.entry("2026-12-15", input: .max, cached: .max, output: 1, turns: .max, unknown: .max, partial: .max),
            Stage.entry("2026-12-16", "sonnet", input: -5, cached: .min, output: .min),
        ]
        await studio.set(projects: [], usage: Stage.answer(entries + (0..<600).map { Stage.entry("2026-12-16", session: "s\($0)", input: most, output: most, turns: most) }))
        let stage = try await Stage(studio), usage = stage.usage
        await usage.load()
        // The largest number that a computer can say, and none is below nothing.
        #expect(usage.total == Sum(input: most, output: most, cached: most, turns: Int(most), unknownTurns: Int(most), partialTurns: Int(most)))
        #expect(usage.models.map(\.sum.tokens) == [2 * most, 0] && usage.sessions.count == 9 && usage.perDay.map(\.sum.tokens).suffix(2) == [most + 1, 2 * most])
        #expect(UsageWords.amount(usage.total).hasPrefix("At least ") && UsageWords.gaps(usage.total).count == 2)
        await stage.app.end()
    }

    // MARK: Parts

    private struct Dice: RandomNumberGenerator {
        var state: UInt64
        mutating func next() -> UInt64 {
            state = state &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
            return state ^ state >> 33
        }
    }

    @Test func aTapChoosesADayAndASecondOneAllOfThem() async throws {
        let studio = FakeMachine(name: "Studio", address: "studio")
        await studio.set(projects: [], usage: Stage.answer([Stage.entry("2026-12-15", "opus", input: 7), Stage.entry("2026-12-16", "opus", input: 2)]))
        let usage = try await Stage(studio).usage
        await usage.load()
        usage.tapped("2026-12-15")
        #expect(usage.chosenDay == "2026-12-15" && usage.total.tokens == 7)
        usage.tapped("2026-12-16")
        #expect(usage.chosenDay == "2026-12-16" && usage.total.tokens == 2)
        // Beside the bars, and a day that is not there.
        for nowhere in [nil, "2026-11-01"] { usage.tapped(nowhere) }
        #expect(usage.chosenDay == "2026-12-16")
        usage.tapped("2026-12-16")
        #expect(usage.chosenDay == nil && usage.total.tokens == 9)
        // A day of the span on which nothing happened.
        usage.tapped("2026-12-12")
        #expect(usage.total == UsageModel.Sum() && usage.inAndOut == "Nothing was used on this day.")
    }

    /// As long as another computer can still say something else, that is not known.
    @Test func thatADayWasEmptyIsSaidOnlyWhereAllComputersAnswered() async throws {
        let one = FakeMachine(name: "Studio", address: "studio"), other = FakeMachine(name: "Tower", address: "tower")
        let stage = try await Stage(one, other), usage = stage.usage
        for machine in [one, other] { await machine.set(projects: [], usage: Stage.answer([Stage.entry("2026-12-16", input: 5)])) }
        await usage.load()
        usage.tapped("2026-12-12")
        #expect(usage.problems.isEmpty && usage.total == Sum() && usage.inAndOut == "Nothing was used on this day.")
        await other.refuse("GET /usage", 500, "internal")
        await usage.load()
        #expect(usage.chosenDay == "2026-12-12" && usage.problems.count == 1 && usage.total == Sum() && usage.inAndOut == nil)
        await stage.app.end()
    }

    /// Thirty bars are narrower than a finger, and one that taps slowly has held.
    @Test func aFingerThatStaysTakesTheDayAlong() async throws {
        let usage = try await Stage(FakeMachine(name: "Studio", address: "studio")).usage
        func hold(_ moves: (share: Double, points: Double)...) -> String? {
            for move in moves { usage.held(at: move.share, moved: move.points) }
            usage.letGo()
            return usage.chosenDay
        }
        #expect(hold((0.5, 0)) == "2026-12-13")
        // On the chosen one it goes back, as a tap does, also where it slips a little onto the next one.
        #expect(hold((0.5, 0), (0.58, 9)) == nil)
        #expect(hold((0.5, 0), (0.58, 9)) == "2026-12-13")
        #expect(hold((0.5, 0), (0.6, 12), (0.86, 90)) == "2026-12-16")
        // Whoever moved it and came back has chosen that one, and whoever left the chart upwards still has it.
        #expect(hold((0.86, 0), (0.6, 70), (0.86, 0)) == "2026-12-16")
        #expect(hold((0.86, 0), (0.86, 200)) == "2026-12-16")
        #expect(hold((.nan, 0)) == "2026-12-16")
        #expect(hold((0.86, 0)) == nil)
    }

    @Test func aFingerIsOverTheDayBelowIt() async throws {
        let usage = try await Stage(FakeMachine(name: "Studio", address: "studio")).usage
        // Seven of them, each as wide as the others, and beside them the nearest one.
        let places: [(Double, String)] = [(0, "10"), (0.14, "10"), (0.15, "11"), (0.5, "13"), (0.86, "16"), (1, "16"), (1.4, "16"), (-0.2, "10"), (1e300, "16")]
        for (share, day) in places { #expect(usage.day(at: share) == "2026-12-\(day)", "\(share)") }
        for nowhere in [Double.nan, .infinity] { #expect(usage.day(at: nowhere) == nil) }
    }

    /// Whatever there is, every list has all of it. Two computers of one name have the same ids here, and those are of two folders and two sessions.
    @Test(arguments: 1...4 as ClosedRange<UInt64>) func everyListAddsUp(seed: UInt64) async throws {
        var dice = Dice(state: seed)
        let entries = (0..<120).map { _ in
            let turns = Int64.random(in: 0...5, using: &dice), input = Int64.random(in: 0...90_000, using: &dice), unknown = Int64.random(in: 0...turns, using: &dice)
            return Stage.entry(
                "2026-12-\(Int.random(in: 10...16, using: &dice))", ["opus", "sonnet", "qwen", nil].randomElement(using: &dice)!,
                backend: ["claude-acp", "native:openai-compatible/qwen", "codex-acp"].randomElement(using: &dice)!, project: ["p", "q", nil].randomElement(using: &dice)!,
                session: "s\(Int.random(in: 1...15, using: &dice))", input: input, cached: input / 2, output: Int64.random(in: 0...9_000, using: &dice), turns: turns, unknown: unknown,
                partial: unknown < turns && Bool.random(using: &dice) ? 1 : nil)
        }
        let two = [FakeMachine(name: "Studio", address: "studio"), FakeMachine(name: "Studio", address: "studio-2")]
        for machine in two { await machine.set(projects: [], usage: Stage.answer(entries, projects: ["p": "atlas", "q": "harbor"], sessions: ["s1": "One"])) }
        let stage = try await Stage(two[0], two[1]), usage = stage.usage
        await usage.load()
        // Added up without the app.
        func all(on day: String?) -> [Int64] {
            ["input", "output", "cached", "turns", "unknownTurns", "partialTurns"].map { name in
                2 * entries.filter { day == nil || $0["day"]?.string == day }.reduce(0) { $0 + ($1["tokens"]?[name]?.integer ?? 0) }
            }
        }
        for day in [nil] + usage.days.map(Optional.some) {
            usage.chosenDay = day
            let total = usage.total
            #expect([total.input, total.output, total.cached, Int64(total.turns), Int64(total.unknownTurns), Int64(total.partialTurns)] == all(on: day), "\(day ?? "all days")")
            stage.addsUp()
        }
        usage.chosenDay = nil
        // Two folders on two computers are four, and what has none is one.
        #expect(usage.projects.count == 5 && usage.machines.count == 2 && Set(usage.machines.map(\.name)).count == 2)
        #expect(usage.sessions.count == 9 && usage.sessions.last?.name == "22 more sessions")
        await stage.app.end()
    }

    /// The program and the model have the names that they have everywhere. Where the list does not have this model any more, only its id is known.
    @Test func whatRanIt() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(
            projects: [],
            usage: Stage.answer([
                Stage.entry("2026-12-16", nil, input: 700), Stage.entry("2026-12-16", "opus", input: 300), Stage.entry("2026-12-16", "gemma", backend: "native:ollama/gemma", input: 90),
                Stage.entry("2026-12-16", nil, backend: "later-acp", input: 8),
            ]))
        let stage = try await Stage(studio), usage = stage.usage
        await usage.load()
        let loop = try #require(stage.app.machines.first?.info?.harness(of: "native:openai-compatible/qwen")?.name)
        #expect(usage.harnesses.map(\.name) == ["Claude Code", loop, "later-acp"] && usage.harnesses.map(\.sum.tokens) == [1_000, 90, 8])
        #expect(usage.models.map(\.name) == ["Claude Code", "Opus 5.5", "gemma", "later-acp"])
        await stage.app.end()
    }

    @Test func whatHasNoProjectSaysWhy() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(projects: [], usage: Stage.answer([Stage.entry("2026-12-16", project: "p", input: 2), Stage.entry("2026-12-16", input: 1)], projects: ["p": "a \u{202E}b"]))
        let stage = try await Stage(studio)
        await stage.usage.load()
        // A name is written out as everywhere.
        #expect(stage.usage.projects.map(\.name) == [Exact.name("a \u{202E}b", onMac: true), "No project"])
        #expect(stage.usage.projects.map(\.note) == [nil, "A plain chat, or a folder that is not on the list."])
        await stage.app.end()
    }

    /// The same repository on two computers is two rows, and their names do not say which is which. Two rows on one computer have nothing to add.
    @Test func aNameThatIsOnTwoComputersSaysWhereItIs() async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        let entries = [
            Stage.entry("2026-12-16", project: "p", session: "a", input: 40), Stage.entry("2026-12-16", project: "q", session: "c", input: 5),
            Stage.entry("2026-12-16", session: "d", input: 4),
        ]
        await studio.set(projects: [], usage: Stage.answer(entries, projects: ["p": "atlas", "q": "harbor"], sessions: ["a": "Tidy"]))
        let other = Stage.entry("2026-12-16", project: "p", session: "a", input: 30)
        await tower.set(projects: [], usage: Stage.answer([other], projects: ["p": "atlas"], sessions: ["a": "Tidy"]))
        let stage = try await Stage(studio, tower), usage = stage.usage
        await usage.load()
        func words(_ parts: [UsageModel.Part]) -> [String] { parts.map { [$0.name, $0.note].compactMap(\.self).joined(separator: " | ") } }
        #expect(words(usage.projects) == ["atlas | Studio", "atlas | Tower", "harbor", "No project | A plain chat, or a folder that is not on the list."])
        #expect(words(usage.sessions) == ["Tidy | Studio", "Tidy | Tower", "Without a title", "Without a title"])
        await stage.app.end()
    }

    @Test(arguments: [(8, nil), (9, "1 more session"), (20, "12 more sessions")]) func theSessionsWithTheMost(count: Int, more: String?) async throws {
        let studio = FakeMachine(name: "Studio")
        let entries = (1...count).map { Stage.entry("2026-12-16", session: "s\($0)", input: Int64($0) * 10) }
        await studio.set(projects: [], usage: Stage.answer(entries, sessions: ["s\(count)": "Tidy the notes"]))
        let stage = try await Stage(studio), usage = stage.usage
        await usage.load()
        #expect(usage.sessions.prefix(2).map(\.name) == ["Tidy the notes", "Without a title"] && usage.sessions.prefix(8).map(\.sum.tokens) == (0..<8).map { Int64(count - $0) * 10 })
        #expect(usage.sessions.count == (more == nil ? 8 : 9) && usage.sessions.dropFirst(8).first?.name == more)
        stage.addsUp()
        await stage.app.end()
    }
}
