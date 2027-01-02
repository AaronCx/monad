import Foundation

/// What came of one question to the computer while the phone pairs, after all of an answer was checked. A stranger's words are not
/// among it.
public enum PairingAnswer: Hashable, Sendable {
    /// The computer's 32 bytes, to `pair`.
    case requested(random: String)
    /// The six digits were not typed yet.
    case waiting
    /// They were, and this is for the approval key to sign.
    case confirmed(nonce: String)
    case paired(deviceId: String)
    /// A signed refusal, by its code.
    case refused(code: String)
    /// A signed answer that this app cannot read.
    case unreadable
    /// An unsigned 502, 503 or 504: Tailscale answers, and nothing behind it does.
    case noMonadd
    /// An unsigned 408 or 413.
    case notThrough
    /// Any other unsigned answer.
    case stranger(status: Int)
    case nothing
    /// The computer of a code with addresses at home was not found, so nobody was asked.
    case notAtHome(HomeMiss)
    /// The request key cannot sign while the phone is locked, so nothing was sent.
    case locked
    /// The request key does not open any more.
    case keyGone
}

extension PairingAnswer {
    /// Whether the computer said it. Anybody on the way can say the rest.
    var isSigned: Bool {
        switch self {
        case .requested, .waiting, .confirmed, .paired, .refused, .unreadable: true
        case .noMonadd, .notThrough, .stranger, .nothing, .notAtHome, .locked, .keyGone: false
        }
    }
}

/// Why no answer came from the computer of a code with addresses at home.
public enum HomeMiss: Hashable, Sendable, CaseIterable {
    /// Nobody there showed the key, and nobody answered through Tailscale, or the code has no name in it.
    case silent
    /// iOS does not let this app into the local network, or still asks the person.
    case notAllowed
    /// The phone is in no private network.
    case noNetwork
    /// Somebody there showed the key, was asked, and no answer came. A second try right after it brought none either.
    case broke
}

/// Where a code came from. The camera sees what is on a screen in front of the person, and a text can have come from anybody.
public enum CodeSource: Hashable, Sendable { case camera, text }

/// Why a code ended on this phone. Each has a name of its own, so that the screen can say what to do now.
public enum PairingEnd: Hashable, Sendable, CaseIterable {
    /// The four digits did not fit three times.
    case threeEntries
    /// There was no entry left when the app was started. Whether one of them had fitted is written nowhere.
    case entriesUsed
    /// The person says that the computer shows no four digits.
    case noCode
    /// "Paired" came before the phone had approved anything, so it did not come from the computer.
    case notByUs
    /// Five minutes went by on this phone, or its clock was set back.
    case over
    /// The computer said, signed, that its time was over.
    case expired
    /// It said that the six digits were wrong three times, or that somebody cancelled.
    case failed
    /// It said that another device was first, or this one in an earlier try.
    case used
    /// The door does not know the code. Nobody signed that.
    case doesNotWork
    /// Another code with the same id is not the same, so one of the two was changed. The phone cannot know which.
    case changed
    /// The computer that has the key of the code, and answered at home, does not know it. Nobody signed that either.
    case unknownThere
    /// The computer said, signed, that it removed this phone.
    case removed
    /// What the phone had kept of it was not whole.
    case broken
    /// One of the phone's two keys for it cannot be used any more.
    case keyGone
}

/// What the screen says beside the camera.
public enum PairingNotice: Hashable, Sendable {
    case noLink
    /// A link of the first form, without the computer's keys.
    case olderMonad
    /// A link of a form that this app does not know yet.
    case newerMonad
    /// It came as a text, and only the screen of the computer may show it.
    case cameraOnly
    case notInTailnet
    /// A code with addresses at home whose other address is not in Tailscale, or one of which is this phone itself.
    case leadsAway
    /// This code was taken before, and ended on this phone. The one that ended last gives its reason again.
    case endedBefore
    /// It has the id of the pairing that is under way, and is not its code. That one goes on: its approval went out, so the computer had shown that it is its own.
    case otherText
    /// The Keychain did not answer, so the code was not taken.
    case keychain
    /// The phone cannot make a key: no passcode, or no Face ID or Touch ID.
    case noKey
    case ended(PairingEnd)
}

