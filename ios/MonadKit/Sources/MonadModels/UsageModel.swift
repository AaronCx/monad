import Foundation
import MonadKit
import Observation

/// What was used, on every computer that says it. Every sum is made here from the same entries, so that totals and parts agree.
@Observable @MainActor
public final class UsageModel {
    public enum Span: String, CaseIterable, Sendable {
        case day = "Today", week = "7 days", month = "30 days"
        /// No more than a computer gives at once, which are 31.
        var days: Int { switch self { case .day: 1; case .week: 7; case .month: 30 } }
    }

    public struct Sum: Equatable, Sendable {
        public var input: Int64 = 0
        public var output: Int64 = 0
        /// A part of `input`, so it is in no sum of its own.
        public var cached: Int64 = 0
        public var turns = 0
        /// Of the turns, those that did not say what they used.
        public var unknownTurns = 0
        /// Of the turns, those that used more than they said, or can have.
        public var partialTurns = 0
        public var tokens: Int64 { input + output }

        /// It is less than what was used, or can be.
        public var isAtLeast: Bool { unknownTurns > 0 || partialTurns > 0 }
        /// Nobody said anything of it.
        public var isUnknown: Bool { turns > 0 && unknownTurns == turns && tokens == 0 }

        static func += (sum: inout Sum, more: Sum) {
            sum.input = held(sum.input + more.input)
            sum.output = held(sum.output + more.output)
            sum.cached = held(sum.cached + more.cached)
            sum.turns = held(sum.turns + more.turns)
            sum.unknownTurns = held(sum.unknownTurns + more.unknownTurns)
            sum.partialTurns = held(sum.partialTurns + more.partialTurns)
        }

        /// Between nothing and the largest number that a computer can say. Only one that is out of order says others or comes to more, and a sum past
        /// the end of its type would end the app.
        fileprivate static func held<Number: FixedWidthInteger>(_ number: Number) -> Number { min(max(number, 0), 9_007_199_254_740_991) }
    }

    public struct Part: Identifiable, Equatable, Sendable {
        public var id: String
        public var name: String
        public var sum: Sum
        /// What the name does not say.
        public var note: String?
        /// Of a part that is only on one computer, its name.
        var machine: String?
    }

    /// What there is to show.
    public enum State: Sendable {
        case loading
        case sums
        /// All that answered said that nothing was used.
        case nothing
        /// No computer answered. Why not stands in the problems.
        case missing
    }

    /// What one computer said, and for which days it was asked.
    private struct Answer {
        let machine: MachineModel
        let usage: Usage
        let days: [String]
        /// Its zone, by its own word.
        let zone: TimeZone
        let askedAt: Date
    }

    /// What came for one span, each by the id of the computer.
    private struct Round {
        let span: Span
        /// Those that were asked and have not answered yet.
        var asked: Set<String> = []
        var answers: [String: Answer] = [:]
        var problems: [String: String] = [:]
    }

    public var span = Span.week {
        didSet { if span != oldValue { chosenDay = nil } }
    }
    /// One day of the span, or all of them.
    public var chosenDay: String?
    /// On the bar of a day, or above it. A second tap on the same one goes back to all of them.
    public func tapped(_ day: String?) {
        guard let day, days.contains(day) else { return }
        chosenDay = day == chosenDay ? nil : day
    }
    /// Of a finger that stays on the chart: what was chosen before it, and whether it moved since.
    private var hold: (before: String?, hasMoved: Bool)?
    /// It takes the choice along, day by day. `points`: how far it is from where it came down. Nobody holds it quite still, and a day can be as narrow as that.
    public func held(at share: Double, moved points: Double) {
        guard let day = day(at: share) else { return }
        let isFirst = hold == nil
        if isFirst { hold = (chosenDay, false) }
        if points >= 10 { hold?.hasMoved = true }
        if isFirst || hold?.hasMoved == true, day != chosenDay { chosenDay = day }
    }
    /// One that stayed on the chosen day was a slow tap on it.
    public func letGo() {
        if let hold, !hold.hasMoved, hold.before == chosenDay { chosenDay = nil }
        hold = nil
    }
    /// The one below a finger, which is `share` of the way from the first to the last. Beside them the nearest one counts.
    public func day(at share: Double) -> String? {
        let days = days
        guard !days.isEmpty, share.isFinite else { return nil }
        return days[Int(min(max(share, 0) * Double(days.count), Double(days.count - 1)))]
    }
    private var round: Round?
    /// Nil until somebody asked for the span on screen. What came for another one never stands under its name.
    private var current: Round? { round?.span == span ? round : nil }
    /// In the order of the computers.
    private var answers: [Answer] { app.machines.compactMap(answer) }
    /// Of each computer that has them, for whatever span. They are of now.
    private var plans: [String: Limits] = [:]
    /// The computers whose limits did not come.
    private var planless: Set<String> = []
    @ObservationIgnored private var order = AnswerOrder()
    /// Of each computer, as it said last.
    @ObservationIgnored private var zones: [String: TimeZone] = [:]
    /// How many days began while the page was open.
    private var mornings = 0
    private let app: AppModel
    /// The phone's.
    private let zone: TimeZone

