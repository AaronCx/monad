import Foundation
import MonadKit
import Testing

@testable import MonadModels

@MainActor @Suite struct PairingModelTests {
    @Test func fromTheCodeToTheList() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.tell("Old work", turns: [("go", [.say("done")])])
        let secrets = FakeSecrets()
        let app = AppModel(environment([studio], secrets: secrets, phoneName: "Kim\u{200B}s Duo"))
        await app.becomeActive()
        let pairing = PairingModel(app)
        #expect(pairing.phoneName == "Kims Duo")
        await pairing.take("https://example.com")
        #expect(pairing.step == .scan && pairing.problem != nil)
        await pairing.take(studio.openPairing() + "\n")
        guard case .digits(let digits) = pairing.step else { Issue.record("\(pairing.step)"); return }
        #expect(pairing.problem == nil)
        // Too early: nothing is typed yet.
        await pairing.typed()
        #expect(pairing.problem?.contains("has not got them yet") == true)
        #expect(await studio.type(digits: "000000") == (digits == "000000"))
        #expect(await studio.type(digits: digits))
        await pairing.typed()
        #expect(pairing.step == .done(machine: "Studio"))
        try await eventually("its sessions") { app.sessions.map(\.summary.title) == ["Old work"] }
        // And after the app was ended.
        let again = AppModel(environment([studio], secrets: secrets))
        await again.becomeActive()
        try await eventually("its sessions") { again.sessions.count == 1 }
        #expect(again.machines.map(\.name) == ["Studio"])
        await app.becomeInactive()
        await again.becomeInactive()
    }

    @Test func someoneElseWasFaster() async throws {
        let studio = FakeMachine(name: "Studio")
        let code = await studio.openPairing()
        let first = PairingModel(AppModel(environment([studio])))
        let second = PairingModel(AppModel(environment([studio])))
        await first.take(code)
        await second.take(code)
        #expect(second.step == .scan)
        #expect(second.problem?.contains("Another phone was faster") == true)
    }

    @Test func aPhoneThatIsLockedLosesNothing() async throws {
        let studio = FakeMachine(name: "Studio")
        let secrets = FakeSecrets()
        let app = try await app(with: studio, secrets: secrets)
        await app.becomeInactive()
        secrets.set(isLocked: true)
        let locked = AppModel(environment([studio], secrets: secrets))
        await locked.becomeActive()
        #expect(locked.machines.isEmpty && locked.problem != nil && !locked.isLoaded)
        secrets.set(isLocked: false)
        await locked.becomeActive()
        #expect(locked.machines.count == 1 && locked.problem == nil)
        await locked.becomeInactive()
    }
}