/// What the screen says beside a step that did not go on.
public enum PairingTrouble: Hashable, Sendable {
    // The phone goes on asking by itself.
    case unreachable
    /// `hasTailnet`: the code has a name in Tailscale too, so the computer was looked for there as well.
    case notAtHome(HomeMiss, hasTailnet: Bool)
    case noMonadd
    case notThrough
    case stranger
    case tooManyRequests
    /// It asks again when the phone is unlocked.
    case locked

    // The person has to tap.
    case clocksDiffer
    case otherLogin
    case softwareKey
    case unreadable
    /// Any other signed refusal, by its code. That is not for the screen: whoever changed a link can sign any text.
    case fault(code: String)
    /// Also when the finger was not asked for, because of another code.
    case notConfirmed
    /// It could not be written, so the step was not taken.
    case keychain

    /// The four digits did not fit.
    case wrongDigits
}

/// A pairing from the code to the record of the computer (decision record 0014, "Pairing"), as a value: something happens, and it
/// says what is to be done. It knows no clock, no Keychain, no network and no view.
///
/// Whoever runs it does the effects in their order, one after the other, and tells what came of each with the effect's number. What
/// has another number than the one that is waited for came too late and changes nothing.
public struct PairingFlow: Sendable {
    public enum State: Hashable, Sendable {
        /// Until the Keychain has said what is there.
        case opening
        /// `notice` says why the last code ended, or what was wrong with the last text.
        case scan
        /// A computer with this id is paired already, under this name. With other keys it can be somebody else's, who changed the link. `host`
        /// has every place that the new code leads to: nothing of it was checked yet.
        case replace(name: String, host: String, hasOtherKeys: Bool)
        case storing
        case asking
        case storingRandom
        case revealing
        /// The six digits for the computer, and a field for its four. Nothing is asked while they are there.
        case comparing(digits: String, triesLeft: Int)
        /// The four fitted. Held, it waits for the person to confirm. It is late as in `finishing`, after an approval that went out.
        case confirming(isLate: Bool)
        case approving
        case storingApproval
        /// The approval went out. Late, the person can also look at the computer or read another code.
        case finishing(isLate: Bool)
        case recording
        case done(name: String)
    }

    public enum Event: Sendable {
        /// The app is there, or there again, or the phone was unlocked.
        case returned
        /// The time of `wake` has come.
        case timeWentBy
        /// What the Keychain has. Without the ended codes no code can be taken, so nil is no answer.
        case stored(StoredPairing, EndedCodes?)
        /// What the camera saw, as often as it sees it, or what was pasted.
        case read(String, from: CodeSource = .text)
        case made(MadeKeys, number: Int)
        /// Whether a new pairing may take the place of the old one.
        case mayReplace(Bool)
        /// Whether something was written or deleted.
        case wrote(Bool, number: Int)
        /// `door` is the one that the phone knows after it. `at` is where the question went, when that was home: whoever is there had shown the key
        /// of the code.
        case answered(PairingAnswer, door: String?, at: HomeAddress? = nil, number: Int)
        case pauseIsOver(number: Int)
        /// What the person typed as the computer's four digits.
        case entered(String)
        case computerShowsNoCode
        case approved(Finger, number: Int)
        /// "Try again", and "Confirm".
        case tryAgain
    }

    public enum MadeKeys: Sendable {
        /// `replacing` is what the phone knows of this computer when it is paired already.
        case keys(PairingKeys, replacing: (name: String, hasOtherKeys: Bool)?)
        case noKey
        case noAnswer
    }

    public enum Finger: Hashable, Sendable {
        case signed(String)
        case notConfirmed
        case keyGone
    }

    public enum Effect: Hashable, Sendable {
        /// Gives `stored`.
        case readStore
        /// Makes two keys and looks whether this computer is paired. Gives `made`.
        case makeKeys(ProofLink, number: Int)
        // These give `wrote`.
        case writeItem(PairingItem, number: Int)
        case writeEnded(EndedCodes, number: Int)
        case writeRecord(PairingRecord, number: Int)
        case deleteItem(number: Int)
        // These give `answered`. The second one is signed by the approval key too when it has an approval.
        case askPair(PairingItem, number: Int)
        case askToken(PairingItem, Approval?, number: Int)
        /// Gives `approved`.
        case approve(PairingItem, nonce: String, number: Int)
        /// Gives `pauseIsOver`.
        case pause(Duration, number: Int)
        /// Gives `timeWentBy` at this time of the phone's clock.
        case wake(at: Int64)
    }

