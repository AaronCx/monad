import MonadKit
import Testing

@testable import MonadModels

/// What a person reads of the photos of a message.
@Suite struct PhotoWordsTests {
    private static let (studio, model) = ("Studio", "qwen3.8-27b")

    @Test func whereOneWrites() {
        #expect(PhotoWords.notLoaded(1) == "This photo could not be loaded. If it is in iCloud, check the connection and choose it again.")
        #expect(PhotoWords.notLoaded(2) == "2 photos could not be loaded. If they are in iCloud, check the connection and choose them again.")
        #expect(PhotoWords.thereAlready(1) == "That photo is there already.")
        #expect(PhotoWords.thereAlready(2) == "2 of these photos are there already.")
        #expect(PhotoWords.notLoadedAnyMore(1) == "1 photo was not loaded any more. Choose it again.")
        #expect(PhotoWords.notLoadedAnyMore(3) == "3 photos were not loaded any more. Choose them again.")
        #expect(PhotoWords.most == "A message has at most 5 photos.")
        #expect(PhotoWords.goneFromTheField("Studio") == "A photo is not on Studio any more. Take it out, or choose it again.")
        #expect(PhotoWords.stay(0, on: "Studio") == nil)
        #expect(PhotoWords.stay(1, on: "Studio") == "1 photo is on Studio already and stays there until its room is needed.")
        #expect(PhotoWords.stay(2, on: "Studio") == "2 photos are on Studio already and stay there until their room is needed.")
        #expect(PhotoWords.stay(1, isSure: false, on: "Studio") == "1 photo may be on Studio already and stays there until its room is needed.")
        #expect(PhotoWords.stay(2, isSure: false, on: "Studio") == "2 photos may be on Studio already and stay there until their room is needed.")
    }

    /// After a tap on the button, with photos chosen, and at a message that did not go out.
    @Test(arguments: [
        (.open, true, nil, nil, nil),
        (
            .off(.blind), true, "qwen3.8-27b cannot see photos. Choose another model.", "qwen3.8-27b cannot see photos. Choose another model, or take the photos out.",
            "qwen3.8-27b cannot see photos. Choose another model first."
        ),
        (.off(.blind), false, "qwen3.8-27b cannot see photos.", "qwen3.8-27b cannot see photos. Take the photos out.", "qwen3.8-27b cannot see photos."),
        (
            .off(.notKnown), true, "Studio does not know whether qwen3.8-27b can see photos. Choose another model.",
            "Studio does not know whether qwen3.8-27b can see photos. Choose another model, or take the photos out.",
            "Studio does not know whether qwen3.8-27b can see photos. Choose another model first."
        ),
        (
            .off(.noModel), true, "Choose a model first. Not every model can see photos.", "Choose a model first. Not every model can see photos.",
            "Choose a model first. Not every model can see photos."
        ),
        (
            .off(.notSaid), true, "Studio has not said yet whether it takes photos.", "Studio has not said yet whether it takes photos.",
            "Studio has not said yet whether it takes photos."
        ),
        (
            .none, true, "monad on Studio is too old for photos.", "monad on Studio is too old for photos. Update it, or take the photos out.",
            "monad on Studio is too old for photos. Update it first."
        ),
    ] as [(PhotoOffer, Bool, String?, String?, String?)])
    func whyTheyCannotGo(offer: PhotoOffer, canChoose: Bool, adding: String?, chosen: String?, again: String?) {
        func why(_ moment: PhotoWords.Moment) -> String? { PhotoWords.why(offer, Self.model, on: Self.studio, canChoose: canChoose, moment) }
        #expect(why(.adding) == adding)
        #expect(why(.chosen) == chosen)
        #expect(why(.again) == again)
    }

    /// A new session can begin on another computer.
    @Test func whereAnotherComputerCanBeChosen() {
        func why(_ offer: PhotoOffer) -> String? { PhotoWords.why(offer, Self.model, on: Self.studio, canChoose: true, canLeave: true, .chosen) }
        #expect(why(.none) == "monad on Studio is too old for photos. Choose another computer, or take the photos out.")
        #expect(why(.off(.blind)) == "qwen3.8-27b cannot see photos. Choose another model, or take the photos out.")
    }