@MainActor @Suite struct HomeTests {
    @Test func sessionsOfAllComputersInOneList() async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        await studio.tell("a", at: "2026-12-16T10:00:00Z")
        await studio.tell("b", pinned: true, at: "2026-12-10T10:00:00Z")
        await tower.tell("c", at: "2026-12-16T11:00:00Z")
        let app = try await app(with: studio, tower)
        #expect(app.sessions.map(\.summary.title) == ["b", "c", "a"])
        app.filter = tower.id
        #expect(app.sessions.map(\.summary.title) == ["c"])
        app.filter = nil
        // What happens there shows here.
        let new = await studio.tell("d")
        await studio.set(state: .running, of: new)
        try await eventually("the new one") { app.sessions.map(\.summary.title) == ["b", "d", "c", "a"] }
        #expect(await app.machines[0].mark(new, archived: true) == nil)
        #expect(app.sessions.map(\.summary.title) == ["b", "c", "a"])
        #expect(await app.machines[0].rename(app.sessions[2].summary.id, to: "better") == nil)
        #expect(app.sessions.last?.summary.title == "better")
        app.search("bet")
        try await eventually("hits") { app.hits != nil }
        app.search("")
        #expect(app.hits == nil)
        await app.becomeInactive()
    }

    @Test func aComputerThatGoesToSleep() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.tell("a")
        let folder = FileManager.default.temporaryDirectory.appending(path: "monadmodels-\(UUID().uuidString)")
        let secrets = FakeSecrets()
        let app = try await app(with: studio, secrets: secrets, folder: folder)
        await studio.set(isReachable: false)
        try await eventually("off") { if case .off(since: .some, .unreachable) = app.machines[0].reach { true } else { false } }
        #expect(app.sessions.count == 1 && !app.sessions[0].isReachable)
        await app.end()
        // The app starts, and the computer still sleeps: what the phone has is there.
        let again = AppModel(environment([studio], secrets: secrets, folder: folder))
        await again.becomeActive()
        try await eventually("the copy") { again.sessions.map(\.summary.title) == ["a"] }
        try await eventually("off") { if case .off = again.machines[0].reach { true } else { false } }
        await studio.set(isReachable: true)
        await again.networkChanged()
        try await eventually("online") { again.machines[0].reach == .online }
        // Forgetting it leaves nothing here, and there neither.
        #expect(await again.remove(again.machines[0]) == nil)
        #expect(again.machines.isEmpty)
        #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path()).isEmpty)
        #expect(await studio.requests.last == "DELETE /device")
        let empty = AppModel(environment([studio], secrets: secrets))
        await empty.load()
        #expect(empty.machines.isEmpty && empty.isLoaded)
    }

    @Test func aPhoneThatWasThrownOut() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.tell("a")
        let app = try await app(with: studio)
        await studio.revokeAll()
        try await eventually("unpaired") { app.machines[0].reach == .unpaired }
        #expect(app.sessions.count == 1 && !app.sessions[0].isReachable)
        await app.becomeInactive()
    }

    @Test func times() throws {
        let now = try #require(Ago.parse("2026-12-16T20:00:00Z"))
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .gmt
        func text(_ time: String) -> String { Ago.text(time, now: now, calendar: calendar) }
        #expect(text("2026-12-16T19:59:30.120Z") == "now")
        #expect(text("2026-12-16T19:31:00Z") == "29 min")
        #expect(text("2026-12-16T09:05:00Z").contains("9:05") || text("2026-12-16T09:05:00Z").contains("09:05"))
        #expect(text("2026-12-13T09:05:00Z") == "Sun")
        #expect(text("2026-11-03T09:05:00Z").contains("Nov"))
        #expect(text("nonsense") == "")
        #expect(Ago.since("2026-12-16T19:56:00Z", now: now, calendar: calendar) == "4 min ago")
        #expect(Ago.since("2026-12-13T09:05:00Z", now: now, calendar: calendar) == "on Sun")
        #expect(Ago.until("2026-12-18T17:10:00Z", now: now, calendar: calendar).hasPrefix("Fri at "))
    }

    @Test(arguments: [("**256 tiles.** Above that", "256 tiles. Above that"), ("**256 tiles. Above", "256 tiles. Above"), ("- a `b`\n- c", "a b c"), ("# T\n\n| a | b |\n|---|---|\n| 1 | 2 |", "T a b 1 2"), ("plain", "plain")])
    func aLineHasNoMarks(text: String, plain: String) { #expect(MarkdownDocument(text).plain == plain) }
}

@MainActor @Suite struct ConversationTests {
    private let steps: [FakeMachine.Step] = [
        .say("I will **look** first."), .call(title: "Read a.txt", kind: "read"),
        .ask(title: "bun test", kind: "execute", command: "bun test", purpose: "Run the tests", output: "3 pass"), .say("All green."),
    ]

    @Test func aWholeTurnWithAQuestion() async throws {
        let steps = steps
        let studio = FakeMachine(name: "Studio", pace: .milliseconds(1)) { _ in steps }
        let session = await studio.tell("a")
        let app = try await app(with: studio)
        let talk = app.machines[0].conversation(session)
        #expect(app.machines[0].conversation(session) === talk)
        await talk.open()
        try await eventually("live") { talk.link == .live && !talk.isEmpty }
        talk.draft = "  fix it "
        await talk.send()
        #expect(talk.draft.isEmpty)
        try await eventually("a question") { talk.questions.count == 1 }
        try await eventually("in the conversation") { talk.outbox.isEmpty }
        #expect(talk.isWorking)
        let question = try #require(talk.questions.first)
        #expect(question.card?.command == "bun test")
        #expect(app.questions == [question])
        #expect(await app.machines[0].answer(question, yes: true) == nil)
        #expect(app.questions.isEmpty)
        try await eventually("the end") { talk.items.last?.blocks.map { String($0.text.characters) } == ["All green."] && !talk.isWorking }
        guard case .prompt("fix it", _)? = talk.items.first?.row.content else { Issue.record("no prompt"); return }
        let call = try #require(talk.items.compactMap(\.row.call).first { $0.command != nil })
        #expect(call.status == .completed && call.permission?.outcome == .allowed)
        // Asked for and signed, once each.
        #expect(await studio.requests.count { $0.contains("/permissions/") } == 1)
        await talk.close()
        await app.becomeInactive()
    }

