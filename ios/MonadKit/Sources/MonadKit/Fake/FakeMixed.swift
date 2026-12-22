#if DEBUG
import CryptoKit
import Foundation

/// The text-only mixed demo lives in memory on one FakeMachine.
struct FakeMixed: Sendable {
    private static let local = MixedDestination(name: "synthetic-local", backend: "native:openai-compatible/demo-local", model: "demo-local", transport: .loopback, configuredScope: nil)
    private static let hosted = MixedDestination(name: "synthetic-hosted", backend: "native:openai/demo-hosted", model: "demo-hosted", transport: .remote, configuredScope: nil)
    private static let destinations = [local, hosted]
    private static let previewLifetime = 300_000
    private static let pageSize = 32
    private static let attribution = "monad.mixed"

    private struct Preview: Sendable {
        let confirmation: String
        let destination: MixedDestination
        let outgoing: MixedPreview.Outgoing
        let shareTurn: Int64?
        let expires: ContinuousClock.Instant
        var digest: String?
    }

    private struct Session: Sendable {
        let device: String
        var events: [LogEvent] = []
        var preview: Preview?

        var active: LogEvent? {
            guard let last = events.last, last.kind == .prompt else { return nil }
            return last
        }

        func answer(at seq: Int64) -> String? {
            guard let event = events.first(where: { $0.seq == seq }), event.kind == .turnEnded,
                event.payload["stopReason"]?.string == "end_turn"
            else { return nil }
            return event.payload["text"]?.string
        }
    }

    private var sessions: [String: Session] = [:]
    private var seq: Int64 = 0

    // Hash the exact response bytes returned by the transport. Encoding the same JSON again can change the byte order.
    mutating func seal(_ confirmation: String, in id: String, response: Data) {
        guard let preview = sessions[id]?.preview, preview.confirmation == confirmation, preview.digest == nil else { return }
        sessions[id]?.preview?.digest = SHA256.hex(response)
    }

    mutating func revoke(_ device: String) {
        for id in sessions.keys.filter({ sessions[$0]?.device == device }) {
            guard var session = sessions[id] else { continue }
            session.preview = nil
            if let active = session.active { finish(active, in: &session, payload: ["stopReason": "cancelled"]) }
            sessions[id] = session
        }
    }

    func read(_ route: [String], query: [String: String], device: String) -> (Int, JSONValue) {
        switch route.count {
        case 0: return list(before: query["before"], device: device)
        case 1 where route[0] == "destinations":
            return (200, ["destinations": Self.value(Self.destinations)])
        case 1:
            let id = route[0]
            guard let session = sessions[id], session.device == device else { return Self.missing }
            return events(in: id, session: session, query: query)
        default: return Self.missing
        }
    }

    mutating func write(_ route: [String], body: JSONValue, device: String) -> (Int, JSONValue) {
        guard let values = body.object else { return Self.invalid }
        if route.isEmpty {
            if let project = values["projectId"] {
                guard values.count == 1, let id = project.string, UUID(uuidString: id) != nil else { return Self.invalid }
                return (404, FakeMachine.refusal("project_unavailable", "The synthetic mixed demo has no registered projects."))
            }
            guard values.isEmpty else { return Self.invalid }
            let id = UUID().uuidString.lowercased()
            let created = event(.sessionCreated, ["id": .string(id)])
            sessions[id] = Session(device: device, events: [created])
            return (201, ["id": .string(id)])
        }

        guard route.count == 2, var session = sessions[route[0]], session.device == device else { return Self.missing }
        let id = route[0]
        defer { sessions[id] = session }
        switch route[1] {
        case "preview": return prepare(values, in: &session)
        case "confirm": return confirm(values, in: &session, id: id)
        case "cancel":
            guard values.count == 1, let seq = values["promptSeq"]?.integer, seq > 0 else { return Self.invalid }
            guard let active = session.active, seq == active.seq else { return Self.busy }
            session.preview = nil
            finish(active, in: &session, payload: ["stopReason": "cancelled"])
            return (200, [:])
        default: return Self.missing
        }
    }