    /// Another model is only in another session, whether or not the computer can be asked now.
    @Test(arguments: [false, true]) func whereTheChatKeepsItsModel(canChoose: Bool) {
        func why(_ offer: PhotoOffer, _ moment: PhotoWords.Moment) -> String? {
            PhotoWords.why(offer, Self.model, on: Self.studio, canChoose: canChoose, keepsModel: true, moment)
        }
        let elsewhere = "For photos start a new session with another model", off = "qwen3.8-27b is not offered on Studio now. Its server may be off. For another model start a new session."
        for (offer, fact) in [(PhotoOffer.off(.blind), "qwen3.8-27b cannot see photos."), (.off(.notKnown), "Studio does not know whether qwen3.8-27b can see photos.")] {
            #expect(why(offer, .adding) == "\(fact) \(elsewhere).")
            #expect(why(offer, .chosen) == "\(fact) \(elsewhere), or take them out.")
            #expect(why(offer, .again) == "\(fact) \(elsewhere).")
        }
        for moment in [PhotoWords.Moment.adding, .chosen, .again] { #expect(why(.off(.notOffered), moment) == off) }
        // What has nothing to do with the model is as anywhere.
        #expect(why(.none, .chosen) == "monad on Studio is too old for photos. Update it, or take the photos out.")
        #expect(why(.off(.notSaid), .adding) == "Studio has not said yet whether it takes photos.")
        #expect(
            PhotoWords.waitsForEyes(Self.model, canChoose: canChoose, keepsModel: true)
                == "qwen3.8-27b cannot see the photos of this message. Take it back. \(elsewhere).")
    }

    @Test func aModelWithoutAName() {
        #expect(PhotoWords.why(.off(.blind), nil, on: "Studio", canChoose: false, .adding) == "This model cannot see photos.")
        #expect(PhotoWords.why(.off(.notKnown), nil, on: "Studio", canChoose: false, .adding) == "Studio does not know whether this model can see photos.")
        #expect(PhotoWords.notSent(PhotoWords.fact(.off(.blind), nil, on: "Studio") ?? "", inDoubt: false) == .failed("Not sent: this model cannot see photos."))
    }

    @Test func inAConversation() {
        func sending(_ number: Int, _ count: Int, _ isSigned: Bool, _ inDoubt: Bool) -> String {
            PhotoWords.sending(PhotoOnItsWay(number: number, count: count), isSigned: isSigned, inDoubt: inDoubt)
        }
        #expect(sending(2, 5, false, false) == "Sending photo 2 of 5. Keep the app open.")
        #expect(sending(1, 1, false, false) == "Sending the photo. Keep the app open.")
        #expect(sending(2, 5, true, false) == "Sending photo 2 of 5. Keep the app open. Your fingerprint comes after the last one.")
        #expect(sending(1, 1, false, true) == "Sending the photo. Keep the app open. An earlier try may have arrived.")
        #expect(PhotoWords.title(1, of: 3) == "Photo 1 of 3" && PhotoWords.yours(1, of: 3) == "You: photo 1 of 3")
        #expect(PhotoWords.photos(1) == "1 photo" && PhotoWords.photos(2) == "2 photos")
        #expect(PhotoWords.notShown(1) == "1 more photo is not shown here." && PhotoWords.notShown(13) == "13 more photos are not shown here.")
        #expect(PhotoWords.added(1) == "1 photo added." && PhotoWords.added(3) == "3 photos added." && PhotoWords.removed == "Photo removed.")
        #expect(PhotoWords.loading == "Loading the photos. One that is only in iCloud can take a while.")
    }

    @Test(arguments: [
        (.missed, true, "Studio is away. The photo comes when it is back."), (.missed, false, "This photo did not come through."),
        (.gone, true, "This photo is not on Studio any more."), (.unreadable, false, "This photo cannot be shown."),
        (.removed, true, "This phone is not paired with Studio any more. Pair it again to see this photo."),
    ] as [(PhotoMiss, Bool, String)])
    func inThePlaceOfAPhoto(miss: PhotoMiss, isAway: Bool, words: String) {
        #expect(PhotoWords.none(miss, isAway: isAway, on: Self.studio) == words)
    }