    @Test func aNoIsANo() async throws {
        let steps = steps
        let studio = FakeMachine(name: "Studio") { _ in steps }
        let app = try await app(with: studio)
        let session = await studio.tell("a")
        await studio.work(on: "go", in: session)
        try await eventually("a question") { app.questions.count == 1 }
        #expect(await app.machines[0].answer(app.questions[0], yes: false, note: "not now") == nil)
        let talk = app.machines[0].conversation(session)
        await talk.open()
        try await eventually("denied") { talk.items.compactMap(\.row.call).contains { $0.status == .failed && $0.permission?.outcome == .denied } }
        await talk.close()
        await app.becomeInactive()
    }

    @Test func someoneAtTheComputerWasFaster() async throws {
        let steps = steps
        let studio = FakeMachine(name: "Studio") { _ in steps }
        let app = try await app(with: studio)
        let session = await studio.tell("a")
        await studio.work(on: "go", in: session)
        try await eventually("a question") { app.questions.count == 1 }
        let question = app.questions[0]
        await studio.answerAtTheComputer(question.question.key, yes: false)
        #expect(await app.machines[0].answer(question, yes: true)?.contains("answered already") == true)
        try await eventually("gone") { app.questions.isEmpty }
        await app.becomeInactive()
    }

    /// What is written while it works waits on the computer, and can be taken back.
    @Test func messagesThatWait() async throws {
        let studio = FakeMachine(name: "Studio") { text in text == "first" ? [.ask(title: "x", kind: "execute", command: "x")] : [.say("ok \(text)")] }
        let session = await studio.tell("a")
        let app = try await app(with: studio)
        let talk = app.machines[0].conversation(session)
        await talk.open()
        for text in ["first", "second", "third"] {
            talk.draft = text
            await talk.send()
        }
        try await eventually("two wait") { talk.outbox.map(\.state) == [.queued, .queued] }
        await talk.takeBack(talk.outbox[0].id)
        #expect(talk.draft == "second")
        try await eventually("a question") { talk.questions.count == 1 }
        #expect(await app.machines[0].answer(talk.questions[0], yes: true) == nil)
        try await eventually("the third") { talk.items.last?.blocks.map { String($0.text.characters) } == ["ok third"] }
        #expect(talk.outbox.isEmpty)
        #expect(!talk.items.contains { if case .prompt("second", _) = $0.row.content { true } else { false } })
        await talk.close()
        await app.becomeInactive()
    }