    public private(set) var notice: PairingNotice?
    public private(set) var trouble: PairingTrouble?

    private let takesAnyHost: Bool
    /// Of the code that is under way. The question about another one stands before it.
    private var current = State.opening
    /// As the Keychain has it, but for a door or addresses at home that could not be written.
    private var item: PairingItem?
    private var place = Place.unknown
    private var cameThroughTailnet = false
    private var isLate = false
    private var candidate: Candidate?
    /// The code that could not be taken last. The camera sees it many times in a second.
    private var refused: (text: String, at: Int64)?

    private var ended = EndedCodes()
    /// The code that ended last, and why. The camera still sees that one too, and the person has to read the reason.
    private var last: (mark: EndedCodes.Mark, why: PairingEnd)?
    /// What the Keychain still has to do for a code that ended.
    private var isMarkMissing = false
    private var isItemLeft = false

    private var number = 0
    private var awaited: (number: Int, what: Awaited)?
    /// What a tap does.
    private var held: Held?

    /// Where the computer answered last.
    private enum Place: Equatable {
        /// Nowhere yet, to this code and since the app was started.
        case unknown
        case home(HomeAddress)
        case tailnet
    }

    /// A code that was read, before it takes the place of the one that is there.
    private struct Candidate {
        let text: String
        let link: ProofLink
        let readAt: Int64
        let number: Int
        /// Once there are keys and a question about the computer that is paired already.
        var question: (keys: PairingKeys, old: (name: String, hasOtherKeys: Bool))?
    }

    private enum Awaited {
        case mark, deletion
        /// The mark of the code before this one.
        case markBefore(PairingItem)
        case item(PairingItem)
        case random(PairingItem)
        case entry(PairingItem, digits: String)
        case approvalOut(PairingItem, Approval)
        case record(PairingRecord)
        case answer(Question)
        case finger(nonce: String)
        case pause
    }

    private enum Question { case pair, token, tokenWithApproval }

    private enum Held {
        case ask
        case random(PairingItem)
        case record(PairingRecord)
    }

    public init(takesAnyHost: Bool = Self.takesAnyHost) { self.takesAnyHost = takesAnyHost }

    /// Only a Debug build takes a link that does not lead into a tailnet, for a test's monadd.
    public static var takesAnyHost: Bool {
        #if DEBUG
        true
        #else
        false
        #endif
    }

    public var state: State {
        guard let candidate, let old = candidate.question?.old else { return current }
        return .replace(name: old.name, host: candidate.link.places, hasOtherKeys: old.hasOtherKeys)
    }
    /// Whether nothing goes on before the person taps.
    public var isHeld: Bool { held != nil || state == .opening && trouble != nil }
    /// Whom the person pairs with, by where the answer came from. At home only the key was compared, and whoever makes a false code writes his own key
    /// into it and any name that he likes. So it is the address there, which stands beside the code on the computer too. Through Tailscale it is the name,
    /// and the system has checked that. Before anybody answered it is every place that the code leads to.
    public var host: String? {
        item.map { item in
            switch place {
            case .unknown: item.link.places
            case .home(let address): address.host
            case .tailnet: item.link.host
            }
        }
    }
    /// Whom `trouble` is about. What comes through Tailscale without a signature says nothing of who the computer is, and no address at home was asked then.
    public var troubleHost: String? { cameThroughTailnet ? item?.link.host : host }
    private var home: HomeAddress? { if case .home(let address) = place { address } else { nil } }
    /// What the code calls the computer, where that answers at home and so nobody has checked it.
    public var uncheckedName: String? { home == nil ? nil : item?.link.name }
    /// False while `host` is a list of places.
    public var hasOneName: Bool { place != .unknown || item?.link.hasOnePlace ?? true }
    /// Whether this is the code that is under way, in either of its two texts. Whoever looked for another one has only found that one again.
    /// False while it has addresses at home that the phone cannot keep yet: the camera goes on, and sees it once more a moment later.
    public func has(_ text: String, from source: CodeSource = .text) -> Bool {
        guard let item, let link = ProofLink(source.read(text), takesTestAddress: takesAnyHost), source == .camera || !link.isForTheCameraOnly
        else { return false }
        return item.link.isSamePairing(as: link) && !(isNewerUnwritten && bringsHomes(link))
    }

