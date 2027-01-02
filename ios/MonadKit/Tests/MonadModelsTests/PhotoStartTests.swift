import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// A sheet of a new session on a phone that is in front, with a computer that takes photos.
@MainActor struct StartStage {
    typealias Provider = FakeMachine.Provider
    nonisolated static let studio = Provider("studio", ["qwen", "blind"], address: "one", isHere: true, sees: ["qwen": true, "blind": false])
    nonisolated static let pc = Provider("pc", ["llama", "mute"], address: "two", sees: ["llama": true])
    nonisolated static let (claude, qwen, blind, llama) = ("claude-acp", "native:studio/qwen", "native:studio/blind", "native:pc/llama")

    let host = FakeMachine(name: "Studio")
    let line: Line
    let app: AppModel
    let read = Read()
    let new: NewSessionModel
    var machine: MachineModel { app.machines[0] }

    init(
        on backend: String = claude, takesFiles: Bool = false, others: [FakeMachine] = [], lock: PhoneLock = PhoneLock(), set: (inout AppEnvironment) -> Void = { _ in }
    ) async throws {
        let host = host, line = Line(host), read = read
        await host.set(takesPhotos: true)
        await host.set(takesFiles: takesFiles)
        await host.set(providers: [Self.pc, Self.studio])
        self.line = line
        var services = environment([host] + others)
        // The line knows one computer only.
        let transport: any Transport = others.isEmpty ? line : FakeNetwork([host] + others)
        services.transport = { transport }
        services.key = { ReadingKey(key: try SoftwareKey(rawRepresentation: $0), read: read) }
        services.requestKey = { handle throws(KeyMiss) in PhoneLock.Key(key: try SoftwareRequestKey(handle: handle), lock: lock) }
        set(&services)
        app = AppModel(services)
        for one in [host] + others {
            let key = SoftwareKey()
            try await app.add(one.device(named: "Duo", key: key), name: one.name, key: key)
        }
        await app.becomeActive()
        try await eventually("all computers") { [app] in app.machines.allSatisfy { $0.reach == .online && $0.info != nil } }
        new = NewSessionModel(app, machine: app.machines[0])
        new.appeared()
        await new.load()
        try choose(backend)
        new.text = "What is this?"
    }

    func choose(_ backend: String) throws {
        let item: ModelItem = try #require(new.models.first { $0.backend == backend })
        new.model = item
    }
    func choose(_ photos: Photo...) async { await new.tray.add(photos.map { photo in { photo } }) }
    func choose(files: FileLoad...) async { await new.tray.add(files: files) }