    @Test func withoutAConnectionNothingIsLost() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a", turns: [("go", [.say("done")])])
        let app = try await app(with: studio)
        let talk = app.machines[0].conversation(session)
        await talk.open()
        try await eventually("rows") { talk.items.count == 2 }
        await studio.set(isReachable: false)
        try await eventually("lost") { if case .lost = talk.link { true } else { false } }
        talk.draft = "again"
        await talk.send()
        guard case .failed = talk.outbox.first?.state else { Issue.record("\(talk.outbox)"); return }
        talk.draft = "half a tho"
        try await Task.sleep(for: .milliseconds(400))
        await talk.close()
        #expect(try await app.machines[0].store.draft(for: session) == "half a tho")
        await studio.set(isReachable: true)
        await talk.open()
        try await eventually("live") { talk.link == .live }
        await talk.sendAgain(talk.outbox[0].id)
        try await eventually("the answer") { talk.items.last?.blocks.map { String($0.text.characters) } == ["You said: again"] }
        #expect(talk.outbox.isEmpty)
        #expect(await studio.log(of: session).count { $0.kind == .prompt } == 2)
        await talk.close()
        await app.becomeInactive()
    }

    @Test func aLongPastComesInPages() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a", turns: (1...400).map { ("ask \($0)", [.say("answer \($0)")]) })
        let app = try await app(with: studio)
        let talk = app.machines[0].conversation(session)
        await talk.open()
        try await eventually("rows") { !talk.items.isEmpty }
        let newest = talk.items.last?.id
        var turns = 0
        while !talk.isAtStart, turns < 20 {
            await talk.loadOlder()
            turns += 1
        }
        #expect(talk.isAtStart && turns < 20)
        guard case .prompt("ask 1", _)? = talk.items.first?.row.content else { Issue.record("\(String(describing: talk.items.first))"); return }
        // Never all of it at once, and back at the end in one step.
        #expect(talk.items.count <= 300 && !talk.isAtEnd)
        await talk.jumpToEnd()
        #expect(talk.items.last?.id == newest && talk.isAtEnd)
        await talk.close()
        await app.becomeInactive()
    }

    /// When the phone is folded, the new screen comes before the old one goes.
    @Test func foldingDoesNotCloseTheConversation() async throws {
        let studio = FakeMachine(name: "Studio")
        let session = await studio.tell("a", turns: [("go", [.say("done")])])
        let app = try await app(with: studio)
        let talk = app.machines[0].conversation(session)
        await talk.open()
        try await eventually("live") { talk.link == .live }
        await talk.open()
        await talk.close()
        #expect(talk.link == .live)
        await studio.work(on: "more", in: session)
        try await eventually("the answer") { talk.items.last?.blocks.map { String($0.text.characters) } == ["You said: more"] }
        await talk.close()
        #expect(talk.link == .connecting)
        // The old one goes first, and the new one comes at once.
        await talk.open()
        try await eventually("live") { talk.link == .live }
        async let closing: Void = talk.close()
        await talk.open()
        await closing
        try await eventually("live") { talk.link == .live }
        await talk.close()
        await app.becomeInactive()
    }

    /// Away for a moment and back before everything has ended.
    @Test func comingBackAtOnce() async throws {
        let machines = (1...4).map { FakeMachine(name: "M\($0)") }
        let app = AppModel(environment(machines))
        await app.load()
        for machine in machines {
            let key = SoftwareKey()
            try await app.add(machine.device(named: "x", key: key), name: machine.name, key: key)
        }
        for _ in 0..<20 {
            async let leaving: Void = app.becomeInactive()
            async let coming: Void = app.becomeActive()
            _ = await (leaving, coming)
        }
        try await eventually("all of them") { app.machines.allSatisfy { $0.reach == .online } }
        for machine in machines { await machine.tell("new") }
        for (machine, model) in zip(machines, app.machines) {
            await machine.set(state: .running, of: machine.tell("later"))
            try await eventually("news of \(model.name)") { model.sessions.contains { $0.title == "later" } }
        }
        await app.becomeInactive()
    }

    @Test func stoppingAndChoosing() async throws {
        let steps = steps
        let studio = FakeMachine(name: "Studio") { _ in steps }
        let session = await studio.tell("a")
        let app = try await app(with: studio)
        let talk = app.machines[0].conversation(session)
        await talk.open()
        await talk.loadOptions()
        #expect(talk.options?.model == "opus")
        await talk.choose(model: "sonnet")
        #expect(talk.options?.model == "sonnet")
        talk.draft = "go"
        await talk.send()
        try await eventually("a question") { talk.questions.count == 1 }
        await talk.stop()
        try await eventually("stopped") { talk.items.contains { $0.row.content == .stopped(reason: "cancelled") } }
        #expect(talk.questions.isEmpty)
        let changes = ChangesModel(talk)
        await changes.load()
        #expect(changes.list?.files.isEmpty == true && changes.problem == nil)
        await talk.close()
        await app.becomeInactive()
    }
}

