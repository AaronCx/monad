import Foundation
import MonadKit
import Testing

@testable import MonadModels

/// The current host offers ordinary sessions before it offers permission cards.
private struct WithoutQuestions: Transport {
    let machine: FakeMachine
    let status: Int
    let code: String
    /// Or somebody else.
    let isTheComputer: Bool

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        guard let url = request.url, url.path == "/app/v1/permissions" else { return try await machine.send(request) }
        let data = try JSONEncoder().encode(["error": ["code": code, "message": "Fixture"]])
        if isTheComputer { return await machine.answer(request, status, data) }
        return (data, HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)!)
    }

    func open(_ request: URLRequest) async throws -> (HTTPURLResponse, AsyncThrowingStream<Data, any Error>) {
        try await machine.open(request)
    }
}

private struct InterruptedKey: DeviceKey {
    let key: SoftwareKey
    let duringConfirmation: @MainActor @Sendable () async -> Void
    var publicKey: Data { key.publicKey }
    var kind: String { key.kind }

    func signature(for data: Data, reason: String) async throws -> Data {
        await duringConfirmation()
        return try await key.signature(for: data, reason: reason)
    }
}

@MainActor @Suite struct MixedAccessTests {
    @Test func onlyAMissingQuestionsRouteIsOptional() async throws {
        for (status, code, isTheComputer) in [
            (404, "not_found", true), (404, "other", true), (401, "device_revoked", true), (500, "not_found", true),
            (404, "not_found", false), (401, "device_revoked", false), (401, "unauthorized", false),
        ] {
            let machine = FakeMachine(name: "Studio", mixedDemo: true)
            let id = await machine.tell("Ordinary")
            var services = environment([machine])
            services.transport = { WithoutQuestions(machine: machine, status: status, code: code, isTheComputer: isTheComputer) }
            let app = AppModel(services)
            let key = SoftwareKey()
            try await app.add(machine.device(named: "Duo", key: key), name: machine.name, key: key)
            let model = try #require(app.machine(machine.id))
            await model.refresh()
            if status == 404 && code == "not_found" && isTheComputer {
                #expect(model.reach == .online)
                #expect(app.sessions.map(\.summary.id) == [id])
                #expect(app.questions.isEmpty)
                #expect(app.mixedAccess(to: model) != nil)
            } else {
                try await eventually("refusal") { !model.reach.isHopeful }
                #expect((model.reach == .unpaired) == (status == 401 && isTheComputer))
                #expect(app.sessions.isEmpty)
                #expect(app.mixedAccess(to: model) == nil)
            }
            await app.end()
        }
    }

    @Test func onlyTheChosenPairingCanOpenItsSessions() async throws {
        let studio = FakeMachine(name: "Studio", mixedDemo: true)
        let tower = FakeMachine(name: "Tower")
        let app = try await app(with: studio, tower)
        #expect(app.mixedAccess(to: app.machines[1]) == nil)
        #expect(await studio.requests.allSatisfy { !$0.contains("/mixed") })
        let prior = try #require(app.mixedAccess(to: app.machines[0]))
        let priorID = try await prior.client.startMixedSession()
        #expect(try await prior.client.mixedSessions().map(\.id) == [priorID])
        // The same computer, paired anew: it knows the phone as another one.
        let key = SoftwareKey()
        try await app.add(studio.device(named: "Duo", key: key), name: studio.name, key: key)
        try await eventually("new pairing") { app.machine(studio.id)?.reach == .online }
        let anew = try #require(app.machine(studio.id))
        let current = try #require(app.mixedAccess(to: anew))
        #expect(prior.id != current.id && !prior.isCurrent && current.isCurrent)
        #expect(try await current.client.mixedSessions().isEmpty)
        let currentID = try await current.client.startMixedSession()
        #expect(currentID != priorID)
        let requests = await studio.requests
        await #expect(throws: MachineFailure.unpaired) { try await prior.client.mixedSessions() }
        #expect(await studio.requests == requests)
        #expect(!prior.isCurrent && current.isCurrent)
        #expect(try await current.client.mixedSessions().map(\.id) == [currentID])
        await app.end()
    }

