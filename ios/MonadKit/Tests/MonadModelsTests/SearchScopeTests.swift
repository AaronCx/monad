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
        #expect(await studio.requests.filter { $0 == "POST /search" }.isEmpty)
        #expect(await tower.requests.filter { $0 == "POST /search" }.count == 1)

        app.filter = nil
        #expect(app.searchText.isEmpty && app.hits == nil && app.searching == nil)
        app.search("needle")
        await app.searching?.value
        #expect(Set((app.hits ?? []).map(\.machineId)) == [studio.id, tower.id])
        #expect(await studio.requests.filter { $0 == "POST /search" }.count == 1)
        #expect(await tower.requests.filter { $0 == "POST /search" }.count == 2)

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

        #expect(await studio.requests.filter { $0 == "POST /search" }.count == 1)
        #expect(await tower.requests.filter { $0 == "POST /search" }.count == 1)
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
        // Paired anew, there is another list of computers, and nothing is searched before the person does it.
        _ = try await pairAnew(app, with: studio)
        #expect(app.hits == nil && app.searchText.isEmpty)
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
        #expect(await valid.requests.filter { $0 == "POST /search" }.count == 2)
        let refusedRequests = refusal == .beforeRequest ? 1 : 2
        #expect(await refused.requests.filter { $0 == "POST /search" }.count == refusedRequests)
        await app.end()
    }

    /// "Nothing found" is true only when every computer that was asked has answered.
    @Test func aComputerThatWasNotSearchedIsNamed() async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        for computer in [studio, tower] { await computer.tell("Notes", turns: [("needle", [])]) }
        let app = try await app(with: studio, tower)
        app.search("needle")
        await app.searching?.value
        #expect(app.hits?.count == 2 && app.unsearched.isEmpty)
        // One that removed this phone takes its hits with it, so what is left is not all.
        let model = try #require(app.machine(studio.id))
        model.refusedPairing()
        #expect(app.hits?.count == 1 && app.unsearched == ["Studio"])
        _ = try await pairAnew(app, with: studio)

        await tower.set(isReachable: false)
        try await eventually("Tower is away") { app.machine(tower.id)?.reach.isOnline == false }
        app.search("needle")
        #expect(app.unsearched.isEmpty)
        await app.searching?.value
        #expect(app.hits?.map(\.machineId) == [studio.id] && app.unsearched == ["Tower"])
        app.filter = tower.id
        #expect(app.unsearched.isEmpty)
        app.search("needle")
        await app.searching?.value
        #expect(app.hits?.isEmpty == true && app.unsearched == ["Tower"])
        // One that is not among the chosen ones is not missed.
        app.filter = studio.id
        app.search("nothing like it")
        await app.searching?.value
        #expect(app.hits?.isEmpty == true && app.unsearched.isEmpty)
        await app.end()
    }

    @Test func aSearchThatFailsIsNotAnEmptyOne() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.tell("Notes", turns: [("needle", [])])
        let (app, _, between) = try await appWithSomethingBetween(studio)
        await between.next("POST /search", .computer(500, Between.refusal("internal")), .lost)
        for _ in 0..<2 {
            app.search("needle")
            await app.searching?.value
            #expect(app.hits?.isEmpty == true && app.unsearched == ["Studio"])
        }
        app.search("needle")
        await app.searching?.value
        #expect(app.hits?.count == 1 && app.unsearched.isEmpty)
        await app.end()
    }

    /// The computer cuts a long message into parts that all have its number, and can find the words in several of them.
    @Test func partsOfOneLongMessageAreHitsOfTheirOwn() async throws {
        let (app, _, between) = try await appWithSomethingBetween(FakeMachine(name: "Studio"))
        func hit(_ seq: Int, _ time: String, _ snippet: String) -> String {
            #"{"sessionId":"s","title":"Log","kind":"prompt","firstSeq":\#(seq),"lastSeq":\#(seq),"ts":"\#(time)","snippet":"\#(snippet)"}"#
        }
        let hits = [hit(4, "2026-12-16T10:00:00Z", "the start"), hit(4, "2026-12-16T10:00:00Z", "the end"), hit(9, "2026-12-16T11:00:00Z", "later")]
        await between.next("POST /search", .computer(200, #"{"hits":[\#(hits.joined(separator: ","))]}"#))
        app.search("words")
        await app.searching?.value
        let found = try #require(app.hits)
        #expect(Set(found.map(\.id)).count == 3)
        // The newest first, and within one message as the computer has them.
        #expect(found.map(\.snippet) == ["later", "the start", "the end"])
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
        #expect(await replacement.requests.filter { $0 == "POST /search" }.isEmpty)
        let current = try #require(app.machine(studio.id))
        #expect(current !== old)
        await current.refresh()
        app.search("needle")
        await app.searching?.value
        #expect(app.hits?.map(\.hit.sessionId) == [session])
        #expect(await studio.requests.filter { $0 == "POST /search" }.count == 1)
        #expect(await replacement.requests.filter { $0 == "POST /search" }.count == 1)
        await app.end()
    }
}