    // MARK: - What happens

    /// `now` is this phone's clock, in milliseconds.
    public mutating func on(_ event: Event, now: Int64) -> [Effect] {
        lookAtTheTime(now) + take(event, now)
    }

    private mutating func lookAtTheTime(_ now: Int64) -> [Effect] {
        if let candidate, PairingItem.isOver(readAt: candidate.readAt, now: now) {
            (self.candidate, refused, notice) = (nil, (candidate.text, now), .ended(.over))
        }
        guard let item, PairingItem.isOver(readAt: item.readAt, now: now) else { return [] }
        guard item.approvalWentOut else { return end(.over) }
        // The computer can have this phone, and only its answer be lost.
        isLate = true
        switch current {
        case .confirming: current = .confirming(isLate: true)
        case .finishing: current = .finishing(isLate: true)
        default: break
        }
        return []
    }

    private mutating func take(_ event: Event, _ now: Int64) -> [Effect] {
        switch event {
        case .timeWentBy:
            // It came too early, or the clock was set back a little.
            guard let item, !isLate else { return [] }
            return [.wake(at: item.readAt + PairingItem.life)]
        case .returned:
            if current == .opening { return [.readStore] }
            if trouble == .locked { return goOnAfterATap() }
            if case .notAtHome(.notAllowed, _) = trouble { return askAfterAnAllow() }
            return awaited == nil ? tidy() : []
        case .tryAgain: return current == .opening ? [.readStore] : goOnAfterATap()
        case .stored(let stored, let ended): return open(stored, ended, now)
        case .read(let text, let source): return read(source.read(text), source, now)
        case .made(let keys, let number): return made(keys, number, now)
        case .mayReplace(let isYes):
            guard let candidate, let keys = candidate.question?.keys else { return [] }
            if isYes { return begin(candidate, keys, now) }
            (self.candidate, refused) = (nil, (candidate.text, now))
            return []
        case .wrote(let isDone, let number): return wrote(isDone, number, now)
        case .answered(let answer, let door, let home, let number):
            guard case .answer(let question) = came(number) else { return [] }
            // Without a signature it can be a word of Tailscale's, as a 502 is, and that says nothing of who the computer is.
            if let home { place = .home(home) } else if answer.isSigned { place = .tailnet }
            let wasNobodyFound = if case .notAtHome = answer { true } else { false }
            cameThroughTailnet = home == nil && !wasNobodyFound && item?.link.isInTailnet == true
            return learn(door) + take(answer, to: question, door, isAtHome: home != nil)
        case .pauseIsOver(let number): return came(number) == nil ? [] : ask()
        case .entered(let text): return enter(text)
        case .computerShowsNoCode:
            guard case .comparing = state else { return [] }
            return end(.noCode)
        case .approved(let finger, let number):
            guard case .finger(let nonce) = came(number) else { return [] }
            return approved(finger, nonce)
        }
    }

    // MARK: What is waited for

    private mutating func wait(for what: Awaited) -> Int {
        number += 1
        (awaited, held) = ((number, what), nil)
        return number
    }

    /// Nil for what came too late.
    private mutating func came(_ number: Int) -> Awaited? {
        guard let awaited, awaited.number == number else { return nil }
        self.awaited = nil
        return awaited.what
    }

    private mutating func hold(_ held: Held, _ trouble: PairingTrouble) -> [Effect] {
        (self.held, self.trouble) = (held, trouble)
        return []
    }

    private mutating func goOnAfterATap() -> [Effect] {
        guard let held else { return [] }
        trouble = nil
        switch held {
        case .ask: return ask()
        case .random(let next): return [.writeItem(next, number: wait(for: .random(next)))]
        case .record(let record): return [.writeRecord(record, number: wait(for: .record(record)))]
        }
    }

    // MARK: - The Keychain

