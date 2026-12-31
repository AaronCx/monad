#if DEBUG
import Foundation
import MonadKit
import MonadModels
import SwiftUI

/// What the sessions of the demo used. As from monadd: a model has the name that its vendor gives it, and the days are those where the computer is.
enum DemoUsage {
    /// What one session used of one model.
    struct Work {
        enum Said { case all, less, nothing }

        var session: String
        var title: String?
        var project: Project?
        var backend = "claude-acp"
        var model: String?
        /// In thousands of tokens: today, the day before and so on, and then from the start again.
        var thousands: [Int64]
        /// None for a helper, which is a part of the turns of another model.
        var turns: Int64 = 3
        var said = Said.all
    }

    private static let (opus, sonnet, haiku, qwen) = ("claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5", "qwen3.8-27b")
    static let studio = [
        Work(session: "upload", title: "Retry uploads that time out", project: DemoFolders.harbor, model: opus, thousands: [310, 540, 190, 0, 880, 1240, 700]),
        Work(session: "upload", title: "Retry uploads that time out", project: DemoFolders.harbor, model: haiku, thousands: [20, 35, 0, 0, 60, 80, 45], turns: 0),
        Work(session: "map", title: "Why is the map slow on first load?", project: DemoFolders.atlas, model: sonnet, thousands: [120, 260, 40, 30, 310, 420, 530]),
        Work(session: "warm", title: "Warm the tile cache", project: DemoFolders.atlas, model: sonnet, thousands: [0, 90, 0, 140, 0, 60, 0]),
        Work(session: "clean", title: "Clean up old builds", project: DemoFolders.harbor, model: opus, thousands: [0, 0, 210, 0, 0, 150, 0]),
        Work(session: "starter", title: "Names for a sourdough starter", model: sonnet, thousands: [4, 0, 0, 0, 0, 0, 0]),
        Work(session: "export", title: "The export writes the same row twice when two people save at once", project: DemoFolders.atlas, model: opus, thousands: [0, 0, 0, 95, 0, 0, 0]),
        Work(session: "header", title: "What does this header do?", model: haiku, thousands: [0, 0, 2, 0, 0, 0, 0]),
        Work(session: "short", model: sonnet, thousands: [0, 1, 0, 0, 0, 0, 0]),
    ]
    static let tower = [
        Work(session: "notes", title: "Tidy the release notes", project: DemoFolders.atlas, backend: loop, model: qwen, thousands: [90, 0, 410, 620, 120, 60, 0]),
        Work(session: "runner", title: "Move the build to the new runner", project: DemoFolders.harbor, backend: loop, model: qwen, thousands: [0, 0, 0, 70, 0, 30, 0]),
    ]
    static let loop = "native:openai-compatible/qwen"

    static func answer(_ works: [Work], in zone: TimeZone = .current) -> JSONValue {
        let name = Date.ISO8601FormatStyle(timeZone: zone).year().month().day()
        var (entries, projects, sessions): ([JSONValue], [String: JSONValue], [String: JSONValue]) = ([], [:], [:])
        for work in works {
            projects[work.project?.id ?? ""] = work.project.map { .string($0.name) }
            sessions[work.session] = work.title.map(JSONValue.string)
            for ago in 0..<30 where work.thousands[ago % work.thousands.count] > 0 {
                let amount = work.said == .nothing ? 0 : work.thousands[ago % work.thousands.count]
                var tokens: [String: JSONValue] = [
                    "input": .integer(amount * 930), "cached": .integer(amount * 800), "output": .integer(amount * 70), "turns": .integer(work.turns),
                    "unknownTurns": .integer(work.said == .nothing ? work.turns : 0),
                ]
                if work.said == .less { tokens["partialTurns"] = 1 }
                var entry: [String: JSONValue] = [
                    "day": .string((Demo.now - Double(ago) * 86400).formatted(name)), "backend": .string(work.backend), "sessionId": .string(work.session), "tokens": .object(tokens),
                ]
                (entry["model"], entry["projectId"]) = (work.model.map(JSONValue.string), work.project.map { .string($0.id) })
                entries.append(.object(entry))
            }
        }
        return ["timeZone": .string(zone.identifier), "entries": .array(entries), "projects": .object(projects), "sessions": .object(sessions)]
    }

    /// No computer gives these yet, so the demo has none, and only a picture shows them.
    static let limits: JSONValue = [
        "readAt": .string((Demo.now - 240).formatted(.iso8601)),
        "windows": [
            ["id": "five_hour", "name": "5 hours", "usedPercent": 62, "resetsAt": .string((Demo.now + 9000).formatted(.iso8601))],
            ["id": "seven_day", "name": "Week", "usedPercent": 38, "resetsAt": .string((Demo.now + 200_000).formatted(.iso8601))],
            ["id": "seven_day_opus", "name": "Week, Opus", "usedPercent": 93, "resetsAt": .string((Demo.now + 200_000).formatted(.iso8601))],
        ],
    ]
}