    private func list(before: String?, device: String) -> (Int, JSONValue) {
        var owned = sessions.filter { $0.value.device == device }.sorted { $0.value.events[0].seq > $1.value.events[0].seq }
        if let before {
            guard UUID(uuidString: before) != nil else { return Self.invalid }
            guard let index = owned.firstIndex(where: { $0.key == before }) else { return (200, ["sessions": []]) }
            owned.removeFirst(index + 1)
        }
        let page = owned.prefix(Self.pageSize)
        let rows: [JSONValue] = page.map { id, session in
            var row: [String: JSONValue] = ["id": .string(id), "createdAt": .string(session.events[0].ts)]
            if let last = session.events.last, let turn = last.payload["_meta"]?[Self.attribution],
                let destination = turn["destination"], let backend = turn["backend"], let role = turn["role"]
            {
                let outcome = last.payload["stopReason"] ?? (last.kind == .error ? "error" : "running")
                row["lastTurn"] = ["destination": destination, "backend": backend, "role": role, "at": .string(last.ts), "outcome": outcome]
            }
            return .object(row)
        }
        var result: [String: JSONValue] = ["sessions": .array(rows)]
        if owned.count > page.count, let cursor = page.last?.key { result["before"] = .string(cursor) }
        return (200, .object(result))
    }

    private func events(in id: String, session: Session, query: [String: String]) -> (Int, JSONValue) {
        let before = query["before"].flatMap(Int64.init)
        let after = query["after"].flatMap(Int64.init)
        guard query["before"] == nil || (before ?? 0) > 0,
            query["after"] == nil || (after ?? 0) > 0, before == nil || after == nil
        else { return Self.invalid }

        let candidates: [LogEvent] = if let after { session.events.filter { $0.seq > after } }
            else { session.events.reversed().filter { $0.seq < (before ?? Int64.max) } }
        var page = Array(candidates.prefix(Self.pageSize))
        var record: [String: JSONValue] = ["id": .string(id), "status": session.active == nil ? "idle" : "running"]
        if let active = session.active { record["activePrompt"] = .integer(active.seq) }
        var result: [String: JSONValue] = ["session": .object(record)]
        if candidates.count > page.count, let cursor = page.last?.seq {
            result[after == nil ? "before" : "nextAfter"] = .integer(cursor)
        }
        if after == nil { page.reverse() }
        result["events"] = Self.value(page)
        return (200, .object(result))
    }

