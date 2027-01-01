import MonadKit

/// What a sentence is about: photos, text files or both, and how many of each. A number alone is one of photos.
public struct Things: Equatable, Sendable, ExpressibleByIntegerLiteral {
    public var photos: Int
    public var files: Int
    public init(photos: Int = 0, files: Int = 0) { (self.photos, self.files) = (photos, files) }
    public init(integerLiteral count: Int) { self.init(photos: count) }

    static func += (one: inout Things, other: Things) { (one.photos, one.files) = (one.photos + other.photos, one.files + other.files) }

    public static let file = Things(files: 1)
    /// Where a computer takes files, both can always be meant.
    static let either = Things(photos: 1, files: 1)

    var count: Int { photos + files }
    var one: String { files == 0 ? "photo" : photos == 0 ? "file" : "photo or file" }
    var many: String { files == 0 ? "photos" : photos == 0 ? "files" : "photos and files" }
    var counted: String {
        let (photos, files) = (PhotoWords.photos(photos), files == 1 ? "1 file" : "\(files) files")
        return self.files == 0 ? photos : self.photos == 0 ? files : "\(photos) and \(files)"
    }
}

/// What the app says of the photos of a message, and in the same words of its text files. `what`: which of them it is about.
public enum PhotoWords {
    /// What somebody was about to do when photos cannot go, and so what helps.
    enum Moment { case adding, chosen, again }

    public static func photos(_ count: Int) -> String { count == 1 ? "1 photo" : "\(count) photos" }
    /// Above it where it is shown large, and what a tile is called.
    public static func title(_ number: Int, of count: Int) -> String { "Photo \(number) of \(count)" }
    /// The same in a conversation, as its words are called there.
    public static func yours(_ number: Int, of count: Int) -> String { "You: photo \(number) of \(count)" }

    /// Below those of a message that can be seen, where it has more than any app of monad sends.
    public static func notShown(_ count: Int) -> String { "\(count) more \(count == 1 ? "photo is" : "photos are") not shown here." }

    // MARK: Where one writes

    public static let loading = loading(1)
    public static func loading(_ what: Things) -> String { "Loading the \(what.many). One that is only in iCloud can take a while." }
    public static func added(_ what: Things) -> String { "\(what.counted) added." }
    public static let removed = removed(1)
    public static func removed(_ what: Things) -> String { "\(what.files == 0 ? "Photo" : "File") removed." }
    static func notLoaded(_ count: Int) -> String {
        count == 1
            ? "This photo could not be loaded. If it is in iCloud, check the connection and choose it again."
            : "\(photos(count)) could not be loaded. If they are in iCloud, check the connection and choose them again."
    }
    static func thereAlready(_ what: Things) -> String {
        what.count == 1 ? "That \(what.one) is there already." : "\(what.count) of these \(what.many) are there already."
    }
    /// The app ended meanwhile.
    static func notLoadedAnyMore(_ what: Things) -> String {
        what.count == 1 ? "\(what.counted) was not loaded any more. Choose it again." : "\(what.counted) were not loaded any more. Choose them again."
    }
    static let most = most(1)
    static func most(_ what: Things) -> String { "A message has at most \(PhotoTray.most) \(what.many)." }
    static func goneFromTheField(_ machine: String, _ what: Things = 1) -> String { "A \(what.one) is not on \(machine) any more. Take it out, or choose it again." }

    /// Nobody may think that what was taken back or stopped is nowhere. Nil for none. `isSure`: not where one of them is still on its way.
    static func stay(_ what: Things, isSure: Bool = true, on machine: String) -> String? {
        switch what.count {
        case 0: nil
        case 1: "\(what.counted) \(isSure ? "is" : "may be") on \(machine) already and stays there until its room is needed."
        default: "\(what.counted) \(isSure ? "are" : "may be") on \(machine) already and stay there until their room is needed."
        }
    }

    // MARK: Whether they can go

    /// The chat keeps its model, so no other one can be chosen there.
    private static let elsewhere = "For photos start a new session with another model"

