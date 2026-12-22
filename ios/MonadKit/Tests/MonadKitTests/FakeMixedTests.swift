#if DEBUG
import CryptoKit
import Foundation
import Testing

@testable import MonadKit

@Suite struct FakeMixedTests {
    private static let missing = MachineFailure.refused(status: 404, code: "not_found", message: "There is nothing here.")
    private static let invalid = MachineFailure.refused(status: 400, code: "invalid_request", message: "The synthetic mixed request is invalid.")
    private static let busy = MachineFailure.refused(status: 409, code: "mixed_busy", message: "The synthetic mixed turn is running or its prompt changed.")
    private static let draft = MixedTurn(destination: "synthetic-local", role: "drafter", text: "Draft a one-record migration plan.")

    private func paired(_ machine: FakeMachine) async throws -> (client: MachineClient, credentials: Credentials, key: SoftwareKey) {
        let key = SoftwareKey()
        let credentials = await machine.device(named: "Fixture phone", key: key)
        return (try #require(MachineClient(credentials, key: key, transport: machine)), credentials, key)
    }

    @Test func optInDraftReviewAndReturn() async throws {
        let ordinary = try await paired(FakeMachine(name: "Ordinary"))
        #expect(try await ordinary.client.machine().supportsMixedSessions == false)
        await #expect(throws: Self.missing) { try await ordinary.client.mixedDestinations() }

        let machine = FakeMachine(name: "Demo", mixedDemo: true)
        let ordinaryID = await machine.tell("Ordinary session")
        let client = try await paired(machine).client
        #expect(try await client.machine().supportsMixedSessions)
        let destinations = try await client.mixedDestinations()
        #expect(destinations.map(\.name) == ["synthetic-local", "synthetic-hosted"])
        #expect(destinations.map(\.transport) == [.loopback, .remote])
        let id = try await client.startMixedSession()
        #expect(try await client.sessions().sessions.map(\.id) == [ordinaryID])
        #expect(try await client.mixedSessions().map(\.id) == [id])

        let draft = try await client.previewMixedTurn(Self.draft, in: id)
        #expect(draft.matches(destination: destinations[0], selectedAnswer: nil))
        #expect(draft.outgoing.selectedContext == nil)
        await #expect(throws: MachineFailure.notConfirmed("The mixed preview belongs to another pairing.")) { try await ordinary.client.confirmMixedTurn(draft) }
        #expect(try await client.mixedEvents(in: id).events.map(\.kind) == [.sessionCreated])
        let draftReceipt = try await client.confirmMixedTurn(draft)
        let draftPage = try await client.mixedEvents(in: id, after: draftReceipt.promptSeq)
        let answer = try #require(draftPage.events.last)
        let text = try #require(answer.payload["text"]?.string)
        #expect(answer.kind == .turnEnded)
        #expect(text == "Synthetic local draft: Move one test record, compare the result, and record the rollback step.")

        let review = try await client.previewMixedTurn(
            MixedTurn(destination: "synthetic-hosted", role: "reviewer", text: "Review the migration plan.", context: .answer(turn: answer.seq)), in: id)
        #expect(review.shareTurn == answer.seq)
        #expect(review.outgoing.selectedContext == text)
        #expect(review.matches(destination: destinations[1], selectedAnswer: text))
        let reviewReceipt = try await client.confirmMixedTurn(review)
        await #expect(throws: MachineFailure.notConfirmed("This mixed preview has already been used.")) { try await client.confirmMixedTurn(review) }
        let reviewPage = try await client.mixedEvents(in: id, before: reviewReceipt.promptSeq + 2)
        let prompt = try #require(reviewPage.events.first { $0.seq == reviewReceipt.promptSeq })
        #expect(prompt.payload["prompt"]?.array?.map { $0["text"]?.string } == ["Review the migration plan."])
        #expect(prompt.payload["_meta"]?["monad.mixed"]?["shareTurn"]?.integer == answer.seq)
        #expect(reviewPage.events.last?.payload["text"]?.string == "Synthetic hosted review: Add a rollback check and name an owner.")

        let followUp = try await client.previewMixedTurn(
            MixedTurn(destination: "synthetic-local", role: "verifier", text: "Verify the rollback."), in: id)
        #expect(followUp.outgoing.selectedContext == nil)
        let followUpReceipt = try await client.confirmMixedTurn(followUp)
        let followUpPage = try await client.mixedEvents(in: id, after: followUpReceipt.promptSeq)
        #expect(followUpPage.events.last?.payload["text"]?.string == "Synthetic local follow-up: Verify the old path after rollback.")
        let lastTurn = try #require(try await client.mixedSessions().first?.lastTurn)
        #expect(lastTurn.destination == "synthetic-local")
        #expect(lastTurn.role == "verifier")
        #expect(lastTurn.outcome == "end_turn")
    }

    @Test func stopTargetsOnlyTheWaitingPromptAndUnsuccessfulAnswersCannotBeShared() async throws {
        let machine = FakeMachine(name: "Demo", mixedDemo: true)
        let client = try await paired(machine).client
        let other = try await paired(machine).client
        let id = try await client.startMixedSession()
        #expect(try await other.mixedSessions().isEmpty)
        await #expect(throws: Self.missing) { try await other.mixedEvents(in: id) }
        let waiting = try await client.previewMixedTurn(
            MixedTurn(destination: "synthetic-local", role: "drafter", text: "Wait for synthetic cancellation."), in: id)
        await #expect(throws: MachineFailure.notConfirmed("The mixed preview belongs to another pairing.")) { try await other.confirmMixedTurn(waiting) }
        let running = try await client.confirmMixedTurn(waiting)
        #expect(try await client.mixedEvents(in: id).session.activePrompt == running.promptSeq)
        await #expect(throws: Self.busy) { try await client.previewMixedTurn(Self.draft, in: id) }
        await #expect(throws: Self.missing) { try await other.cancelMixedTurn(promptSeq: running.promptSeq, in: id) }
        await #expect(throws: Self.busy) { try await client.cancelMixedTurn(promptSeq: running.promptSeq + 1, in: id) }
        try await client.cancelMixedTurn(promptSeq: running.promptSeq, in: id)

        let cancelled = try await client.mixedEvents(in: id, after: running.promptSeq)
        #expect(cancelled.session.status == "idle")
        #expect(cancelled.session.activePrompt == nil)
        let stopped = try #require(cancelled.events.last)
        #expect(stopped.payload["stopReason"]?.string == "cancelled")
        #expect(stopped.payload["text"] == nil)
        #expect(stopped.payload["_meta"]?["monad.mixed"]?["promptSeq"]?.integer == running.promptSeq)

        let failure = try await client.previewMixedTurn(
            MixedTurn(destination: "synthetic-hosted", role: "reviewer", text: "Trigger synthetic failure."), in: id)
        let failed = try await client.confirmMixedTurn(failure)
        let failedPage = try await client.mixedEvents(in: id, after: failed.promptSeq)
        let error = try #require(failedPage.events.last)
        #expect(error.kind == .error)
        #expect(error.payload["text"] == nil)

        let foreignID = try await client.startMixedSession()
        let foreign = try await client.previewMixedTurn(Self.draft, in: foreignID)
        let foreignReceipt = try await client.confirmMixedTurn(foreign)
        let foreignPage = try await client.mixedEvents(in: foreignID, after: foreignReceipt.promptSeq)
        let foreignAnswer = try #require(foreignPage.events.last)
        for seq in [stopped.seq, error.seq, foreignAnswer.seq] {
            await #expect(throws: Self.invalid) {
                try await client.previewMixedTurn(
                    MixedTurn(destination: "synthetic-hosted", role: "reviewer", text: "Review.", context: .answer(turn: seq)), in: id)
            }
        }
    }