    private func prepare(_ values: [String: JSONValue], in session: inout Session) -> (Int, JSONValue) {
        guard Set(values.keys).isSubset(of: ["destination", "role", "text", "context", "shareTurn"]),
            let destination = Self.destinations.first(where: { $0.name == values["destination"]?.string }),
            let role = values["role"]?.string, role.range(of: #"\A[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}\z"#, options: .regularExpression) != nil,
            let text = values["text"]?.string, Self.validText(text)
        else { return Self.invalid }
        guard session.active == nil else { return Self.busy }

        let context: String?
        let shareTurn: Int64?
        if let share = values["shareTurn"] {
            guard values["context"] == nil, let seq = share.integer, let answer = session.answer(at: seq), Self.validText(answer) else {
                return Self.invalid
            }
            (context, shareTurn) = (answer, seq)
        } else if let excerpt = values["context"] {
            guard let literal = excerpt.string, Self.validText(literal) else { return Self.invalid }
            (context, shareTurn) = (literal, nil)
        } else {
            (context, shareTurn) = (nil, nil)
        }

        let confirmation = UUID().uuidString.lowercased()
        let outgoing = MixedPreview.Outgoing(role: role, instruction: text, selectedContext: context)
        session.preview = Preview(confirmation: confirmation, destination: destination, outgoing: outgoing, shareTurn: shareTurn,
                                  expires: ContinuousClock.now.advanced(by: .milliseconds(Self.previewLifetime)))
        var result: [String: JSONValue] = [
            "confirmation": .string(confirmation), "expiresInMs": .integer(Int64(Self.previewLifetime)),
            "destination": Self.value(destination), "outgoing": Self.value(outgoing),
        ]
        if let shareTurn { result["shareTurn"] = .integer(shareTurn) }
        return (200, .object(result))
    }

    private mutating func confirm(_ values: [String: JSONValue], in session: inout Session, id: String) -> (Int, JSONValue) {
        guard session.active == nil else { return Self.busy }
        guard values.count == 2, let preview = session.preview, ContinuousClock.now < preview.expires,
            preview.confirmation == values["confirmation"]?.string,
            let digest = preview.digest, digest == values["previewSha256"]?.string
        else { return Self.invalid }
        session.preview = nil

        let route = preview.destination
        var attribution: [String: JSONValue] = [
            "destination": .string(route.name), "backend": .string(route.backend), "transport": .string(route.transport.rawValue),
            "role": .string(preview.outgoing.role),
        ]
        var blocks: [JSONValue] = [["type": "text", "text": .string(preview.outgoing.instruction)]]
        if let turn = preview.shareTurn { attribution["shareTurn"] = .integer(turn) }
        else if let excerpt = preview.outgoing.selectedContext { blocks.append(["type": "text", "text": .string(excerpt)]) }
        let prompt = event(.prompt, [
            "sessionId": .string(id), "prompt": .array(blocks),
            "_meta": [Self.attribution: .object(attribution), "monad.sh/device": .string(session.device)],
        ])
        session.events.append(prompt)

        switch preview.outgoing.instruction {
        case "Wait for synthetic cancellation.": break
        case "Trigger synthetic failure.": finish(prompt, in: &session, payload: ["message": "Synthetic destination failed."], kind: .error)
        default: finish(prompt, in: &session, payload: ["stopReason": "end_turn", "text": .string(Self.reply(to: preview))])
        }
        return (202, ["promptSeq": .integer(prompt.seq)])
    }

    private static func reply(to preview: Preview) -> String {
        if preview.destination == hosted {
            if preview.outgoing.selectedContext == nil { return "Synthetic hosted review: No context was supplied." }
            return "Synthetic hosted review: Add a rollback check and name an owner."
        }
        if preview.outgoing.role == "verifier" { return "Synthetic local follow-up: Verify the old path after rollback." }
        return "Synthetic local draft: Move one test record, compare the result, and record the rollback step."
    }

    private mutating func finish(_ prompt: LogEvent, in session: inout Session, payload: [String: JSONValue], kind: LogEvent.Kind = .turnEnded) {
        var payload = payload
        var attribution = prompt.payload["_meta"]?[Self.attribution]?.object ?? [:]
        attribution["promptSeq"] = .integer(prompt.seq)
        payload["_meta"] = [Self.attribution: .object(attribution)]
        session.events.append(event(kind, .object(payload)))
    }

    private mutating func event(_ kind: LogEvent.Kind, _ payload: JSONValue) -> LogEvent {
        seq += 1
        let time = Date(timeIntervalSince1970: 1_797_500_000 + Double(seq)).formatted(.iso8601)
        return LogEvent(seq: seq, ts: time, kind: kind, payload: payload)
    }

    private static func validText(_ text: String) -> Bool {
        text.utf16.count <= 24_000 && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private static func value(_ body: some Encodable) -> JSONValue {
        (try? JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(body))) ?? .null
    }

    private static let invalid = (400, FakeMachine.refusal("invalid_request", "The synthetic mixed request is invalid."))
    private static let missing = (404, FakeMachine.refusal("not_found", "There is nothing here."))
    private static let busy = (409, FakeMachine.refusal("mixed_busy", "The synthetic mixed turn is running or its prompt changed."))
}
#endif