    @Test func atAStart() {
        #expect(PhotoWords.sending(2, of: 5) == "Sending photo 2 of 5")
        #expect(PhotoWords.sending(1, of: 1) == "Sending the photo")
        #expect(PhotoWords.beforeTheFinger == "Keep the app open. Your fingerprint comes after the last photo.")
        #expect(PhotoWords.stopped == "Stopped. Nothing was started.")
        #expect(PhotoWords.notStarted("a photo did not get through. The connection broke.") == "Nothing was started: a photo did not get through. The connection broke.")
        #expect(PhotoWords.startLocked == "Nothing was started, because this phone is locked. Unlock it and try again.")
        #expect(PhotoWords.startMissing(on: "Studio") == "A photo was not on Studio any more, so nothing was started. Tap Start again.")
        #expect(
            PhotoWords.notConfirmed("nothing was started", on: "Studio")
                == "Not confirmed, so nothing was started. If Face ID or Touch ID was changed on this phone, pair it with Studio again.")
        #expect(PhotoWords.startNotInSight == "Nothing was started, because something else was on screen. Tap Start again.")
    }

    /// An earlier try can have arrived, and then nobody says that nothing was sent.
    @Test func atAMessage() {
        #expect(PhotoWords.notSent(PhotoWords.runsOn(Self.model), inDoubt: false) == .failed("Not sent: this chat runs on qwen3.8-27b by now."))
        #expect(PhotoWords.isWithSomebodyElse(on: "Studio") == "Studio says something else by now of who gets this chat.")
        #expect(PhotoWords.noAnswer(on: "Studio") == "Studio did not say whether your change of the model counted.")
        #expect(
            PhotoWords.notSent(PhotoWords.runsOn(Self.model), inDoubt: true)
                == .unsure("Not sure whether it arrived. This try was not sent: this chat runs on qwen3.8-27b by now."))
        #expect(PhotoWords.locked(inDoubt: false) == .failed("The message was not sent, because this phone is locked. Unlock it and try again."))
        #expect(
            PhotoWords.locked(inDoubt: true)
                == .unsure("Not sure whether it arrived. This try was not sent, because this phone is locked. Unlock it and try again."))
        #expect(PhotoWords.missing(on: "Studio") == "A photo of this message was not on Studio any more. Tap Again to send it once more.")
        #expect(
            PhotoWords.nowhere(on: "Studio")
                == "A photo of this message is neither on Studio nor on this phone any more. Take the message back, take that photo out and choose it again.")
        #expect(PhotoWords.behind == "Not sent yet, because of the message before it.")
        #expect(PhotoWords.behindTaken == "Not sent yet, because the message before it was taken back.")
        #expect(
            PhotoWords.notInSight(inDoubt: false) == "A message with photos was not sent yet, because it needs your fingerprint. Tap Again while its photos are on screen.")
        #expect(
            PhotoWords.notInSight(inDoubt: true)
                == "Not sure whether a message with photos arrived. Trying again needs your fingerprint. Tap Again while its photos are on screen.")
        #expect(PhotoWords.notThereYet == "A photo of this message is not to be seen here yet. Tap Again once it is.")
        #expect(PhotoWords.didNotCome == "A photo of this message did not come through. Tap it to load it again, then tap Again.")
        #expect(PhotoWords.notEachSeen == "Not every photo of this message was on screen yet. Look at each, then tap Again.")
        #expect(
            PhotoWords.neverShown
                == "This message needs your fingerprint, and a photo of it cannot be shown here. Take the message back and take that photo out.")
        #expect(
            PhotoWords.waitsForEyes(Self.model, canChoose: true) == "qwen3.8-27b cannot see the photos of this message. Choose another model, or take it back.")
        #expect(PhotoWords.waitsForEyes(Self.model, canChoose: false) == "qwen3.8-27b cannot see the photos of this message. Take it back.")
    }

    @Test(arguments: [
        (.notThrough, true, "this connection is too slow for photos now. Each has 30 seconds."),
        (.lineTooSlow, false, "this connection is too slow for photos now. Each has 30 seconds."),
        (.lineBroke, true, "a photo did not get through. The connection broke."), (.lineClosed, true, "a photo did not get through. The connection broke."),
        (.lineBroke, false, "a photo did not get through, because the app was not open."),
        (.unreachable("x"), false, "a photo did not get through, because the app was not open."),
        (.unreachable("x"), true, "a photo did not get through. It is off."),
        (.refused(status: 415, code: "attachment_refused", message: "x"), false, "a photo did not get through. It is off."),
    ] as [(MachineFailure, Bool, String)])
    func whyAPhotoDidNotArrive(failure: MachineFailure, isOn: Bool, words: String) {
        #expect(PhotoWords.notThrough(failure, isOn: isOn, "It is off.") == words)
    }
}