    @Test func signedConfirmationRequiresThePreviewBytesAndSessionAndIsUsedOnce() async throws {
        let machine = FakeMachine(name: "Demo", mixedDemo: true)
        let (client, credentials, key) = try await paired(machine)
        let id = try await client.startMixedSession()
        let otherID = try await client.startMixedSession()

        func request(_ path: String, body: Data? = nil) throws -> URLRequest {
            let url = try #require(URL(string: "\(credentials.address)/app/v1/\(path)"))
            var request = URLRequest(url: url)
            request.httpMethod = "POST"
            request.httpBody = body
            request.setValue("Bearer \(credentials.token ?? "")", forHTTPHeaderField: "Authorization")
            return request
        }

        func signed(_ path: String, body: Data) async throws -> (Data, HTTPURLResponse) {
            let (challenge, _) = try await machine.send(request("challenge"))
            let nonce = try #require(try JSONDecoder().decode(JSONValue.self, from: challenge)["nonce"]?.string)
            let fields = SignedRequestFields(method: "POST", target: "/app/v1/\(path)", machineId: machine.id,
                                             subjectId: credentials.deviceId, nonce: nonce, body: body)
            var request = try request(path, body: body)
            request.setValue(nonce, forHTTPHeaderField: "Monad-Nonce")
            request.setValue(try await key.sign(fields, reason: "Test mixed request"), forHTTPHeaderField: "Monad-Signature")
            return try await machine.send(request)
        }

        let body = try JSONEncoder().encode(Self.draft)
        let (_, unsigned) = try await machine.send(request("mixed/\(id)/preview", body: body))
        #expect(unsigned.statusCode == 401)
        let (preview, head) = try await signed("mixed/\(id)/preview", body: body)
        #expect(head.statusCode == 200)
        let confirmation = try #require(try JSONDecoder().decode(JSONValue.self, from: preview)["confirmation"]?.string)
        await machine.set(projects: [], limits: ["windows": [], "confirmation": .string(confirmation)])
        #expect(try await client.limits().windows.isEmpty)
        let proof = try JSONEncoder().encode(["confirmation": confirmation, "previewSha256": SHA256.hex(preview)])
        let changed = try JSONEncoder().encode(["confirmation": confirmation, "previewSha256": String(repeating: "0", count: 64)])
        #expect(try await signed("mixed/\(id)/confirm", body: changed).1.statusCode == 400)
        #expect(try await signed("mixed/\(otherID)/confirm", body: proof).1.statusCode == 400)
        #expect(try await signed("mixed/\(id)/confirm", body: proof).1.statusCode == 202)
        #expect(try await signed("mixed/\(id)/confirm", body: proof).1.statusCode == 400)
        #expect(try await client.mixedEvents(in: id).events.filter { $0.kind == .prompt }.count == 1)
        #expect(try await client.mixedEvents(in: otherID).events.map(\.kind) == [.sessionCreated])
    }
}
#endif
