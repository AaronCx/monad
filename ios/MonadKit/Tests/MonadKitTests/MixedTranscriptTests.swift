import Foundation
import Synchronization
import Testing

@testable import MonadKit

@Suite @MainActor struct MixedTranscriptTests {
    private func client(_ responses: Counter) throws -> MachineClient {
        try #require(MachineClient(responses.credentials, key: SoftwareKey(), transport: responses))
    }

    private static let running = #"{"session":{"id":"s","status":"running","activePrompt":9},"events":[{"seq":9,"ts":"","kind":"prompt","payload":{}}],"before":9}"#
    private static let finished = #"{"session":{"id":"s","status":"idle"},"events":[{"seq":14,"ts":"","kind":"turn_ended","payload":{"stopReason":"end_turn","text":"Done"}}]}"#

    @Test func rowsShowInvalidationsAndUnknown() async throws {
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

    @Test func droppedReadCatchesUpByCursor() async throws {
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

    @Test func readsPauseAndResumeAtCursor() async throws {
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

    /// monadd counts the requests of a phone by the minute, whatever they are for. Another failure has the short pause again.
    @Test func waitsAMinuteWhenThereWereTooMany() async throws {
        let many = (429, #"{"error":{"code":"too_many_requests","message":"x"}}"#)
        let responses = Counter(many, many, (0, ""), (200, Self.finished))
        let client = try client(responses)
        let clock = ManualClock()
        let read = Task { await MixedTranscript().follow(in: "s", using: client, clock: clock) { _, _ in } }
        defer { read.cancel() }
        for count in 1...2 {
            try await eventually("refusal \(count)") { @Sendable in responses.requests.count == count && clock.sleeping == 1 }
            clock.advance(by: .seconds(59))
            try await Task.sleep(for: .milliseconds(10))
            #expect(responses.requests.count == count)
            clock.advance(by: .seconds(1))
        }
        try await eventually("a broken line") { @Sendable in responses.requests.count == 3 && clock.sleeping == 1 }
        clock.advance(by: .seconds(2))
        try await eventually("the page") { @Sendable in responses.requests.count == 4 }
        await read.value
    }

    /// Nothing can be asked for before somebody unlocks the phone, and the screen begins anew then. So nothing is left behind that waits.
    @Test func aLockedPhoneStopsTheReader() async throws {
        let responses = Counter((200, Self.running), (200, Self.finished))
        let known = responses.credentials
        let key = LockedKey(try SoftwareRequestKey(handle: known.proof.requestKey))
        let client = try #require(MachineClient(known, key: SoftwareKey(), requestKey: key, transport: responses))
        let clock = ManualClock()
        var (screen, failures): (MixedTranscript, [MachineFailure]) = (MixedTranscript(), [])
        let read = Task {
            await screen.follow(in: "s", using: client, clock: clock) { page, failure in
                screen = page
                if let failure { failures.append(failure) }
            }
        }
        defer { read.cancel() }
        try await eventually("the first read") { @Sendable in clock.sleeping == 1 }
        key.isLocked.withLock { $0 = true }
        clock.advance(by: .seconds(1))
        try await eventually("it is over") { @Sendable in key.tries == 2 && clock.sleeping == 0 }
        // Whoever still waits here ends with the test, and has told it nothing.
        try await Task.sleep(for: .milliseconds(10))
        #expect(clock.sleeping == 0)
        read.cancel()
        await read.value
        #expect(failures == [.locked] && responses.requests.count == 1)
        key.isLocked.withLock { $0 = false }
        await screen.follow(in: "s", using: client, clock: clock) { page, _ in screen = page }
        #expect(screen.events.map(\.seq) == [9, 14])
    }

    private final class LockedKey: RequestKey {
        let key: SoftwareRequestKey
        let isLocked = Mutex(false)
        private let count = Mutex(0)
        var tries: Int { count.withLock { $0 } }
        var handle: Data { key.handle }
        var publicKey: Data { key.publicKey }

        init(_ key: SoftwareRequestKey) { self.key = key }
        func signature(for data: Data) throws(KeyMiss) -> Data {
            count.withLock { $0 += 1 }
            if isLocked.withLock({ $0 }) { throw .locked }
            return try key.signature(for: data)
        }
    }

    @Test func aRemovalAndForeignPagesStopTheReader() async throws {
        for (code, body) in [
            (401, #"{"error":{"code":"device_revoked","message":"Revoked"}}"#),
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
            #expect((problem == .removed) == (code == 401))
            #expect(responses.requests.count == 1)
        }
    }

    /// It is not the computer that says so, and the computer can be back at its address at any moment.
    @Test func aPageOfSomebodyElseDoesNotStopTheReader() async throws {
        let responses = Counter((401, "<html>"), (200, Self.finished))
        let client = try client(responses)
        let clock = ManualClock()
        let read = Task { () -> [MachineFailure?] in
            var said: [MachineFailure?] = []
            await MixedTranscript().follow(in: "s", using: client, clock: clock) { _, failure in said.append(failure) }
            return said
        }
        defer { read.cancel() }
        try await eventually("the pause") { @Sendable in responses.requests.count == 1 && clock.sleeping == 1 }
        clock.advance(by: .seconds(2))
        #expect(await read.value == [.stranger(status: 401), nil])
    }
}