    @Test func aRemovalIsFinalAndInvalidatesOldReaders() async throws {
        let studio = FakeMachine(name: "Studio", mixedDemo: true)
        let app = try await app(with: studio)
        let machine = app.machines[0]
        let access = try #require(app.mixedAccess(to: machine))
        await studio.hold("/mixed")
        let read = Task { try await access.client.mixedSessions() }
        try await eventually("reading mixed sessions") { await studio.isHolding }
        machine.refusedPairing()
        await studio.letGo()
        await #expect(throws: MachineFailure.unpaired) { try await read.value }
        await machine.refresh()
        await app.becomeInactive()
        await app.becomeActive()
        #expect(machine.reach == .unpaired)
        #expect(app.mixedAccess(to: machine) == nil)
        let anew = try await pairAnew(app, with: studio)
        #expect(app.mixedAccess(to: machine) == nil && !access.isCurrent)
        let current = try #require(app.mixedAccess(to: anew))
        #expect(current.id != access.id)
        // The end of the old pairing is none of the new one, whoever says it once more.
        machine.refusedPairing()
        #expect(current.isCurrent)
        let requests = await studio.requests
        await #expect(throws: MachineFailure.unpaired) { try await access.client.startMixedSession() }
        #expect(await studio.requests == requests)
        await app.end()
    }

