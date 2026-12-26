import Foundation
import MonadKit
import Observation

/// What was used, of every computer or of one. Every sum is made here from the same entries, so that totals and parts agree.
@Observable @MainActor
public final class UsageModel {
    public enum Span: String, CaseIterable, Sendable {
        case day = "Today", week = "7 days", month = "30 days"
        var days: Int { switch self { case .day: 1; case .week: 7; case .month: 30 } }
    }

    public struct Sum: Equatable, Sendable {
        public var input: Int64 = 0
        public var output: Int64 = 0
        public var cached: Int64 = 0
        public var turns = 0
        public var unknownTurns = 0
        /// Nil when nothing of it has a price.
        public var cost: Double?
        public var tokens: Int64 { input + output }

        mutating func add(_ more: TokenCount) {
            input += more.input
            output += more.output
            cached += more.cached
            turns += more.turns
            unknownTurns += more.unknownTurns
            if let price = more.estimatedCost { cost = (cost ?? 0) + price }
        }
    }

    public struct Part: Identifiable, Equatable, Sendable {
        public var id: String
        public var name: String
        public var sum: Sum
    }

    public var span = Span.week {
        didSet { if span != oldValue { chosenDay = nil } }
    }
    /// One day of the span, or all of them.
    public var chosenDay: String?
    public private(set) var limits: [(machine: String, limits: Limits)] = []
    public private(set) var problems: [String] = []
    public private(set) var isLoading = false
    private var entries: [(machine: String, usage: Usage)] = []
    private let app: AppModel
    private let calendar: Calendar

    public init(_ app: AppModel, calendar: Calendar = .current) {
        self.app = app
        self.calendar = calendar
    }

    public var now: Date { app.environment.now() }

    /// Days as a computer names them, the oldest first.
    public var days: [String] {
        let today = app.environment.now()
        return (0..<span.days).reversed().compactMap { calendar.date(byAdding: .day, value: -$0, to: today).map(name) }
    }

    private func name(_ date: Date) -> String {
        let parts = calendar.dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0)
    }

    public func load() async {
        isLoading = true
        defer { isLoading = false }
        let days = days
        var (found, plans, failed): ([(String, Usage)], [(String, Limits)], [String]) = ([], [], [])
        for machine in app.machines {
            do {
                found.append((machine.name, try await machine.client.usage(from: days.first ?? "", to: days.last ?? "")))
            } catch { failed.append(machine.words(for: error)) }
            // Nobody has these yet, and a no to them says nothing about what was used.
            if let plan = try? await machine.client.limits() { plans.append((machine.name, plan)) }
        }
        entries = found.map { (machine: $0, usage: $1) }
        // Two computers with the same plan say the same; the newer one counts.
        limits = plans.filter { !$0.1.windows.isEmpty }.sorted { ($0.1.readAt ?? "") > ($1.1.readAt ?? "") }.map { (machine: $0, limits: $1) }
        problems = failed
    }

    private func sums(_ key: (Usage.Entry, Usage, String) -> (id: String, name: String)) -> [Part] {
        var parts: [String: Part] = [:]
        for (machine, usage) in entries {
            for entry in usage.entries where chosenDay == nil || entry.day == chosenDay {
                let (id, name) = key(entry, usage, machine)
                parts[id, default: Part(id: id, name: name, sum: Sum())].sum.add(entry.tokens)
            }
        }
        return parts.values.sorted { ($0.sum.tokens, $1.name) > ($1.sum.tokens, $0.name) }
    }

    public var total: Sum { sums { _, _, _ in ("", "") }.first?.sum ?? Sum() }
    public var models: [Part] { sums { entry, _, _ in (entry.model ?? entry.backend, entry.model ?? entry.backend) } }
    public var projects: [Part] {
        sums { entry, usage, machine in
            guard let id = entry.projectId else { return ("", "No project") }
            return ("\(machine) \(id)", usage.projects[id] ?? "A folder that is not registered")
        }
    }
    public var machines: [Part] { sums { _, _, machine in (machine, machine) } }

    /// A bar for every day of the span, also for those on which nothing happened.
    public var perDay: [Part] {
        let all = entries.flatMap(\.usage.entries)
        return days.map { day in
            var sum = Sum()
            for entry in all where entry.day == day { sum.add(entry.tokens) }
            return Part(id: day, name: day, sum: sum)
        }
    }
}