    /// Of the calendar only the zone counts: a computer names its days as ISO 8601 does, whichever years the phone counts in.
    public init(_ app: AppModel, calendar: Calendar = .current) {
        self.app = app
        zone = calendar.timeZone
    }

    public var now: Date { app.environment.now() }

    // MARK: Days

    /// Those of the computers that answered, the oldest first. They are more than the span has where today is not the same day everywhere.
    public var days: [String] { answers.isEmpty ? days(of: span, in: zone, at: now) : Set(answers.flatMap(\.days)).sorted() }

    /// As a computer names them. Its today is the last one, and only for that one its zone counts: where the clocks change, a day can lack the very
    /// hour that it is now, and going back by it would give the next day twice.
    private func days(of span: Span, in zone: TimeZone, at now: Date) -> [String] {
        let name = Date.ISO8601FormatStyle().year().month().day()
        guard let today = try? name.parse(Self.today(in: zone, at: now)) else { return [] }
        return (0..<span.days).reversed().map { (today - Double($0) * 86_400).formatted(name) }
    }
    private static func today(in zone: TimeZone, at now: Date) -> String { now.formatted(Date.ISO8601FormatStyle(timeZone: zone).year().month().day()) }

    /// Whose days they are, where not the phone's.
    public var elsewhere: String? {
        let here = Self.today(in: zone, at: now)
        let far = answers.filter { $0.days.last != here }.map(\.machine)
        return words(far.count == answers.count ? UsageWords.elsewhere : UsageWords.partlyElsewhere, of: far)
    }

    // MARK: Loading

    /// Once this is something else the screen asks anew.
    public struct Occasion: Hashable, Sendable {
        var span: Span
        var mornings: Int
        /// The computers that can say what was used, for all that is known.
        var machines: [String]
    }
    public var occasion: Occasion { Occasion(span: span, mornings: mornings, machines: app.machines.filter { $0.info?.supportsUsage != false }.map(\.id)) }

    /// For as long as the page is on screen. Nobody pulls at midnight, so it finds by itself that a day begins, here or where a computer is.
    public func watch() async {
        var before = now
        while !Task.isCancelled {
            // In every zone a day begins with a minute.
            await app.environment.pause(.seconds(60 - before.timeIntervalSince1970.truncatingRemainder(dividingBy: 60)))
            let now = now
            if Set(zones.values).union([zone]).contains(where: { Self.today(in: $0, at: before) != Self.today(in: $0, at: now) }) { mornings += 1 }
            before = now
        }
    }

    /// Nil once its today is another day: then these are the numbers of a time that has another name by now.
    private func answer(of machine: MachineModel) -> Answer? {
        guard let answer = current?.answers[machine.id], Self.today(in: answer.zone, at: answer.askedAt) == Self.today(in: answer.zone, at: now) else { return nil }
        return answer
    }

    /// Whether nothing is missing that somebody could still say.
    private var isWhole: Bool { !isLoading && problems.isEmpty }
    /// Below the large number.
    public var inAndOut: String? { total == Sum() ? isWhole ? UsageWords.nothingThatDay : nil : UsageWords.inAndOut(total) }
    /// Also while one is not asked yet that can say it: what is there lacks it, and nothing else says so.
    public var isLoading: Bool {
        guard let current else { return true }
        return app.machines.contains { machine in
            current.asked.contains(machine.id) || machine.info?.supportsUsage == true && answer(of: machine) == nil && current.problems[machine.id] == nil
        }
    }
    public var state: State {
        if answers.contains(where: { !$0.usage.entries.isEmpty }) { return .sums }
        return isLoading ? .loading : answers.isEmpty ? .missing : .nothing
    }