    /// Nil where they can. `model`: its name, where it has one. `keepsModel`: the chat can never have another one. `canLeave`: another computer can be
    /// chosen too. Only the computer can be too old for files: every model reads them.
    static func why(
        _ offer: PhotoOffer, _ model: String?, on machine: String, canChoose: Bool, keepsModel: Bool = false, canLeave: Bool = false, _ moment: Moment,
        _ what: Things = 1
    ) -> String? {
        guard let fact = fact(offer, model, on: machine, what) else { return nil }
        let words = model == nil && offer == .off(.blind) ? "T\(fact.dropFirst())" : fact
        let help: String? =
            switch (offer, moment) {
            case (.off(.noModel), _), (.off(.notSaid), _), (.none, .adding): nil
            case (.none, .chosen): "\(canLeave ? "Choose another computer" : "Update it"), or take the \(what.many) out."
            case (.none, .again): "Update it first."
            // The person's own server can be on again soon.
            case (.off(.notOffered), _): "For another model start a new session."
            case (_, .chosen) where keepsModel: "\(elsewhere), or take them out."
            case _ where keepsModel: "\(elsewhere)."
            case (_, .adding): canChoose ? "Choose another model." : nil
            case (_, .chosen): canChoose ? "Choose another model, or take the photos out." : "Take the photos out."
            case (_, .again): canChoose ? "Choose another model first." : nil
            }
        return [words, help].compactMap(\.self).joined(separator: " ")
    }

    /// The same without what helps, for behind a colon.
    static func fact(_ offer: PhotoOffer, _ model: String?, on machine: String, _ what: Things = 1) -> String? {
        switch offer {
        case .open: nil
        case .none: "monad on \(machine) is too old for \(what.many)."
        case .off(.notSaid): "\(machine) has not said yet whether it takes \(what.many)."
        case .off(.noModel): "Choose a model first. Not every model can see photos."
        case .off(.blind): "\(model ?? "this model") cannot see photos."
        case .off(.notKnown): "\(machine) does not know whether \(model ?? "this model") can see photos."
        case .off(.notOffered): "\(model ?? "this model") is not offered on \(machine) now. Its server may be off."
        }
    }

    // MARK: On their way

    static func sending(_ number: Int, of count: Int, _ what: Things = 1) -> String {
        count == 1 ? "Sending the \(what.one)" : "Sending \(what.one) \(number) of \(count)"
    }
    /// At a message in a conversation. `inDoubt`: an earlier try can have arrived.
    static func sending(_ way: PhotoOnItsWay, isSigned: Bool, inDoubt: Bool, _ what: Things = 1) -> String {
        "\(sending(way.number, of: way.count, what)). Keep the app open.\(isSigned ? " Your fingerprint comes after the last one." : "")"
            + (inDoubt ? " An earlier try may have arrived." : "")
    }

    // MARK: In the place of a photo

    static func none(_ miss: PhotoMiss, isAway: Bool, on machine: String, _ what: Things = 1) -> String {
        switch miss {
        case .missed: isAway ? "\(machine) is away. The \(what.one) comes when it is back." : "This \(what.one) did not come through."
        case .gone: "This \(what.one) is not on \(machine) any more."
        case .unreadable: "This \(what.one) cannot be shown."
        case .removed: "This phone is not paired with \(machine) any more. Pair it again to see this \(what.one)."
        }
    }

    /// Photos of it are there by the time the finger is asked for, so it is not said that nothing was sent. `what`: what did not happen.
    static func notConfirmed(_ what: String, on machine: String) -> String {
        "Not confirmed, so \(what). If Face ID or Touch ID was changed on this phone, pair it with \(machine) again."
    }

    // MARK: At a start

    static let beforeTheFinger = beforeTheFinger(1)
    static func beforeTheFinger(_ what: Things) -> String { "Keep the app open. Your fingerprint comes after the last \(what.one)." }
    static let stopped = "Stopped. Nothing was started."
    /// `why`: from `notThrough`.
    static func notStarted(_ why: String) -> String { "Nothing was started: \(why)" }
    static let startLocked = "Nothing was started, because this phone is locked. Unlock it and try again."
    static func startMissing(on machine: String, _ what: Things = 1) -> String {
        "A \(what.one) was not on \(machine) any more, so nothing was started. Tap Start again."
    }
    static let startNotInSight = "Nothing was started, because something else was on screen. Tap Start again."

