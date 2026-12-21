import MonadKit
import Testing

@testable import MonadModels

@MainActor @Suite struct SearchScopeTests {
    enum Refusal: CaseIterable, Sendable { case beforeRequest, duringRequest, afterReply }

    @Test func onlyAllSearchesBothComputers() async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        await studio.tell("Studio notes", turns: [("needle", [])])
        await tower.tell("Tower notes", turns: [("needle", [])])
        let app = try await app(with: studio, tower)

        app.filter = tower.id
        app.search(" needle ")
        await app.searching?.value
        #expect(app.hits?.map(\.machineId) == [tower.id])
        #expect(await studio.requests.filter { $0 == "GET /search" }.isEmpty)
        #expect(await tower.requests.filter { $0 == "GET /search" }.count == 1)

        app.filter = nil
        #expect(app.searchText.isEmpty && app.hits == nil && app.searching == nil)
        app.search("needle")
        await app.searching?.value
        #expect(Set((app.hits ?? []).map(\.machineId)) == [studio.id, tower.id])
        #expect(await studio.requests.filter { $0 == "GET /search" }.count == 1)
        #expect(await tower.requests.filter { $0 == "GET /search" }.count == 2)

        let removed = try #require(app.machine(studio.id))
        _ = await app.remove(removed)
        #expect(app.searchText.isEmpty && app.hits?.map(\.machineId) == [tower.id])
        await app.end()
    }

    @Test func changingTheFilterWhileOneReplyWaitsStopsTheOldQuery() async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        let session = await tower.tell("Tower notes", turns: [("fresh text", [])])
        let app = try await app(with: studio, tower)
        await studio.hold("/search")
        app.search("old text")
        let pending = app.searching
        try await eventually("the first search request") { await studio.isHolding }

        app.filter = tower.id
        #expect(app.searchText.isEmpty && app.hits == nil && app.searching == nil)
        app.search("fresh text")
        await app.searching?.value
        await studio.letGo()
        await pending?.value

        #expect(await studio.requests.filter { $0 == "GET /search" }.count == 1)
        #expect(await tower.requests.filter { $0 == "GET /search" }.count == 1)
        #expect(app.searchText == "fresh text" && app.hits?.map(\.hit.sessionId) == [session])
        await app.end()
    }

    @Test func aRefusalAlsoRemovesPublishedSnippetsUntilANewSearch() async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        for computer in [studio, tower] { await computer.tell("Notes", turns: [("needle", [])]) }
        let app = try await app(with: studio, tower)
        app.search("needle")
        await app.searching?.value
        #expect(app.hits?.count == 2)
        let machine = try #require(app.machine(studio.id))
        machine.refusedPairing()
        #expect(app.hits?.map(\.machineId) == [tower.id])
        await app.retry(machine)
        #expect(machine.reach == .online && app.hits?.map(\.machineId) == [tower.id])
        app.search("needle")
        await app.searching?.value
        #expect(app.hits?.count == 2)
        await app.end()
    }

    @Test(arguments: Refusal.allCases)
    func aRefusalDiscardsOnlyThatComputersHits(_ refusal: Refusal) async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        for computer in [studio, tower] {
            await computer.tell("\(computer.name) notes", turns: [("previous text", []), ("next text", [])])
        }
        let app = try await app(with: studio, tower)
        let refused = refusal == .beforeRequest ? tower : studio
        let valid = refusal == .beforeRequest ? studio : tower
        let held = refusal == .afterReply ? tower : studio
        let model = try #require(app.machine(refused.id))

        app.search("previous text")
        await app.searching?.value
        #expect(app.hits?.count == 2)

        await held.hold("/search")
        app.search("next text")
        #expect(app.hits == nil)
        try await eventually("the held search request") { await held.isHolding }
        model.refusedPairing()
        #expect(app.hits == nil)
        await held.letGo()
        await app.searching?.value

        #expect(app.hits?.map(\.machineId) == [valid.id])
        #expect(await valid.requests.filter { $0 == "GET /search" }.count == 2)
        let refusedRequests = refusal == .beforeRequest ? 1 : 2
        #expect(await refused.requests.filter { $0 == "GET /search" }.count == refusedRequests)
        await app.end()
    }

    @Test func replacingAPairingClearsTheQueryAndDiscardsItsLateReply() async throws {
        let studio = FakeMachine(name: "Studio")
        let replacement = FakeMachine(name: "New Studio", address: "new-studio", id: studio.id)
        await studio.tell("Old notes", turns: [("needle", [])])
        let session = await replacement.tell("New notes", turns: [("needle", [])])
        let app = AppModel(environment([studio, replacement]))
        let key = SoftwareKey()
        try await app.add(studio.device(named: "Duo", key: key), name: studio.name, key: key)
        let old = try #require(app.machine(studio.id))
        await old.refresh()
        let newKey = SoftwareKey()
        let credentials = await replacement.device(named: "Duo", key: newKey)

        app.filter = studio.id
        await studio.hold("/search")
        app.search("needle")
        let pending = app.searching
        try await eventually("the old pairing's search request") { await studio.isHolding }

        do {
            try await app.add(credentials, name: replacement.name, key: newKey)
        } catch {
            await studio.letGo()
            throw error
        }
        await studio.letGo()
        await pending?.value

        #expect(app.filter == studio.id && app.searchText.isEmpty && app.hits == nil)
        #expect(await replacement.requests.filter { $0 == "GET /search" }.isEmpty)
        let current = try #require(app.machine(studio.id))
        #expect(current !== old)
        await current.refresh()
        app.search("needle")
        await app.searching?.value
        #expect(app.hits?.map(\.hit.sessionId) == [session])
        #expect(await studio.requests.filter { $0 == "GET /search" }.count == 1)
        #expect(await replacement.requests.filter { $0 == "GET /search" }.count == 1)
        await app.end()
    }
}