    /// All computers at once, and each stands there as soon as it has answered. What was there for the same span stays until then.
    public func load() async {
        let (question, span, now) = (order.ask(), span, now)
        var round = current ?? Round(span: span)
        round.asked = Set(app.machines.map(\.id))
        self.round = round
        await withTaskGroup(of: Void.self) { group in
            for machine in app.machines { group.addTask { await self.read(machine, span, now, for: question) } }
        }
    }

    /// Not when somebody asked again meanwhile, and not when this load was ended: then nobody refused anything, and whoever ended it asks anew.
    private func counts(_ question: Int) -> Bool { !Task.isCancelled && order.isNewest(question) }

    private func read(_ machine: MachineModel, _ span: Span, _ now: Date, for question: Int) async {
        // The page can be open before the computer has said what it can.
        let failure = machine.info == nil ? await machine.askForOffer() : nil
        guard counts(question) else { return }
        if let failure { return put(nil, machine.words(for: failure), of: machine) }
        // Each for itself: when the one is slow or fails, the other one stands there all the same.
        async let plan: Void = readPlan(of: machine, for: question)
        await readUsage(of: machine, span, now, for: question)
        await plan
    }

    private func readUsage(of machine: MachineModel, _ span: Span, _ now: Date, for question: Int) async {
        do throws(MachineFailure) {
            let answer = machine.info?.supportsUsage == true ? try await ask(machine, span, now, for: question) : nil
            if counts(question) { put(answer, nil, of: machine) }
        } catch {
            // Also what it said before goes, or an old number would be in a new sum.
            if counts(question) { put(nil, machine.words(for: error), of: machine) }
        }
    }

    private func put(_ answer: Answer?, _ problem: String?, of machine: MachineModel) {
        round?.asked.remove(machine.id)
        round?.answers[machine.id] = answer
        round?.problems[machine.id] = problem
        if let answer { zones[machine.id] = answer.zone }
        if let day = chosenDay, !days.contains(day) { chosenDay = nil }
    }

    /// Which day it is there is certain only by the answer. When that names another one it is asked once more, and then what comes counts: a
    /// computer that names a new zone each time would be asked without end.
    private func ask(_ machine: MachineModel, _ span: Span, _ now: Date, for question: Int) async throws(MachineFailure) -> Answer {
        func usage(_ days: [String]) async throws(MachineFailure) -> Usage { try await machine.client.usage(from: days.first ?? "", to: days.last ?? "") }
        func named(_ usage: Usage) -> TimeZone { TimeZone(identifier: usage.timeZone) ?? zone }
        var days = days(of: span, in: zones[machine.id] ?? zone, at: now)
        var said = try await usage(days)
        let own = self.days(of: span, in: named(said), at: now)
        if own != days, counts(question) {
            days = own
            said = try await usage(own)
        }
        return Answer(machine: machine, usage: said, days: days, zone: named(said), askedAt: now)
    }

    /// A no to this says nothing about what was used, so it is no problem of the sums.
    private func readPlan(of machine: MachineModel, for question: Int) async {
        guard machine.info?.supportsLimits == true else { return }
        let plan = try? await machine.client.limits()
        guard counts(question) else { return }
        plans[machine.id] = plan
        if plan == nil { planless.insert(machine.id) } else { planless.remove(machine.id) }
    }

    /// Two computers with the same plan say the same. The newest is the first.
    public var limits: [(machine: String, limits: Limits)] {
        app.machines.compactMap { machine in plans[machine.id].map { (machine: machine.name, limits: $0) } }
            .filter { !$0.limits.windows.isEmpty }.sorted { ($0.limits.readAt ?? "") > ($1.limits.readAt ?? "") }
    }

    // MARK: What the sums lack

    /// Of each computer that did not say what was used, though it can. It is in no sum, so with several the words say which one it is.
    public var problems: [String] {
        app.machines.compactMap { machine in
            guard let problem = current?.problems[machine.id] else { return nil }
            return app.machines.count == 1 || problem.contains(machine.name) ? problem : "\(machine.name): \(problem)"
        }
    }
    /// Those that cannot say it. They are not asked.
    public var older: String? { words(UsageWords.older, of: app.machines.filter { $0.info?.supportsUsage == false }) }
    public var planProblem: String? { words(UsageWords.planless, of: app.machines.filter { planless.contains($0.id) }) }
    /// A computer never says anything of these here.
    public var uncounted: String? { app.machines.contains { $0.info?.supportsMixedSessions == true } ? UsageWords.uncounted : nil }

