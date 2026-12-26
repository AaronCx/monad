import Foundation
import MonadKit
import Synchronization
import Testing

@testable import MonadModels

/// Between a phone and its computers. It knows for which days each was asked what was used, and can keep the answer to that back, and its limits.
actor UsageLine: Transport {
    private let network: FakeNetwork
    /// "studio 2026-12-10 2026-12-16", in the order in which they were asked.
    private(set) var asked: [String] = []
    private var gates: [(question: String, gate: Gate)] = []
    private var later: @Sendable (_ asked: Int) async -> Void = { _ in }

    init(_ machines: [FakeMachine]) { network = FakeNetwork(machines) }

    /// The answers to every question with this in it wait at the gate, as on a slow line.
    func hold(_ question: String) -> Gate {
        let gate = Gate()
        gates.append((question, gate))
        return gate
    }
    /// What happens at the computers once an answer is made. `asked`: how many there were.
    func after(_ later: @escaping @Sendable (_ asked: Int) async -> Void) { self.later = later }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        guard let url = request.url, ["usage", "limits"].contains(url.lastPathComponent) else { return try await network.send(request) }
        let days = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let isUsage = url.lastPathComponent == "usage"
        let rest = isUsage ? ["from", "to"].map { name in days.first { $0.name == name }?.value } : ["limits"]
        let question = ([url.host()?.split(separator: ".").first.map(String.init)] + rest).map { $0 ?? "?" }.joined(separator: " ")
        if isUsage { asked.append(question) }
        let count = asked.count
        let answer = try await network.send(request)
        if isUsage { await later(count) }
        if let gate = gates.first(where: { question.contains($0.question) })?.gate { await gate.wait() }
        return answer
    }

    func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) { try await network.open(request) }
}

/// The page of what was used, on a phone in a time zone at a moment.
@MainActor struct UsageStage {
    final class Moment: Sendable {
        private let time: Mutex<Date>
        init(_ time: String) { self.time = Mutex(Ago.parse(time) ?? .distantPast) }
        var now: Date { time.withLock { $0 } }
        func set(_ time: String) { self.time.withLock { $0 = Ago.parse(time) ?? .distantPast } }
    }

    let app: AppModel
    let line: UsageLine
    let clock: Moment
    let usage: UsageModel

    /// `isOn`: false for an app that has heard nothing of its computers yet. `pauses`: those of the page last until the test ends them.
    init(
        _ machines: FakeMachine..., at time: String = "2026-12-16T15:00:00Z", phone zone: String = "GMT", calendar: Calendar.Identifier = .gregorian, isOn: Bool = true,
        pauses: Pauses? = nil
    ) async throws {
        let (line, clock) = (UsageLine(machines), Moment(time))
        var environment = environment(machines)
        environment.transport = { line }
        environment.now = { clock.now }
        if let pauses { environment.pause = { await pauses.wait($0) } }
        let app = AppModel(environment)
        for machine in machines {
            let key = SoftwareKey()
            try await app.add(machine.device(named: "Duo", key: key), name: machine.name, key: key)
        }
        if isOn {
            await app.becomeActive()
            try await eventually("all computers") { app.machines.allSatisfy { $0.reach == .online } }
        }
        var here = Calendar(identifier: calendar)
        here.timeZone = try #require(TimeZone(identifier: zone))
        (self.app, self.line, self.clock, usage) = (app, line, clock, UsageModel(app, calendar: here))
    }

    /// All that a part of the page can say adds up to the total.
    func addsUp(sourceLocation: SourceLocation = #_sourceLocation) {
        for (name, parts) in [
            ("models", usage.models), ("harnesses", usage.harnesses), ("projects", usage.projects), ("sessions", usage.sessions), ("computers", usage.machines),
            ("days", usage.chosenDay.map { day in usage.perDay.filter { $0.id == day } } ?? usage.perDay),
        ] {
            #expect(parts.reduce(into: UsageModel.Sum()) { $0 += $1.sum } == usage.total, "\(name)", sourceLocation: sourceLocation)
            #expect(Set(parts.map(\.id)).count == parts.count, "\(name)", sourceLocation: sourceLocation)
        }
    }

    nonisolated static func answer(
        _ entries: [JSONValue], in zone: String = "GMT", projects: [String: JSONValue] = [:], sessions: [String: JSONValue] = [:]
    ) -> JSONValue { ["timeZone": .string(zone), "entries": .array(entries), "projects": .object(projects), "sessions": .object(sessions)] }

    nonisolated static func entry(
        _ day: String, _ model: String? = "opus", backend: String = "claude-acp", project: String? = nil, session: String = "s",
        input: Int64 = 0, cached: Int64 = 0, output: Int64 = 0, turns: Int64 = 1, unknown: Int64 = 0, partial: Int64? = nil
    ) -> JSONValue {
        var tokens: [String: JSONValue] = [
            "input": .integer(input), "cached": .integer(cached), "output": .integer(output), "turns": .integer(turns), "unknownTurns": .integer(unknown),
        ]
        tokens["partialTurns"] = partial.map(JSONValue.integer)
        var fields: [String: JSONValue] = ["day": .string(day), "backend": .string(backend), "sessionId": .string(session), "tokens": .object(tokens)]
        (fields["model"], fields["projectId"]) = (model.map(JSONValue.string), project.map(JSONValue.string))
        return .object(fields)
    }
}
