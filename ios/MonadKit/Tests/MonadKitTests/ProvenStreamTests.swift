import Foundation
import Synchronization
import Testing

@testable import MonadKit

private typealias Turns = Studio.Turns

/// One connection of a stream, from the request to its end: what goes on to the phone's reader of events, and what does not.
///
/// A stream has no end of its own. The limit is for the day when one comes that no test expects.
@Suite(.timeLimit(.minutes(1))) struct ProvenStreamTests {
    private static let target = "/app/v1/sessions/0b7a4f6e-2c1d-4e3f-8a9b-5c6d7e8f9a0b/events?after=7"
    private static func refused(_ status: Int, _ code: String) -> MachineFailure { .refused(status: status, code: code, message: "About \(code).") }

    private func courier(_ studio: Studio, _ door: Door? = nil) -> Courier { Courier(line: studio.line, door: door ?? Door(studio.door.id)) }

    /// All that comes of it, and why it ended. A stream that nobody ends would keep the test, so each of them does, and one that says
    /// the same again and again is left after more than any of them has to say.
    private func all(_ parts: AsyncThrowingStream<StreamPart, any Error>) async -> (parts: [StreamPart], failure: MachineFailure?) {
        var came: [StreamPart] = []
        do {
            var reader = parts.makeAsyncIterator()
            for _ in 0..<2000 {
                guard let part = try await reader.next() else { return (came, nil) }
                came.append(part)
            }
            Issue.record("it has no end: \(came.suffix(3))")
            return (Array(came.prefix(10)), nil)
        } catch { return (came, error as? MachineFailure ?? .unreachable("\((error as? URLError)?.code.rawValue ?? 0)")) }
    }

    /// Opens one, and has the computer do this with it once it is there.
    private func stream(of studio: Studio, _ door: Door? = nil, _ act: (Studio.Sending) throws -> Void) async throws -> (parts: [StreamPart], failure: MachineFailure?) {
        let courier = courier(studio, door)
        async let came = all(courier.open(Self.target))
        try await eventually("a stream") { !studio.streams.isEmpty }
        let sending = try #require(studio.streams.last)
        defer { sending.end() }
        try act(sending)
        sending.end()
        return await came
    }

    private static func event(_ text: String) -> StreamPart { .event(Data(text.utf8)) }

    // MARK: What it is

    @Test func theRequestIsOneLikeAnyOther() async throws {
        let studio = Studio()
        let came = try await stream(of: studio) { try $0.say("event: hello\ndata: {}\n\n") }
        #expect(came.parts == [.sent, .proven, Self.event("event: hello\ndata: {}\n\n")] && came.failure == nil)
        let request = try #require(studio.requests.first)
        #expect(studio.requests.count == 1 && request.httpMethod == "GET" && request.httpBody == nil && request.url?.absoluteString == Studio.address + Self.target)
        #expect(Set((request.allHTTPHeaderFields ?? [:]).keys) == ["Monad-Device", "Monad-Door", "Monad-Time", "Monad-Number", "Monad-Key", "Monad-Body", "Monad-Proof"])
        #expect(studio.opened.map(\.asked.fields.request.target) == [Self.target])
    }

    /// Each event is whole, whatever the network makes of its bytes. That more of one came is said once for each time that more came,
    /// and never of the first event: that one anybody can send byte by byte.
    @Test(arguments: [1, 2, 7, 184, 185, 186, 1 << 20]) func theEventsComeWholeAndInOrder(size: Int) async throws {
        let texts = ["event: hello\ndata: {}\n\n", ": keepalive\n\n", "id: 7\ndata: Gr\u{FC}\u{DF}e\n\n", "\u{FEFF}id: 8\ndata: x\n\n"]
        let studio = Studio()
        studio.beginsStreams = false
        var ends: [Int] = []
        var chunks: [Data] = []
        let came = try await stream(of: studio) { sending in
            var wire = sending.first
            for text in texts {
                ends.append(wire.count)
                wire += try sending.sealed(text)
            }
            ends.append(wire.count)
            chunks = stride(from: 0, to: wire.count, by: size).map { wire[$0..<min($0 + size, wire.count)] }
            chunks.forEach(sending.send)
        }
        #expect(came.failure == nil && came.parts.filter { $0 != .progress } == [.sent, .proven] + texts.map(Self.event))
        let inside = chunks.count { $0.endIndex > ends[0] && !ends.contains($0.endIndex) }
        #expect(came.parts.count { $0 == .progress } == inside && came.parts.prefix(2) == [.sent, .proven])
    }

    /// One piece ends and the next begins in the same bytes: first the event, and then that there is more.
    @Test func moreOfTheNextOneIsSaidBehindTheEvent() async throws {
        let came = try await stream(of: Studio()) { sending in
            let (one, two, three) = try (sending.sealed("one\n\n"), sending.sealed("two\n\n"), sending.sealed("three\n\n"))
            sending.send(one.dropLast(3))
            sending.send(one.suffix(3) + two + three.prefix(1))
            sending.send(three.dropFirst(1))
        }
        #expect(came.parts == [.sent, .proven, .progress, Self.event("one\n\n"), Self.event("two\n\n"), .progress, Self.event("three\n\n")])
    }

    // MARK: What it is not

    /// Nothing of it goes on, and nothing behind it. That it is over is all that is said: whoever can change a stream can end it too.
    @Test func whatDoesNotOpenIsTheEnd() async throws {
        let one = Self.event("id: 1\n\n")
        let changes: [String: (Studio.Sending) throws -> Data] = [
            "a byte order mark": { Data([0xEF, 0xBB, 0xBF]) + (try $0.sealed("id: 2\n\n")) },
            "an id": { Data("id: 99\n".utf8) + (try $0.sealed("id: 2\n\n")) },
            "an event of its own": { _ in Data("id: 99\nevent: event\ndata: {}\n\n".utf8) },
            "a comment": { _ in Data(": keepalive\n\n".utf8) },
            "an empty piece": { _ in Data("\n\n".utf8) },
            "a retry": { _ in Data("retry: 1\n\n".utf8) },
            "one is missing": { sending in _ = try sending.sealed("id: 2\n\n"); return try sending.sealed("id: 3\n\n") },
            "two changed places": { sending in let two = try sending.sealed("id: 2\n\n"); return try sending.sealed("id: 3\n\n") + two },
            "another ending": { Data((try $0.sealed("id: 2\n\n")).dropLast(2)) + Data("\r\n\r\n\n\n".utf8) },
            "a changed letter": { sending in var piece = try sending.sealed("id: 2\n\n"); piece[10] ^= 1; return piece },
        ]
        for (what, change) in changes {
            // In bytes of its own, and in one with all that came before it.
            for isApart in [true, false] {
                let studio = Studio()
                studio.beginsStreams = false
                let came = try await stream(of: studio) { sending in
                    let known = try sending.first + sending.sealed("id: 1\n\n")
                    let wire = try change(sending) + sending.sealed("id: 4\n\n")
                    if isApart { sending.send(known); sending.send(wire) } else { sending.send(known + wire) }
                }
                #expect(came.parts == [.sent, .proven, one] && came.failure == nil, "\(what), apart: \(isApart)")
            }
        }
        // The same one twice.
        let came = try await stream(of: Studio()) { sending in
            let piece = try sending.sealed("id: 1\n\n")
            sending.send(piece + piece)
        }
        #expect(came.parts == [.sent, .proven, one] && came.failure == nil)
    }

    /// With the headers of a stream and without its first event it is an answer that nobody signed, like any other page.
    @Test func whoeverDoesNotBeginAsTheComputerIsAStranger() async throws {
        let page = Data("<html>\(String(repeating: "Sign in to this network. ", count: 20))</html>".utf8)
        for words in [page, Data("ok".utf8), Data()] {
            let came = await all(courier(Studio(Turns.stranger(200, words, ["Content-Type": "text/event-stream"]))).open(Self.target))
            #expect(came.parts == [.sent] && came.failure == .stranger(status: 200))
        }
        let other = Studio()
        let kept = try await stream(of: other) { _ in }
        #expect(kept.parts == [.sent, .proven])
        let first = try #require(other.streams.first?.first)
        let beginnings: [String: (Studio.Sending) throws -> Data] = [
            "that of another request": { try first + $0.sealed("id: 1\n\n") }, "none": { try $0.sealed("id: 1\n\n") + $0.sealed("id: 2\n\n") + $0.sealed("id: 3\n\n") + $0.first },
            "one byte before it": { Data("\n".utf8) + $0.first }, "a part of it": { $0.first.dropLast() },
            "another letter in it": { sending in var first = sending.first; first[100] ^= 1; return first },
        ]
        for (what, beginning) in beginnings {
            let studio = Studio()
            studio.beginsStreams = false
            let came = try await stream(of: studio) { $0.send(try beginning($0)) }
            #expect(came.parts == [.sent] && came.failure == .stranger(status: 200), "\(what)")
        }
    }

    /// The line broke, which is not the same as an end. Whoever reads it knows what to say.
    @Test func whyTheLineBrokeGoesOn() async throws {
        for code in [URLError.Code.networkConnectionLost, .dataLengthExceedsMaximum] {
            let came = try await stream(of: Studio()) { sending in
                try sending.say("id: 1\n\n")
                sending.end(URLError(code))
            }
            #expect(came.parts == [.sent, .proven, Self.event("id: 1\n\n")] && came.failure == .unreachable("\(code.rawValue)"))
        }
        #expect(await all(courier(Studio(Turns.fails(.cannotConnectToHost))).open(Self.target)).failure == .unreachable(URLError(.cannotConnectToHost).localizedDescription))
    }

    /// What nobody took stays on the line, where there is only so much room for it.
    @Test func nothingIsReadBeforeSomebodyTakesIt() async throws {
        let studio = Studio()
        _ = try await stream(of: studio) { _ in }
        let sealed = try #require(SealedRequest("GET", Self.target, body: Data(), to: studio.known, from: Studio.device, door: studio.door.id, now: studio.time.wall))
        let asked = try #require(studio.door.computer.exchange(sealed.oneOffKey))
        let answer = AnswerFields(deviceId: Studio.device, door: studio.door.id, number: sealed.fields.number, answerNumber: ProofForm.random(16))
        let first = try #require(studio.door.computer.firstEvent(answer))
        let sealer = try Mutex(#require(StreamSealer(asked, answer)))
        let read = Mutex(0)
        let stream = ProvenStream(sealed, AsyncThrowingStream {
            let count = read.withLock { count in
                count += 1
                return count
            }
            return count == 1 ? first : sealer.withLock { $0.seal(Data("id: \(count)\n\n".utf8)) }
        })
        for (count, part) in [StreamPart.proven, Self.event("id: 2\n\n"), Self.event("id: 3\n\n")].enumerated() {
            #expect(try await stream.next() == part)
            try await Task.sleep(for: .milliseconds(5))
            #expect(read.withLock { $0 } == count + 1)
        }
    }

    /// The line gives an end to whoever leaves. That is no word from the other side, so nobody is called a stranger for it.
    @Test(arguments: [false, true]) func whoeverLeavesHearsNothingOfTheOtherSide(hasBegun: Bool) async throws {
        let studio = Studio()
        let sealed = try #require(SealedRequest("GET", Self.target, body: Data(), to: studio.known, from: Studio.device, door: studio.door.id, now: studio.time.wall))
        _ = try #require(studio.door.computer.exchange(sealed.oneOffKey))
        let first = try #require(studio.door.computer.firstEvent(AnswerFields(deviceId: Studio.device, door: studio.door.id, number: sealed.fields.number, answerNumber: ProofForm.random(16))))
        let (chunks, out) = AsyncThrowingStream<Data, any Error>.makeStream()
        defer { out.finish() }
        let stream = ProvenStream(sealed, chunks)
        if hasBegun {
            out.yield(first)
            #expect(try await stream.next() == .proven)
        }
        let reading = Task { try await stream.next() }
        reading.cancel()
        await #expect(throws: CancellationError.self) { try await reading.value }
    }

    // MARK: The refusals

    private struct Row: Sendable, CustomTestStringConvertible {
        var what: String
        var turns: [Studio.Turn]
        var sent = 1
        /// Nil when it is a stream in the end.
        var failure: MachineFailure?
        var testDescription: String { what }
    }

    private static let held = Turns.after(seconds: 31, Turns.after(seconds: 60))
    private static let rows = [
        Row(what: "a new door", turns: [Turns.opensAnew], sent: 2),
        Row(what: "a new door twice", turns: [Turns.opensAnew, Turns.opensAnew], sent: 2, failure: .noMonadd),
        Row(what: "passed on twice", turns: [Turns.passedOnTwice], sent: 2),
        Row(what: "passed on twice, twice", turns: [Turns.passedOnTwice, Turns.passedOnTwice], sent: 2, failure: .lineBroke),
        Row(what: "held up", turns: [held], sent: 2),
        Row(what: "a new door, then passed on twice", turns: [Turns.opensAnew, Turns.passedOnTwice], sent: 3),
        Row(what: "a wrong clock", turns: [Turns.refuses(401, "clock_differs")], failure: refused(401, "clock_differs")),
        Row(what: "removed", turns: [Turns.refuses(401, "device_revoked")], failure: .removed),
        Row(what: "too many", turns: [Turns.refuses(429, "too_many_streams")], failure: refused(429, "too_many_streams")),
        Row(what: "gone", turns: [Turns.refuses(404, "not_found")], failure: refused(404, "not_found")),
        Row(what: "an unsigned 502", turns: [Turns.stranger(502, Studio.refusal("device_revoked"))], failure: .noMonadd),
        Row(what: "an unsigned 408", turns: [Turns.stranger(408)], failure: .notThrough),
        Row(what: "a stranger", turns: [Turns.stranger(401, Studio.refusal("device_revoked"))], failure: .stranger(status: 401)),
        Row(what: "a redirect", turns: [Turns.stranger(307)], failure: .stranger(status: 307)),
        Row(what: "a signed answer that is no stream", turns: [Turns.answers], failure: .unreadable("not an event stream")),
    ]

    /// A request for a stream changes nothing, so it goes out again wherever that can help. Each time is said, because from then on the
    /// phone counts the time that it waits.
    @Test(arguments: rows) private func everyKindOfRefusal(_ row: Row) async throws {
        let studio = Studio()
        studio.queue(row.turns)
        let sent = Array(repeating: StreamPart.sent, count: row.sent)
        if let failure = row.failure {
            let came = await all(courier(studio).open(Self.target))
            #expect(came.parts == sent && came.failure == failure)
        } else {
            let came = try await stream(of: studio) { _ in }
            #expect(came.parts == sent + [.proven] && came.failure == nil)
        }
        #expect(studio.requests.count == row.sent && studio.requests.allSatisfy { $0.url?.absoluteString == Studio.address + Self.target })
    }

    /// The body of an answer that broke off, with its head.
    private struct Broken: Transport {
        let status: Int
        let code: URLError.Code
        func send(_: URLRequest) async throws -> (Data, HTTPURLResponse) { throw URLError(.unsupportedURL) }
        func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) {
            let url = try #require(request.url)
            let head = try #require(HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: [:]))
            return (head, AsyncThrowingStream { throw URLError(code) })
        }
    }

    /// No monadd refuses with more than fits, so it is somebody else, or nobody behind the one who passes on.
    @Test func aRefusalThatIsNotWhole() async {
        func failure(_ status: Int, _ code: URLError.Code) async -> MachineFailure? {
            let studio = Studio()
            return await all(Courier(line: ProvenLine(identity: studio.identity, transport: Broken(status: status, code: code)), door: Door(studio.door.id)).open(Self.target)).failure
        }
        #expect(await failure(404, .dataLengthExceedsMaximum) == .stranger(status: 404))
        #expect(await failure(502, .dataLengthExceedsMaximum) == .noMonadd)
        #expect(await failure(404, .networkConnectionLost) == .lineBroke)
        // Whoever began to answer is there.
        #expect(await failure(404, .timedOut) == .lineTooSlow)
    }

    @Test func aStreamBeginsAtTheDoorThatTheComputerNamed() async throws {
        let studio = Studio(Turns.answers, Turns.opensAnew)
        let door = Door(nil)
        let came = try await stream(of: studio, door) { _ in }
        // The question for the door is none for a stream.
        #expect(came.parts == [.sent, .sent, .proven])
        #expect(studio.requests.map { $0.url?.path() } == ["/app/v1/machine", "/app/v1/sessions/0b7a4f6e-2c1d-4e3f-8a9b-5c6d7e8f9a0b/events", "/app/v1/sessions/0b7a4f6e-2c1d-4e3f-8a9b-5c6d7e8f9a0b/events"])
        #expect(door.known == studio.door.id && studio.opened.last?.asked.fields.request.door == studio.door.id)
    }

    @Test func aStreamIsAskedForOnlyWhilePaired() async throws {
        let studio = Studio(Turns.opensAnew)
        var courier = courier(studio)
        courier.check = { _ async throws(MachineFailure) in if !studio.requests.isEmpty { throw .unpaired } }
        let came = await all(courier.open(Self.target))
        #expect(came.failure == .unpaired && studio.requests.count == 1)
    }

    /// The one who asked is gone, and that the computer removed this phone is true for everybody. The same by either way to it.
    @Test(arguments: [false, true]) func aRemovalCountsAlsoWhenNobodyWaitsForTheStream(isAtHome: Bool) async {
        for (turn, isHeard) in [(Turns.refuses(401, "device_revoked"), true), (Turns.stranger(401, Studio.refusal("device_revoked")), false), (Turns.refuses(404, "not_found"), false)] {
            let studio = Studio { studio, request in
                withUnsafeCurrentTask { $0?.cancel() }
                return try await turn(studio, request)
            }
            var net = HomeNet(networks: { [PhoneNetwork(address: 0xC0A8_3200, mask: 0xFFFF_FF00)] }) { _, _, _ in true }
            net.line = { _, _ in studio }
            let homes = SavedHomes(addresses: isAtHome ? [HomeAddress(host: "192.168.50.20", port: 7333)] : [])
            let ways = WaysTransport(tailnet: studio, signKey: Data(), homes: homes, net: net)
            defer { ways.close() }
            let line = ProvenLine(identity: studio.identity, transport: ways, clock: studio.time.phone)
            @Sendable func open() async -> MachineFailure? {
                do {
                    _ = try await line.open(Self.target, door: studio.door.id)
                    return nil
                } catch { return error }
            }
            let failure = await Task { await open() }.value
            #expect(ways.now.isHome == isAtHome && (failure == .removed) == isHeard)
            if !isHeard { guard case .unreachable = failure else { Issue.record("\(String(describing: failure))"); continue } }
        }
    }
}