@MainActor @Suite struct NewSessionTests {
    @Test func fromAnIdeaToASession() async throws {
        let studio = FakeMachine(name: "Studio") { _ in [.say("On it.")] }
        await studio.set(projects: [Project(id: "p1", name: "atlas", branch: "main", lastSessionAt: "2026-12-01"), Project(id: "p2", name: "harbor", branch: "dev", lastSessionAt: "2026-12-10")])
        let app = try await app(with: studio)
        let new = NewSessionModel(app)
        await new.load()
        #expect(new.projects.map(\.name) == ["harbor", "atlas"])
        #expect(new.project?.name == "harbor")
        #expect(new.models.map(\.name) == ["Opus 5.5", "Sonnet 5.5", "Qwen3.8 27B"])
        #expect(new.models.map(\.isLocal) == [false, false, true])
        #expect(new.effort == "high")
        new.model = new.models[2]
        #expect(new.effort == nil)
        new.model = new.models[0]
        #expect(!new.canStart)
        new.text = "Make it faster"
        new.isFix = true
        #expect(new.canStart)
        new.project = nil
        // By itself it changes files, so it needs some.
        #expect(!new.canStart)
        new.project = new.projects[1]
        let item = try #require(await new.start())
        #expect(new.problem == nil)
        #expect(item.summary.mode == .fix && item.summary.project?.name == "atlas" && item.summary.title == "Make it faster")
        try await eventually("in the list") { app.sessions.map(\.id) == [item.id] }
        // In such a session a message is signed too.
        let talk = app.machines[0].conversation(item.summary.id)
        await talk.open()
        try await eventually("idle") { !talk.isWorking && talk.items.count == 2 }
        talk.draft = "more"
        await talk.send()
        try await eventually("the answer") { talk.items.count == 4 }
        #expect(await studio.requests.count { $0 == "POST /challenge" } == 2)
        await talk.close()
        await app.becomeInactive()
    }
}

@MainActor @Suite struct UsageTests {
    private func entry(_ day: String, _ model: String, _ project: String?, _ input: Int64, _ cost: Double?) -> JSONValue {
        var fields: [String: JSONValue] = ["day": .string(day), "backend": "x", "model": .string(model), "sessionId": "s"]
        fields["projectId"] = project.map(JSONValue.string)
        var tokens: [String: JSONValue] = ["input": .integer(input), "output": 10, "cached": 5, "turns": 1, "unknownTurns": cost == nil ? 1 : 0]
        tokens["estimatedCost"] = cost.map(JSONValue.number)
        fields["tokens"] = .object(tokens)
        return .object(fields)
    }

    @Test func totalsAndPartsAgree() async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        await studio.set(
            projects: [],
            usage: ["timeZone": "Europe/Lisbon", "projects": ["p": "atlas"], "sessions": [:], "entries": [entry("2026-12-15", "opus", "p", 100, 0.5), entry("2026-12-16", "opus", nil, 50, 0.25)]],
            limits: ["windows": [["id": "five_hour", "name": "5 hours", "usedPercent": .number(62.5)]], "readAt": "2026-12-16T09:00:00Z"])
        await tower.set(
            projects: [], usage: ["timeZone": "Europe/Lisbon", "projects": ["p": "shoebox"], "sessions": [:], "entries": [entry("2026-12-16", "qwen", "p", 1000, nil)]])
        let app = try await app(with: studio, tower)
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .gmt
        var environment = app.environment
        environment.now = { Ago.parse("2026-12-16T20:00:00Z")! }
        let dated = AppModel(environment)
        for machine in [studio, tower] {
            let key = SoftwareKey()
            try await dated.add(machine.device(named: "x", key: key), name: machine.name, key: key)
        }
        let usage = UsageModel(dated, calendar: calendar)
        await usage.load()
        #expect(usage.problems.isEmpty)
        #expect(usage.total == UsageModel.Sum(input: 1150, output: 30, cached: 15, turns: 3, unknownTurns: 1, cost: 0.75))
        for parts in [usage.models, usage.projects, usage.machines, usage.perDay] { #expect(parts.reduce(0) { $0 + $1.sum.tokens } == usage.total.tokens) }
        #expect(usage.models.map(\.name) == ["qwen", "opus"])
        // Two projects with the same id on two computers are two.
        #expect(usage.projects.map(\.name) == ["shoebox", "atlas", "No project"])
        #expect(usage.models.last?.sum.cost == 0.75 && usage.models.first?.sum.cost == nil)
        #expect(usage.perDay.map(\.id).suffix(2) == ["2026-12-15", "2026-12-16"] && usage.perDay.count == 7)
        usage.chosenDay = "2026-12-15"
        #expect(usage.total.tokens == 110)
        usage.span = .month
        #expect(usage.chosenDay == nil && usage.days.count == 30)
        #expect(usage.limits.map(\.machine) == ["Studio"])
        await tower.set(isReachable: false)
        await usage.load()
        #expect(usage.problems.count == 1 && usage.machines.map(\.name) == ["Studio"])
        await app.becomeInactive()
    }
}
