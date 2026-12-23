import Foundation

/// The portion of one mixed transcript on screen. Only reads are retried.
public struct MixedTranscript: Sendable {
    public struct Row: Identifiable, Sendable {
        public let id: Int64
        public let title: String
        public let turn: LogEvent?

        fileprivate init?(_ event: LogEvent) {
            let seq = event.seq
            id = seq
            switch event.kind {
            case .sessionCreated: return nil
            case .prompt: (title, turn) = ("Turn \(seq)", event)
            case .turnEnded: (title, turn) = ("Answer \(seq)", event)
            case .error: (title, turn) = ("Failed \(seq)", event)
            case .unreadable: (title, turn) = ("Unreadable event \(seq)", nil)
            case LogEvent.Kind(rawValue: "mixed_cancelled"): (title, turn) = ("Previews invalidated \(seq)", nil)
            default:
                let kind = event.kind.rawValue.replacingOccurrences(of: "\\", with: "\\\\", options: .literal)
                    .replacingOccurrences(of: "\"", with: "\\\"", options: .literal)
                    .replacingOccurrences(of: "\n", with: "\\n", options: .literal)
                    .replacingOccurrences(of: "\t", with: "\\t", options: .literal)
                (title, turn) = ("Unknown event \(seq) \"\(Exact.shown(kind))\"", nil)
            }
        }
    }

    public private(set) var session: MixedEventPage.Session?
    public private(set) var events: [LogEvent] = []
    public private(set) var before: Int64?
    public private(set) var catchingUp = false

    public var rows: [Row] { events.compactMap(Row.init) }

    public init() {}

    /// An older page's status must never replace the state at the newest event.
    public func earlier(using client: MachineClient) async throws(MachineFailure) -> Self {
        guard let id = session?.id, let before else { return self }
        let page = try await client.mixedEvents(in: id, before: before)
        try Self.validate(page, in: id)
        guard page.events.allSatisfy({ $0.seq < before }), page.nextAfter == nil else { throw Self.invalid }
        var result = self
        result.events.insert(contentsOf: page.events, at: 0)
        result.before = page.before
        return result
    }

    /// Read now, then while the host is working. Cancellation stops observation, never the remote turn.
    /// Calling this again after returning to the screen starts at the last event already displayed. While the phone is locked nothing can be
    /// read, so it ends, and whoever shows it calls it again once the phone is unlocked.
    @MainActor
    public func follow<C: Clock>(
        in id: String, using client: MachineClient, clock: C, backoff: Backoff = Backoff(),
        update: (Self, MachineFailure?) -> Void
    ) async where C.Duration == Duration {
        var current = session?.id == id ? self : Self()
        var failures = 0
        while !Task.isCancelled {
            do throws(MachineFailure) {
                let after = current.events.last?.seq
                let page: MixedEventPage
                if let after {
                    page = try await client.mixedEvents(in: id, after: after)
                } else {
                    page = try await client.mixedEvents(in: id)
                }
                guard !Task.isCancelled else { return }
                try Self.validate(page, in: id)
                if let after {
                    guard page.before == nil, page.events.allSatisfy({ $0.seq > after }) else { throw Self.invalid }
                } else {
                    guard page.nextAfter == nil else { throw Self.invalid }
                    current.before = page.before
                }
                current.events.append(contentsOf: page.events)
                current.session = page.session
                current.catchingUp = page.nextAfter != nil
                failures = 0
                update(current, nil)
                if current.catchingUp { continue }
                guard page.session.status == "running" else { return }
                try? await clock.sleep(for: .seconds(1))
            } catch {
                guard !Task.isCancelled else { return }
                update(current, error)
                if error.isFinal || error == .locked { return }
                if case .unreadable = error { return }
                try? await clock.sleep(for: backoff.pause(after: error, failures: failures))
                failures += 1
            }
        }
    }

    private static let invalid = MachineFailure.unreadable("Invalid mixed session page.")

    private static func validate(_ page: MixedEventPage, in id: String) throws(MachineFailure) {
        guard page.session.id == id, page.events.allSatisfy({ $0.seq > 0 }),
            zip(page.events, page.events.dropFirst()).allSatisfy({ $0.seq < $1.seq }),
            page.before == nil || page.before == page.events.first?.seq,
            page.nextAfter == nil || page.nextAfter == page.events.last?.seq
        else { throw invalid }
    }
}