    private mutating func open(_ stored: StoredPairing, _ ended: EndedCodes?, _ now: Int64) -> [Effect] {
        guard current == .opening else { return [] }
        guard let ended, stored != .noAnswer else {
            trouble = .keychain
            return []
        }
        (self.ended, current, trouble, notice) = (ended, .scan, nil, nil)
        switch stored {
        case .nothing, .noAnswer: return []
        case .broken(let mark):
            if let mark, !ended.has(mark) {
                self.ended.add(mark)
                isMarkMissing = true
            }
            (isItemLeft, last, notice) = (true, mark.map { ($0, .broken) }, .ended(.broken))
            return tidy()
        case .item(let item) where ended.has(item.link, item.text):
            // The app was ended between the mark and the deletion. Nobody knows here why the code ended, so nothing is said.
            isItemLeft = true
            return tidy()
        case .item(let item): return goOn(with: item, now)
        }
    }

    private mutating func wrote(_ isDone: Bool, _ number: Int, _ now: Int64) -> [Effect] {
        switch came(number) {
        case .mark:
            isMarkMissing = !isDone
            return isDone ? tidy() : []
        case .deletion:
            isItemLeft = !isDone
            return []
        case .markBefore(let new):
            isMarkMissing = !isDone
            return isDone ? [.writeItem(new, number: wait(for: .item(new)))] : notTaken(new, now)
        case .item(let new):
            guard isDone else { return notTaken(new, now) + tidy() }
            // It stands where the one before it was.
            isItemLeft = false
            return goOn(with: new, now)
        case .random(let next):
            guard isDone else { return hold(.random(next), .keychain) }
            (item, current) = (next, .revealing)
            return ask()
        case .entry(let next, let digits):
            guard isDone else {
                trouble = .keychain
                return []
            }
            item = next
            return compare(digits, with: next)
        case .approvalOut(let next, let approval):
            guard isDone else {
                current = .confirming(isLate: false)
                return hold(.ask, .keychain)
            }
            item = next
            return send(approval)
        case .record(let record):
            guard isDone else { return hold(.record(record), .keychain) }
            leave()
            (current, notice) = (.done(name: record.name), nil)
            return tidy()
        case .answer, .finger, .pause, nil: return []
        }
    }

    /// The item says where it goes on, also after a start of the app. The four digits are typed again then, and a signature that did
    /// not go out is lost.
    private mutating func goOn(with item: PairingItem, _ now: Int64) -> [Effect] {
        self.item = item
        isLate = PairingItem.isOver(readAt: item.readAt, now: now)
        if item.approvalWentOut {
            current = .finishing(isLate: isLate)
        } else if isLate {
            return end(.over)
        } else if item.entries >= PairingItem.mostEntries {
            return end(.entriesUsed)
        } else {
            current = item.random == nil ? .asking : .revealing
        }
        return (isLate ? [] : [.wake(at: item.readAt + PairingItem.life)]) + ask()
    }

    // MARK: The end of a code

    private mutating func end(_ why: PairingEnd) -> [Effect] {
        leave(why)
        (current, notice) = (.scan, .ended(why))
        return tidy()
    }

    /// The code is over from here on, whatever the Keychain says to it. Without a reason when it was paired, or another one was read.
    private mutating func leave(_ why: PairingEnd? = nil) {
        guard let item else { return }
        let mark = EndedCodes.Mark(item.link, readAt: item.readAt)
        ended.add(mark)
        last = why.map { (mark, $0) }
        (isMarkMissing, isItemLeft) = (true, true)
        (self.item, place, cameThroughTailnet, isLate, awaited, held, trouble) = (nil, .unknown, false, false, nil, nil, nil)
    }

    /// The mark first, then the item goes: the same code would begin anew otherwise. What does not work now is done when the app is
    /// there again.
    private mutating func tidy() -> [Effect] {
        if isMarkMissing { return [.writeEnded(ended, number: wait(for: .mark))] }
        if isItemLeft { return [.deleteItem(number: wait(for: .deletion))] }
        return []
    }

    // MARK: - A code