    private func words(_ words: ([String]) -> String, of machines: [MachineModel]) -> String? { machines.isEmpty ? nil : words(machines.map(\.name)) }

    // MARK: Sums

    /// `id`: what belongs together. An id that a computer gave is one only there, so that of the computer goes with it.
    private func parts(
        _ id: (Usage.Entry, Answer) -> String, named name: (Usage.Entry, Answer) -> String, on machine: (Usage.Entry, Answer) -> String? = { _, _ in nil }
    ) -> [Part] {
        var parts: [String: Part] = [:]
        for answer in answers {
            for entry in answer.usage.entries where chosenDay == nil || entry.day == chosenDay {
                let id = id(entry, answer)
                parts[id, default: Part(id: id, name: name(entry, answer), sum: Sum(), machine: machine(entry, answer))].sum += Sum(entry.tokens)
            }
        }
        return parts.values.sorted { ($0.sum.tokens, $1.name, $1.id) > ($1.sum.tokens, $0.name, $0.id) }
    }

    /// The same name on two computers would be two rows that nobody can tell from each other.
    private func apart(_ parts: [Part]) -> [Part] {
        let places = Dictionary(grouping: parts, by: \.name).mapValues { Set($0.map(\.machine)).count }
        return parts.map { part in
            var part = part
            if places[part.name] != 1 { part.note = part.machine }
            return part
        }
    }

    /// As at a session. The list of the computer can lack this one by now.
    private func harness(_ entry: Usage.Entry, _ answer: Answer) -> String {
        let info = answer.machine.info
        return info?.harness(of: entry.backend)?.name ?? info?.backend(entry.backend) ?? entry.backend
    }

    public var total: Sum { parts({ _, _ in "" }, named: { _, _ in "" }).first?.sum ?? Sum() }
    /// Where nobody named the model, the program stands for it.
    public var models: [Part] {
        parts({ entry, answer in entry.model.map { "model \($0)" } ?? "harness \(harness(entry, answer))" }) { entry, answer in
            Exact.shown(answer.machine.info?.model(entry.model, of: entry.backend) ?? entry.model ?? harness(entry, answer))
        }
    }
    public var harnesses: [Part] { parts(harness, named: { Exact.shown(harness($0, $1)) }) }
    public var projects: [Part] {
        let all = parts({ entry, answer in entry.projectId.map { "\(answer.machine.id) \($0)" } ?? "" }) { entry, answer in
            guard let id = entry.projectId else { return UsageWords.noProject }
            return answer.usage.projects[id].map { Exact.name($0, onMac: answer.machine.isMac) } ?? UsageWords.unnamedProject
        } on: { $0.projectId == nil ? nil : $1.machine.name }
        return apart(all).map { part in
            var part = part
            if part.id.isEmpty { part.note = UsageWords.whyNoProject }
            return part
        }
    }
    /// Those with the most, and all others in one row, or the list would not add up to the total.
    public var sessions: [Part] {
        let all = parts({ "\($1.machine.id) \($0.sessionId)" }, named: { $1.usage.sessions[$0.sessionId] ?? UsageWords.noTitle }, on: { $1.machine.name })
        let (most, rest) = (apart(Array(all.prefix(8))), all.dropFirst(8))
        if rest.isEmpty { return most }
        return most + [Part(id: "", name: UsageWords.moreSessions(rest.count), sum: rest.reduce(into: Sum()) { $0 += $1.sum })]
    }
    public var machines: [Part] { parts({ $1.machine.id }, named: { $1.machine.name }) }

    /// A bar for every day of the span, also for those on which nothing happened.
    public var perDay: [Part] {
        var sums: [String: Sum] = [:]
        for answer in answers { for entry in answer.usage.entries { sums[entry.day, default: Sum()] += Sum(entry.tokens) } }
        return days.map { Part(id: $0, name: $0, sum: sums[$0] ?? Sum()) }
    }
}

extension UsageModel.Sum {
    fileprivate init(_ tokens: TokenCount) {
        self.init(
            input: Self.held(tokens.input), output: Self.held(tokens.output), cached: Self.held(tokens.cached), turns: Self.held(tokens.turns),
            unknownTurns: Self.held(tokens.unknownTurns), partialTurns: Self.held(tokens.partialTurns ?? 0))
    }
}
