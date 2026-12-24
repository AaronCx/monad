import Foundation
import Testing

@testable import MonadKit

/// What a computer with details-v1 says more, and what a start brings along for it (decision record 0014, "What the person saw").
@Suite struct DetailsTests {
    private let key = ReadingKey()
    private static let session = "01a2a4b5-47ee-7000-826f-7b519f2139c9"
    private static let ask = "The server pc, on another computer, gets this whole chat: your messages, the answers, and what the tools read and wrote, files included. No price is known for it."
    private static let pc = MachineInfo.Provider(id: "pc", name: "pc", here: false, paid: false, ask: ask, mark: "7c353269a6fdfb25")

    private func client(_ counter: Counter) throws -> MachineClient { try #require(MachineClient(counter.credentials, key: key, transport: counter)) }
    private static func challenge(_ nonce: String = MachineClientTests.nonce) -> (Int, String) { (200, #"{"nonce":"\#(nonce)","expiresInMs":60000}"#) }
    private static func event(_ kind: String, _ payload: String) throws -> LogEvent {
        try JSONText.read(LogEvent.self, from: Data(#"{"seq":7,"sessionId":"s","ts":"","kind":"\#(kind)","payload":\#(payload)}"#.utf8))
    }

    // MARK: What was shown with a start

    /// The part that has nothing to say is not there. The computer takes no null.
    @Test func aStartSaysWhatWasShown() async throws {
        let area = "a1b2c3d4-0000-4000-8000-000000000001", go = NewPrompt(id: "p1", text: "Look at the build")
        let starts = [
            NewSession(projectId: nil, backend: "native:pc/qwen3:8b", prompt: go, shown: .init(provider: .init(Self.pc))),
            NewSession(
                projectId: nil, folder: FolderRef(areaId: area, path: ["github", "loglens"]), backend: "claude-acp", prompt: go,
                shown: .init(folder: .init(registered: false, repository: true))),
            NewSession(
                projectId: "p", backend: "native:pc/qwen3:8b", ownCopy: true, prompt: go, shown: .init(provider: .init(Self.pc), folder: .init(registered: true, repository: true))),
        ]
        var sent: [String] = []
        for start in starts {
            let counter = Counter(Self.challenge(), (200, MachineClientTests.session))
            _ = try await client(counter).start(start)
            sent.append(String(decoding: counter.requests.last?.httpBody ?? Data(), as: UTF8.self))
        }
        let rest = #""mode":"interactive","ownCopy":false,"prompt":{"id":"p1","text":"Look at the build"}"#
        #expect(sent == [
            #"{"backend":"native:pc/qwen3:8b",\#(rest),"shown":{"provider":{"ask":"\#(Self.ask)","mark":"7c353269a6fdfb25"}}}"#,
            #"{"backend":"claude-acp","folder":{"areaId":"\#(area)","path":["github","loglens"]},\#(rest),"shown":{"folder":{"registered":false,"repository":true}}}"#,
            #"{"backend":"native:pc/qwen3:8b","mode":"interactive","ownCopy":true,"projectId":"p","prompt":{"id":"p1","text":"Look at the build"},"#
                + #""shown":{"folder":{"registered":true,"repository":true},"provider":{"ask":"\#(Self.ask)","mark":"7c353269a6fdfb25"}}}"#,
        ])
    }

    /// The computer knows it again by its bytes, so nothing in between may write one letter in another way.
    @Test func theSameStartAgainIsTheSameBytes() async throws {
        var pc = Self.pc
        pc.ask = "Le serveur \u{201C}cafe\u{301}\u{201D} / \"caf\u{E9}\" gets it:\nall, and \\ too."
        let new = NewSession(projectId: nil, backend: "native:pc/qwen", prompt: NewPrompt(id: "p1", text: "Gr\u{FC}\u{DF}e / \"e\u{301}\""), shown: .init(provider: .init(pc)))
        let counter = Counter(Self.challenge(), (0, ""), Self.challenge(MachineClientTests.other), (200, MachineClientTests.session))
        let phone = try client(counter)
        await #expect(throws: MachineFailure.self) { try await phone.start(new, isOneTry: true) }
        // It can have been on the phone's disk meanwhile.
        let kept = try JSONDecoder().decode(NewSession.self, from: JSONEncoder().encode(new))
        _ = try await phone.start(kept, isOneTry: true)
        let starts = counter.requests.filter { $0.url?.path() == "/app/v1/sessions" }
        #expect(starts.count == 2 && starts[0].httpBody == starts[1].httpBody && starts[0].httpBody != nil)
        #expect(starts.map { $0.value(forHTTPHeaderField: ProofHeader.approvalNonce.rawValue) } == [MachineClientTests.nonce, MachineClientTests.other])
        #expect(key.reasons.count == 2)
        // Another spelling of it is not the same, which Swift alone would not say.
        var other = pc
        other.ask = pc.ask.replacing("cafe\u{301}", with: "caf\u{E9}")
        #expect(NewSession.Shown.Provider(pc) == .init(pc) && NewSession.Shown.Provider(other) != .init(pc))
    }

    /// The first try arrived then, and the message may not go out with another id.
    @Test func anIdThatWasUsedNamesItsSession() async throws {
        let modes = try #require(JSONDecoder().decode(JSONValue.self, from: fixture("modes-examples"))["requests"]?.array)
        let answer = try #require(modes.compactMap { $0["answer"] }.first { $0["error"]?["code"] == "prompt_id_reused" })
        let new = NewSession(projectId: nil, backend: "claude-acp", prompt: NewPrompt(id: "p1", text: "Go"))
        func start(_ answer: JSONValue) async throws -> MachineFailure? {
            let counter = Counter(Self.challenge(), (409, String(decoding: try JSONEncoder().encode(answer), as: UTF8.self)))
            do {
                _ = try await client(counter).start(new)
                return nil
            } catch { return error as? MachineFailure }
        }
        let used = try await start(answer)
        #expect(used == .startedBefore(session: "01b4a9c2-7d10-7a3e-8c55-2f6e0d1b9a47"))
        #expect(used?.isFinal == true && used?.mayHaveRun == true && used?.isDoubt == false)
        // An older computer does not say which one, nor does any where this phone cannot read it any more.
        let words = "This message id was already used for something else."
        for session in [nil, .null, 7] as [JSONValue?] {
            var error: [String: JSONValue] = ["code": "prompt_id_reused", "message": .string(words)]
            error["sessionId"] = session
            #expect(try await start(["error": .object(error)]) == .refused(status: 409, code: "prompt_id_reused", message: words))
        }
    }

    // MARK: What a held queue waits for

    private static let note = #"{"id":"note-c0","text":"Use the trash","queuedAt":"2026-12-23T21:01:13.647Z","deviceId":"d","withDenial":true}"#
    private static func queue(_ held: String, _ prompts: String = note) -> String { #"{"sessionId":"\#(session)",\#(held),"prompts":[\#(prompts)]}"# }

    @Test(arguments: [
        (#""held":true,"heldFor":"message""#, .message), (#""held":true,"heldFor":"choice""#, .choice), (#""held":true,"heldFor":"asking""#, .asking),
        (#""held":true,"heldFor":"switch""#, .switching),
        // Of an older computer, and of a later one. Nobody knows what helps then.
        (#""held":true"#, nil), (#""held":true,"heldFor":"payment""#, nil), (#""held":true,"heldFor":7"#, nil), (#""held":true,"heldFor":null"#, nil),
        (#""held":false"#, nil), (#""held":false,"heldFor":"choice""#, nil),
    ] as [(String, HeldFor?)])
    func whatAHeldQueueWaitsFor(held: String, word: HeldFor?) async throws {
        let isHeld = held.contains("true")
        let counter = Counter((200, Self.queue(held)), (200, Self.queue(held)))
        let phone = try client(counter)
        let queue = try await phone.queue(in: Self.session, signatures: false)
        #expect(queue.held == isHeld && queue.heldFor == word && queue.prompts.map(\.id) == ["note-c0"])
        #expect(try await phone.withdraw(prompt: "x", from: Self.session) == queue)
        let news = try MachineEvent(ServerSentEvent(id: nil, name: "queue", data: Self.queue(held)))
        #expect(news == .queue(sessionId: Self.session, held: isHeld, count: 1, ids: ["note-c0"], heldFor: word))
    }

    @Test func aNoteOfADenialIsKnownInTheQueue() async throws {
        let signed = #"{"id":"m1","text":"x","queuedAt":"","deviceId":null,"signatureRecorded":true,"permissions":"skip"}"#
        let row = Self.note.replacing("}", with: #","signatureRecorded":true,"permissions":"ask"}"#)
        let counter = Counter((200, Self.queue(#""held":true"#, "\(row),\(signed)")), (200, Self.queue(#""held":true"#, row.replacing(#""withDenial":true"#, with: #""withDenial":"yes""#))))
        let phone = try client(counter)
        #expect(try await phone.queue(in: Self.session, signatures: true).prompts.map(\.withDenial) == [true, false])
        #expect(try await phone.queue(in: Self.session, signatures: true).prompts.map(\.withDenial) == [false])
    }

    /// The message is taken back all the same.
    @Test(arguments: ["{}", "", "[7]", #"{"sessionId":"another","held":false,"prompts":[]}"#]) func anAnswerWithoutAQueueSaysNothingOfIt(answer: String) async throws {
        let counter = Counter((200, answer))
        #expect(try await client(counter).withdraw(prompt: "p1", from: Self.session) == nil)
        #expect(counter.requests.map { "\($0.httpMethod!) \($0.url!.path())" } == ["DELETE /app/v1/sessions/\(Self.session)/queue/p1"])
        await #expect(throws: MachineFailure.refused(status: 409, code: "not_queued", message: "No.")) {
            try await client(Counter((409, #"{"error":{"code":"not_queued","message":"No."}}"#))).withdraw(prompt: "p1", from: Self.session)
        }
    }

    @Test(arguments: ["{}", "", "7"]) func theFoldersChanged(data: String) throws {
        #expect(try MachineEvent(ServerSentEvent(id: nil, name: "folders-changed", data: data)) == .foldersChanged)
    }

    // MARK: In the log

    @Test(arguments: [
        ("error", #"{"message":"x","notSent":12,"becomes":"waits","refused":"model","promptId":"p1","waits":"choice"}"#, 12, .waits),
        ("error", #"{"message":"x","notSent":12,"becomes":"goes_on"}"#, 12, .goesOn),
        ("turn_ended", #"{"stopReason":"cancelled","notSent":12,"becomes":"dropped"}"#, 12, .dropped),
        ("turn_ended", #"{"stopReason":"max_tokens","notSent":48,"becomes":"dropped"}"#, 48, .dropped),
        // An older computer does not say it, and a turn that just ended never left its message in the queue there either.
        ("turn_ended", #"{"stopReason":"cancelled","notSent":12}"#, 12, .dropped), ("turn_ended", #"{"stopReason":"cancelled","notSent":12,"becomes":"parked"}"#, 12, nil),
        // Of an older computer and of a later one, where only the queue tells.
        ("error", #"{"message":"x","notSent":12}"#, 12, nil), ("error", #"{"message":"x","notSent":12,"becomes":"parked"}"#, 12, nil), ("error", #"{"message":"x","notSent":12,"becomes":true}"#, 12, nil),
        ("error", #"{"message":"x","becomes":"waits"}"#, nil, nil), ("update", #"{"notSent":12,"becomes":"waits"}"#, nil, nil),
    ] as [(String, String, Int64?, LogEvent.Becomes?)])
    func whatBecomesOfAMessageThatNobodyGot(kind: String, payload: String, number: Int64?, becomes: LogEvent.Becomes?) throws {
        let event = try Self.event(kind, payload)
        #expect(event.notSent == number && event.becomes == becomes)
    }

    @Test func anEventNamesTheMessageThatWaits() throws {
        let asking = try Self.event("error", #"{"message":"A message waits.","heldFor":"asking","promptId":"note-c0"}"#)
        let held = try #require(MessageHeld(payload: asking.payload))
        #expect(held.heldFor == .asking && held.promptId == "note-c0" && held.message == "A message waits.")
        #expect(asking.notSent == nil && asking.becomes == nil && OptionRefused(payload: asking.payload) == nil)
        #expect(MessageHeld(payload: ["message": "x", "heldFor": "message", "promptId": "s-two"])?.heldFor == .message)
        // The id alone is no sign of it: a refusal of an option has one too.
        for other in [
            ["message": "x", "refused": "model", "promptId": "p1", "waits": "message"], ["message": "x", "heldFor": "asking"], ["message": "x", "heldFor": "payment", "promptId": "p1"], .null,
        ] as [JSONValue] { #expect(MessageHeld(payload: other) == nil) }
    }
}