    private mutating func read(_ text: String, _ source: CodeSource, _ now: Int64) -> [Effect] {
        // It could be one that ended.
        if current == .opening {
            notice = .keychain
            return []
        }
        // Read as in a test first, so that the person hears that it is the address.
        guard let link = ProofLink(text, takesTestAddress: true) else {
            notice = PairingNotice(ofNoLink: text)
            return []
        }
        guard source == .camera || !link.isForTheCameraOnly else {
            notice = .cameraOnly
            return []
        }
        guard takesAnyHost || ProofLink(text, takesTestAddress: false) != nil else {
            notice = link.homes.isEmpty ? .notInTailnet : .leadsAway
            return []
        }
        if let item, item.link.pairingId == link.pairingId {
            if item.link.isSamePairing(as: link) {
                (candidate, notice) = (nil, nil)
                return learn(text, link)
            }
            // Either of the two can be the computer's own. Once the approval went out it is the one under way: the four digits had fitted.
            guard !item.approvalWentOut else {
                notice = .otherText
                return []
            }
            return end(.changed)
        }
        if ended.has(link, text) {
            if let last, last.mark.sha256 == EndedCodes.Mark(link, readAt: now).sha256 { notice = .ended(last.why) } else { notice = .endedBefore }
            return []
        }
        if text == candidate?.text || current == .storing { return [] }
        if let refused, refused.text == text, (0..<3_000).contains(now - refused.at) { return [] }
        number += 1
        (candidate, notice) = (Candidate(text: text, link: link, readAt: now, number: number), nil)
        return [.makeKeys(link, number: number)]
    }

    private mutating func made(_ keys: MadeKeys, _ number: Int, _ now: Int64) -> [Effect] {
        guard let candidate, candidate.number == number, candidate.question == nil else { return [] }
        switch keys {
        case .keys(let keys, nil): return begin(candidate, keys, now)
        case .keys(let keys, let old?): self.candidate?.question = (keys, old)
        case .noKey: (self.candidate, refused, notice) = (nil, (candidate.text, now), .noKey)
        case .noAnswer: (self.candidate, refused, notice) = (nil, (candidate.text, now), .keychain)
        }
        return []
    }

    /// It takes the place of the code that is there, which ends with that.
    private mutating func begin(_ candidate: Candidate, _ keys: PairingKeys, _ now: Int64) -> [Effect] {
        self.candidate = nil
        guard let new = PairingItem(candidate.text, readAt: candidate.readAt, keys: keys) else {
            (refused, notice) = ((candidate.text, now), .noKey)
            return []
        }
        leave()
        // What it says is about the code before.
        (current, notice) = (.storing, nil)
        return isMarkMissing ? [.writeEnded(ended, number: wait(for: .markBefore(new)))] : [.writeItem(new, number: wait(for: .item(new)))]
    }

    /// Its keys were never used, so it is no code that ended.
    private mutating func notTaken(_ new: PairingItem, _ now: Int64) -> [Effect] {
        (current, notice, refused) = (.scan, .keychain, (new.text, now))
        return []
    }

    // MARK: - The computer

    /// Without the approval, whatever went out before: its number is good once. While the digits are shown nobody calls this.
    private mutating func ask() -> [Effect] {
        guard let item else { return [] }
        // Whoever tapped has nothing to confirm before the computer gives a number again, and it can have this phone already.
        if item.approvalWentOut { current = .finishing(isLate: isLate) }
        if item.random == nil { return [.askPair(item, number: wait(for: .answer(.pair)))] }
        return [.askToken(item, nil, number: wait(for: .answer(.token)))]
    }

    private mutating func send(_ approval: Approval) -> [Effect] {
        guard let item else { return [] }
        current = .finishing(isLate: isLate)
        return [.askToken(item, approval, number: wait(for: .answer(.tokenWithApproval)))]
    }

    /// The person was asked by iOS, or comes from its settings, and can have allowed the local network. A question that is under way hears that by itself.
    private mutating func askAfterAnAllow() -> [Effect] {
        trouble = nil
        guard case .pause = awaited?.what else { return [] }
        return ask()
    }

    private mutating func pause(_ seconds: Int, _ trouble: PairingTrouble?) -> [Effect] {
        self.trouble = trouble
        return [.pause(.seconds(seconds), number: wait(for: .pause))]
    }

    /// No step waits for this: an old door costs one more question.
    private mutating func learn(_ door: String?) -> [Effect] {
        guard let door, let item, door != item.door, let next = item.with(door: door) else { return [] }
        self.item = next
        number += 1
        return [.writeItem(next, number: number)]
    }

    /// The pairing began with the link to copy, and now the camera saw its code on the screen. No step waits for this either. The addresses that
    /// it has already stay.
    private mutating func learn(_ text: String, _ link: ProofLink) -> [Effect] {
        guard bringsHomes(link), !isNewerUnwritten, let next = item?.with(text: text) else { return [] }
        item = next
        number += 1
        return [.writeItem(next, number: number)]
    }