    /// A page of before does not come to life again when the computer has mixed sessions once more.
    @Test func aPageIsOverWhenTheComputerHadNoMixedSessionsInBetween() async throws {
        let studio = FakeMachine(name: "Studio", mixedDemo: true)
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        let before = try #require(app.mixedAccess(to: machine))
        #expect(before.isCurrent)
        await between.next(
            "GET /machine",
            .computer(200, #"{"id":"\#(studio.id)","name":"Studio","platform":"darwin","version":"0.1.0","capabilities":["sessions"],"backends":[]}"#))
        await machine.refresh()
        #expect(machine.info?.supportsMixedSessions == false && !before.isCurrent && app.mixedAccess(to: machine) == nil)
        await machine.refresh()
        let after = try #require(app.mixedAccess(to: machine))
        #expect(after.isCurrent && !before.isCurrent && after.id != before.id)
        await #expect(throws: MachineFailure.unpaired) { try await before.client.mixedSessions() }
        await app.end()
    }

    /// What was chosen and written is right in most of these cases, and nobody should change it because of the clock.
    @Test func aPreviewSaysWhyThereIsNone() async throws {
        let studio = FakeMachine(name: "Studio", mixedDemo: true)
        let (app, machine, between) = try await appWithSomethingBetween(studio)
        let access = try #require(app.mixedAccess(to: machine))
        let session = try await access.client.startMixedSession()
        let path = "POST /mixed/\(session)/preview"
        func why() async -> String {
            do throws(MachineFailure) {
                _ = try await access.client.previewMixedTurn(MixedTurn(destination: "synthetic-local", role: "drafter", text: "Draft"), in: session)
                return "a preview"
            } catch { return access.whyNoPreview(error) }
        }
        #expect(await why() == "a preview")
        // Only this one is about the turn.
        await between.next(path, .computer(400, Between.refusal("invalid_request")))
        #expect(await why().hasPrefix("Could not prepare the preview. Use a configured destination and a role of up to 64 letters,"))
        await between.next(path, .computer(409, Between.refusal("mixed_busy")))
        #expect(await why().hasPrefix("The host is busy or the session changed."))
        for (status, code) in [(403, "login_refused"), (401, "clock_differs"), (429, "too_many_requests"), (503, "mixed_unavailable")] {
            await between.next(path, .computer(status, Between.refusal(code)))
            #expect(await why() == Words.of(.refused(status: status, code: code, message: "Fixture"), "Studio"))
        }
        await between.next(path, .says(200, Between.html), .says(502, Between.html), .lost, .late)
        for failure in [MachineFailure.stranger(status: 200), .noMonadd, .lineBroke, .busy] { #expect(await why() == Words.of(failure, "Studio")) }
        await app.end()
    }

    /// Whoever left the list of mixed sessions does not wait for its answer any more, and it is true all the same.
    @Test func aCancelledReadCannotHideThatThePhoneWasRemoved() async throws {
        let studio = FakeMachine(name: "Studio", mixedDemo: true)
        let app = try await app(with: studio)
        let machine = app.machines[0]
        let access = try #require(app.mixedAccess(to: machine))
        // Nothing else of the computer says it.
        await studio.refuse("GET /mixed", 401, "device_revoked")
        await studio.hold("/mixed")
        let reading = Task { try await access.client.mixedSessions() }
        try await eventually("refusal in flight") { await studio.isHolding }
        reading.cancel()
        #expect(machine.reach == .online)
        await studio.letGo()
        await #expect(throws: MachineFailure.self) { try await reading.value }
        #expect(machine.reach == .unpaired)
        #expect(!access.isCurrent && app.mixedAccess(to: machine) == nil)
        await app.end()
    }

    @Test func replacementDuringSigningCannotSend() async throws {
        let studio = FakeMachine(name: "Studio", mixedDemo: true)
        let key = SoftwareKey()
        let credentials = await studio.device(named: "Duo", key: key)
        @MainActor final class Selection { var current = true }
        let selection = Selection()
        let interrupted = InterruptedKey(key: key) { selection.current = false }
        let client = try #require(MachineClient(credentials, key: interrupted, transport: studio))
        let scoped = client.whilePaired { selection.current }.whilePaired { true }
        await #expect(throws: MachineFailure.unpaired) { try await scoped.startMixedSession() }
        #expect(await studio.requests == ["POST /challenge"])
    }

    /// Something else was refused before the replies were read. They still say what the computer took.
    @Test func whatTheComputerTookCountsAlsoWhenThePairingWasRefusedMeanwhile() async throws {
        let studio = FakeMachine(name: "Studio", mixedDemo: true)
        let key = SoftwareKey()
        let client = try #require(MachineClient(await studio.device(named: "Duo", key: key), key: key, transport: studio))
        @MainActor final class Pairing { var current = true }
        let pairing = Pairing()
        let scoped = client.whilePaired { pairing.current }
        await studio.hold("/mixed")
        let starting = Task { try await scoped.startMixedSession() }
        try await eventually("the reply to the start is on its way") { await studio.isHolding }
        pairing.current = false
        await studio.letGo()
        let session = try await starting.value
        #expect(try await client.mixedSessions().map(\.id) == [session])

        pairing.current = true
        let preview = try await scoped.previewMixedTurn(MixedTurn(destination: "synthetic-local", role: "drafter", text: "Draft"), in: session)
        await studio.hold("/confirm")
        let sending = Task { try await scoped.confirmMixedTurn(preview) { true } }
        try await eventually("the reply to the turn is on its way") { await studio.isHolding }
        pairing.current = false
        await studio.letGo()
        let receipt = try await sending.value
        #expect(try await client.mixedEvents(in: session).events.contains { $0.kind == .prompt && $0.seq == receipt.promptSeq })
    }

    @Test func aLateAnswerReceiptCannotInvalidateANewPairing() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("A question")
        let app = try await app(with: studio)
        let machine = try #require(app.machine(studio.id))
        let choices: JSONValue = [["id": "n", "name": "No", "kind": "reject_once"]]
        await studio.ask(["title": "Example", "folder": "/work", "choices": choices], in: session)
        try await eventually("question to deny") { app.questions.count == 1 }
        let question = try #require(app.questions.first)
        await studio.hold("/permissions/\(question.question.key)")
        let response = Task { await machine.answer(question, yes: false) }
        try await eventually("signed answer awaiting receipt") { await studio.isHolding }
        machine.refusedPairing()
        let anew = try await pairAnew(app, with: studio)
        await studio.letGo()
        _ = await response.value
        #expect(anew.reach == .online && app.notice == nil)
        // It is a card of the pairing before, so it answers nothing in this one.
        #expect(await anew.answer(question, yes: false) == nil)
        #expect(anew.notice == nil)
        #expect(await studio.requests.count { $0.contains("/permissions/") } == 1)
        await app.end()
    }

    @Test(arguments: [true, false])
    func leavingTheAppWhileConfirmingRequiresANewReview(duringChallenge: Bool) async throws {
        let studio = FakeMachine(name: "Studio", mixedDemo: true)
        let key = SoftwareKey()
        let credentials = await studio.device(named: "Duo", key: key)
        let client = try #require(MachineClient(credentials, key: key, transport: studio))
        let session = try await client.startMixedSession()
        let turn = MixedTurn(destination: "synthetic-local", role: "drafter", text: "Draft")
        let preview = try await client.previewMixedTurn(turn, in: session)
        @MainActor final class Review {
            var current = true
            var askedToSign = false
        }
        let review = Review()
        let interrupted = InterruptedKey(key: key) {
            review.askedToSign = true
            review.current = false
        }
        let sending = try #require(MachineClient(credentials, key: interrupted, transport: studio))
        if duringChallenge { await studio.hold("/challenge") }
        let confirmation = Task { try await sending.confirmMixedTurn(preview) { review.current } }
        if duringChallenge {
            try await eventually("confirmation challenge") { await studio.isHolding }
            review.current = false
            await studio.letGo()
        }
        await #expect(throws: MachineFailure.notConfirmed("Review the outgoing message again.")) { try await confirmation.value }
        #expect(review.askedToSign != duringChallenge)
        #expect(await studio.requests.allSatisfy { !$0.hasSuffix("/confirm") })
        #expect(try await client.mixedEvents(in: session).events.allSatisfy { $0.kind != .prompt })
        let fresh = try await client.previewMixedTurn(turn, in: session)
        _ = try await client.confirmMixedTurn(fresh) { true }
        #expect(await studio.requests.count { $0.hasSuffix("/confirm") } == 1)
    }

    @Test func questionIdentityFollowsSignedBytesAndPairing() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("One")
        let app = try await app(with: studio)
        await studio.ask(["title": "Open", "folder": "café", "choices": []], in: session)
        try await eventually("question") { app.questions.count == 1 }
        let item = try #require(app.questions.first)
        let pairing = app.machines[0].accessGeneration
        var replacement = item.question
        replacement.nonce = nil
        #expect(QuestionItem.ID(replacement, pairing: pairing, computer: item.machine) == item.id)
        #expect(QuestionItem.ID(replacement, pairing: pairing, computer: "Other") != item.id)
        replacement.card = replacement.card.decomposedStringWithCanonicalMapping
        #expect(replacement.card == item.question.card)
        #expect(!replacement.card.utf8.elementsEqual(item.question.card.utf8))
        #expect(QuestionItem.ID(replacement, pairing: pairing, computer: item.machine) != item.id)
        #expect(QuestionItem.ID(item.question, pairing: UUID(), computer: item.machine) != item.id)
        app.machines[0].isNamesake = true
        #expect(app.questions.first?.id != item.id)
        await app.end()
    }

    @Test func changedCardDuringConfirmationNeverLeavesThePhone() async throws {
        let studio = FakeMachine(name: "Studio")
        let other = FakeMachine(name: "Other")
        let session = await studio.tell("An edit")
        let choices: JSONValue = [["id": "y", "name": "Yes", "kind": "allow_once"]]
        await studio.ask(["title": "First", "command": "first", "folder": "/example", "choices": choices], in: session)
        let first = try #require(await studio.open().first)
        @MainActor final class Selection { weak var machine: MachineModel? }
        let selection = Selection()
        var services = environment([studio, other])
        services.key = { handle in
            InterruptedKey(key: try SoftwareKey(rawRepresentation: handle)) {
                await studio.replace(first.key, with: ["title": "Second", "command": "second", "folder": "/example", "choices": choices])
                await selection.machine?.refresh()
            }
        }
        let app = AppModel(services)
        for host in [studio, other] {
            let key = SoftwareKey()
            try await app.add(host.device(named: "Duo", key: key), name: host.name, key: key)
        }
        let model = try #require(app.machine(studio.id))
        selection.machine = model
        await model.refresh()
        let item = try #require(app.questions.first)
        let wrong = try #require(app.machine(other.id))
        await wrong.refresh()
        #expect(await wrong.answer(item, yes: true) == nil)
        #expect(await other.requests.allSatisfy { !$0.hasPrefix("POST") })
        #expect(await model.answer(item, yes: true) == nil)
        #expect(app.questions.first?.card?.command == "second")
        #expect(model.notice != nil)
        #expect(await studio.requests.allSatisfy { !$0.hasPrefix("POST") })
        #expect(await studio.open().count == 1)
        model.refusedPairing()
        #expect(model.notice == nil)
        await app.end()
    }
}