    // MARK: At a message

    /// An earlier try can have arrived, and then only this one was not sent.
    static func notSent(_ why: String, inDoubt: Bool) -> ConversationModel.Outgoing.State {
        inDoubt ? .unsure("Not sure whether it arrived. This try was not sent: \(why)") : .failed("Not sent: \(why)")
    }
    /// Somebody chose a model of somebody else since the tap.
    static func runsOn(_ model: String) -> String { "this chat runs on \(model) by now." }
    /// The model is the same, but not who has it: another address, or a key instead of a plan.
    static func isWithSomebodyElse(on machine: String) -> String { "\(machine) says something else by now of who gets this chat." }
    /// Somebody chose another model since the tap, and nobody knows whether that counted.
    static func noAnswer(on machine: String) -> String { "\(machine) did not say whether your change of the model counted." }
    /// Why a photo did not arrive. `isOn`: the app is on screen. `words`: what is said of such a failure elsewhere.
    static func notThrough(_ failure: MachineFailure, isOn: Bool, _ words: String, _ what: Things = 1) -> String {
        switch failure {
        case .notThrough, .lineTooSlow: "this connection is too slow for \(what.many) now. Each has 30 seconds."
        case .unreachable where !isOn: "a \(what.one) did not get through, because the app was not open."
        case .lineBroke, .lineClosed: "a \(what.one) did not get through. The connection broke."
        default: "a \(what.one) did not get through. \(words)"
        }
    }
    /// Photos of it can be there, so it is not said that nothing was sent.
    static func locked(inDoubt: Bool) -> ConversationModel.Outgoing.State {
        inDoubt
            ? .unsure("Not sure whether it arrived. This try was not sent, because this phone is locked. Unlock it and try again.")
            : .failed("The message was not sent, because this phone is locked. Unlock it and try again.")
    }
    static func missing(on machine: String, _ what: Things = 1) -> String {
        "A \(what.one) of this message was not on \(machine) any more. Tap Again to send it once more."
    }
    static func nowhere(on machine: String, _ what: Things = 1) -> String {
        "A \(what.one) of this message is neither on \(machine) nor on this phone any more. Take the message back, take that \(what.one) out and choose it again."
    }
    /// Without its photos the message before it says something else, and so would this one.
    static let behind = "Not sent yet, because of the message before it."
    static let behindTaken = "Not sent yet, because the message before it was taken back."
    /// What a finger is for has to be there to be seen, and somebody had scrolled it away.
    static func notInSight(inDoubt: Bool, _ what: Things = 1) -> String {
        inDoubt
            ? "Not sure whether a message with \(what.many) arrived. Trying again needs your fingerprint. Tap Again while its \(what.many) are on screen."
            : "A message with \(what.many) was not sent yet, because it needs your fingerprint. Tap Again while its \(what.many) are on screen."
    }
    /// The message is there, and a photo of it is still on its way.
    static let notThereYet = notThereYet(1)
    static func notThereYet(_ what: Things) -> String { "A \(what.one) of this message is not to be seen here yet. Tap Again once it is." }
    /// One did not come, and only a tap on it asks for it once more.
    static let didNotCome = didNotCome(1)
    static func didNotCome(_ what: Things) -> String { "A \(what.one) of this message did not come through. Tap it to load it again, then tap Again." }
    /// They are all there, and somebody has to go up or down for some.
    static let notEachSeen = notEachSeen(1)
    static func notEachSeen(_ what: Things) -> String { "Not every \(what.one) of this message was on screen yet. Look at each, then tap Again." }
    /// It is none that this app shows, so there is nothing to wait for.
    static let neverShown = neverShown(1)
    static func neverShown(_ what: Things) -> String {
        "This message needs your fingerprint, and a \(what.one) of it cannot be shown here. Take the message back and take that \(what.one) out."
    }
    /// It waits on the computer. `keepsModel` as above.
    static func waitsForEyes(_ model: String, canChoose: Bool, keepsModel: Bool = false) -> String {
        let help = keepsModel ? "Take it back. \(elsewhere)." : canChoose ? "Choose another model, or take it back." : "Take it back."
        return "\(model) cannot see the photos of this message. \(help)"
    }
}
