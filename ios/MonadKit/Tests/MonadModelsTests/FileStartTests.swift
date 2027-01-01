import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// A session that begins with text files. What holds for photos holds for them, except that every model reads them, and not every computer takes them.
@MainActor @Suite(.timeLimit(.minutes(1))) struct FileStartTests {
    private static let one = Photo.tiny(1)
    private nonisolated static let (logWords, notesWords) = ("error: it broke", "one\ntwo")
    private static let (log, notes) = (FileLoad.text("build.log", logWords), FileLoad.text("notes.txt", notesWords))
    private nonisolated static func hash(_ words: String) throws -> String { try #require(TextFile(Data(words.utf8))).sha256 }
    private static let lose: Line.Event = { throw URLError(.networkConnectionLost) }

    // MARK: What goes out

    @Test func theyGoBeforeTheirSession() async throws {
        let stage = try await StartStage(takesFiles: true), new = stage.new, log = try Self.hash(Self.logWords)
        await stage.choose(files: Self.notes)
        await stage.choose(Self.one)
        await stage.choose(files: Self.log)
        #expect(new.canStart && new.photoNotice == nil && new.file(log) == KnownFile(size: 15) && new.file(Self.one.sha256) == nil)
        #expect(await new.startInSight() != nil)
        #expect(await stage.requests() == ["photo", "photo", "photo", "number", "start"] && stage.read.reasons.count == 1)
        let prompt = try #require(try await stage.starts.first?.prompt)
        let named = [
            Attachment(sha256: try Self.hash(Self.notesWords), name: "notes.txt"), Attachment(sha256: Self.one.sha256, name: "Photo 1.jpg"),
            Attachment(sha256: log, name: "build.log"),
        ]
        #expect(prompt.text == "What is this?" && prompt.photos == named)
        #expect(!new.isBusy && new.keepOpen == nil && new.problem == nil)
        await stage.app.end()
    }

    @Test func aFileAloneIsEnough() async throws {
        let stage = try await StartStage(takesFiles: true), new = stage.new
        new.text = " \n"
        #expect(!new.canStart)
        await stage.choose(files: Self.log)
        #expect(new.canStart)
        #expect(await new.startInSight() != nil)
        #expect(try await stage.starts.map(\.prompt.text) == [""])
        await stage.app.end()
    }

    @Test(arguments: [(false, "file"), (true, "photo or file")]) func whichIsOnItsWay(hasPhoto: Bool, what: String) async throws {
        let stage = try await StartStage(takesFiles: true), new = stage.new, gate = Gate()
        if hasPhoto { await stage.choose(Self.one) } else { await stage.choose(files: Self.notes) }
        await stage.choose(files: Self.log)
        #expect(new.longestSending == "Sending \(what) 2 of 2")
        await stage.line.before("POST attachments") {}
        await stage.line.before("POST attachments") { await gate.wait() }
        let starting = Task { await new.startInSight() }
        try await eventually("the second one") { await gate.isWaitedFor }
        #expect(new.sending == "Sending \(what) 2 of 2" && new.keepOpen == "Keep the app open. Your fingerprint comes after the last \(what).")
        await gate.open()
        #expect(await starting.value != nil)
        await stage.app.end()
    }

    /// It is the same start, with the same files under the same names, so the computer makes one session of both.
    @Test func aLostAnswerAndASecondTap() async throws {
        let stage = try await StartStage(takesFiles: true), new = stage.new
        await stage.choose(files: Self.log)
        await stage.choose(Self.one)
        await stage.line.after("POST sessions", Self.lose)
        #expect(await new.startInSight() == nil)
        #expect(await new.startInSight() != nil)
        let starts = try await stage.starts
        try #require(starts.count == 2)
        #expect(starts[0] == starts[1] && starts[0].prompt.photos.map(\.name) == ["build.log", "Photo 1.jpg"])
        #expect(await stage.requests() == ["photo", "photo", "number", "start", "number", "start"])
        #expect(try await stage.sessions() == 1)
        await stage.app.end()
    }

    /// The card on the sheet says how a file begins, before anything went to the computer.
    @Test func whatACardShows() async throws {
        let stage = try await StartStage(takesFiles: true), new = stage.new, sha256 = try Self.hash(Self.notesWords)
        await stage.choose(files: Self.notes)
        #expect(new.readyText(sha256) == nil)
        #expect(try await new.text(sha256, isFirst: false).beginning == ["one", "two"])
        #expect(new.readyText(sha256)?.beginning == ["one", "two"])
        #expect(await stage.requests().isEmpty)
        await stage.app.end()
    }

    // MARK: What goes wrong

    @Test(arguments: ["slow", "file", "photo"]) func whyNothingStarted(what: String) async throws {
        let stage = try await StartStage(takesFiles: true), new = stage.new, words: String
        switch what {
        case "slow":
            await stage.host.set(isSlow: true)
            words = "this connection is too slow for files now. Each has 30 seconds."
        case "file":
            await stage.choose(Self.one)
            words = "a file did not get through. The connection broke."
        default: words = "a photo did not get through. The connection broke."
        }
        await stage.choose(files: Self.log)
        if what == "photo" { await stage.choose(Self.one) }
        if what != "slow" {
            await stage.line.before("POST attachments") {}
            await stage.line.before("POST attachments", times: 2, Self.lose)
        }
        #expect(await new.startInSight() == nil)
        #expect(new.problem == "Nothing was started: \(words)" && stage.read.reasons.isEmpty)
        #expect(await stage.requests().contains("start") == false)
        await stage.app.end()
    }

    /// Room can be needed on the computer until the start is there. `isAlone`: the message has only a file.
    @Test(arguments: [false, true]) func oneIsNotThereAnyMore(isAlone: Bool) async throws {
        let stage = try await StartStage(takesFiles: true), new = stage.new, sha256 = try Self.hash(Self.logWords)
        await stage.choose(files: Self.log)
        if !isAlone { await stage.choose(Self.one) }
        await stage.line.before("POST sessions") { [host = stage.host] in await host.forget(photo: sha256) }
        #expect(await new.startInSight() == nil)
        #expect(new.problem == "A \(isAlone ? "file" : "photo or file") was not on Studio any more, so nothing was started. Tap Start again.")
        #expect(await new.startInSight() != nil)
        #expect(await stage.requests().count { $0 == "photo" } == (isAlone ? 2 : 4))
        #expect(try await stage.sessions() == 1)
        await stage.app.end()
    }

    @Test func stop() async throws {
        let stage = try await StartStage(takesFiles: true), new = stage.new, gate = Gate()
        await stage.choose(Self.one)
        await stage.choose(files: Self.log)
        await stage.line.before("POST attachments") {}
        await stage.line.before("POST attachments") { await gate.wait() }
        let starting = Task { await new.startInSight() }
        try await eventually("the second one") { await gate.isWaitedFor }
        new.stopPhotos()
        #expect(await starting.value == nil)
        #expect(new.problem == "Stopped. Nothing was started. 1 photo and 1 file may be on Studio already and stay there until their room is needed.")
        #expect(new.tray.things == Things(photos: 1, files: 1))
        await gate.open()
        #expect(await new.startInSight() != nil)
        #expect(await stage.requests() == ["photo", "photo", "number", "start"])
        await stage.app.end()
    }

    // MARK: Who gets it

    /// Somebody else has the chat by the time that the file is there. What was read on the page is no yes to that.
    @Test func itIsAnotherOneByThen() async throws {
        let stage = try await StartStage(on: StartStage.llama, takesFiles: true), new = stage.new
        await stage.choose(files: Self.log)
        #expect(new.needsPage)
        try await stage.readPage()
        await stage.line.after("POST attachments") { [host = stage.host] in
            await host.set(providers: [StartStage.Provider("pc", ["llama"], address: "three", sees: ["llama": true])])
        }
        #expect(await new.start() == nil)
        #expect(new.page?.note == "The settings on Studio changed. Read this once more." && new.page?.canSign == false && stage.read.reasons.isEmpty)
        #expect(await stage.requests() == ["photo"])
        await stage.app.end()
    }

    /// Minutes can lie between the tap and the finger.
    @Test func noFingerWhileItIsOutOfSight() async throws {
        let stage = try await StartStage(takesFiles: true), new = stage.new
        await stage.choose(files: Self.log)
        await stage.line.after("POST attachments") { await MainActor.run { new.disappeared() } }
        #expect(await new.startInSight() == nil)
        #expect(new.problem == "Nothing was started, because something else was on screen. Tap Start again." && stage.read.reasons.isEmpty)
        new.appeared()
        #expect(await new.startInSight() != nil)
        #expect(stage.read.reasons.count == 1)
        await stage.app.end()
    }

    // MARK: The sheet

    /// Every model reads files. One that is not chosen yet keeps the session from starting, and says nothing of them.
    @Test func whichModelReads() async throws {
        let stage = try await StartStage(on: StartStage.blind, takesFiles: true), new = stage.new
        await stage.choose(files: Self.log)
        #expect(new.photoOffer == .off(.blind) && new.fileOffer == .open && new.whyNotThese == nil && new.canStart)
        await stage.choose(Self.one)
        #expect(new.photoNotice == "blind cannot see photos. Choose another model, or take the photos out." && !new.canStart)
        new.model = nil
        #expect(new.photoNotice == "Choose a model first. Not every model can see photos.")
        new.tray.remove(try #require(new.tray.items.last).id)
        #expect(new.whyNotThese == nil && new.photoNotice == nil && !new.canStart)
        try stage.choose(StartStage.blind)
        #expect(await new.startInSight() != nil)
        #expect(await stage.requests() == ["photo", "number", "start"])
        await stage.app.end()
    }

    /// The sheet has what keeps them from going in a line of its own, and the rest below it.
    @Test func whatDidNotComeIsSaidAsWell() async throws {
        let stage = try await StartStage(on: StartStage.blind, takesFiles: true), new = stage.new, why = FileWords.why(.noText, "all.zip")
        await stage.choose(files: .miss("one.png", .isPicture), Self.log, .miss("all.zip", .noText))
        #expect(new.whyNotThese == "blind cannot see photos. Choose another model, or take the photos out." && new.otherNotice == why && !new.canStart)
        #expect(new.photoNotice == [new.whyNotThese, why].compactMap(\.self).joined(separator: " "))
        // At another tap on "Photos" it is the same reason, and it stands there once.
        new.tray.asksWhy = true
        #expect(new.otherNotice == why)
        await stage.app.end()
    }

    /// They are for a message and not for a computer. Whether they can go is judged anew.
    @Test func anotherComputerKeepsThem() async throws {
        let tower = FakeMachine(name: "Tower")
        await tower.set(takesPhotos: true)
        let stage = try await StartStage(takesFiles: true, others: [tower]), new = stage.new
        await stage.choose(files: Self.log)
        new.machine = stage.app.machine(tower.id)
        await new.load()
        #expect(new.photoOffer == .open && new.fileOffer == .none && !new.canStart && new.tray.things == .file)
        #expect(new.photoNotice == "monad on Tower is too old for files. Choose another computer, or take the files out.")
        #expect(await new.startInSight() == nil)
        await tower.set(takesFiles: true)
        await stage.app.machine(tower.id)?.refresh()
        #expect(new.photoNotice == nil && new.canStart)
        #expect(await new.startInSight()?.machineId == tower.id)
        #expect(await stage.host.requests.contains("POST /attachments") == false)
        await stage.app.end()
    }

    /// Somebody went back to an older monad while the file was on its way, so nobody is asked for a finger. Where there is no other computer nobody is sent
    /// to one.
    @Test func aComputerThatIsTooOldByThen() async throws {
        let stage = try await StartStage(takesFiles: true), new = stage.new
        await stage.choose(files: Self.log)
        await stage.line.after("POST attachments") { [host = stage.host, machine = stage.machine] in
            await host.set(takesFiles: false)
            await machine.refresh()
        }
        #expect(await new.startInSight() == nil)
        #expect(new.photoNotice == "monad on Studio is too old for files. Update it, or take the files out." && !new.canStart && new.problem == nil)
        #expect(await stage.requests() == ["photo"] && stage.read.reasons.isEmpty)
        await stage.app.end()
    }

    @Test func aComputerThatHasSaidNothing() async throws {
        let host = FakeMachine(name: "Studio"), key = SoftwareKey(), app = AppModel(environment([host]))
        try await app.add(host.device(named: "Duo", key: key), name: host.name, key: key)
        let new = NewSessionModel(app)
        await new.tray.add(files: [Self.log])
        #expect(new.fileOffer == .off(.notSaid) && new.whyNotThese == "Studio has not said yet whether it takes files.")
        await app.end()
    }

    /// A question keeps the session from starting too.
    @Test func whatIsNotReadYetDoesNotStart() async throws {
        let stage = try await StartStage(takesFiles: true), new = stage.new
        await stage.choose(files: .long("build.log"))
        #expect(new.question != nil && !new.canStart)
        #expect(await new.startInSight() == nil)
        new.answer(try #require(new.question), nil)
        #expect(new.tray.isEmpty && new.canStart)
        await stage.choose(files: Self.log)
        await stage.choose(.tiny(1), .tiny(2), .tiny(3), .tiny(4))
        #expect(new.whyNoMore == "A message has at most 5 photos and files." && new.canStart)
        #expect(await stage.requests().isEmpty)
        await stage.app.end()
    }
}