    private func bringsHomes(_ link: ProofLink) -> Bool { item?.link.homes.isEmpty == true && !link.homes.isEmpty }

    /// The next item is being written, or could not be. What comes of the one before it now would be written over that.
    private var isNewerUnwritten: Bool {
        if case .random = held { return true }
        return switch awaited?.what {
        case .random, .entry, .approvalOut: true
        default: false
        }
    }

    private mutating func take(_ answer: PairingAnswer, to question: Question, _ door: String?, isAtHome: Bool) -> [Effect] {
        guard let item else { return [] }
        let isOut = item.approvalWentOut
        // Once the approval went out, the answer to it can be there at any moment. Late, it can be a long time.
        let seconds = isLate ? 10 : isOut ? 2 : 3
        switch answer {
        case .paired(let deviceId):
            // Only the approval key makes a device.
            guard isOut else { return end(.notByUs) }
            guard let record = PairingRecord(item, deviceId: deviceId, at: home) else { return hold(.ask, .unreadable) }
            (current, trouble) = (.recording, nil)
            return [.writeRecord(record, number: wait(for: .record(record)))]
        case .requested(let random):
            guard question == .pair, let door, let next = item.with(random: random, door: door) else { return hold(.ask, .unreadable) }
            (current, trouble) = (.storingRandom, nil)
            return [.writeItem(next, number: wait(for: .random(next)))]
        case .waiting, .confirmed:
            guard question != .pair else { return hold(.ask, .unreadable) }
            // Before the four digits fitted both say the same: the computer has `reveal` and can check the six.
            if current == .revealing { return show(item) }
            guard case .confirmed(let nonce) = answer else { return pause(isLate ? 10 : 2, nil) }
            guard ProofForm.isBytes(nonce, 32) else { return hold(.ask, .unreadable) }
            // Another code was read, and there can be a question about it. A finger for this one would look like the answer to that.
            guard candidate == nil else {
                current = .confirming(isLate: isLate)
                return hold(.ask, .notConfirmed)
            }
            (current, trouble) = (.approving, nil)
            return [.approve(item, nonce: nonce, number: wait(for: .finger(nonce: nonce)))]
        case .refused(let code): return refuse(code, to: question, seconds)
        case .unreadable: return hold(.ask, .unreadable)
        case .noMonadd: return pause(seconds, .noMonadd)
        case .notThrough: return pause(seconds, .notThrough)
        case .notAtHome(let miss): return pause(seconds, .notAtHome(miss, hasTailnet: item.link.isInTailnet))
        case .nothing:
            // Nobody has to look for a Tailscale that has no part in it, or that he does not have.
            let isOfHome = isAtHome || item.link.isForTheCameraOnly && !item.link.isInTailnet
            return pause(seconds, isOfHome ? .notAtHome(.broke, hasTailnet: item.link.isInTailnet) : .unreachable)
        case .stranger(let status) where isAtHome && [401, 403, 429].contains(status):
            // The key is the computer's, so this is too: its door does not know this pairing.
            return end(.unknownThere)
        case .stranger(let status):
            // The door that is open now does not know the code. A code that works never gets a 429.
            return status == 429 || status == (question == .pair ? 403 : 401) ? end(.doesNotWork) : pause(seconds, .stranger)
        case .locked: return hold(.ask, .locked)
        case .keyGone: return end(.keyGone)
        }
    }

    private mutating func refuse(_ code: String, to question: Question, _ seconds: Int) -> [Effect] {
        switch code {
        case "pairing_expired": return end(.expired)
        case "pairing_failed": return end(.failed)
        case "pairing_used": return end(.used)
        case "device_revoked": return end(.removed)
        case "nonce_refused" where question == .tokenWithApproval, "signature_invalid" where question == .tokenWithApproval: return ask()
        case "request_repeated": return pause(seconds, nil)
        case "too_many_requests": return pause(60, .tooManyRequests)
        case "clock_differs": return hold(.ask, .clocksDiffer)
        case "login_refused": return hold(.ask, .otherLogin)
        case "software_key_refused": return hold(.ask, .softwareKey)
        default: return hold(.ask, .fault(code: code))
        }
    }