/// The page of what was used, on two computers that say different things of it.
@MainActor
enum UsagePicture: String, CaseIterable {
    case usual = "08-usage"
    /// A server that counts nothing, a session that used more than it said, and a computer whose monad is older.
    case unknown = "08-usage-at-least"
    case nothing = "08-usage-nothing"
    case failed = "08-usage-one-failed"
    /// It is yesterday where the other computer is.
    case zones = "08-usage-two-zones"
    case limits = "08-usage-limits"
    case loading = "08-usage-loading"
    /// All of it is of one day, on which nobody used the other computer.
    case day = "08-usage-one-day"

    var shots: [Gallery.Shot] {
        func shot(_ end: String, _ size: CGSize, _ type: DynamicTypeSize = .large) -> Gallery.Shot { Gallery.Shot(rawValue + end, size: size, type: type) { try await stage() } }
        let page = shot("", Gallery.tall(2200))
        // As much as the phone shows at once, and as much as one picture can hold.
        let large = [shot("-large", Gallery.folded, .accessibility3), shot("-large-whole", Gallery.tall(2500), .accessibility3)]
        return switch self {
        case .usual: [page, shot("-folded", Gallery.folded), shot("-unfolded", Gallery.unfolded)] + large
        case .unknown, .limits: [page] + large
        case .zones: [page]
        case .day: [page, large[0]]
        case .nothing, .failed, .loading: [shot("", self == .failed ? Gallery.tall(2100) : Gallery.folded)]
        }
    }

    private func stage() async throws -> Gallery.Stage {
        let demo = Demo(pace: .milliseconds(1))
        await demo.start(only: ["Studio", "Tower"])
        func say(_ usage: JSONValue, _ machine: FakeMachine, limits: JSONValue? = nil) async {
            await machine.set(projects: await machine.projects, usage: usage, limits: limits)
        }
        var here = Calendar(identifier: .gregorian)
        switch self {
        case .usual, .day: break
        case .unknown:
            var works = DemoUsage.studio
            works[0].said = .less
            works.append(
                DemoUsage.Work(
                    session: "server", title: "Try the new model server", project: DemoFolders.atlas, backend: DemoUsage.loop, model: "llama-4-maverick", thousands: [1, 0, 1], said: .nothing))
            await say(DemoUsage.answer(works), demo.studio)
            await demo.tower.set(usageCapabilities: [])
        case .nothing: for machine in [demo.studio, demo.tower] { await say(DemoUsage.answer([]), machine) }
        case .failed: await demo.tower.set(isReachable: false)
        case .zones:
            // At the time of the demo it is the 17th in the one and still the 16th in the other.
            guard let far = TimeZone(identifier: "Pacific/Pago_Pago") else { throw Gallery.NotReached(name: rawValue) }
            here.timeZone = .gmt
            await say(DemoUsage.answer(DemoUsage.studio, in: .gmt), demo.studio)
            await say(DemoUsage.answer(DemoUsage.tower, in: far), demo.tower)
        case .limits: await say(DemoUsage.answer(DemoUsage.studio), demo.studio, limits: DemoUsage.limits)
        case .loading: for machine in [demo.studio, demo.tower] { await machine.hold("/usage") }
        }
        if [.unknown, .limits].contains(self) { for machine in demo.app.machines { await machine.refresh() } }
        let usage = UsageModel(demo.app, calendar: here)
        return Gallery.Stage(view: AnyView(NavigationStack { UsageScreen(usage: usage) })) {
            guard await Demo.comes({ isReached(usage) }) else { throw Gallery.NotReached(name: rawValue) }
            if self == .day { usage.tapped(usage.days.first) }
        }
    }

    /// The other one that is there would be a wrong picture.
    private func isReached(_ usage: UsageModel) -> Bool {
        switch self {
        case .usual, .day: usage.state == .sums && !usage.isLoading && usage.problems.isEmpty && usage.elsewhere == nil && usage.machines.count == 2
        case .unknown: !usage.isLoading && usage.total.isAtLeast && usage.models.contains(where: \.sum.isUnknown) && usage.older != nil
        case .nothing: usage.state == .nothing
        case .failed: usage.state == .sums && !usage.isLoading && usage.problems.count == 1
        case .zones: !usage.isLoading && usage.elsewhere != nil && usage.days.count == 8
        case .limits: !usage.isLoading && usage.limits.count == 1
        case .loading: usage.state == .loading
        }
    }
}
#endif
