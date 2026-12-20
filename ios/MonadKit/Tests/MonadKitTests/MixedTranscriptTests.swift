import Foundation
import Testing

@testable import MonadKit

@Suite @MainActor struct MixedTranscriptTests {
    private func client(_ responses: Counter) throws -> MachineClient {
        let credentials = Credentials(machineId: "machine", address: "https://host.example.ts.net:7332", deviceId: "phone", token: "fixture")
        return try #require(MachineClient(credentials, key: SoftwareKey(), transport: responses))
    }

    private static let running = #"{"session":{"id":"s","status":"running","activePrompt":9},"events":[{"seq":9,"ts":"","kind":"prompt","payload":{}}],"before":9}"#
    private static let finished = #"{"session":{"id":"s","status":"idle"},"events":[{"seq":14,"ts":"","kind":"turn_ended","payload":{"stopReason":"end_turn","text":"Done"}}]}"#

    @Test func rowsKeepPreviewInvalidationsAndUnknownKindsVisible() async throws {
        let body = #"""
            {"session":{"id":"s","status":"idle"},"events":[
              {"seq":1,"ts":"","kind":"session_created","payload":{}},
              {"seq":2,"ts":"","kind":"prompt","payload":{}},
              {"seq":3,"ts":"","kind":"turn_ended","payload":{"stopReason":"end_turn","text":"Done"}},
              {"seq":4,"ts":"","kind":"error","payload":{}},
              {"seq":5,"ts":"","kind":"mixed_cancelled","payload":null},
              {"seq":6,"kind":false},
              {"seq":7,"ts":"","kind":"future\"\\\n\t\u202E","payload":{"stopReason":"end_turn","text":"Pretend answer"}},
              {"seq":8,"ts":"","kind":"future\\u{202E}","payload":null}
            ]}
            """#
        let responses = Counter((200, body))
        var transcript = MixedTranscript()
        await transcript.follow(in: "s", using: try client(responses), clock: ManualClock()) { snapshot, failure in
            #expect(failure == nil)
            transcript = snapshot
        }

        #expect(transcript.events.map(\.seq) == [1, 2, 3, 4, 5, 6, 7, 8])
        #expect(transcript.rows.map(\.id) == [2, 3, 4, 5, 6, 7, 8])
        #expect(transcript.rows.map(\.title) == [
            "Turn 2", "Answer 3", "Failed 4", "Previews invalidated 5", "Unreadable event 6",
            #"Unknown event 7 "future\"\\\n\t\u{202E}""#,
            #"Unknown event 8 "future\\u{202E}""#,
        ])
        #expect(transcript.rows.compactMap(\.turn).map(\.seq) == [2, 3, 4])
        #expect(transcript.events.first { $0.seq == 7 }?.payload["text"]?.string == "Pretend answer")
    }

    @Test func aDroppedReadCatchesUpByNumberAndNeverRepeatsAWrite() async throws {
        let responses = Counter(
            (200, Self.running), (0, ""),
            (200, #"{"session":{"id":"s","status":"idle"},"events":[{"seq":11,"ts":"","kind":"error","payload":{}}],"nextAfter":11}"#),
            (200, Self.finished),
            (200, #"{"session":{"id":"s","status":"running","activePrompt":1},"events":[{"seq":1,"ts":"","kind":"session_created","payload":{}}]}"#)
        )
        let client = try client(responses)
        let clock = ManualClock()
        var updates: [(MixedTranscript, MachineFailure?)] = []
        let read = Task {
            await MixedTranscript().follow(in: "s", using: client, clock: clock) { updates.append(($0, $1)) }
        }
        defer { read.cancel() }
        try await eventually("observing the active turn") { @Sendable in clock.sleeping == 1 }
        clock.advance(by: .seconds(1))
        try await eventually("backoff for the dropped read") { @Sendable in responses.requests.count == 2 && clock.sleeping == 1 }
        clock.advance(by: .seconds(1))
        try await eventually("the final page") { @Sendable in responses.requests.count == 4 }
        await read.value
        #expect(updates.map { $0.0.catchingUp } == [false, false, true, false])
        #expect(updates.compactMap(\.1).count == 1)
        let latest = try #require(updates.last?.0)
        #expect(latest.events.map(\.seq) == [9, 11, 14])
        let all = try await latest.earlier(using: client)
        #expect(all.events.map(\.seq) == [1, 9, 11, 14])
        #expect(all.session?.status == "idle")
        #expect(all.before == nil)
        #expect(responses.requests.allSatisfy { $0.httpMethod == "GET" })
        #expect(responses.requests.map { $0.url?.query() } == [nil, "after=9", "after=9", "after=11", "before=9"])
    }

    @Test func leavingStopsReadsAndReturningResumesAtThePreviousCursor() async throws {
        let responses = Counter((200, Self.running), (200, Self.finished))
        let client = try client(responses)
        let clock = ManualClock()
        var screen = MixedTranscript()
        let read = Task {
            await screen.follow(in: "s", using: client, clock: clock) { page, _ in screen = page }
        }
        try await eventually("the first read") { @Sendable in clock.sleeping == 1 }
        read.cancel()
        await read.value
        #expect(responses.requests.count == 1)
        await screen.follow(in: "s", using: client, clock: clock) { page, _ in screen = page }
        #expect(responses.requests.last?.url?.query() == "after=9")
        #expect(screen.events.map(\.seq) == [9, 14])
    }

    @Test func unpairedAndForeignPagesStopTheReader() async throws {
        for (code, body) in [
            (401, #"{"error":{"code":"unauthorized","message":"Revoked"}}"#),
            (200, Self.finished.replacingOccurrences(of: #""id":"s""#, with: #""id":"other""#)),
            (200, Self.finished.replacingOccurrences(of: #""events":"#, with: #""nextAfter":99,"events":"#)),
        ] {
            let responses = Counter((code, body))
            var problem: MachineFailure?
            await MixedTranscript().follow(in: "s", using: try client(responses), clock: ManualClock()) { page, failure in
                #expect(page.events.isEmpty)
                problem = failure
            }
            #expect(problem != nil)
            #expect((problem == .unpaired) == (code == 401))
            #expect(responses.requests.count == 1)
        }
    }
}
