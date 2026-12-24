import Foundation
import Testing

@testable import MonadKit

/// A chat on monad's own loop changes to a model of any provider: what goes out for it, and what a person signs (decision record 0017).
@Suite struct ProviderClientTests {
    private let key = ReadingKey()
    private static let session = "85634238-b5c4-48d4-be6e-dc13d6b51383"
    private static let moved = (200, #"{"backend":"native:anthropic/claude-x","models":[{"id":"claude-x","name":"claude-x"}],"model":"claude-x"}"#)
    private static let challenge = (200, #"{"nonce":"\#(MachineClientTests.nonce)","expiresInMs":60000}"#)

    private static func entry(ask: String = "Anthropic gets this whole chat.", _ change: (inout MachineInfo.Provider) -> Void = { _ in }) -> MachineInfo.Backend {
        var provider = MachineInfo.Provider(id: "anthropic", name: "Anthropic", here: false, paid: true, ask: ask, mark: "company")
        change(&provider)
        return MachineInfo.Backend(
            id: "native:\(provider.id)/claude-x", name: "claude-x", state: .ready, models: [ModelChoice(id: "claude-x", name: "claude-x")], provider: provider)
    }

    private func client(_ counter: Counter) throws -> MachineClient { try #require(MachineClient(counter.credentials, key: key, transport: counter)) }
    private func asked(_ counter: Counter) -> [String] { counter.requests.map { "\($0.httpMethod!) \($0.url!.path().replacing("/app/v1", with: ""))" } }
    private static func refusal(_ status: Int, _ code: String) -> (Int, String) { (status, #"{"error":{"code":"\#(code)","message":"No."}}"#) }
    private static let agreement = ["POST /challenge", "POST /sessions/\(session)/provider"]

    private func failure(_ work: () async throws(MachineFailure) -> SessionOptions) async -> MachineFailure? {
        do throws(MachineFailure) {
            _ = try await work()
            Issue.record("nothing was refused")
            return nil
        } catch { return error }
    }

    // MARK: A choice

    /// The computer takes no other field beside it. Nobody is asked for a finger: a provider that the chat did not agree to gets nothing by this.
    @Test func aChoiceHasTheBackendAndNothingElse() async throws {
        let counter = Counter(Self.moved)
        let now = try await client(counter).choose(backend: "native:anthropic/claude-x", in: Self.session)
        #expect(now.backend == "native:anthropic/claude-x" && now.model == "claude-x")
        #expect(asked(counter) == ["PUT /sessions/\(Self.session)/options"])
        #expect(String(decoding: counter.requests[0].httpBody ?? Data(), as: UTF8.self) == #"{"backend":"native:anthropic/claude-x"}"#)
        #expect(counter.requests[0].value(forHTTPHeaderField: ProofHeader.approvalSignature.rawValue) == nil && key.reasons.isEmpty)
    }

    // MARK: An agreement

    /// Letter for letter: the computer compares the bytes with the sentence that it has now.
    @Test func anAgreementHasTheThreeFieldsAsTheyCame() async throws {
        let ask = "Le serveur \u{201C}cafe\u{301}\u{201D} / \"caf\u{E9}\" gets this whole chat:\nyour messages, and \\ too."
        let counter = Counter(Self.challenge, Self.moved)
        #expect(try await client(counter).agree(Self.entry(ask: ask), in: Self.session, machine: "Mac mini").backend == "native:anthropic/claude-x")
        #expect(asked(counter) == Self.agreement)
        let request = try #require(counter.requests.last), body = try #require(request.httpBody)
        let fields = try #require(JSONDecoder().decode(JSONValue.self, from: body).object)
        #expect(fields.count == 3 && fields["backend"] == "native:anthropic/claude-x" && fields["mark"] == "company")
        #expect(fields["ask"]?.string?.utf8.elementsEqual(ask.utf8) == true)
        // The approval is over these bytes, with the number that was asked for.
        let signed = SignedRequestFields(
            method: "POST", target: "/app/v1/sessions/\(Self.session)/provider", machineId: MachineClientTests.machine, subjectId: MachineClientTests.device,
            nonce: MachineClientTests.nonce, body: body)
        let signature = try #require(request.value(forHTTPHeaderField: ProofHeader.approvalSignature.rawValue))
        #expect(ProofSignature.fits(signature, of: signed.text, by: Base64URL.encode(key.publicKey)))
    }

    @Test func theWordsOfTheSignatureNameWhoGetsTheChat() async throws {
        let entries = [
            Self.entry(), Self.entry { ($0.id, $0.name, $0.paid) = ("pc", "pc", false) }, Self.entry { ($0.id, $0.name, $0.here, $0.paid) = ("studio", "studio", true, false) },
            // A company's name at another address is not the company.
            Self.entry { $0.name = "anthropic" }, Self.entry { ($0.name, $0.here) = ("anthropic", true) },
        ]
        for entry in entries { _ = try await client(Counter(Self.challenge, Self.moved)).agree(entry, in: Self.session, machine: "Mac mini") }
        #expect(key.reasons == [
            "Give this whole chat to Anthropic, paid by use", "Give this whole chat to pc, on another computer", "Give this whole chat to studio, on Mac mini",
            "Give this whole chat to anthropic, on another computer, paid by use", "Give this whole chat to anthropic, on Mac mini, paid by use",
        ])
        // A name cannot begin a line of its own there, or turn the words around.
        _ = try await client(Counter(Self.challenge, Self.moved)).agree(entries[2], in: Self.session, machine: "Mac\n\u{202E}mini")
        #expect(key.reasons.last == #"Give this whole chat to studio, on Mac\u{A}\u{202E}mini"#)
    }

    /// Whoever confirmed too late reads it again and taps again. A message asks once more by itself there.
    @Test func thereIsNoSecondSignatureByItself() async throws {
        let counter = Counter(Self.challenge, Self.refusal(401, "nonce_refused"), Self.challenge, Self.moved)
        let failure = await failure { () async throws(MachineFailure) in try await agree(counter) }
        #expect(failure == .refused(status: 401, code: "nonce_refused", message: "No.") && failure?.mayHaveRun == false)
        #expect(asked(counter) == Self.agreement && key.reasons.count == 1)
    }

    private func agree(_ counter: Counter) async throws(MachineFailure) -> SessionOptions {
        guard let client = try? client(counter) else { throw .unreadable("no client") }
        return try await client.agree(Self.entry(), in: Self.session, machine: "Mac mini")
    }

    /// The computer takes an approval once. After an attempt whose answer nobody has, that it is used up says that the first one can have counted.
    @Test func anApprovalThatMayHaveBeenUsedIsNotSure() async throws {
        for answers in [[(0, "")], [Self.refusal(409, "request_repeated"), Self.refusal(401, "nonce_refused")]] {
            let counter = answers.count == 1 ? Counter(Self.challenge, answers[0]) : Counter(Self.challenge, answers[0], answers[1])
            let before = key.reasons.count
            let failure = await failure { () async throws(MachineFailure) in try await agree(counter) }
            #expect(failure?.mayHaveRun == true && failure?.needsAgreement == false && key.reasons.count == before + 1)
            // The courier passes on the same signed bytes, and their number counts once.
            let sent = counter.requests.dropFirst()
            #expect(sent.count == answers.count && Set(sent.map { $0.value(forHTTPHeaderField: ProofHeader.approvalSignature.rawValue) }).count == 1)
            #expect(Set(sent.map(\.httpBody)).count == 1)
        }
    }

    /// Both have the status 409. Only after one of them it is certain that nothing changed.
    @Test func whatIsNotCertainIsNoQuestionForAnAgreement() async throws {
        let needed = await failure { () async throws(MachineFailure) in try await agree(Counter(Self.challenge, Self.refusal(409, "agreement_needed"))) }
        #expect(needed?.needsAgreement == true && needed?.isDoubt == false && needed?.mayHaveRun == false)
        let doubt = await failure { () async throws(MachineFailure) in
            try await agree(Counter(Self.challenge, Self.refusal(409, "request_repeated"), Self.refusal(409, "request_repeated")))
        }
        #expect(doubt?.needsAgreement == false && doubt?.isDoubt == true && doubt?.mayHaveRun == true)
        #expect(!MachineFailure.refused(status: 409, code: "session_closed", message: "").needsAgreement && !MachineFailure.lineBroke.needsAgreement)
    }

    /// What nobody could read nobody can agree to, and nobody is asked for a finger while the sentence is not before them.
    @Test func nothingIsSignedThatWasNotOnScreen() async throws {
        let counter = Counter(Self.challenge, Self.moved)
        var nameless = Self.entry()
        nameless.provider = nil
        let phone = try client(counter)
        await #expect(throws: MachineFailure.refused(status: 0, code: "agreement_needed", message: "The computer did not say who would get this chat.")) {
            try await phone.agree(nameless, in: Self.session, machine: "Mac mini")
        }
        #expect(counter.requests.isEmpty)
        await #expect(throws: MachineFailure.notAsked) { try await phone.agree(Self.entry(), in: Self.session, machine: "Mac mini", mayAsk: { false }) }
        #expect(asked(counter) == ["POST /challenge"] && key.reasons.isEmpty)
    }

    /// For Swift two spellings of one accent are the same text. The computer has other bytes then, and so another sentence.
    @Test func anAgreementIsComparedByItsBytes() throws {
        let one = try #require(Agreement(Self.entry(ask: "caf\u{E9}")))
        #expect(Agreement(Self.entry(ask: "caf\u{E9}")) == one && Agreement(Self.entry(ask: "cafe\u{301}")) != one)
        #expect(Agreement(Self.entry(ask: "caf\u{E9}") { $0.mark = "51b6c9eacedd41f6" }) != one)
        var other = Self.entry(ask: "caf\u{E9}")
        other.id = "native:anthropic/claude-y"
        #expect(Agreement(other) != one)
    }

    // MARK: A start

    /// With a sentence before it a start is an agreement too.
    @Test func aStartCanBeOneTry() async throws {
        let late = Self.refusal(401, "nonce_refused"), made = (200, MachineClientTests.session)
        let new = NewSession(projectId: nil, backend: "native:pc/qwen", prompt: NewPrompt(id: "n1", text: "Go"))
        let once = Counter(Self.challenge, late, Self.challenge, made)
        await #expect(throws: MachineFailure.refused(status: 401, code: "nonce_refused", message: "No.")) { try await client(once).start(new, isOneTry: true) }
        #expect(asked(once) == ["POST /challenge", "POST /sessions"] && key.reasons == ["Start a session"])
        // As it is where there is nothing to read again.
        let twice = Counter(Self.challenge, late, Self.challenge, made)
        #expect(try await client(twice).start(new).id == "s1")
        #expect(asked(twice).count == 4 && key.reasons.count == 3)
        let hidden = Counter(Self.challenge, made)
        await #expect(throws: MachineFailure.notAsked) { try await client(hidden).start(new, isOneTry: true, mayAsk: { false }) }
        #expect(asked(hidden) == ["POST /challenge"] && key.reasons.count == 3)
    }
}