    /// All of it was on screen, and for a moment.
    func readPage() async throws {
        new.next()
        new.saw(.whole, of: try #require(new.page).id)
        try await eventually("it was read") { new.page?.canSign == true }
    }

    var starts: [NewSession] {
        get async throws {
            try await host.bodies.filter { $0.request == "POST /sessions" }.map { try JSONDecoder().decode(NewSession.self, from: $0.body) }
        }
    }
    /// What the phone asked for since the sheet was there, as far as it is about a start.
    func requests() async -> [String] {
        let names = ["POST /attachments": "photo", "POST /challenge": "number", "POST /sessions": "start"]
        return await host.requests.compactMap { names[$0] }
    }
    func sessions() async throws -> Int { try await machine.client.sessions().sessions.count }
}

/// A session that begins with photos: they go to the computer first, and nothing has started until all of them are there.
@MainActor @Suite(.timeLimit(.minutes(1))) struct PhotoStartTests {
    private static let (one, two, three) = (Photo.tiny(1), Photo.tiny(2), Photo.tiny(3))
    private static let earlier = "An earlier try may have started a session. Check the list of sessions."
    private static let oneStays = "1 photo is on Studio already and stays there until its room is needed."
    private static let lose: Line.Event = { throw URLError(.networkConnectionLost) }

    /// The words and the files of a start share one room too.
    @Test func whatIsTooLongDoesNotStart() async throws {
        let stage = try await StartStage(takesFiles: true), new = stage.new
        new.tray.show([Attachment(sha256: String(repeating: "a", count: 64), name: "build.log")], files: [String(repeating: "a", count: 64): KnownFile(size: 262_140)])
        new.text = "look"
        #expect(new.whyNotThese == nil && new.canStart)
        new.text = "look!"
        #expect(new.whyNotThese == FileWords.tooMuch && !new.canStart && new.fileLines == ["1 byte too much."])
        await stage.app.end()
    }

    // MARK: What goes out

    @Test func theyGoBeforeTheirSession() async throws {
        let stage = try await StartStage(), new = stage.new
        await stage.choose(Self.two, Self.one)
        #expect(new.canStart && new.photoNotice == nil)
        let session = try #require(await new.startInSight())
        #expect(await stage.requests() == ["photo", "photo", "number", "start"] && stage.read.reasons.count == 1)
        let prompt = try #require(try await stage.starts.first?.prompt)
        let named = [Attachment(sha256: Self.two.sha256, name: "Photo 1.jpg"), Attachment(sha256: Self.one.sha256, name: "Photo 2.jpg")]
        #expect(prompt.text == "What is this?" && prompt.photos == named)
        // The conversation has them at once, and nobody asks the computer for what was just sent.
        #expect(stage.machine.photos.jpeg(Self.one.sha256) == Self.one.jpeg && session.machineId == stage.machine.id)
        #expect(!new.isBusy && new.onItsWay == nil && new.keepOpen == nil && new.problem == nil)
        await stage.app.end()
    }

    @Test func photosAloneAreEnough() async throws {
        let stage = try await StartStage(), new = stage.new
        new.text = " \n"
        #expect(!new.canStart)
        await stage.choose(Self.one)
        #expect(new.canStart)
        #expect(await new.startInSight() != nil)
        #expect(try await stage.starts.map(\.prompt.text) == [""])
        await stage.app.end()
    }

    /// The words on the button, and those among the lines, which stay until the start is answered: nothing may move before the finger.
    @Test func whichPhotoIsOnItsWay() async throws {
        let stage = try await StartStage(), new = stage.new, (photo, start) = (Gate(), Gate())
        #expect(new.longestSending == nil)
        await stage.choose(Self.one, Self.two)
        #expect(new.sending == nil && new.longestSending == "Sending photo 2 of 2" && new.keepOpen == nil)
        await stage.line.before("POST attachments") {}
        await stage.line.before("POST attachments") { await photo.wait() }
        await stage.line.before("POST sessions") { await start.wait() }
        let starting = Task { await new.startInSight() }
        try await eventually("the second one") { await photo.isWaitedFor }
        #expect(new.sending == "Sending photo 2 of 2" && new.keepOpen == "Keep the app open. Your fingerprint comes after the last photo.")
        #expect(new.isBusy && !new.canStart && stage.read.reasons.isEmpty)
        await photo.open()
        try await eventually("it is out") { await start.isWaitedFor }
        #expect(new.sending == nil && new.keepOpen != nil)
        // It is out, so there is nothing to stop.
        new.stopPhotos()
        await start.open()
        #expect(await starting.value != nil)
        #expect(new.keepOpen == nil)
        await stage.app.end()
    }

    /// Somebody can choose another model for that provider while a photo goes up, so who gets the chat is asked for after that. The number for the
    /// signature is good for a short time only, and it comes last.
    @Test func whoGetsItIsReadAgainAfterThem() async throws {
        let stage = try await StartStage(on: StartStage.llama), new = stage.new, gate = Gate()
        await stage.choose(Self.one)
        try await stage.readPage()
        await stage.line.before("POST attachments") { await gate.wait() }
        let starting = Task { await new.start() }
        try await eventually("on its way") { await gate.isWaitedFor }
        #expect(new.page?.isBusy == true && new.page?.isRead == true && stage.read.reasons.isEmpty)
        let looks = await stage.host.requests.count { $0 == "GET /machine" }
        await gate.open()
        // What was read before them counts after them.
        #expect(await starting.value != nil)
        #expect(await stage.host.requests.count { $0 == "GET /machine" } == looks + 1 && stage.read.reasons.count == 1)
        #expect(await stage.requests() == ["photo", "number", "start"])
        await stage.app.end()
    }

    @Test func itIsAnotherOneByThen() async throws {
        let stage = try await StartStage(on: StartStage.llama), new = stage.new
        await stage.choose(Self.one)
        try await stage.readPage()
        await stage.line.after("POST attachments") { [host = stage.host] in
            await host.set(providers: [StartStage.Provider("pc", ["llama"], address: "three", sees: ["llama": true])])
        }
        #expect(await new.start() == nil)
        #expect(new.page?.note == "The settings on Studio changed. Read this once more." && new.page?.canSign == false && stage.read.reasons.isEmpty)
        #expect(await stage.requests() == ["photo"])
        await stage.app.end()
    }

    /// The agent would get a sentence in the place of each photo.
    @Test(arguments: [StartStage.llama, StartStage.qwen]) func theModelSeesNoneByThen(backend: String) async throws {
        let stage = try await StartStage(on: backend), new = stage.new
        await stage.choose(Self.one)
        if backend == StartStage.llama { try await stage.readPage() }
        let name = backend == StartStage.llama ? "llama" : "qwen"
        await stage.line.after("POST attachments") { [host = stage.host, machine = stage.machine] in
            await host.set(providers: [
                StartStage.Provider("pc", ["llama"], address: "two", sees: ["llama": false]),
                StartStage.Provider("studio", ["qwen"], address: "one", isHere: true, sees: ["qwen": false]),
            ])
            _ = await machine.readOffer()
        }
        #expect(await new.startInSight() == nil)
        #expect(new.page == nil && new.problem == nil && !new.canStart && !new.isBusy)
        #expect(new.photoNotice == "\(name) cannot see photos. Choose another model, or take the photos out.")
        #expect(await stage.requests() == ["photo"] && stage.read.reasons.isEmpty)
        await stage.app.end()
    }

    // MARK: Once more

    /// It is the same start, with the same photos under the same names, so the computer makes one session of both.
    @Test func aLostAnswerAndASecondTap() async throws {
        let stage = try await StartStage(), new = stage.new
        await stage.choose(Self.one, Self.two)
        await stage.line.after("POST sessions", Self.lose)
        #expect(await new.startInSight() == nil)
        #expect(new.problem?.hasSuffix("The session may have started all the same. Check the list of sessions.") == true)
        #expect(await new.startInSight() != nil)
        let starts = try await stage.starts
        try #require(starts.count == 2)
        #expect(starts[0] == starts[1])
        #expect(await stage.requests() == ["photo", "photo", "number", "start", "number", "start"])
        #expect(try await stage.sessions() == 1)
        await stage.app.end()
    }

    @Test func otherPhotosAreAnotherStart() async throws {
        let stage = try await StartStage(), new = stage.new
        await stage.choose(Self.one, Self.two)
        await stage.line.before("POST sessions", Self.lose)
        #expect(await new.startInSight() == nil)
        new.tray.remove(new.tray.items[1].id)
        #expect(await new.startInSight() != nil)
        #expect(await stage.requests().count { $0 == "photo" } == 2)
        let starts = try await stage.starts
        #expect(starts.map(\.prompt.photos.count) == [1])
        await stage.app.end()
    }

    /// monadd can keep that refusal for the id, so the next one has another. It looks for the message first, so no earlier try has made a session.
    @Test(arguments: [false, true]) func onePhotoIsNotThereAnyMore(hasPage: Bool) async throws {
        let stage = try await StartStage(on: hasPage ? StartStage.llama : StartStage.claude), new = stage.new
        await stage.choose(Self.one, Self.two)
        if hasPage { try await stage.readPage() }
        await stage.line.before("POST sessions", Self.lose)
        #expect(await new.startInSight() == nil)
        await stage.line.before("POST sessions") { [host = stage.host] in await host.forget(photo: Self.two.sha256) }
        if hasPage { try await stage.readPage() }
        #expect(await new.startInSight() == nil)
        let words = "A photo was not on Studio any more, so nothing was started. Tap Start again."
        #expect((hasPage ? new.page?.note : new.problem) == words && (new.page != nil) == hasPage)
        if hasPage {
            new.saw(.whole, of: try #require(new.page).id)
            try await eventually("read again") { new.page?.canSign == true }
        }
        #expect(await new.startInSight() != nil)
        let ids = try await stage.starts.map(\.prompt.id)
        try #require(ids.count == 2)
        #expect(ids[0] != ids[1])
        // It cannot know which one went.
        #expect(await stage.requests().count { $0 == "photo" } == 4)
        #expect(try await stage.sessions() == 1)
        await stage.app.end()
    }

    // MARK: It does not go on

    @Test(arguments: [false, true]) func stop(hasPage: Bool) async throws {
        let stage = try await StartStage(on: hasPage ? StartStage.llama : StartStage.claude), new = stage.new, gate = Gate()
        await stage.choose(Self.one, Self.two, Self.three)
        if hasPage { try await stage.readPage() }
        // There is nothing to stop yet.
        new.stopPhotos()
        await stage.line.before("POST attachments") {}
        await stage.line.before("POST attachments") { await gate.wait() }
        let starting = Task { await new.startInSight() }
        try await eventually("the second one") { await gate.isWaitedFor }
        new.stopPhotos()
        // At once, and that one is still on its way.
        #expect(await starting.value == nil)
        #expect(await gate.isWaitedFor)
        let stays = "2 photos may be on Studio already and stay there until their room is needed."
        #expect((hasPage ? new.page?.note : new.problem) == "Stopped. Nothing was started. \(stays)")
        #expect(!new.isBusy && new.onItsWay == nil && new.keepOpen == nil && new.tray.items.count == 3 && new.text == "What is this?")
        #expect(new.page?.isBusy == (hasPage ? false : nil) && new.page?.canSign == (hasPage ? false : nil))
        if hasPage {
            new.saw(.whole, of: try #require(new.page).id)
            try await eventually("read again") { new.page?.canSign == true }
        }
        // The next start waits for that one too, and no photo goes there twice.
        let again = Task { await new.startInSight() }
        try await eventually("the second one") { new.onItsWay?.number == 2 }
        #expect(await stage.host.requests.contains("POST /sessions") == false)
        await gate.open()
        #expect(await again.value != nil)
        #expect(await stage.requests() == ["photo", "photo", "photo", "number", "start"])
        await stage.app.end()
    }

    /// The last photo can arrive in the very moment of that tap. Wherever the tap falls: while the button is there, it counts.
    @Test(arguments: 0..<8) func stopWhileTheLastOneArrives(later: Int) async throws {
        let stage = try await StartStage(), new = stage.new
        await stage.choose(Self.one)
        let starting = Task { await new.startInSight() }
        while !stage.machine.photos.isThere(Self.one.sha256) { await Task.yield() }
        for _ in 0..<later { await Task.yield() }
        // Its answer comes from another thread, and is there before the tap this way, unread.
        usleep(5000)
        let isInTime = new.sending != nil
        new.stopPhotos()
        #expect(await (starting.value == nil) == isInTime)
        #expect(await stage.requests() == (isInTime ? ["photo"] : ["photo", "number", "start"]))
        if isInTime { #expect(new.problem == "Stopped. Nothing was started. \(Self.oneStays)") }
        await stage.app.end()
    }

    @Test(arguments: ["broken", "slow", "away", "left", "locked", "refused"], [false, true]) func whyNothingStarted(what: String, hasPage: Bool) async throws {
        let lock = PhoneLock()
        let stage = try await StartStage(on: hasPage ? StartStage.llama : StartStage.claude, lock: lock)
        let new = stage.new, gate = Gate(), words: String
        await stage.choose(Self.one)
        if hasPage { try await stage.readPage() }
        switch what {
        case "broken":
            await stage.line.before("POST attachments", times: 2, Self.lose)
            words = "Nothing was started: a photo did not get through. The connection broke."
        case "slow":
            await stage.host.set(isSlow: true)
            words = "Nothing was started: this connection is too slow for photos now. Each has 30 seconds."
        case "away":
            await stage.line.before("POST attachments") { throw URLError(.cannotConnectToHost) }
            words = "Nothing was started: a photo did not get through. Studio cannot be reached. Is it awake, and is Tailscale on here and there?"
        case "left":
            await stage.line.before("POST attachments", times: 2) { await gate.wait(); throw URLError(.networkConnectionLost) }
            words = "Nothing was started: a photo did not get through, because the app was not open."
        case "locked":
            lock.set(.locked)
            words = "Nothing was started, because this phone is locked. Unlock it and try again."
        default:
            await stage.host.refuse("POST /attachments", 415, "attachment_refused")
            words = "Nothing was started: a photo did not get through. \(FakeMachine.sentence(of: "attachment_refused"))"
        }
        let starting = Task { await new.startInSight() }
        if what == "left" {
            try await eventually("on its way") { await gate.isWaitedFor }
            await stage.app.becomeInactive()
            await gate.open()
        }
        #expect(await starting.value == nil)
        // Where another tap brings the same, it stands on the sheet.
        let isOnPage = hasPage && what != "refused"
        #expect((isOnPage ? new.page?.note : new.problem) == words && (new.page != nil) == isOnPage)
        #expect(!new.isBusy && new.tray.items.count == 1 && stage.read.reasons.isEmpty)
        #expect(await stage.requests().contains("start") == false)
        await stage.app.end()
    }

    /// Once the photo is there, a phone that is locked says no more that nothing was sent. With a page it is asked once more who gets the chat, and that
    /// is where the lock shows then.
    @Test(arguments: [false, true]) func lockedAfterThem(hasPage: Bool) async throws {
        let lock = PhoneLock()
        let stage = try await StartStage(on: hasPage ? StartStage.llama : StartStage.claude, lock: lock), new = stage.new
        await stage.choose(Self.one)
        if hasPage { try await stage.readPage() }
        await stage.line.after("POST attachments") { lock.set(.locked) }
        #expect(await new.startInSight() == nil)
        #expect((hasPage ? new.page?.note : new.problem) == "Nothing was started, because this phone is locked. Unlock it and try again.")
        #expect(await !stage.requests().contains("start"))
        await stage.app.end()
    }

    /// An earlier start in doubt is named with everything that is said after it.
    @Test func anEarlierTryIsNotForgotten() async throws {
        let stage = try await StartStage(), new = stage.new
        await stage.line.after("POST sessions", Self.lose)
        #expect(await new.startInSight() == nil)
        await stage.choose(Self.one)
        await stage.line.before("POST attachments", times: 2, Self.lose)
        #expect(await new.startInSight() == nil)
        #expect(new.problem == "Nothing was started: a photo did not get through. The connection broke.\n\(Self.earlier)")
        await stage.app.end()
    }

    // MARK: Who may be asked for a finger

    /// Minutes can lie between the tap and the finger. Without a photo it comes at once, and nothing asks for that.
    @Test(arguments: ["covered", "gone", "left"], [false, true]) func noFingerWhileItIsOutOfSight(what: String, hasPage: Bool) async throws {
        let stage = try await StartStage(on: hasPage ? StartStage.llama : StartStage.claude), new = stage.new
        await stage.choose(Self.one)
        if hasPage { try await stage.readPage() }
        stage.app.lock.isBack()
        await stage.line.after("POST attachments") { [app = stage.app] in
            await MainActor.run {
                switch what {
                case "covered": app.lock.stepsBack()
                case "gone": new.disappeared()
                default: break
                }
            }
            if what == "left" { await app.becomeInactive() }
        }
        #expect(await new.startInSight() == nil)
        let words = "Nothing was started, because something else was on screen. Tap Start again."
        #expect((hasPage ? new.page?.note : new.problem) == words)
        #expect(stage.read.reasons.isEmpty)
        #expect(await stage.requests() == ["photo", "number"])
        switch what {
        case "covered": stage.app.lock.isBack()
        case "gone": new.appeared()
        default:
            await stage.app.becomeActive()
            try await eventually("online") { stage.machine.reach == .online }
        }
        if hasPage {
            new.saw(.whole, of: try #require(new.page).id)
            try await eventually("read again") { new.page?.canSign == true }
        }
        #expect(await new.startInSight() != nil)
        #expect(await stage.requests() == ["photo", "number", "number", "start"] && stage.read.reasons.count == 1)
        await stage.app.end()
    }

    /// After folding the new screen is there before the old one goes.
    @Test func anotherScreenShowsItByThen() async throws {
        let stage = try await StartStage(), new = stage.new
        await stage.choose(Self.one)
        await stage.line.after("POST attachments") {
            await MainActor.run {
                new.appeared()
                new.disappeared()
            }
        }
        #expect(await new.startInSight() != nil)
        await stage.app.end()
    }

    /// The photos are there by then, so nobody may read that nothing was sent.
    @Test func aFingerThatIsTakenAway() async throws {
        let stage = try await StartStage(), new = stage.new
        await stage.choose(Self.one)
        stage.read.isRefused = true
        #expect(await new.startInSight() == nil)
        #expect(new.problem == "Not confirmed, so nothing was started. If Face ID or Touch ID was changed on this phone, pair it with Studio again.")
        #expect(await stage.requests() == ["photo", "number"])
        // An earlier try can have started one, and that counts more.
        stage.read.isRefused = false
        await stage.line.after("POST sessions", Self.lose)
        #expect(await new.startInSight() == nil)
        stage.read.isRefused = true
        #expect(await new.startInSight() == nil)
        #expect(new.problem == "Not confirmed. This try was not sent, but an earlier one may have started a session. Check the list of sessions.")
        await stage.app.end()
    }

    /// What was read on a page or on the sheet is still asked for, as without photos.
    @Test func aPageThatIsNotReadAnyMore() async throws {
        let stage = try await StartStage(on: StartStage.llama), new = stage.new
        await stage.choose(Self.one)
        try await stage.readPage()
        let page = try #require(new.page).id
        // As when the phone is folded: its lines break elsewhere.
        await stage.line.after("POST attachments") { await MainActor.run { new.saw(Reading(), of: page) } }
        #expect(await new.start() == nil)
        #expect(stage.read.reasons.isEmpty && new.page?.note?.hasPrefix("Not confirmed") == true)
        #expect(await stage.requests() == ["photo", "number"])
        await stage.app.end()
    }

    // MARK: The sheet

    /// They are for a message and not for a computer. Whether they can go is judged anew.
    @Test func anotherComputerKeepsThem() async throws {
        let (tower, attic) = (FakeMachine(name: "Tower"), FakeMachine(name: "Attic"))
        await tower.set(takesPhotos: true)
        let stage = try await StartStage(others: [tower, attic]), new = stage.new, photo = try Photo.square(4, grey: 0.5)
        await stage.choose(photo)
        new.machine = stage.app.machine(attic.id)
        await new.load()
        #expect(new.photoOffer == .none && new.whyNoMore == nil && !new.canStart && new.tray.items.count == 1)
        #expect(new.photoNotice == "monad on Attic is too old for photos. Choose another computer, or take the photos out.")
        new.machine = stage.app.machine(tower.id)
        await new.load()
        #expect(new.photoOffer == .open && new.photoNotice == nil && new.canStart)
        // It is not there yet, so its tile is drawn from what is here.
        #expect(try await new.photo(photo.sha256, longest: PhotoShelf.tile, isFirst: false).width == 4)
        #expect(new.readyPhoto(photo.sha256, longest: PhotoShelf.tile) != nil)
        #expect(await new.startInSight()?.machineId == tower.id)
        #expect(await tower.requests.filter { $0.contains("attachments") } == ["POST /attachments"])
        #expect(await stage.host.requests.contains("POST /attachments") == false)
        await stage.app.end()
    }

    @Test func aComputerThatIsTooOld() async throws {
        let stage = try await StartStage(), new = stage.new
        await stage.choose(Self.one)
        await stage.host.set(takesPhotos: false)
        await stage.machine.refresh()
        // Where there is no other computer nobody is sent to one.
        #expect(new.photoNotice == "monad on Studio is too old for photos. Update it, or take the photos out." && !new.canStart)
        await stage.app.end()
    }

    @Test func whichModelSees() async throws {
        let stage = try await StartStage(), new = stage.new
        #expect(new.photoOffer == .open && new.whyNoMore == nil)
        try stage.choose(StartStage.blind)
        #expect(new.photoOffer == .off(.blind) && new.whyNoMore == "blind cannot see photos. Choose another model.")
        try stage.choose("native:pc/mute")
        #expect(new.photoOffer == .off(.notKnown) && new.whyNoMore == "Studio does not know whether mute can see photos. Choose another model.")
        #expect(new.canStart && new.photoNotice == nil)
        new.tray.asksWhy = true
        #expect(new.photoNotice == new.whyNoMore)
        // They stay where they cannot go, and only then that keeps the session from starting.
        await stage.choose(Self.one)
        #expect(!new.canStart && new.photoNotice == "Studio does not know whether mute can see photos. Choose another model, or take the photos out.")
        #expect(await new.startInSight() == nil)
        try stage.choose(StartStage.qwen)
        #expect(new.canStart && new.photoNotice == nil && new.tray.items.count == 1)
        new.model = nil
        #expect(new.photoOffer == .off(.noModel) && new.photoNotice == "Choose a model first. Not every model can see photos.")
        #expect(await stage.requests().isEmpty)
        await stage.app.end()
    }

    /// Of a backend whose models differ, the model says it. As with opencode.
    @Test func theModelCountsBeforeWhatRunsIt() async throws {
        let stage = try await StartStage(), new = stage.new
        let models: JSONValue = [["id": "opus", "name": "Opus", "seesPictures": false], ["id": "sonnet", "name": "Sonnet"]]
        await stage.host.set(backends: [
            ["id": "claude-acp", "name": "Claude", "state": "ready", "version": "2.1.341", "receiver": FakeMachine.receiver(of: "Anthropic"), "seesPictures": true, "models": models],
        ])
        await stage.machine.refresh()
        new.model = new.models.first { $0.name == "Opus" }
        #expect(new.photoOffer == .off(.blind))
        new.model = new.models.first { $0.name == "Sonnet" }
        #expect(new.photoOffer == .open)
        await stage.app.end()
    }

    @Test func aComputerThatHasSaidNothing() async throws {
        let host = FakeMachine(name: "Studio"), key = SoftwareKey(), app = AppModel(environment([host]))
        try await app.add(host.device(named: "Duo", key: key), name: host.name, key: key)
        let new = NewSessionModel(app)
        #expect(new.photoOffer == .off(.notSaid) && new.whyNoMore == "Studio has not said yet whether it takes photos.")
        await app.end()
    }

    /// Somebody can look only at what is made, and that alone is signed.
    @Test func whatIsNotMadeYetDoesNotStart() async throws {
        let stage = try await StartStage(), new = stage.new, gate = Gate()
        new.addPhotos([{ .tiny(1) }, { await gate.wait(); return .tiny(2) }])
        try await eventually("it loads") { await gate.isWaitedFor }
        #expect(new.tray.making == 1 && !new.canStart)
        #expect(await new.startInSight() == nil)
        await gate.open()
        try await eventually("made") { new.tray.making == 0 }
        #expect(new.canStart && Set(new.chosenPhotos.keys) == [Self.one.sha256, Self.two.sha256])
        // What was taken out has no bytes here any more.
        new.tray.remove(new.tray.items[0].id)
        #expect(Set(new.chosenPhotos.keys) == [Self.two.sha256])
        for number in UInt8(3)...6 { await stage.choose(.tiny(number)) }
        #expect(new.tray.room == 0 && new.whyNoMore == "A message has at most 5 photos." && new.canStart)
        await stage.app.end()
    }

    /// The refusal is of what the message begins with, and it is another message with a photo.
    @Test func aRefusedCommandIsForgottenWithAPhoto() async throws {
        let stage = try await StartStage(), new = stage.new
        await stage.host.refuse("POST /sessions", 400, "command_refused")
        #expect(await new.startInSight() == nil)
        #expect(new.problem != nil)
        await stage.choose(Self.one)
        #expect(new.problem == nil)
        await stage.app.end()
    }
}