    // MARK: - The person

    private mutating func show(_ item: PairingItem, _ trouble: PairingTrouble? = nil) -> [Effect] {
        guard let digits = item.digits else { return end(.broken) }
        (current, self.trouble) = (.comparing(digits: digits, triesLeft: PairingItem.mostEntries - item.entries), trouble)
        return []
    }

    /// An entry counts before it is compared, or whoever ends the app after each wrong one has as many as he likes.
    private mutating func enter(_ text: String) -> [Effect] {
        guard case .comparing = state, awaited == nil, let item, text.utf8.count == 4,
            text.utf8.allSatisfy({ (UInt8(ascii: "0")...UInt8(ascii: "9")).contains($0) })
        else { return [] }
        let next = item.withOneMoreEntry()
        return [.writeItem(next, number: wait(for: .entry(next, digits: text)))]
    }

    /// Only with what the phone computed itself. No answer can take its place.
    private mutating func compare(_ digits: String, with item: PairingItem) -> [Effect] {
        if digits == item.doneDigits {
            (current, trouble) = (.confirming(isLate: false), nil)
            return ask()
        }
        return item.entries < PairingItem.mostEntries ? show(item, .wrongDigits) : end(.threeEntries)
    }

    private mutating func approved(_ finger: Finger, _ nonce: String) -> [Effect] {
        guard let item else { return [] }
        switch finger {
        case .signed(let signature):
            let approval = Approval(nonce: nonce, signature: signature)
            // The mark is there since the first one.
            if item.approvalWentOut { return send(approval) }
            current = .storingApproval
            let next = item.withApprovalOut()
            return [.writeItem(next, number: wait(for: .approvalOut(next, approval)))]
        case .notConfirmed:
            current = .confirming(isLate: isLate)
            return hold(.ask, .notConfirmed)
        case .keyGone: return end(.keyGone)
        }
    }
}

extension CodeSource {
    /// White space comes with a paste. What a camera sees is a code to the byte, or none.
    fileprivate func read(_ text: String) -> String { self == .text ? text.trimmingCharacters(in: .whitespacesAndNewlines) : text }
}

extension PairingNotice {
    fileprivate init(ofNoLink text: String) {
        let isNewer = text.prefixMatch(of: /monad-pair:\/\/v([4-9]|[1-9][0-9]{1,2})\?/) != nil
        self = isNewer ? .newerMonad : text.hasPrefix("monad-pair://v1") ? .olderMonad : .noLink
    }
}

// MARK: - Kept from logs

extension PairingFlow: CustomStringConvertible, CustomReflectable {
    public var description: String { "PairingFlow" }
    public var customMirror: Mirror { Mirror(self, children: [:]) }
}

/// Whoever shows a state holds it, and can print it. All of it but the six digits is of use there.
extension PairingFlow.State: CustomStringConvertible, CustomReflectable {
    public var description: String {
        switch self {
        case .opening: "opening"
        case .scan: "scan"
        case .replace(let name, let host, let hasOtherKeys): "replace(name: \(name), host: \(host), hasOtherKeys: \(hasOtherKeys))"
        case .storing: "storing"
        case .asking: "asking"
        case .storingRandom: "storingRandom"
        case .revealing: "revealing"
        case .comparing(_, let triesLeft): "comparing(triesLeft: \(triesLeft))"
        case .confirming(let isLate): "confirming(isLate: \(isLate))"
        case .approving: "approving"
        case .storingApproval: "storingApproval"
        case .finishing(let isLate): "finishing(isLate: \(isLate))"
        case .recording: "recording"
        case .done(let name): "done(name: \(name))"
        }
    }
    public var customMirror: Mirror { Mirror(self, children: [:]) }
}

/// Without the signature, as `Approval`.
extension PairingFlow.Finger: CustomStringConvertible, CustomReflectable {
    public var description: String {
        switch self {
        case .signed: "signed"
        case .notConfirmed: "notConfirmed"
        case .keyGone: "keyGone"
        }
    }
    public var customMirror: Mirror { Mirror(self, children: [:]) }
}

/// What the camera saw is a secret.
extension PairingFlow.Event: CustomStringConvertible, CustomReflectable {
    public var description: String { "PairingFlow.Event" }
    public var customMirror: Mirror { Mirror(self, children: [:]) }
}
