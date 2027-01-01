import Foundation
import Synchronization
import Testing

@testable import MonadKit
@testable import MonadModels

/// A message with photos on its way: they go to the computer first, and nothing of that is the message.
@MainActor @Suite(.timeLimit(.minutes(1))) struct PhotoOutboxTests {
    private typealias State = ConversationModel.Outgoing.State

    private static let notSent = "This message is not on Studio. It was not sent."
    private static let unsure = State.unsure("Not sure whether it arrived. The answer of Studio did not come through. The connection broke, or it is too slow.")
    private static let broke = State.failed("Not sent: a photo did not get through. The connection broke.")
    private static let notAsked = State.failed("Not sent yet, because it needs your fingerprint.")
    private static let bothMayStay = "2 photos may be on Studio already and stay there until their room is needed."
    private static let (one, two, three) = (Photo.tiny(1), Photo.tiny(2), Photo.tiny(3))

    private static let lose: Line.Event = { throw URLError(.networkConnectionLost) }

    // MARK: On the way

    @Test func theyGoBeforeTheirMessageAndEachOnce() async throws {
        let stage = try await PhotoStage()
        await stage.send("look", Self.two, Self.one)
        #expect(stage.talk.isFieldEmpty && stage.talk.onItsWay == nil)
        try await stage.got("look 2 1")
        await stage.send("and these", Self.one, Self.three)
        try await stage.got("look 2 1", "and these 1 3")
        await stage.send("thanks")
        try await stage.got("look 2 1", "and these 1 3", "thanks")
        #expect(await stage.requests() == ["photo", "photo", "message", "photo", "message", "message"])
        #expect(stage.talk.outbox.isEmpty && stage.talk.problem == nil)
        await stage.end()
    }

    /// Without words they are a message all the same, and one that waits here can be taken back like one that waits for its turn.
    @Test func whichPhotoIsOnItsWay() async throws {
        let stage = try await PhotoStage(), gate = Gate()
        await stage.before(upload: 2) { await gate.wait() }
        #expect(!stage.talk.hasSomething)
        let sending = try await stage.tap("", Self.one, Self.two, Self.three)
        let id = try stage.talk.firstBelow().id
        #expect(stage.talk.onItsWay?.message == id && stage.talk.onItsWay?.count == 3)
        try await eventually("the second one") { await gate.isWaitedFor }
        #expect(stage.talk.onItsWay == PhotoOnItsWay(message: id, number: 2, count: 3) && stage.states == [.waiting(isUnsure: false)])
        #expect(await stage.messages().isEmpty)
        await gate.open()
        await sending.value
        try await stage.got("1 2 3")
        #expect(stage.talk.onItsWay == nil)
        await stage.end()
    }

    /// The one behind it has the words of any message that waits for another.
    @Test(arguments: [false, true]) func whatStandsAtItMeanwhile(signs: Bool) async throws {
        let stage = try await PhotoStage(signs: signs), gate = Gate(), talk = stage.talk
        await stage.before(upload: 2) { await gate.wait() }
        let sending = try await stage.tap("look", Self.one, Self.two)
        talk.draft = "and this"
        let behind = Task { await talk.send() }
        try await eventually("the second one") { await gate.isWaitedFor && talk.outbox.count == 2 }
        let words = "Sending photo 2 of 2. Keep the app open.\(signs ? " Your fingerprint comes after the last one." : "")"
        #expect(talk.outbox.map(talk.sendingPhotos) == [words, nil])
        await gate.open()
        _ = await (sending.value, behind.value)
        #expect(talk.outbox.allSatisfy { talk.sendingPhotos(of: $0) == nil })
        await stage.end()
    }

    @Test func whatStandsAtOneInDoubtMeanwhile() async throws {
        let first = try await PhotoStage(), gate = Gate()
        await first.line.before("POST prompt", Self.lose)
        await first.send("look", Self.one)
        // The next start of the app does not know what is there, so the photo goes once more.
        let stage = try await first.endAndStart(), one = try stage.talk.firstBelow()
        await stage.before(upload: 1) { await gate.wait() }
        let again = Task { await stage.talk.sendAgain(one.id) }
        try await eventually("on its way") { await gate.isWaitedFor }
        #expect(try stage.talk.sendingPhotos(of: stage.talk.firstBelow()) == "Sending the photo. Keep the app open. An earlier try may have arrived.")
        await gate.open()
        await again.value
        try await stage.got("look 1")
        await stage.end()
    }

    /// Somebody can look only at what is chosen, and a photo that is still being made is not.
    @Test func whatIsNotMadeYetIsNotSent() async throws {
        let stage = try await PhotoStage(), gate = Gate()
        stage.talk.draft = "look"
        stage.talk.addPhotos([{ .tiny(1) }, { await gate.wait(); return .tiny(2) }])
        try await eventually("it loads") { await gate.isWaitedFor }
        await stage.talk.send()
        #expect(stage.talk.draft == "look" && stage.talk.outbox.isEmpty && stage.talk.tray.making == 1)
        await gate.open()
        try await eventually("made") { stage.talk.tray.making == 0 }
        await stage.talk.send()
        try await stage.got("look 1 2")
        await stage.end()
    }

    /// The words are the same, and what is said is not.
    @Test func otherPhotosAreAnotherMessage() async throws {
        let stage = try await PhotoStage()
        await stage.host.withhold("event", "queue")
        await stage.line.after("POST prompt", Self.lose)
        await stage.send("", Self.one)
        let old = try #require(await stage.ids().first)
        await stage.host.set(isReachable: false)
        await stage.talk.takeBack(old)
        #expect(stage.talk.tray.attachments.map(\.sha256) == [Self.one.sha256] && stage.talk.takenNotice != nil)
        // The app asks for it once more as soon as the computer is there.
        await stage.host.set(isReachable: true)
        stage.talk.tray.remove(try #require(stage.talk.tray.items.first).id)
        await stage.send("", Self.two)
        #expect(await stage.messages() == ["1", "2"])
        let ids = await stage.ids()
        #expect(ids.count == 2 && ids[0] != ids[1])
        await stage.end()
    }

    /// The person may not want it any more, however long the photos took.
    @Test func fiveMinutesCountFromTheTap() async throws {
        let time = Mutex(Date(timeIntervalSince1970: 0)), gate = Gate()
        let stage = try await PhotoStage(phone: { $0.now = { time.withLock(\.self) } })
        await stage.before(upload: 1) { await gate.wait() }
        let sending = try await stage.tap("look", Self.one)
        try await eventually("on its way") { await gate.isWaitedFor }
        time.withLock { $0 += 301 }
        await gate.open()
        await sending.value
        #expect(stage.states == [.failed("This message is not on Studio. It waited here for more than 5 minutes.")])
        await stage.talk.sendAgain(try stage.talk.firstBelow().id)
        try await stage.got("look 1")
        #expect(await stage.requests() == ["photo", "message"])
        await stage.end()
    }

    /// iOS gives an app some seconds after it was left. A message that nobody signs can use them, with its photos.
    @Test func iOSIsAskedForMoreTimeOnlyWhereNobodySigns() async throws {
        let time = Mutex((begun: 0, over: 0))
        func ask(_ phone: inout AppEnvironment) {
            phone.keepsGoing = {
                time.withLock { $0.begun += 1 }
                return { time.withLock { $0.over += 1 } }
            }
        }
        let stage = try await PhotoStage(phone: ask), gate = Gate()
        await stage.send("thanks")
        #expect(time.withLock(\.begun) == 0)
        await stage.line.before("POST prompt") { await gate.wait() }
        let sending = try await stage.tap("look", Self.one)
        try await eventually("the message is on its way") { await gate.isWaitedFor }
        #expect(time.withLock(\.begun) == 1 && time.withLock(\.over) == 0)
        await gate.open()
        await sending.value
        #expect(time.withLock(\.over) == 1)
        await stage.end()
        let signed = try await PhotoStage(signs: true, phone: ask)
        try await signed.tap("look", Self.one).value
        try await signed.got("look 1")
        #expect(time.withLock(\.begun) == 1)
        await signed.end()
    }

    // MARK: What goes wrong

    /// Nothing of the message went out, so nobody has to look whether it arrived.
    @Test func aLineThatBreaksAtAPhotoLeavesNoDoubt() async throws {
        let stage = try await PhotoStage()
        await stage.before(upload: 2, times: 2, Self.lose)
        await stage.send("look", Self.one, Self.two)
        #expect(stage.states == [Self.broke] && stage.talk.onItsWay == nil)
        #expect(await stage.requests() == ["photo"])
        // Only what is missing.
        await stage.talk.sendAgain(try stage.talk.firstBelow().id)
        try await stage.got("look 1 2")
        #expect(await stage.requests() == ["photo", "photo", "message"])
        await stage.end()
    }

    /// The first try can have arrived, whatever became of the photos of the second one.
    @Test func afterADoubtADoubtStays() async throws {
        let stage = try await PhotoStage()
        await stage.line.before("POST prompt", Self.lose)
        await stage.send("look", Self.one)
        #expect(stage.states == [Self.unsure])
        // The next start of the app does not know what is there.
        let next = try await stage.endAndStart()
        await next.before(upload: 1, times: 2, Self.lose)
        await next.talk.sendAgain(try next.talk.firstBelow().id)
        #expect(next.states == [.unsure("Not sure whether it arrived. This try was not sent: a photo did not get through. The connection broke.")])
        await next.talk.sendAgain(try next.talk.firstBelow().id)
        try await next.got("look 1")
        await next.end()
    }

    @Test(arguments: ["slow", "away", "left", "locked", "locked after it", "refused"]) func whyAPhotoDidNotGetThrough(what: String) async throws {
        let lock = PhoneLock()
        let stage = try await PhotoStage(phone: {
            $0.requestKey = { handle throws(KeyMiss) in PhoneLock.Key(key: try SoftwareRequestKey(handle: handle), lock: lock) }
        })
        let gate = Gate(), words: String
        switch what {
        case "slow":
            await stage.host.set(isSlow: true)
            words = "Not sent: this connection is too slow for photos now. Each has 30 seconds."
        case "away":
            await stage.before(upload: 1) { throw URLError(.cannotConnectToHost) }
            words = "Not sent: a photo did not get through. Studio cannot be reached. Is it awake, and is Tailscale on here and there?"
        case "left":
            await stage.before(upload: 1, times: 2) { await gate.wait(); throw URLError(.networkConnectionLost) }
            words = "Not sent: a photo did not get through, because the app was not open."
        case "locked":
            lock.set(.locked)
            words = "The message was not sent, because this phone is locked. Unlock it and try again."
        case "locked after it":
            // The photo is there, so nobody may read that nothing was sent.
            await stage.line.after("POST attachments") { lock.set(.locked) }
            words = "The message was not sent, because this phone is locked. Unlock it and try again."
        default:
            await stage.host.refuse("POST /attachments", 415, "attachment_refused")
            words = "Not sent: a photo did not get through. \(FakeMachine.sentence(of: "attachment_refused"))"
        }
        let sending = try await stage.tap("look", Self.one)
        if what == "left" {
            try await eventually("on its way") { await gate.isWaitedFor }
            await stage.app.becomeInactive()
            await gate.open()
        }
        await sending.value
        #expect(stage.states == [.failed(words)])
        #expect(await stage.messages().isEmpty)
        // Each of these is said after one try.
        #expect(await stage.uploads() == (["slow", "locked after it", "refused"].contains(what) ? 1 : 0))
        await stage.end()
    }

    /// The computer may need the room, and somebody can delete it there. monadd looks for the message before it looks for the photos, so no earlier try
    /// arrived either.
    @Test(arguments: [false, true]) func aPhotoThatIsNotThereAnyMoreGoesOnceMoreAtATap(isUnsure: Bool) async throws {
        let stage = try await PhotoStage()
        await stage.send("look", Self.one)
        try await stage.got("look 1")
        if isUnsure { await stage.line.before("POST prompt", Self.lose) } else { await stage.host.forget(photo: Self.one.sha256) }
        await stage.send("and now", Self.one)
        if isUnsure {
            #expect(stage.states == [Self.unsure])
            await stage.host.forget(photo: Self.one.sha256)
            await stage.talk.sendAgain(try stage.talk.firstBelow().id)
        }
        #expect(stage.states == [.failed("A photo of this message was not on Studio any more. Tap Again to send it once more.")])
        #expect(await stage.requests() == ["photo", "message", "message"])
        await stage.talk.sendAgain(try stage.talk.firstBelow().id)
        try await stage.got("look 1", "and now 1")
        #expect(await stage.requests() == ["photo", "message", "message", "photo", "message"])
        await stage.end()
    }

    /// Once the computer has a message this phone keeps its photos no more. So one that is taken back later has them only there.
    @Test func aPhotoThatIsNowhere() async throws {
        let first = try await PhotoStage()
        await first.send("first")
        try await first.got("first")
        await first.send("look", Self.one, Self.two)
        #expect(first.states == [.queued])
        await first.talk.takeBack(try first.talk.firstBelow().id)
        #expect(first.talk.tray.items.count == 2)
        let store = first.machine.store
        try await eventually("it is in the field") { try await store.outbox(for: first.session).flatMap(ConversationModel.photos(in:))?.count == 2 }
        let stage = try await first.endAndStart()
        let talk = stage.talk
        #expect(talk.draft == "look" && talk.tray.items.count == 2 && talk.whyNotThese == nil)
        await stage.host.forget(photo: Self.two.sha256)
        await talk.send()
        #expect(
            stage.states == [
                .failed("A photo of this message is neither on Studio nor on this phone any more. Take the message back, take that photo out and choose it again."),
            ])
        await talk.takeBack(try talk.firstBelow().id)
        #expect(talk.draft == "look" && talk.whyNotThese == nil)
        // Its tile finds that out.
        await #expect(throws: PhotoMiss.gone) { _ = try await talk.photo(Self.two.sha256, longest: PhotoShelf.tile, isFirst: false) }
        #expect(talk.tray.items.map(\.isGone) == [false, true])
        #expect(talk.whyNotThese == "A photo is not on Studio any more. Take it out, or choose it again." && talk.photoNotice == talk.whyNotThese)
        await talk.send()
        #expect(talk.outbox.isEmpty && talk.draft == "look")
        await stage.choose(Self.two)
        #expect(talk.whyNotThese == nil && talk.tray.items.count == 2)
        await talk.send()
        try await eventually("sent") { await stage.requests().suffix(3) == ["message", "photo", "message"] }
        await stage.end()
    }

    @Test func anAnswerThatIsLostMakesNoSecondOne() async throws {
        let stage = try await PhotoStage()
        await stage.host.loseAnswer(to: "POST /sessions/*/prompt")
        await stage.host.withhold("event")
        await stage.send("look", Self.one)
        #expect(stage.states == [Self.unsure])
        await stage.talk.sendAgain(try stage.talk.firstBelow().id)
        #expect(await stage.messages() == ["look 1"])
        #expect(await stage.requests() == ["photo", "message", "message"])
        await stage.end()
    }

    // MARK: Taken back, and stopped

    /// It is taken back and stays below the conversation, because something else is in the field. Nobody may think that its photos are nowhere.
    @Test func whatIsTakenBackInVainSaysWhereItsPhotosAre() async throws {
        let stage = try await PhotoStage(), gate = Gate()
        await stage.before(upload: 2) { await gate.wait() }
        let sending = try await stage.tap("look", Self.one, Self.two)
        try await eventually("the second one") { await gate.isWaitedFor }
        stage.talk.draft = "x"
        await stage.talk.takeBack(try stage.talk.firstBelow().id)
        #expect(stage.states == [.failed("This message is not on Studio. \(Self.bothMayStay)")])
        #expect(stage.talk.draft == "x" && stage.talk.tray.isEmpty)
        await gate.open()
        await sending.value
        await stage.end()
    }

    @Test func whatIsTakenBackIsInTheFieldWithItsPhotos() async throws {
        let stage = try await PhotoStage(), gate = Gate()
        await stage.before(upload: 2) { await gate.wait() }
        let sending = try await stage.tap("look", Self.one, Self.two)
        try await eventually("the second one") { await gate.isWaitedFor }
        await stage.talk.takeBack(try stage.talk.firstBelow().id)
        #expect(stage.talk.draft == "look" && stage.talk.tray.attachments.map(\.sha256) == [Self.one.sha256, Self.two.sha256])
        #expect(stage.talk.outbox.isEmpty && stage.talk.onItsWay == nil && stage.talk.takenNotice == nil)
        // The second one can be there too: only its answer is not here.
        #expect(stage.talk.photoNotice == Self.bothMayStay)
        await gate.open()
        await sending.value
        #expect(await stage.messages().isEmpty)
        #expect(stage.talk.draft == "look" && stage.talk.outbox.isEmpty)
        #expect(try await stage.kept(Self.one, Self.two) == [Self.one, Self.two])
        await stage.end()
    }

    /// This phone keeps them no more once the computer has the message, and the tiles in the field have to show something.
    @Test func whatIsTakenBackLaterIsSeenFromTheComputer() async throws {
        let stage = try await PhotoStage(), photo = try Photo.square(30, grey: 0.5)
        await stage.send("first")
        try await stage.got("first")
        await stage.send("look", photo)
        await stage.talk.takeBack(try stage.talk.firstBelow().id)
        #expect(stage.talk.tray.attachments.map(\.sha256) == [photo.sha256])
        let store = stage.machine.store
        try await eventually("the field is kept") { try await store.outbox(for: stage.session).flatMap(ConversationModel.photos(in:)) == [photo.sha256] }
        #expect(try await stage.kept(photo).isEmpty)
        let next = try await stage.endAndStart()
        #expect(next.talk.readyPhoto(photo.sha256, longest: PhotoShelf.tile) == nil)
        #expect(try await next.talk.photo(photo.sha256, longest: PhotoShelf.tile, isFirst: false).width == 30)
        #expect(next.talk.readyPhoto(photo.sha256, longest: PhotoShelf.tile) != nil && next.talk.whyNotThese == nil)
        #expect(await stage.host.requests.count { $0 == "POST /attachments/read" } == 1)
        // It is known by that to be there, so it does not go there once more.
        await next.talk.send()
        try await eventually("sent") { await next.requests().suffix(2) == ["message", "message"] }
        await next.end()
    }

    /// The old try ends by itself, and may take none of what the new one says.
    @Test func whatIsSentWhileAnOldTryEndsSaysHowFarItIs() async throws {
        let stage = try await PhotoStage(), (old, new) = (Gate(), Gate())
        await stage.before(upload: 1) { await old.wait() }
        await stage.line.before("POST attachments") { await new.wait() }
        let first = try await stage.tap("look", Self.one)
        try await eventually("on its way") { await old.isWaitedFor }
        await stage.talk.takeBack(try stage.talk.firstBelow().id)
        stage.talk.tray.remove(try #require(stage.talk.tray.items.first).id)
        let second = try await stage.tap("this one", Self.two)
        try await eventually("the new one is on its way") { await new.isWaitedFor }
        let now = PhotoOnItsWay(message: try stage.talk.firstBelow().id, number: 1, count: 1)
        #expect(stage.talk.onItsWay == now)
        await old.open()
        await first.value
        #expect(stage.talk.onItsWay == now)
        await new.open()
        await second.value
        try await stage.got("this one 2")
        await stage.end()
    }

    @Test func aStopKeepsItHere() async throws {
        let stage = try await PhotoStage(), gate = Gate()
        await stage.before(upload: 2) { await gate.wait() }
        let sending = try await stage.tap("look", Self.one, Self.two)
        try await eventually("the second one") { await gate.isWaitedFor }
        await stage.talk.stop()
        #expect(stage.states == [.failed("\(Self.notSent) \(Self.bothMayStay)")] && stage.talk.onItsWay == nil)
        await gate.open()
        await sending.value
        #expect(await stage.messages().isEmpty)
        #expect(stage.states == [.failed("\(Self.notSent) \(Self.bothMayStay)")])
        await stage.talk.sendAgain(try stage.talk.firstBelow().id)
        try await stage.got("look 1 2")
        #expect(await stage.uploads() == 2)
        await stage.end()
    }

    // MARK: After the app ended

    @Test func anEndBeforeTheMessageLeavesNoDoubt() async throws {
        let stage = try await PhotoStage(), gate = Gate()
        await stage.before(upload: 2) { await gate.wait() }
        let sending = try await stage.tap("look", Self.one, Self.two)
        try await eventually("the second one") { await gate.isWaitedFor }
        let next = try await stage.endAndStart()
        #expect(next.states == [.failed(Self.notSent)] && next.talk.isFieldEmpty)
        #expect(try await next.kept(Self.one, Self.two) == [Self.one, Self.two])
        await gate.open()
        await sending.value
        #expect(await next.messages().isEmpty)
        await next.talk.sendAgain(try next.talk.firstBelow().id)
        try await next.got("look 1 2")
        await next.end()
    }

    /// Whoever starts the app after it ended must not read that a message was not sent which can have arrived. So the disk has to say it before that goes out.
    @Test func nothingGoesOutBeforeTheDiskSaysSo() async throws {
        let stage = try await PhotoStage(), store = stage.machine.store, still = StillStore(), isOut = Mutex(false)
        defer { still.goOn() }
        await stage.line.after("POST attachments") { await still.stop(store) }
        await stage.line.before("POST prompt") { isOut.withLock { $0 = true } }
        let sending = try await stage.tap("look", Self.one)
        try await eventually("its turn") { stage.states == [.sending] }
        // It would be out long before that.
        for _ in 0..<100 { try await Task.sleep(for: .milliseconds(1)) }
        #expect(!isOut.withLock { $0 })
        still.goOn()
        await sending.value
        #expect(isOut.withLock { $0 })
        try await stage.got("look 1")
        await stage.end()
    }

    @Test func anEndWhileTheMessageIsOnItsWayLeavesOne() async throws {
        let stage = try await PhotoStage(), gate = Gate(), (store, session) = (stage.machine.store, stage.session)
        // The disk says so before it goes out.
        await stage.line.before("POST prompt") {
            let kept = try await store.outbox(for: session)
            #expect(kept.map { String(decoding: $0, as: UTF8.self) }?.contains(#""state":{"sending""#) == true)
        }
        await stage.line.after("POST prompt") { await gate.wait() }
        await stage.host.withhold("event")
        let sending = try await stage.tap("look", Self.one)
        let id = try stage.talk.firstBelow().id
        try await eventually("it is there") { await gate.isWaitedFor }
        let next = try await stage.endAndStart()
        await gate.open()
        await sending.value
        await next.talk.sendAgain(id)
        #expect(await next.messages() == ["look 1"])
        #expect(await next.ids() == [id])
        await next.end()
    }

    /// Those that were finished are in the field again. Of the others the phone has nothing.
    @Test func whatWasNotLoadedYetIsSaidOnce() async throws {
        let stage = try await PhotoStage(), gate = Gate()
        stage.talk.addPhotos([{ .tiny(1) }, { await gate.wait(); return .tiny(2) }, { .tiny(3) }])
        try await eventually("it loads") { await gate.isWaitedFor }
        try await eventually("the first one is kept") { try await stage.kept(Self.one).count == 1 }
        let next = try await stage.endAndStart()
        #expect(next.talk.tray.attachments.map(\.sha256) == [Self.one.sha256])
        #expect(next.talk.photoNotice == "2 photos were not loaded any more. Choose them again.")
        await gate.open()
        let store = next.machine.store
        try await eventually("written") {
            guard let kept = try await store.outbox(for: next.session) else { return false }
            return !String(decoding: kept, as: UTF8.self).contains("loading")
        }
        let last = try await next.endAndStart()
        #expect(last.talk.tray.items.count == 1 && last.talk.photoNotice == nil)
        await last.end()
    }

    /// The computer has the conversation only for as long as somebody holds it, and one photo from iCloud can take minutes.
    @Test func whoeverGoesBackToTheListLosesNone() async throws {
        let host = FakeMachine(name: "Studio"), gate = Gate()
        await host.set(takesPhotos: true)
        let session = await host.tell("a"), app = try await app(with: host), machine = app.machines[0]
        weak var gone: ConversationModel?
        do {
            let talk = machine.conversation(session)
            gone = talk
            await talk.open()
            talk.draft = "look"
            talk.addPhotos([{ await gate.wait(); return .tiny(1) }])
            try await eventually("it loads") { await gate.isWaitedFor }
            await talk.close()
        }
        await gate.open()
        try await eventually("it is kept, and the conversation goes") {
            let kept = try await machine.store.picture(Self.one.sha256, in: session)
            return gone == nil && kept != nil
        }
        let talk = machine.conversation(session)
        await talk.open()
        #expect(talk.draft == "look" && talk.tray.attachments.map(\.sha256) == [Self.one.sha256] && talk.photoNotice == nil)
        await talk.close()
        await app.end()
    }

    /// An app of before can have written over what named it.
    @Test func whatNothingNamesGoesAtTheStart() async throws {
        let host = FakeMachine(name: "Studio")
        let session = await host.tell("a"), key = SoftwareKey(), app = AppModel(environment([host]))
        try await app.add(host.device(named: "Duo", key: key), name: host.name, key: key)
        let store = app.machines[0].store, one = Self.one
        try await store.save(draft: "look", outbox: nil, photos: [one.sha256: one.jpeg], naming: [one.sha256], for: session)
        #expect(try await store.picture(one.sha256, in: session) != nil)
        await app.becomeActive()
        try await eventually("gone") { try await store.picture(one.sha256, in: session) == nil }
        #expect(try await store.draft(for: session) == "look")
        await app.end()
    }

    // MARK: What the phone keeps

    /// In the queue it is there already, long before its row comes.
    @Test func thePhoneKeepsThemUntilTheComputerHasTheMessage() async throws {
        let stage = try await PhotoStage(), gate = Gate()
        await stage.send("first")
        try await stage.got("first")
        await stage.line.before("POST prompt") { await gate.wait() }
        let sending = try await stage.tap("look", Self.one)
        try await eventually("the message is on its way") { await gate.isWaitedFor }
        #expect(try await stage.kept(Self.one) == [Self.one])
        await gate.open()
        await sending.value
        #expect(stage.states == [.queued])
        try await eventually("they are gone") { try await stage.kept(Self.one).isEmpty }
        // The conversation still shows it.
        #expect(stage.machine.photos.jpeg(Self.one.sha256) == Self.one.jpeg)
        await stage.end()
    }

    /// Words are small. They and what became of a message are kept all the same, and nothing is lost while the app runs.
    @Test func aDiskWithoutRoomStillHasTheWords() async throws {
        let stage = try await PhotoStage(), large = Photo.tiny(1, room: 200_000), store = stage.machine.store
        try await store.fill()
        await stage.choose(large)
        stage.talk.draft = "look"
        try await eventually("the words are kept") { try await store.draft(for: stage.session) == "look" }
        #expect(try await stage.kept(large).isEmpty)
        try await store.fill(isFull: false)
        stage.talk.draft = "look here"
        try await eventually("the photo is kept too") { try await stage.kept(large) == [large] }
        await stage.end()
    }

    /// Nor with the conversation, which goes with its last screen. `sends`: they go out from there. Else the disk has room again, and takes them.
    @Test(arguments: [false, true]) func aDiskWithoutRoomLosesNoneInTheList(sends: Bool) async throws {
        let host = FakeMachine(name: "Studio"), large = Photo.tiny(1, room: 200_000)
        await host.set(takesPhotos: true)
        let session = await host.tell("a"), app = try await app(with: host), machine = app.machines[0], store = machine.store
        try await store.fill()
        weak var gone: ConversationModel?
        do {
            let talk = machine.conversation(session)
            gone = talk
            await talk.open()
            await talk.tray.add([{ large }])
            talk.draft = "look"
            try await eventually("the words are kept") { try await store.draft(for: session) == "look" }
            await talk.close()
        }
        try await eventually("the conversation goes") { gone == nil }
        #expect(try await store.picture(large.sha256, in: session) == nil)
        let talk = machine.conversation(session)
        await talk.open()
        try await eventually("live") { talk.link == .live && talk.canSend }
        #expect(talk.draft == "look" && talk.tray.attachments.map(\.sha256) == [large.sha256])
        if sends {
            await talk.send()
            try await eventually("it is in the conversation") { talk.outbox.isEmpty && talk.isFieldEmpty }
            #expect(await host.requests.count { $0 == "POST /attachments" } == 1)
            let blocks = await host.log(of: session).last { $0.kind == .prompt }?.payload["prompt"]?.array ?? []
            #expect(blocks.compactMap { $0["text"]?.string } == ["look"])
            #expect(blocks.compactMap { $0["uri"]?.string } == ["monad-attachment:\(large.sha256)"])
        } else {
            try await store.fill(isFull: false)
            talk.draft = "look here"
            try await eventually("the photo is kept") { try await store.picture(large.sha256, in: session) == large.jpeg }
        }
        await talk.close()
        await app.end()
    }

    /// They are in memory, and nothing there gives way by itself. What nobody can send any more goes, wherever that shows.
    @Test(arguments: ["taken out", "sent", "archived", "archived in it", "archived in a break", "removed"])
    func aPhotoThatTheDiskRefusedIsNotKeptForGood(what: String) async throws {
        let host = FakeMachine(name: "Studio"), large = Photo.tiny(1, room: 200_000)
        await host.set(takesPhotos: true)
        let (session, second) = (await host.tell("a"), await host.tell("b"))
        let app = try await app(with: host), other = try await MonadModelsTests.app(with: host), machine = app.machines[0], store = machine.store
        try await store.fill()
        weak var gone: ConversationModel?
        do {
            let talk = machine.conversation(session)
            gone = talk
            await talk.open()
            try await eventually("live") { talk.link == .live && talk.canSend }
            await talk.tray.add([{ large }])
            talk.draft = "look"
            try await eventually("the words are kept") { try await store.draft(for: session) == "look" }
            #expect(machine.unsaved == [session: [large.sha256: large.jpeg]])
            switch what {
            case "taken out": talk.tray.remove(try #require(talk.tray.items.first).id)
            case "sent": await talk.send()
            case "archived in it":
                #expect(await machine.mark(session, archived: true) == nil)
                // Whoever has it open can still send it.
                #expect(machine.unsaved[session] != nil)
            default: break
            }
            if ["taken out", "sent"].contains(what) { try await eventually("nothing names it") { machine.unsaved.isEmpty } }
            await talk.close()
        }
        try await eventually("the conversation goes") { gone == nil }
        #expect(machine.unsaved.isEmpty == ["taken out", "sent"].contains(what))
        switch what {
        case "archived": #expect(await other.machines[0].mark(session, archived: true) == nil)
        case "archived in it": _ = machine.conversation(second)
        case "archived in a break":
            await app.becomeInactive()
            #expect(await other.machines[0].mark(session, archived: true) == nil)
            await app.becomeActive()
        case "removed": await machine.end()
        default: break
        }
        try await eventually("it is gone") { machine.unsaved.isEmpty }
        await app.end()
        await other.end()
    }

    // MARK: Those behind it

    /// "And the second one?" means nothing without the photos before it.
    @Test(arguments: [false, true]) func whatStandsBehindItStaysToo(signs: Bool) async throws {
        let stage = try await PhotoStage(signs: signs), gate = Gate()
        await stage.before(upload: 1, times: 2) { await gate.wait(); throw URLError(.networkConnectionLost) }
        let first = try await stage.tap("look", Self.one)
        try await eventually("on its way") { await gate.isWaitedFor }
        let second = try await stage.tap("and the second one?")
        #expect(stage.states == [.waiting(isUnsure: false), .waiting(isUnsure: false)])
        #expect(stage.talk.onItsWay?.message == stage.talk.outbox.first?.id)
        await gate.open()
        await first.value
        await second.value
        #expect(stage.states == [Self.broke, signs ? Self.notAsked : .failed("Not sent yet, because of the message before it.")])
        #expect(await stage.requests().isEmpty && stage.asked.reasons.isEmpty)
        for text in ["look 1", "and the second one?"] {
            await stage.talk.sendAgain(try stage.talk.firstBelow().id)
            try await eventually(Comment(rawValue: text)) { await stage.messages().last == text && stage.talk.outbox.count == (text == "look 1" ? 1 : 0) }
        }
        await stage.end()
    }

    /// The words behind it were written after it, and it is in the field again. A message without photos lets the next one go, as before.
    @Test(arguments: [false, true]) func whatStandsBehindOneThatIsTakenBackStaysToo(signs: Bool) async throws {
        let stage = try await PhotoStage(signs: signs), gate = Gate()
        await stage.before(upload: 1) { await gate.wait() }
        let first = try await stage.tap("look", Self.one)
        try await eventually("on its way") { await gate.isWaitedFor }
        let second = try await stage.tap("and the second one?")
        await stage.talk.takeBack(try stage.talk.firstBelow().id)
        // It would go out right after that, or ask for the finger.
        await second.value
        #expect(stage.states == [signs ? Self.notAsked : .failed("Not sent yet, because the message before it was taken back.")])
        #expect(stage.talk.draft == "look" && stage.talk.tray.items.count == 1)
        await gate.open()
        await first.value
        #expect(await stage.messages().isEmpty && stage.asked.reasons.isEmpty)
        // In the order that the person wants now.
        await stage.talk.send()
        try await stage.got("look 1")
        await stage.talk.sendAgain(try stage.talk.firstBelow().id)
        try await stage.got("look 1", "and the second one?")
        await stage.end()
    }

    /// An earlier try can have arrived, so a tap on "Take back" does not take it back for sure: it has started, or nobody asks because other words are in
    /// the field. So what stands behind it may not say that it was taken back.
    @Test(arguments: [false, true]) func whatStandsBehindOneInDoubtDoesNotSayThatItWasTakenBack(hasStarted: Bool) async throws {
        let stage = try await PhotoStage(), talk = stage.talk, gate = Gate()
        await stage.host.withhold("event")
        if hasStarted { await stage.line.after("POST prompt", Self.lose) } else { await stage.line.before("POST prompt", Self.lose) }
        await stage.send("look", Self.one)
        #expect(stage.states == [Self.unsure])
        let id = try talk.firstBelow().id
        // As after a new start of the app, which does not know what is there. So the photo goes once more.
        stage.machine.photos.forget([Self.one.sha256])
        await stage.before(upload: 1) { await gate.wait() }
        let again = Task { await talk.sendAgain(id) }
        try await eventually("on its way") { await gate.isWaitedFor }
        #expect(stage.states == [.waiting(isUnsure: true)])
        let behind = try await stage.tap("and the second one?")
        if !hasStarted { talk.draft = "something else" }
        await talk.takeBack(id)
        await behind.value
        let itself = hasStarted ? State.sent : .unsure("Not sure whether it arrived.")
        #expect(stage.states == [itself, .failed("Not sent yet, because of the message before it.")])
        #expect(talk.problem == (hasStarted ? "This message has started already, so it cannot be taken back." : nil) && talk.draft == (hasStarted ? "" : "something else"))
        await gate.open()
        await again.value
        #expect(await stage.messages() == (hasStarted ? ["look 1"] : []))
        await stage.end()
    }

    /// It arrived without an answer, and another phone took it back since. So it never gets to the agent, and the words behind it have no photos to go with.
    @Test func whatStandsBehindOneThatAnotherPhoneTookBackStaysToo() async throws {
        let stage = try await PhotoStage(), gate = Gate(), key = SoftwareKey()
        let air = try #require(MachineClient(await stage.host.device(named: "Air", key: key), key: key, transport: stage.host))
        await stage.send("first")
        try await stage.got("first")
        await stage.line.after("POST prompt", Self.lose)
        await stage.send("look", Self.one)
        #expect(stage.states == [Self.unsure])
        let id = try stage.talk.firstBelow().id
        try await air.withdraw(prompt: id, from: stage.session)
        await stage.line.before("POST prompt") { await gate.wait() }
        let again = Task { await stage.talk.sendAgain(id) }
        try await eventually("on its way") { await gate.isWaitedFor }
        let behind = try await stage.tap("and the second one?")
        await gate.open()
        _ = await (again.value, behind.value)
        #expect(stage.talk.draft == "look" && stage.talk.tray.items.count == 1)
        #expect(stage.states == [.failed("Not sent yet, because the message before it was taken back.")])
        await stage.end()
    }

    /// The same where the computer has not that photo any more.
    @Test(arguments: [false, true]) func whatStandsBehindOneWhosePhotoIsGoneStaysToo(signs: Bool) async throws {
        let stage = try await PhotoStage(signs: signs), gate = Gate()
        try await stage.tap("look", Self.one).value
        try await stage.got("look 1")
        await stage.host.forget(photo: Self.one.sha256)
        await stage.line.before("POST prompt") { await gate.wait() }
        let first = try await stage.tap("and now", Self.one)
        try await eventually("on its way") { await gate.isWaitedFor }
        let second = try await stage.tap("and this?")
        await gate.open()
        _ = await (first.value, second.value)
        let missing = State.failed("A photo of this message was not on Studio any more. Tap Again to send it once more.")
        #expect(stage.states == [missing, signs ? Self.notAsked : .failed("Not sent yet, because of the message before it.")])
        #expect(await stage.messages() == ["look 1"])
        // One for each that went out.
        #expect(stage.asked.reasons.count == (signs ? 2 : 0))
        await stage.end()
    }

    // MARK: Made anew

    /// The computer gave it back and would not take the same one again, so another one goes out in its place. As words alone it would say nothing.
    @Test func whatIsMadeAnewHasItsPhotos() async throws {
        let stage = try await PhotoStage()
        await stage.send("first")
        try await stage.got("first")
        await stage.line.after("POST prompt", Self.lose)
        await stage.send("look", Self.two, Self.one)
        #expect(stage.states == [Self.unsure])
        let old = try stage.talk.firstBelow().id
        await stage.host.set(isReachable: false)
        await stage.talk.takeBack(old)
        #expect(stage.talk.draft == "look" && stage.talk.takenNotice != nil)
        // The app asks for it as soon as the computer is there, and has no answer yet when the same goes out once more.
        await stage.host.hold("/queue/\(old)")
        await stage.host.set(isReachable: true)
        try await eventually("it is asked for") { await stage.host.isHolding }
        let again = Task { await stage.talk.send() }
        try await eventually("sent") { stage.talk.outbox.map(\.id) == [old] }
        await stage.host.letGo()
        await again.value
        #expect(stage.states == [.queued])
        let one = try stage.talk.firstBelow()
        #expect(one.id != old && one.prompt.text == "look" && one.prompt.photos.map(\.sha256) == [Self.two.sha256, Self.one.sha256])
        await stage.host.answerAtTheComputer(try #require(await stage.host.open().first).key, yes: true)
        try await stage.got("first", "look 2 1")
        #expect(await stage.uploads() == 2)
        await stage.end()
    }

    /// Nobody got it, and its row is on an older page. So it stands below the conversation again, as a new one.
    @Test func whatWasLostFurtherUpHasItsPhotos() async throws {
        let stage = try await PhotoStage(), host = stage.host
        await host.holdVendor()
        await host.withhold("event")
        await stage.send("look", Self.two, Self.one)
        #expect(stage.states == [.sent])
        await host.endNext(.failed("The agent ended."))
        await host.letVendorGo()
        try await eventually("over") { [.turnEnded, .error].contains(await host.log(of: stage.session).last?.kind) }
        let row = try #require(await host.log(of: stage.session).last { $0.kind == .prompt }).seq
        for number in 0..<700 { await host.add(.prompt, ["prompt": [["type": "text", "text": .string("\(number)")]]], to: stage.session) }
        await stage.talk.close()
        try await stage.machine.store.forget(session: stage.session)
        await host.withhold(nil)
        await stage.talk.open()
        try await eventually("known") { stage.states == [.failed("This message does not wait on Studio any more.")] }
        let one = try stage.talk.firstBelow()
        #expect(one.id == "again-\(row)" && one.prompt.text == "look" && one.prompt.photos.map(\.sha256) == [Self.two.sha256, Self.one.sha256])
        try await eventually("live") { stage.talk.link == .live && stage.talk.canSend }
        await stage.talk.sendAgain(one.id)
        try await eventually("the agent has it") { await stage.messages().last == "look 2 1" }
        await stage.end()
    }

    /// Until its photos are there it has not gone out, so it is not said to be on its way.
    @Test func itsTurnComesWithItsPhotos() async throws {
        let stage = try await PhotoStage(), (message, photo) = (Gate(), Gate())
        await stage.line.before("POST prompt") { await message.wait() }
        await stage.before(upload: 1) { await photo.wait() }
        let first = try await stage.tap("a")
        try await eventually("the first one is on its way") { await message.isWaitedFor }
        let second = try await stage.tap("look", Self.one)
        #expect(stage.states == [.sending, .waiting(isUnsure: false)] && stage.talk.onItsWay == nil)
        await message.open()
        try await eventually("the photo is on its way") { await photo.isWaitedFor }
        let id = try #require(stage.talk.outbox.last).id
        #expect(stage.states.last == .waiting(isUnsure: false) && stage.talk.onItsWay == PhotoOnItsWay(message: id, number: 1, count: 1))
        await stage.talk.takeBack(id)
        #expect(stage.talk.draft == "look" && stage.talk.tray.items.count == 1)
        await photo.open()
        _ = await (first.value, second.value)
        #expect(await stage.messages() == ["a"])
        await stage.end()
    }

    // MARK: What it runs on by then

    private static let server = FakeMachine.Provider("pc", ["qwen", "llama", "phi", "gemma"], address: "one", sees: ["qwen": true, "llama": false, "gemma": true])
    private static let other = FakeMachine.Provider("tower", ["grok"], address: "two", sees: ["grok": true])

    /// An agent that cannot see gets a sentence in the place of each photo, and nobody would tell the person.
    @Test(arguments: [
        ("native:pc/llama", "Not sent: llama cannot see photos."), ("native:pc/phi", "Not sent: Studio does not know whether phi can see photos."),
        ("native:tower/grok", "Not sent: this chat runs on grok by now."),
    ])
    func whoeverHasTheChatByThenDoesNotGetThem(backend: String, words: String) async throws {
        let stage = try await PhotoStage(model: nil, backend: "native:pc/qwen", set: { await $0.set(providers: [Self.server, Self.other]) }), gate = Gate()
        let key = SoftwareKey(), air = try #require(MachineClient(await stage.host.device(named: "Air", key: key), key: key, transport: stage.host))
        await stage.before(upload: 1) { await gate.wait() }
        let sending = try await stage.tap("look", Self.one)
        try await eventually("on its way") { await gate.isWaitedFor }
        let entry = try #require(try await air.machine().backends?.first { $0.id == backend })
        _ = try await air.agree(entry, in: stage.session, machine: "Studio")
        try await eventually("the news") { stage.talk.summary?.backend == backend }
        await gate.open()
        await sending.value
        #expect(stage.states == [.failed(words)])
        #expect(await stage.messages().isEmpty)
        // Words go to whatever it is by then.
        await stage.send("hello")
        try await stage.got("hello")
        // Where nobody can see them, another try would bring the same.
        let id = try stage.talk.firstBelow().id, isOther = backend == "native:tower/grok"
        #expect((stage.talk.whyNotAgain(try stage.talk.firstBelow().prompt) == nil) == isOther)
        await stage.talk.sendAgain(id)
        if isOther {
            try await stage.got("hello", "look 1")
        } else {
            #expect(await stage.messages() == ["hello"])
            #expect(stage.states == [.failed(words)])
        }
        await stage.end()
    }

    /// The person chose another model on this very phone, and the news of the chat still have the one of before. `isAnswered`: the answer to that choice is
    /// here. Without it nobody knows yet whom the message would go to, so it waits. `words`: nil where the new one may have the photos too.
    @Test(arguments: [
        ("native:pc/llama", "Not sent: llama cannot see photos."), ("native:pc/phi", "Not sent: Studio does not know whether phi can see photos."),
        ("native:tower/grok", "Not sent: this chat runs on grok by now."), ("native:pc/gemma", nil),
    ] as [(String, String?)], [false, true])
    func aChoiceOnThisPhoneCountsBeforeTheNewsOfIt(choice: (backend: String, words: String?), isAnswered: Bool) async throws {
        let stage = try await PhotoStage(model: nil, backend: "native:pc/qwen", set: { await $0.set(providers: [Self.server, Self.other]) })
        let talk = stage.talk, (photo, answer) = (Gate(), Gate()), asks = choice.backend == "native:tower/grok"
        await stage.before(upload: 1) { await photo.wait() }
        let sending = try await stage.tap("look", Self.one)
        try await eventually("on its way") { await photo.isWaitedFor }
        await stage.host.withhold("event", "session", "queue")
        if !isAnswered { await stage.line.after(asks ? "POST provider" : "PUT options") { await answer.wait() } }
        let item = try #require(talk.modelGroups.flatMap(\.items).first { $0.backend == choice.backend })
        if asks {
            #expect(await talk.choose(item) == .asks)
            talk.saw(.whole, of: try #require(talk.agreement).id)
            try await eventually("it can be signed") { talk.agreement?.canSign == true }
        }
        let choosing = Task { if asks { _ = await talk.agree() } else { _ = await talk.choose(item) } }
        if isAnswered { await choosing.value } else { try await eventually("the computer has it") { await answer.isWaitedFor } }
        #expect(await stage.host.summary(of: stage.session)?.backend == choice.backend && talk.summary?.backend == "native:pc/qwen")
        await photo.open()
        if !isAnswered {
            try await eventually("the photo is there") { await stage.uploads() == 1 }
            // It would be out long before that.
            for _ in 0..<100 { try await Task.sleep(for: .milliseconds(1)) }
            #expect(await stage.messages().isEmpty)
            #expect(stage.states == [.waiting(isUnsure: false)])
            await answer.open()
            await choosing.value
        }
        await sending.value
        #expect(talk.summary?.backend == "native:pc/qwen")
        #expect(await stage.messages() == (choice.words == nil ? ["look 1"] : []))
        if let words = choice.words { #expect(stage.states == [.failed(words)]) }
        await stage.end()
    }

    /// No answer comes to the choice, and none about the options. Only the log says that it counted, and what the computer said before that is of another model.
    @Test(arguments: [
        ("native:pc/llama", "Not sent: llama cannot see photos."), ("native:pc/phi", "Not sent: Studio does not know whether phi can see photos."),
        ("native:tower/grok", "Not sent: this chat runs on grok by now."), ("native:pc/gemma", nil),
    ] as [(String, String?)])
    func aChoiceOfWhichOnlyTheLogSpeaks(backend: String, words: String?) async throws {
        let stage = try await PhotoStage(model: nil, backend: "native:pc/qwen", set: { await $0.set(providers: [Self.server, Self.other]) })
        let talk = stage.talk, photo = Gate(), asks = backend == "native:tower/grok"
        await stage.before(upload: 1) { await photo.wait() }
        let sending = try await stage.tap("look", Self.one)
        try await eventually("on its way") { await photo.isWaitedFor }
        await stage.host.withhold("session", "queue")
        let item = try #require(talk.modelGroups.flatMap(\.items).first { $0.backend == backend })
        if asks {
            #expect(await talk.choose(item) == .asks)
            talk.saw(.whole, of: try #require(talk.agreement).id)
            try await eventually("it can be signed") { talk.agreement?.canSign == true }
        }
        await stage.line.after(asks ? "POST provider" : "PUT options") { [line = stage.line] in
            await line.before("GET options", times: .max, Self.lose)
            try await eventually("the log") {
                await talk.items.contains { if case .options(let change) = $0.row.content { change.backend == backend } else { false } }
            }
            try await Self.lose()
        }
        if asks { #expect(await talk.agree()) } else { #expect(await talk.choose(item) == .done) }
        #expect(talk.summary?.backend == "native:pc/qwen" && talk.options?.backend == backend)
        await photo.open()
        await sending.value
        #expect(await stage.messages() == (words == nil ? ["look 1"] : []))
        if let words { #expect(stage.states == [.failed(words)]) }
        await stage.end()
    }

    private nonisolated static let noAnswer = "Not sent: Studio did not say whether your change of the model counted."

    /// Neither the choice nor the read of the options after it got an answer, and no news came yet. So nobody knows whom the message would go to, also where
    /// that was read on the sheet by then, or somebody writes on.
    @Test(arguments: ["native:pc/llama", "native:tower/grok", "a/two"], ["in sight", "sheet closed", "written on"])
    func aChoiceWithoutAnAnswerKeepsThemHere(choice: String, then: String) async throws {
        let isAgent = choice == "a/two", asks = choice == "native:tower/grok"
        let stage = try await PhotoStage(
            model: isAgent ? "a/one" : nil, backend: isAgent ? "opencode-acp" : "native:pc/qwen",
            set: {
                await $0.set(providers: [Self.server, Self.other])
                if isAgent { await $0.set(backends: [Self.agent]) }
            })
        let talk = stage.talk, photo = Gate()
        await stage.before(upload: 1) { await photo.wait() }
        let sending = try await stage.tap("look", Self.one)
        try await eventually("on its way") { await photo.isWaitedFor }
        await stage.host.withhold("event", "session", "queue")
        let item = talk.modelGroups.flatMap(\.items).first { $0.backend == choice }
        #expect((item == nil) == isAgent)
        if asks, let item {
            #expect(await talk.choose(item) == .asks)
            talk.saw(.whole, of: try #require(talk.agreement).id)
            try await eventually("it can be signed") { talk.agreement?.canSign == true }
        }
        await stage.line.after(asks ? "POST provider" : "PUT options") { [line = stage.line] in
            await line.before("GET options", times: .max, Self.lose)
            await line.before("GET events", times: .max, Self.lose)
            try await Self.lose()
        }
        if asks { #expect(await !talk.agree()) } else if let item { #expect(await talk.choose(item) == .failed) } else { #expect(await !talk.choose(model: choice)) }
        #expect(talk.choiceProblem != nil)
        var behind: Task<Void, Never>?
        switch then {
        case "sheet closed": talk.forgetOptionsProblem()
        case "written on":
            talk.draft = "and?"
            behind = Task { await talk.send() }
            try await eventually("behind it") { stage.states.count == 2 }
        default: break
        }
        await photo.open()
        await sending.value
        await behind?.value
        #expect(stage.states == [.failed(Self.noAnswer)] + (behind == nil ? [] : [.failed("Not sent yet, because of the message before it.")]))
        #expect(await stage.messages().isEmpty)
        // With the news it is known.
        await stage.line.forget()
        await stage.host.withhold()
        _ = await stage.machine.find(stage.session, again: true)
        await talk.loadOptions()
        #expect(talk.choiceProblem == nil)
        let words = asks ? nil : "\(isAgent ? "Two" : "llama") cannot see photos. Choose another model first."
        #expect(talk.whyNotAgain(try talk.firstBelow().prompt) == words)
        await stage.end()
    }

    private nonisolated static var agent: JSONValue {
        Entry.opencode(
            "ready",
            [
                .object(["id": "a/one", "name": "One", "seesPictures": true, "efforts": ["low", "high"]]), .object(["id": "a/two", "name": "Two", "seesPictures": false]),
            ])
    }

    /// Another phone chose one as well, and nobody says which of the two came last.
    @Test func aChoiceWithoutAnAnswerBesideAnotherOne() async throws {
        let stage = try await PhotoStage(model: nil, backend: "native:pc/qwen", set: { await $0.set(providers: [Self.server]) })
        let talk = stage.talk, photo = Gate(), session = stage.session
        let key = SoftwareKey(), air = try #require(MachineClient(await stage.host.device(named: "Air", key: key), key: key, transport: stage.host))
        await stage.before(upload: 1) { await photo.wait() }
        let sending = try await stage.tap("look", Self.one)
        try await eventually("on its way") { await photo.isWaitedFor }
        await stage.host.withhold("event", "session", "queue")
        await stage.line.before("PUT options") {
            _ = try await air.choose(backend: "native:pc/gemma", in: session)
            try await Self.lose()
        }
        #expect(await talk.choose(try #require(talk.modelGroups.flatMap(\.items).first { $0.backend == "native:pc/llama" })) == .failed)
        #expect(talk.options?.backend == "native:pc/gemma" && talk.choiceProblem?.hasPrefix("Not sure whether your change") == true)
        await photo.open()
        await sending.value
        #expect(stage.states == [.failed(Self.noAnswer)])
        #expect(await stage.messages().isEmpty)
        await stage.end()
    }

    /// What the news say by then needs no answer. And an effort changes nothing of who sees them.
    @Test(arguments: [("native:pc/llama", "Not sent: llama cannot see photos."), ("native:pc/gemma", nil), ("effort", nil)] as [(String, String?)])
    func whatIsKnownWithoutAnAnswerDoesNotKeepThem(choice: String, words: String?) async throws {
        let isEffort = choice == "effort"
        let stage = try await PhotoStage(
            model: isEffort ? "a/one" : nil, backend: isEffort ? "opencode-acp" : "native:pc/qwen",
            set: { if isEffort { await $0.set(backends: [Self.agent]) } else { await $0.set(providers: [Self.server]) } })
        let talk = stage.talk, photo = Gate()
        await stage.before(upload: 1) { await photo.wait() }
        let sending = try await stage.tap("look", Self.one)
        try await eventually("on its way") { await photo.isWaitedFor }
        await stage.host.withhold("event", "session", "queue")
        await stage.line.after("PUT options") { [line = stage.line] in
            await line.before("GET options", times: .max, Self.lose)
            try await Self.lose()
        }
        if isEffort {
            #expect(await !talk.choose(effort: "low"))
        } else {
            #expect(await talk.choose(try #require(talk.modelGroups.flatMap(\.items).first { $0.backend == choice })) == .failed)
            _ = await stage.machine.find(stage.session, again: true)
            #expect(talk.summary?.backend == choice)
        }
        #expect(talk.choiceProblem != nil)
        await photo.open()
        await sending.value
        #expect(await stage.messages() == (words == nil ? ["look 1"] : []))
        if let words { #expect(stage.states == [.failed(words)]) }
        await stage.end()
    }

    /// Its photos can all be there from the tap on, or the choice begins while the disk is told that it goes out. For as long as it waits it is nowhere but
    /// here, and says so.
    @Test(arguments: [false, true], ["taken back", "sent", "ended"]) func whatWaitsForAChoiceCanBeTakenBack(isThere: Bool, end: String) async throws {
        let stage = try await PhotoStage(model: nil, backend: "native:pc/qwen", set: { await $0.set(providers: [Self.server]) })
        let talk = stage.talk, store = stage.machine.store, still = StillStore(), answer = Gate()
        defer { still.goOn() }
        let item = try #require(talk.modelGroups.flatMap(\.items).first { $0.backend == "native:pc/gemma" }), before = isThere ? ["before 1"] : []
        await stage.line.after("PUT options") { await answer.wait() }
        let sending: Task<Void, Never>, choosing: Task<Void, Never>
        if isThere {
            await stage.send("before", Self.one)
            try await stage.got("before 1")
            choosing = Task { _ = await talk.choose(item) }
            try await eventually("the choice") { await answer.isWaitedFor }
            sending = try await stage.tap("look", Self.one)
        } else {
            await stage.line.after("POST attachments") { await still.stop(store) }
            sending = try await stage.tap("look", Self.one)
            try await eventually("its turn") { stage.states == [.sending] }
            choosing = Task { _ = await talk.choose(item) }
            try await eventually("the choice") { await answer.isWaitedFor }
            still.goOn()
        }
        try await eventually("it waits") { stage.states == [.waiting(isUnsure: false)] }
        let one = try talk.firstBelow()
        #expect(talk.sendingPhotos(of: one) == "Sending the photo. Keep the app open.")
        try await eventually("the disk has it") { try await store.outbox(for: stage.session).map { String(decoding: $0, as: UTF8.self) }?.contains(#""waiting""#) == true }
        #expect(await stage.messages() == before)
        switch end {
        case "taken back":
            await talk.takeBack(one.id)
            #expect(stage.states.isEmpty && talk.draft == "look" && talk.tray.attachments.map(\.sha256) == [Self.one.sha256])
        case "ended":
            let next = try await stage.endAndStart()
            #expect(next.states == [.failed(Self.notSent)])
            #expect(await next.messages() == before)
            await answer.open()
            await next.end()
            return
        default: break
        }
        await answer.open()
        await choosing.value
        await sending.value
        if end == "sent" { try await eventually("the agent has it") { await stage.messages() == before + ["look 1"] } } else { #expect(await stage.messages() == before) }
        #expect(talk.onItsWay == nil)
        await stage.end()
    }

    /// Where each message is signed, nobody signs photos while it is open who gets them.
    @Test func noFingerWhileAChoiceIsUnderWay() async throws {
        let stage = try await PhotoStage(signs: true, model: nil, backend: "native:pc/qwen", set: { await $0.set(providers: [Self.server]) })
        let talk = stage.talk, (number, answer) = (Gate(), Gate())
        await stage.line.after("POST challenge") { await number.wait() }
        let sending = try await stage.tap("look", Self.one)
        try await eventually("the number is on its way") { await number.isWaitedFor }
        await stage.host.withhold("event", "session", "queue")
        await stage.line.after("PUT options") { await answer.wait() }
        let item = try #require(talk.modelGroups.flatMap(\.items).first { $0.backend == "native:pc/llama" })
        let choosing = Task { await talk.choose(item) }
        try await eventually("the computer has it") { await answer.isWaitedFor }
        await number.open()
        await sending.value
        #expect(stage.states == [Self.notAsked] && stage.asked.reasons.isEmpty)
        let again = Task { await talk.sendAgain(try talk.firstBelow().id) }
        await answer.open()
        #expect(await choosing.value == .done)
        try await again.value
        #expect(stage.states == [.failed("Not sent: llama cannot see photos.")] && stage.asked.reasons.isEmpty)
        #expect(await stage.messages().isEmpty)
        await stage.end()
    }

    /// The list of the computer says something else by the time the photo is there. Who gets the chat is a server at an address, and not the title that
    /// the app makes of it, which names the server only where the computer has two.
    @Test(arguments: [
        (SessionProvider(isHere: true, others: ["lab"]), true), (SessionProvider(hasKey: true), true), (SessionProvider(address: "two"), false),
    ])
    func whoHasTheChatIsNotTheTitleOfIt(then: SessionProvider, isSent: Bool) async throws {
        let before = SessionProvider(isHere: then.isHere)
        let stage = try await PhotoStage(model: nil, backend: "native:pc/qwen", set: { await $0.set(providers: before.settings) }), gate = Gate()
        await stage.before(upload: 1) { await gate.wait() }
        let sending = try await stage.tap("look", Self.one)
        try await eventually("on its way") { await gate.isWaitedFor }
        await stage.host.set(providers: then.settings)
        let list = stage.machine.info?.backends
        await stage.machine.refresh()
        try await eventually("the list") { stage.machine.info?.backends != list }
        await gate.open()
        await sending.value
        if isSent {
            try await stage.got("look 1")
        } else {
            #expect(stage.states == [.failed("Not sent: Studio says something else by now of who gets this chat.")])
            #expect(await stage.messages().isEmpty)
        }
        await stage.end()
    }

    struct SessionProvider: Sendable {
        var isHere = false, hasKey = false, address = "one", others: [String] = []

        var settings: [FakeMachine.Provider] {
            [FakeMachine.Provider("pc", ["qwen"], address: address, isHere: isHere, hasKey: hasKey, sees: ["qwen": true])]
                + others.map { FakeMachine.Provider($0, ["other"], address: $0, isHere: true) }
        }
    }

    /// Of an agent whose models say who gets the chat. That it is said only now, or not any more, is no change.
    @Test(arguments: [(nil, "A", true), ("A", nil, true), ("A", "A", true), ("A", "B", false)] as [(String?, String?, Bool)])
    func whatTheModelSaysOfWhoGetsIt(before: String?, then: String?, isSent: Bool) async throws {
        func agent(_ says: String?) -> JSONValue {
            let model: [String: JSONValue?] = ["id": "a/one", "name": "One", "seesPictures": true, "description": says.map { .string("\($0) gets this whole chat.") }]
            return Entry.opencode("ready", [.object(model.compactMapValues { $0 }), Entry.model("b/two", "Two", description: "B gets this whole chat.")])
        }
        let stage = try await PhotoStage(model: "a/one", backend: "opencode-acp", set: { await $0.set(backends: [agent(before)]) }), gate = Gate()
        #expect(stage.talk.whoGetsIt == before.map { "\($0) gets this whole chat." })
        await stage.before(upload: 1) { await gate.wait() }
        let sending = try await stage.tap("look", Self.one)
        try await eventually("on its way") { await gate.isWaitedFor }
        await stage.host.set(backends: [agent(then)])
        await stage.machine.refresh()
        try await eventually("the list") { stage.talk.whoGetsIt == then.map { "\($0) gets this whole chat." } }
        await gate.open()
        await sending.value
        if isSent {
            try await stage.got("look 1")
        } else {
            #expect(stage.states == [.failed("Not sent: Studio says something else by now of who gets this chat.")])
        }
        await stage.end()
    }

    /// The person agreed to be asked before everything. Where a person is asked by then it goes as any message there.
    @Test(arguments: [false, true]) func whoSaysYesByThenCounts(asksByThen: Bool) async throws {
        let stage = try await PhotoStage(signs: true), gate = Gate(), (skip, ask) = (SessionSummary.Permissions.skip, SessionSummary.Permissions.ask)
        await stage.host.allow(skip, on: stage.talk.deviceId)
        await stage.host.set(permissions: asksByThen ? skip : ask, of: stage.session)
        try await eventually("it can write") { stage.talk.summary?.permissions == (asksByThen ? skip : ask) && stage.talk.canSend }
        await stage.before(upload: 1) { await gate.wait() }
        let sending = try await stage.tap("look", Self.one)
        try await eventually("on its way") { await gate.isWaitedFor }
        await stage.host.set(permissions: asksByThen ? ask : skip, of: stage.session)
        try await eventually("the news") { stage.talk.summary?.permissions == (asksByThen ? ask : skip) && stage.talk.canSend }
        await gate.open()
        await sending.value
        if asksByThen { try await stage.got("look 1") } else { #expect(stage.states == [.failed(AskingWords.notSent(in: skip))]) }
        // The one that asks needs no finger either.
        #expect(stage.asked.reasons.isEmpty)
        await stage.end()
    }

    // MARK: The finger

    /// The number for it is good for a short time, and photos can take longer.
    @Test func theFingerIsAskedForAfterTheLastPhoto() async throws {
        let stage = try await PhotoStage(signs: true), gate = Gate()
        await stage.before(upload: 2) { await gate.wait() }
        let sending = try await stage.tap("look", Self.one, Self.two)
        try await eventually("the second one") { await gate.isWaitedFor }
        #expect(stage.asked.reasons.isEmpty)
        await gate.open()
        await sending.value
        try await stage.got("look 1 2")
        #expect(await stage.requests() == ["photo", "photo", "number", "message"] && stage.asked.reasons.count == 1)
        await stage.end()
    }

    /// The photos are there by then, so nobody may read that nothing was sent.
    @Test func aFingerThatIsTakenAway() async throws {
        let stage = try await PhotoStage(signs: true)
        stage.asked.isRefused = true
        try await stage.tap("look", Self.one).value
        #expect(
            stage.states == [.failed("Not confirmed, so the message was not sent. If Face ID or Touch ID was changed on this phone, pair it with Studio again.")])
        #expect(await stage.uploads() == 1)
        // Without photos nothing was.
        try await stage.tap("hello").value
        #expect(stage.states.last == .failed("Not confirmed, so nothing was sent. If Face ID or Touch ID was changed on this phone, pair it with Studio again."))
        await stage.end()
    }

    /// Whatever lies over the conversation by then, nobody signs photos that cannot be seen.
    @Test func noFingerWhileAnotherThingIsOnScreen() async throws {
        let stage = try await PhotoStage(signs: true), gate = Gate()
        await stage.before(upload: 1) { await gate.wait() }
        let sending = try await stage.tap("look", Self.one)
        try await eventually("on its way") { await gate.isWaitedFor }
        stage.talk.cover(true, on: PhotoStage.here)
        await gate.open()
        await sending.value
        #expect(stage.states == [Self.notAsked] && stage.asked.reasons.isEmpty && stage.talk.problem == nil)
        #expect(stage.app.notice == "Build fix: a message was not sent yet, because it needs your fingerprint. Open it and tap Again.")
        await stage.end()
    }

    /// The conversation is there, and somebody reads further up in it.
    @Test(arguments: [false, true]) func noFingerWhileItIsOutOfSight(wasSeen: Bool) async throws {
        let patience = Patience()
        let stage = try await PhotoStage(signs: true, phone: { $0.waitsOut = { _ in await patience.wait() } }), gate = Gate()
        await stage.before(upload: 1) { await gate.wait() }
        let sending = try await stage.tap("look", Self.one, isSeen: wasSeen), id = try stage.talk.firstBelow().id
        try await eventually("on its way") { await gate.isWaitedFor }
        stage.talk.sees(id, false, on: PhotoStage.here, by: PhotoStage.row)
        await gate.open()
        try await eventually("it can come a moment later") { patience.begun == 1 }
        patience.end()
        await sending.value
        #expect(stage.states == [Self.notAsked] && stage.asked.reasons.isEmpty && stage.app.notice == nil)
        #expect(stage.talk.problem == "A message with photos was not sent yet, because it needs your fingerprint. Tap Again while its photos are on screen.")
        try stage.see(id)
        await stage.talk.sendAgain(id)
        try await stage.got("look 1")
        #expect(stage.asked.reasons.count == 1 && stage.talk.problem == nil)
        #expect(await stage.uploads() == 1)
        await stage.end()
    }

    /// Where the photos were there already, the message is up before its row is drawn.
    @Test func aRowThatComesAMomentLaterCounts() async throws {
        let patience = Patience()
        let stage = try await PhotoStage(signs: true, phone: { $0.waitsOut = { _ in await patience.wait() } })
        let sending = try await stage.tap("look", Self.one, isSeen: false)
        try await eventually("it waits for its row") { patience.begun == 1 }
        #expect(stage.asked.reasons.isEmpty)
        // As after folding: the new screen has it, and what the old one said goes with that.
        let id = try stage.talk.firstBelow().id, (old, new) = (UUID(), UUID())
        for screen in [old, new] {
            await stage.talk.open()
            stage.talk.enter(screen, isCovered: false)
            try stage.see(id, on: screen)
        }
        stage.talk.leave(old)
        await stage.talk.close()
        patience.end()
        await sending.value
        try await stage.got("look 1")
        #expect(stage.asked.reasons.count == 1)
        await stage.end()
    }

    /// "To the newest" makes each row anew. The new one can be on screen before the old one has gone, and what that says last is of itself alone.
    @Test func anOldRowTakesBackOnlyWhatItSaid() async throws {
        let stage = try await PhotoStage(signs: true), gate = Gate(), (old, new) = (UUID(), UUID())
        await stage.before(upload: 1) { await gate.wait() }
        let sending = try await stage.tap("look", Self.one, isSeen: false), id = try stage.talk.firstBelow().id
        try await eventually("on its way") { await gate.isWaitedFor }
        try stage.see(id)
        for row in [old, new] { stage.talk.sees(id, true, on: PhotoStage.here, by: row) }
        stage.talk.sees(id, false, on: PhotoStage.here, by: PhotoStage.row)
        stage.talk.sees(id, false, on: PhotoStage.here, by: old)
        await gate.open()
        await sending.value
        try await stage.got("look 1")
        #expect(stage.asked.reasons.count == 1 && stage.talk.problem == nil)
        await stage.end()
    }

    /// A screen that is gone shows nothing.
    @Test func aScreenThatHasGoneShowsItNoMore() async throws {
        let patience = Patience()
        let stage = try await PhotoStage(signs: true, phone: { $0.waitsOut = { _ in await patience.wait() } }), other = UUID()
        await stage.talk.open()
        stage.talk.enter(other, isCovered: false)
        let sending = try await stage.tap("look", Self.one, isSeen: false), id = try stage.talk.firstBelow().id
        try stage.see(id, on: other)
        stage.talk.leave(other)
        #expect(stage.talk.looks.isEmpty)
        try await eventually("nobody sees it") { patience.begun == 1 }
        patience.end()
        await sending.value
        #expect(stage.states == [Self.notAsked] && stage.asked.reasons.isEmpty)
        await stage.talk.close()
        await stage.end()
    }

    /// On a small screen five photos have no room at once. So each counts from when it was there as a picture, and some of them have to be there by then.
    @Test(arguments: [false, true]) func eachPhotoHasToBeSeen(rowIsFirst: Bool) async throws {
        let stage = try await PhotoStage(signs: true, phone: { $0.waitsOut = { _ in } }), talk = stage.talk, gate = Gate()
        await stage.before(upload: 1) { await gate.wait() }
        let sending = try await stage.tap("look", Self.one, Self.two, Self.three, isSeen: false), id = try talk.firstBelow().id
        func shows(_ look: PhotoLook, _ photo: Photo) { talk.shows(look, for: photo.sha256, of: id, on: PhotoStage.here) }
        if rowIsFirst { talk.sees(id, true, on: PhotoStage.here, by: PhotoStage.row) }
        for photo in [Self.one, Self.two, Self.three] { shows(.loading, photo) }
        // The upper ones are above the edge.
        for photo in [Self.one, Self.two] { shows(.drawn, photo) }
        shows(.seen, Self.three)
        talk.sees(id, true, on: PhotoStage.here, by: PhotoStage.row)
        await gate.open()
        await sending.value
        #expect(stage.states == [Self.notAsked] && stage.asked.reasons.isEmpty)
        #expect(talk.problem == "Not every photo of this message was on screen yet. Look at each, then tap Again.")
        // Somebody goes up to them, and the last one is below the edge then.
        shows(.drawn, Self.three)
        shows(.seen, Self.one)
        await talk.sendAgain(id)
        #expect(stage.states == [Self.notAsked] && stage.asked.reasons.isEmpty)
        shows(.seen, Self.two)
        // All were there, and nothing of them is by now.
        for photo in [Self.one, Self.two] { shows(.drawn, photo) }
        talk.sees(id, false, on: PhotoStage.here, by: PhotoStage.row)
        await talk.sendAgain(id)
        #expect(stage.states == [Self.notAsked] && stage.asked.reasons.isEmpty)
        #expect(talk.problem == "A message with photos was not sent yet, because it needs your fingerprint. Tap Again while its photos are on screen.")
        talk.sees(id, true, on: PhotoStage.here, by: PhotoStage.row)
        await talk.sendAgain(id)
        try await stage.got("look 1 2 3")
        #expect(stage.asked.reasons.count == 1 && talk.problem == nil)
        #expect(await stage.uploads() == 3)
        // Nothing is kept of a message that has gone.
        try await stage.tap("thanks", Self.one).value
        #expect(talk.looks.keys.map(\.sha256) == [Self.one.sha256])
        await stage.end()
    }

    private nonisolated static let notThereYet = "A photo of this message is not to be seen here yet. Tap Again once it is."
    private nonisolated static let didNotCome = "A photo of this message did not come through. Tap it to load it again, then tap Again."

    /// Their squares are on screen, and the photos are not in them. What did not come is loaded by a tap alone, so nobody may wait for it. `looks`: of the
    /// second photo, and of the third where there is one.
    @Test(arguments: [
        ([nil], notThereYet), ([.loading], notThereYet), ([.missed(.missed)], didNotCome), ([.missed(.missed), .loading], notThereYet),
        ([.missed(.missed), .drawn], didNotCome), ([.missed(.gone)], didNotCome),
    ] as [([PhotoLook?], String)])
    func noFingerForAPhotoThatIsNotThereYet(looks: [PhotoLook?], words: String) async throws {
        let stage = try await PhotoStage(signs: true, phone: { $0.waitsOut = { _ in } }), talk = stage.talk, gate = Gate()
        let others = [Self.two, Self.three].prefix(looks.count)
        await stage.before(upload: 1) { await gate.wait() }
        await stage.choose(Self.one)
        for photo in others { await stage.choose(photo) }
        let sending = try await stage.tap("look"), id = try talk.firstBelow().id, other = UUID()
        // As after folding: what was on the screen of before was not on this one.
        stage.talk.enter(other, isCovered: false)
        talk.leave(PhotoStage.here)
        await talk.open()
        talk.shows(.seen, for: Self.one.sha256, of: id, on: other)
        for (photo, look) in zip(others, looks) { if let look { talk.shows(look, for: photo.sha256, of: id, on: other) } }
        talk.sees(id, true, on: other, by: PhotoStage.row)
        await talk.close()
        await gate.open()
        await sending.value
        #expect(stage.states == [Self.notAsked] && stage.asked.reasons.isEmpty)
        #expect(talk.problem == words)
        for photo in others { talk.shows(.seen, for: photo.sha256, of: id, on: other) }
        await talk.sendAgain(id)
        try await stage.got(looks.count == 1 ? "look 1 2" : "look 1 2 3")
        #expect(stage.asked.reasons.count == 1 && talk.problem == nil)
        await stage.end()
    }

    /// While the phone is folded there are two screens for a moment. Nobody has seen on one of them what only the other one had.
    @Test func eachScreenCountsForItself() async throws {
        let stage = try await PhotoStage(signs: true, phone: { $0.waitsOut = { _ in } }), talk = stage.talk, gate = Gate(), other = UUID()
        await stage.before(upload: 1) { await gate.wait() }
        await talk.open()
        talk.enter(other, isCovered: false)
        let sending = try await stage.tap("look", Self.one, Self.two, isSeen: false), id = try talk.firstBelow().id
        for (photo, screen) in [(Self.one, PhotoStage.here), (Self.two, other)] {
            talk.shows(.seen, for: photo.sha256, of: id, on: screen)
            talk.sees(id, true, on: screen, by: UUID())
        }
        await gate.open()
        await sending.value
        #expect(stage.states == [Self.notAsked] && stage.asked.reasons.isEmpty)
        talk.shows(.seen, for: Self.one.sha256, of: id, on: other)
        await talk.sendAgain(id)
        try await stage.got("look 1 2")
        #expect(stage.asked.reasons.count == 1)
        await talk.close()
        await stage.end()
    }

    /// Another phone chose the photo, and this one gets it from the computer first.
    @Test func whatAnotherPhoneChoseIsSeenBeforeItIsSigned() async throws {
        let patience = Patience(), gate = Gate(), photo = try Photo.square(20, grey: 0.5)
        let stage = try await PhotoStage(signs: true, phone: { $0.waitsOut = { _ in await patience.wait() } }), talk = stage.talk
        let row = try await stage.lose(photo, of: "look")
        await stage.line.before("POST read") { await gate.wait() }
        let sending = Task { await talk.sendAnew(row) }
        try await eventually("it is below") { !talk.outbox.isEmpty }
        let id = try talk.firstBelow().id
        talk.sees(id, true, on: PhotoStage.here, by: PhotoStage.row)
        let square = Task { await stage.draw(photo, of: id) }
        try await eventually("the photo is on its way") { await gate.isWaitedFor }
        patience.end()
        await sending.value
        #expect(stage.states == [Self.notAsked] && stage.asked.reasons.isEmpty)
        #expect(talk.problem == "A photo of this message is not to be seen here yet. Tap Again once it is.")
        await gate.open()
        await square.value
        await talk.sendAgain(id)
        try await eventually("the agent has it") { await stage.ids().last == id }
        #expect(stage.asked.reasons.count == 1)
        #expect(await stage.uploads() == 0)
        await stage.end()
    }

    /// No finger brings a photo back that is neither here nor there. The phone keeps none that the computer had, and forgets them all at its end.
    @Test func nobodySignsAPhotoThatIsNowhere() async throws {
        let (one, two) = (try Photo.square(20, grey: 0.2), try Photo.square(20, grey: 0.6)), nowhere = PhotoWords.nowhere(on: "Studio")
        let first = try await PhotoStage(signs: true), patience = Patience()
        try await first.tap("first").value
        try await first.got("first")
        try await first.tap("look", one, two).value
        #expect(first.states == [.queued])
        await first.talk.takeBack(try first.talk.firstBelow().id)
        let store = first.machine.store
        try await eventually("it is in the field") { try await store.outbox(for: first.session).flatMap(ConversationModel.photos(in:))?.count == 2 }
        let stage = try await first.endAndStart(phone: { $0.waitsOut = { _ in await patience.wait() } }), talk = stage.talk, before = await stage.requests()
        await stage.host.forget(photo: two.sha256)
        let sending = Task { await talk.send() }
        try await eventually("sent") { !talk.outbox.isEmpty }
        let id = try talk.firstBelow().id
        talk.sees(id, true, on: PhotoStage.here, by: PhotoStage.row)
        for photo in [one, two] { await stage.draw(photo, of: id) }
        patience.end()
        await sending.value
        #expect(stage.states == [.failed(nowhere)] && talk.problem == nil)
        await talk.sendAgain(id)
        #expect(stage.states == [.failed(nowhere)] && talk.problem == nil)
        #expect(stage.asked.reasons.isEmpty)
        #expect(await stage.requests() == before)
        // What it says can be done.
        await talk.takeBack(id)
        talk.tray.remove(try #require(talk.tray.items.last).id)
        await talk.send()
        try await eventually("without it") { await stage.requests() != before }
        await stage.end()
    }

    /// The computer had it, and has room for it no more. This phone still shows it, and has only the small picture.
    @Test func aPictureOfAPhotoThatIsNowhereIsNotSigned() async throws {
        let patience = Patience(), photo = try Photo.square(20, grey: 0.5)
        let stage = try await PhotoStage(signs: true, phone: { $0.waitsOut = { _ in await patience.wait() } }), talk = stage.talk
        let row = try await stage.lose(photo, of: "look")
        _ = try await talk.photo(photo.sha256, longest: PhotoShelf.smallTile, isFirst: false)
        await stage.host.forget(photo: photo.sha256)
        // As where iOS needs the room.
        stage.machine.photos.keep(Photo(jpeg: Data(count: 20 << 20)))
        try #require(stage.machine.photos.jpeg(photo.sha256) == nil)
        let sending = Task { await talk.sendAnew(row) }
        try await eventually("it is below") { !talk.outbox.isEmpty }
        let id = try talk.firstBelow().id
        talk.sees(id, true, on: PhotoStage.here, by: PhotoStage.row)
        await stage.draw(photo, of: id)
        #expect(Array(talk.looks.values) == [.seen])
        patience.end()
        await sending.value
        #expect(stage.states == [.failed(PhotoWords.nowhere(on: "Studio"))] && stage.asked.reasons.isEmpty)
        await stage.end()
    }

    /// It is no photo that this app shows, and no wait and no tap changes that. `isUnsure`: an earlier try can have arrived.
    @Test(arguments: [false, true]) func aPhotoThatCannotBeShownIsNotSigned(isUnsure: Bool) async throws {
        let patience = Patience()
        let stage = try await PhotoStage(signs: true, phone: { $0.waitsOut = { _ in await patience.wait() } }), talk = stage.talk, line = stage.line
        let why = "This message needs your fingerprint, and a photo of it cannot be shown here. Take the message back and take that photo out."
        let row = try await stage.lose(Self.one, of: "look")
        await line.before("POST prompt", Self.lose)
        let sending = Task { await talk.sendAnew(row) }
        try await eventually("it is below") { !talk.outbox.isEmpty }
        let id = try talk.firstBelow().id
        if isUnsure { try stage.see(id) }
        patience.end()
        await sending.value
        await line.forget()
        #expect(stage.states == [isUnsure ? Self.unsure : Self.notAsked])
        // On the screen of now its square has a sign in it.
        let (asked, other) = (stage.asked.reasons.count, UUID())
        talk.enter(other, isCovered: false)
        talk.leave(PhotoStage.here)
        await talk.open()
        await talk.close()
        await stage.draw(Self.one, of: id, on: other)
        talk.sees(id, true, on: other, by: PhotoStage.row)
        for _ in 0..<2 {
            await talk.sendAgain(id)
            #expect(stage.states == [isUnsure ? .unsure("Not sure whether it arrived. \(why)") : .failed(why)] && talk.problem == nil)
        }
        #expect(stage.asked.reasons.count == asked)
        await stage.end()
    }

    /// Where nobody signs, nothing of this is waited for.
    @Test func withoutAFingerNobodyHasToSeeThem() async throws {
        let patience = Patience()
        let stage = try await PhotoStage(phone: { $0.waitsOut = { _ in await patience.wait() } })
        let sending = try await stage.tap("look", Self.one, Self.two, isSeen: false), id = try stage.talk.firstBelow().id
        stage.talk.shows(.missed(.unreadable), for: Self.one.sha256, of: id, on: PhotoStage.here)
        await sending.value
        try await stage.got("look 1 2")
        #expect(patience.begun == 0 && stage.talk.problem == nil)
        await stage.end()
    }
}
