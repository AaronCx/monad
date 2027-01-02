import CoreGraphics
import Foundation
import MonadKit
import Observation

/// One conversation on screen.
@Observable @MainActor
public final class ConversationModel: Identifiable, OffersModels, TakesPhotos {
    /// A message that is not in the log yet.
    public struct Outgoing: Identifiable, Equatable, Codable, Sendable {
        public enum State: Equatable, Codable, Sendable {
            /// Behind another message, or its photos and files are on their way. This try has not gone out. `isUnsure`: an earlier one may have arrived.
            case waiting(isUnsure: Bool)
            case sending
            /// On the computer, and any moment in the conversation.
            case sent
            /// On the computer. The queue may be held after a stop, failure or restart.
            case queued
            /// Taken back while another draft was in the field. Restoring this starts no work.
            case withdrawn
            /// It is not on the computer.
            case failed(String)
            /// It is on the computer or not, and only the computer can say.
            case unsure(String)
        }

        public var prompt: NewPrompt
        public var state: State
        /// The newest event that was known when it was first sent: it can only come after that one. Nil from an earlier version.
        var after: Int64?
        public var id: String { prompt.id }
        /// Why it is not known to be on the computer.
        var why: String? {
            switch state {
            case .failed(let why), .unsure(let why): why
            case .waiting, .sending, .sent, .queued, .withdrawn: nil
            }
        }
        /// It is surely not on the computer, and what still comes of it is from before. One in the place of a lost one can go out from another phone.
        var isOnlyHere: Bool {
            switch state {
            case .withdrawn: true
            case .failed: !LostMessage.isInsteadOfOne(id)
            case .waiting, .sending, .sent, .queued, .unsure: false
            }
        }
        /// It is not known to be on the computer, so this phone keeps its photos and files.
        var isNotThere: Bool {
            switch state {
            case .waiting, .sending, .failed, .unsure: true
            case .sent, .queued, .withdrawn: false
            }
        }
    }

    /// What lets a message go out whose model or effort was refused.
    public enum WaitsFor: Equatable, Sendable {
        /// Another choice alone.
        case choice(OptionRefused)
        /// Another choice, and then a message, as where messages are signed: a choice is not.
        case choiceAndMessage(OptionRefused)

        public var refusal: OptionRefused {
            switch self { case .choice(let refused), .choiceAndMessage(let refused): refused }
        }
    }

    /// A message that is in the field again, or was. Sent unchanged, it is the same message, so it cannot run twice.
    private struct Taken: Equatable, Codable {
        var prompt: NewPrompt
        /// As in `Outgoing`.
        var after: Int64?
        /// The computer could not be asked for it.
        var mayRun: Bool
    }

    /// What the chat was on at a tap, and who gets it by that. `address`: what stands for the one that the name of its provider leads to.
    private struct Runs { var backend, model, whom, address: String? }

    /// The place of a message among those that go out, from the tap on.
    private final class Place {
        /// Changes when the computer would not take the old one again.
        var message: String
        /// Who said yes in the session at the tap. The person agreed to that, and to nothing that asks them less.
        let word: SessionSummary.Permissions
        let since: Date
        /// At the tap the person could read that the queue there waits for them, and no other turn has begun since.
        var knowsHold: Bool
        /// At the tap they had stopped the turn here. That counts only while the stop does.
        let isAfterStop: Bool
        /// An earlier try can have arrived.
        var isUnsure: Bool
        /// Sent again from the field, so its place is the new one. An earlier try is asked back before it goes out, and before any ahead of it.
        let wasTakenBack: Bool
        /// Of a message with photos or text files. Those are for whoever had the chat at the tap, and photos for a model that sees them. Any other
        /// goes to whatever the chat is on.
        let photosFor: Runs?
        /// Its request can be on the computer. Before that it can need a number, a finger or a door, and what fails or is stopped while it
        /// waits for those says nothing of the message, which is still here then.
        var isOut = false
        var turn: CheckedContinuation<Void, Never>?

        init(message: String, word: SessionSummary.Permissions, since: Date, knowsHold: Bool, isAfterStop: Bool, isUnsure: Bool, wasTakenBack: Bool, photosFor: Runs?) {
            (self.message, self.word, self.since, self.knowsHold, self.isAfterStop) = (message, word, since, knowsHold, isAfterStop)
            (self.isUnsure, self.wasTakenBack, self.photosFor) = (isUnsure, wasTakenBack, photosFor)
        }
    }

    /// What the computer says when it is asked to give a message back.
    private enum Answer {
        /// It did, and it would not take the same message again.
        case back
        /// It is in the log, at this place.
        case started(Int64)
        /// The agent did not get it, as the log says at this place, and nothing newer is said of it. `waits`: it went back into the queue. Of any
        /// other only the queue says whether it did. Only for who looks into the log: whoever asks for a message gets one of the others.
        case returned(Int64, waits: Bool, isClosed: Bool)
        /// The same, and nothing sends it any more. With its number, by which it goes out once more. Only for who looks into the log too.
        case lost(Int64, prompt: Int64)
        /// It does not wait there, and it is not in the log.
        case absent(isClosed: Bool)
        /// It can be there or not. With why, when it may still wait as it did before.
        case unknown(MachineFailure?)
    }

    /// A message that the agent did not get, and that is not among those here. The computer knows whether it waits there and is one of this phone.
    private struct Returned {
        var prompt: NewPrompt
        /// Where the log says that.
        var seq: Int64
        /// It left the outbox for that. When it does not wait there and its row is further up, it would be nowhere to be seen.
        var wasHere = false
        /// A queue that was asked for before the phone knew of it says nothing of it.
        let since = UUID()
    }

    private struct Refusal {
        var what: OptionRefused
        /// Its number in the log.
        var seq: Int64
    }

    /// What the chat was on, and up to which event of its log that is so.
    private struct Seen {
        var backend: String
        var seq: Int64
    }

    /// What came of the last tap on a model or an effort.
    private enum Outcome {
        /// Why, in words.
        case refused(String)
        /// No answer came.
        case unsure(ChangeOptions, before: RunsOn?)
        /// The new model is not known to have the effort of before.
        case effortLost
        /// It is as it was.
        case same
        /// The computer took the change to this model of monad's own loop, by its whole id, and another choice than that holds.
        case overtaken(String)
        /// No answer came to such a change. With what the chat was on.
        case unsureMove(String, before: String?)
        /// Nor to the one that the chat is on, which was to send this message.
        case unsureAgain(String)
        /// Nor to the yes on this page.
        case unsureYes(AskedYes)
    }

    /// What came of a tap on a model.
    public enum Choice: Sendable {
        /// The chat runs on it from its next message on.
        case done
        /// Nothing changed. Nobody agreed yet that its provider gets this chat, and `agreement` has the page for that.
        case asks
        /// `optionsProblem` says why, unless there was nothing to ask for.
        case failed
    }

    /// What the phone keeps of messages that are not in the log yet.
    private struct Kept: Codable {
        var outbox: [Outgoing]
        var taken: [Taken]
        /// Whoever wrote it calls a message failed only when it is not there, and writes that it is on its way before it goes out. Nil from an
        /// earlier version.
        var isExact: Bool?
        /// The photos and text files in the field. Nil without any.
        var photos: [Attachment]?
        /// What is known of the text files among all of them, by their hash. Whatever is not in it is a photo.
        var files: [String: KnownFile]?
        /// How many photos more were being made for the field, and how many files. Somebody can have been asked about one of those.
        var loading: Int?, loadingFiles: Int?

        init(outbox: [Outgoing], taken: [Taken], isExact: Bool? = true) { (self.outbox, self.taken, self.isExact) = (outbox, taken, isExact) }

        init(_ data: Data) { self = Self.read(data) ?? Kept(outbox: [], taken: [], isExact: nil) }

        /// Nil for what this version cannot read.
        static func read(_ data: Data) -> Kept? {
            let decoder = JSONDecoder()
            // An earlier version of the app kept the list alone.
            return (try? decoder.decode(Self.self, from: data)) ?? (try? decoder.decode([Outgoing].self, from: data)).map { Kept(outbox: $0, taken: [], isExact: nil) }
        }

        /// The photos and files that this phone has to keep for all that.
        var named: Set<String> { Set(((photos ?? []) + outbox.filter(\.isNotThere).flatMap(\.prompt.photos)).map(\.sha256)) }

        /// All that it speaks of, wherever the bytes are.
        private var hashes: Set<String> { Set(((photos ?? []) + (outbox.map(\.prompt) + taken.map(\.prompt)).flatMap(\.photos)).map(\.sha256)) }
        mutating func note(_ known: [String: KnownFile]) {
            let own = known.filter { [hashes] in hashes.contains($0.key) }
            files = own.isEmpty ? nil : own
        }

        /// What was not there yet when the app ended. Nil where nothing was missing.
        var missing: Things? { loading == nil && loadingFiles == nil ? nil : Things(photos: loading ?? 0, files: loadingFiles ?? 0) }
        mutating func miss(_ what: Things) {
            if what.photos > 0 { loading = what.photos }
            if what.files > 0 { loadingFiles = what.files }
        }
    }

    public enum Link: Equatable, Sendable {
        case connecting, live
        case lost(String)
        /// The session is gone, or the phone is not paired any more.
        case ended(String)
    }

    public let session: String
    public let machine: MachineModel
    public nonisolated var id: String { session }
    /// This phone, as the log of its computer has it.
    public var deviceId: String { machine.client.deviceId }

    public private(set) var items: [ConversationItem] = []
    public private(set) var link = Link.connecting
    /// While it is lost: why has to be said, and not only that this phone keeps trying.
    public private(set) var isWorthSaying = false
    /// What was missed is on its way in pages, and none of it is shown yet.
    public private(set) var isCatchingUp = false
    /// Nothing is known yet, not even an old copy.
    public private(set) var isEmpty = true
    public private(set) var isAtStart = false
    public private(set) var isAtEnd = true
    public private(set) var context: ContextUse?
    public private(set) var commands: [SlashCommand] = []
    /// The agent only plans now, as the log says.
    public private(set) var isPlanning = false
    public private(set) var outbox: [Outgoing] = [] {
        didSet {
            guard outbox != oldValue else { return }
            keep()
            machine.say(undelivered: Self.undelivered(outbox), in: session)
            sayWhatFailed(since: oldValue)
            machine.forgetNotAsked(oldValue.filter { !outbox.contains($0) }.map(\.id), in: session)
            // One that went back is shown here or in the conversation.
            let changed = Set(outbox.map(\.id)).symmetricDifference(oldValue.map(\.id))
            if !changed.isEmpty, window.rows.contains(where: { $0.wentBack == true && !changed.isDisjoint(with: Self.names($0)) }) { show() }
        }
    }
    private(set) var options: SessionOptions?
    /// What the news had said when the computer was asked for these.
    @ObservationIgnored private var newsBeforeOptions: SessionSummary?
    public private(set) var problem: String? {
        didSet {
            // Whatever is said there now is of something else, or nothing is. Whoever says it of a Stop notes that after it.
            unstopped = nil
            if problem != nil, problem != oldValue { isNew(.problem) }
        }
    }
    /// What is written and not sent. It survives the end of the app.
    public var draft = "" {
        didSet {
            guard !draft.utf8.elementsEqual(oldValue.utf8) else { return }
            unseenWords = Self.unseen(in: draft)
            if unseenWords == nil { saidUnseen = nil }
            if isDraftLoaded { keepDraft() }
        }
    }
    public private(set) var unseenWords: Unseen?
    public var saidUnseen: String?

    /// The photos beside it, which survive that too.
    public let tray = PhotoTray()
    /// Of the first message in the line: which of its photos is on its way. With the place, because the same message can be taken back and sent once
    /// more meanwhile.
    private var bringing: (place: Place, photo: PhotoOnItsWay)?
    public var onItsWay: PhotoOnItsWay? { bringing?.photo }

    /// Steps that the person opened, and those of them whose output is shown from its beginning. They are kept here, because the screen is another
    /// one after folding.
    public var opened: Set<Int64> = []
    public var shownWhole: Set<Int64> = []

    private let backoff: Backoff
    private let renderer = Renderer()
    @ObservationIgnored private var window = TranscriptWindow()
    @ObservationIgnored private var rendered: [Int64: ConversationItem] = [:]
    @ObservationIgnored private var feed: SessionFeed<ContinuousClock>?
    @ObservationIgnored private var loop: Task<Void, Never>?
    @ObservationIgnored private var stopping: Task<Void, Never>?
    /// Until what was typed is kept too.
    @ObservationIgnored private var typing: Task<Void, Never>?
    /// The last write into the store, which has all that changed before it begins.
    @ObservationIgnored private var writing: Task<Void, Never>?
    @ObservationIgnored private var willWrite = false
    @ObservationIgnored private var isDraftLoaded = false
    /// Photos that the disk has not taken yet. The computer keeps them, because this goes with its last screen, and nothing else has them.
    private var unsaved: [String: Data] {
        get { machine.unsaved[session] ?? [:] }
        set { machine.unsaved[session] = newValue.isEmpty ? nil : newValue }
    }
    private var taken: [Taken] = [] {
        didSet {
            guard taken != oldValue else { return }
            keep()
            if Set(taken.filter(\.mayRun).map(\.prompt.id)) != Set(oldValue.filter(\.mayRun).map(\.prompt.id)) { isNew(.taken) }
        }
    }
    /// The first one is on its way, and the others wait until it is known what became of it, or that nobody knows.
    @ObservationIgnored private var line: [Place] = []
    /// The requests to give a message back that are under way.
    @ObservationIgnored private var asks: [String: Task<Answer, Never>] = [:]
    /// Those that started meanwhile, and are not in the outbox any more. One that is refused can be given back after all, and is here alone then.
    @ObservationIgnored private var askedFor: [String: Outgoing] = [:]
    /// Where the newest row began that ever came. What is before it does not come with the news any more.
    @ObservationIgnored private var newest: Int64 = 0
    /// Where the newest message with an id began, of all that came. The log has one twice when its model or effort was refused.
    @ObservationIgnored private var messages: [String: Int64] = [:]
    @ObservationIgnored private var returned: [String: Returned] = [:]
    /// Of messages that the agent did not get: the place in the log that says so, once a queue that was asked for after that did not have them.
    private var hasLeft: [String: Int64] = [:]
    /// Which answer about the options is the newest.
    @ObservationIgnored private var optionsOrder = AnswerOrder()
    /// The last read of them brought nothing.
    private var hasMissedOptions = false
    /// There was a reason to read them while another one was being chosen.
    @ObservationIgnored private var isReadDue = false
    /// Another model or effort was tapped, and it is not known yet what came of it.
    public private(set) var isChoosing = false
    /// The same for where nobody sees which one was tapped. Under the page that asks for a yes nothing is changed yet, and it says itself what it waits
    /// for.
    public var isChanging: Bool { isChoosing && agreement == nil }
    private var outcome: Outcome?
    @ObservationIgnored private let choosing: Shown<OnSheet>
    @ObservationIgnored private var secondLook: Task<Void, Never>?
    /// The page that says who gets this chat, until the person has decided. It is kept here because the screen is another one after folding: one
    /// that finds a page shows it. Only `notNow`, an answer of the computer, or the end of the last screen ends it.
    public private(set) var agreement: AgreementPage? {
        get { openPage.page }
        set { openPage.page = newValue }
    }
    @ObservationIgnored private let openPage: OpenPage
    /// The yes under it.
    @ObservationIgnored private var yes: AskedYes?
    /// Goes up with every connection of the feed.
    private var connections = 0
    /// Of each message the newest refusal that came. They are kept apart, because the window can be elsewhere.
    private var refusals: [String: Refusal] = [:]
    /// Where the log has the newest change of the model or effort. Of one of this phone for which something waited it is where the log ended by then,
    /// until its own row comes. What was refused up to there is answered. Two in one declaration would not be observed.
    private var lastChoice: Int64 = 0
    /// Of a choice that can have sent what waited, until the computer has said how its queue is since then.
    private var openChoice: UUID?
    /// The newest event of the log that has come. Not each has a row.
    private var logEnd: Int64 = 0
    /// The last that was `sure`. The news are ahead of the log for a moment in each turn, and it holds until a row says that something changed.
    private var wasSure: Seen?
    /// What the chat went to by the newest choice in the log.
    private var newestChoice: Seen?
    /// The number of the last message in the log, as far as this phone knows. Nil when nobody can say which one it is.
    @ObservationIgnored private var turn: Int64?
    /// The taps on Stop that have not failed, each with the last message in the log then. When nobody could say which one it is, with the end of the log
    /// as the computer answered, and without a limit until then. Whether it was this Stop that ended the turn is not known: whoever tapped it and
    /// writes on wants the queue to go on in any case.
    @ObservationIgnored private var stops: [UUID: Int64] = [:]
    /// A Stop that came to nothing, as far as this phone knows. `problem` says so until what it was to end is over.
    struct Unstopped {
        /// The last message in the log at the tap, or the newest row when nobody could say which one it is.
        let turn: Int64
        /// What had gone out from this phone by then was on the screen too, and gets its number only with its row.
        let sent: [String]
        /// No answer came, or a no. Why is over with the next connection.
        let hasFailed: Bool
    }
    /// The computer keeps it, because whoever leaves the conversation can come back to it.
    private var unstopped: Unstopped? {
        get { machine.unstopped[session] }
        set { machine.unstopped[session] = newValue }
    }
    /// Messages that the computer is asked to give back.
    public private(set) var withdrawing: Set<String> = []
    /// The computer is asked about a message that the agent did not get, before that goes out once more.
    public private(set) var isSendingAnew = false
    @ObservationIgnored private var isEnded = false
    @ObservationIgnored private var isLoadingOlder = false
    /// Older rows were asked for and did not come, and nobody has asked again since.
    @ObservationIgnored private var missesOlder = false
    /// Goes up when those can be there by now. The screen asks again then, if they are still wanted: at the top nothing is left to scroll that would.
    public private(set) var olderRetries = 0
    /// How many screens show it. When the phone is folded or unfolded, the new one is there before the old one goes.
    private var screens = 0
    /// How many of these have gone already. `close` counts them out a moment later.
    private var leaving = 0
    /// Whether something lies over it, by the word of each screen that is there: a sheet, the list, or the app's own lock. The question of the phone
    /// for a finger is nothing of that, although the app is not in front then either: the computer can want it a second time right after.
    private var covered: [UUID: Bool] = [:] { didSet { cameOnScreen() } }
    private struct Sight: Hashable { let message: String, screen: UUID, row: UUID }
    /// Which messages with photos or files can be seen below the conversation, by the word of each row. "To the newest" makes them all anew, and then an
    /// old one goes after the new one has spoken.
    @ObservationIgnored private var inSight: Set<Sight> = []
    struct Square: Hashable { let sha256: String, message: String, screen: UUID }
    /// How the photos and the cards of the files of those messages look on each screen.
    @ObservationIgnored private(set) var looks: [Square: PhotoLook] = [:]
    /// How many notices there had been when something came to lie over the conversation. One that came later nobody has seen there.
    @ObservationIgnored private var readNotices: Int?
    private(set) var queueRevision = UUID()

    func queueChanged() {
        queueRevision = UUID()
        openChoice = nil
        if machine.heldMessages(in: session) == 0 { saidHold = nil }
        Task { await checkQueued() }
        Task { await readFirst() }
    }

    var canReadQueue: Bool {
        screens > 0 && !isEnded && link == .live && summary?.id == session && summary?.state != .closed
    }

    init(session: String, machine: MachineModel, backoff: Backoff) {
        self.session = session
        self.machine = machine
        self.backoff = backoff
        choosing = Shown { await machine.pause($0) }
        openPage = OpenPage { await machine.pause($0) }
        wordOpen = OpenPage { await machine.pause($0) }
        tray.made = { [weak self] one in
            guard let self else { return }
            unsaved[one.sha256] = one.bytes
            if let file = tray.file(one.sha256) { files[one.sha256] = file }
        }
        tray.changed = { [weak self] in self?.keep() }
    }

    public var summary: SessionSummary? { machine.summary(of: session) }
    /// None while the computer is out of reach: they could not be answered.
    public var questions: [QuestionItem] { machine.reach.isHopeful ? machine.questionItems.filter { $0.question.sessionId == session } : [] }

    /// A message can be sent: it goes out now, or when the turn ends.
    public var isWorking: Bool { [.running, .waiting].contains(summary?.state) }
    /// The computer takes each message only signed, as far as this phone knows. Where not everything asks it is so for that alone, and what a late
    /// summary says of that time is not so any more.
    public var isSigned: Bool {
        guard let summary, let asking else { return false }
        return asking.isFree || (summary.permissions ?? .ask) == .ask && summary.needsSignature
    }
    /// For the sheet of the session, below `permissions`. Nil where there is nothing to add to that, and on a phone that was removed: it hears no
    /// news, and nothing that is done at the computer lets it write again.
    public var whySigned: String? {
        guard machine.reach != .unpaired, let asking, isSigned else { return nil }
        return asking.isFree ? AskingWords.whySigned(asking.word) : FolderWords.whySigned(summary, reads: readsUnasked)
    }
    private var readsUnasked: Bool? { present.flatMap { entries.entry($0)?.readsUnasked } }
    /// By its name, or whose it is where nobody chose one.
    public var model: String? { summary.map(model(of:)) }
    private func model(of now: SessionSummary) -> String {
        whoHasIt(now)?.name ?? machine.model(of: now) ?? machine.info?.backend(now.backend) ?? now.backend
    }
    /// Who decides what the agent may do there, in as few words as a row has room for.
    public var permissions: String { asking.map { AskingWords.permissions($0, summary?.mode) } ?? "" }
    /// On which phone somebody chose that. Nil where a person is asked, and while the news of it are not there yet.
    public var whoChose: String? {
        guard let asking, asking.isFree, summary?.permissions == asking.word, let who = summary?.permissionsBy else { return nil }
        return AskingWords.chosen(by: who, mine: deviceId)
    }
    /// The computer's sentence about why this phone may not choose that, and so not write there. The command that changes it is in it.
    public var whyNotOffered: String? {
        guard let asking, asking.isFree, let offer = options?.permissions?.first(where: { $0.id == asking.word }), !offer.offered else { return nil }
        return offer.message.map(Exact.shown)
    }

    /// The newest refusal of a message that waits for a person there, from this phone or another one.
    private var heldRefusal: Refusal? { machine.heldIds(in: session)?.compactMap { refusals[$0] }.max { $0.seq < $1.seq } }

    /// The same, unless somebody made another choice since, or the message went out since and waits for something else.
    private var openRefusal: OptionRefused? { heldRefusal.flatMap { $0.seq > max(lastChoice, messages[$0.what.promptId] ?? 0) ? $0.what : nil } }

    /// Nil when nothing is on hold, as far as this phone knows.
    private var held: HeldQueue? {
        let count = machine.heldMessages(in: session)
        guard count > 0 else { return nil }
        return HeldQueue(
            count: count, first: machine.heldIds(in: session)?.first ?? "", heldFor: machine.heldFor(in: session), saysWhy: machine.info?.supportsDetails == true,
            refused: openRefusal, needsSignature: summary == nil ? nil : isSigned, isFree: asking?.isFree == true, isWritable: summary?.writable == true, isMonad: canAgree,
            keepsModel: canAgree && !canChangeProvider, isMissing: summary.map { machine.info?.isMissing($0.backend) == true } ?? false)
    }

    /// Nil when none waits for another choice, as far as this phone knows. After a choice nobody knows until the computer has said it.
    public var waitsFor: WaitsFor? { openChoice == nil ? held?.waitsFor : nil }

    /// What the next choice answers.
    private struct Due {
        /// The message that waits for it.
        let message: String
        /// Where the log ended by then, as far as this phone knew. What was refused after that is not answered.
        let known: Int64
    }
    /// Nil when nothing waits for a choice, by the word of the computer and by what was refused here.
    private var due: Due? {
        guard let message = heldRefusal?.what.promptId ?? (machine.heldFor(in: session) == .choice ? held?.first : nil) else { return nil }
        return Due(message: message, known: known)
    }
    /// The number of the newest event in the log that this phone has heard of.
    private var known: Int64 { max(newest, summary?.lastSeq ?? 0) }

    /// Above the composer: the session did not begin as the sheet of the start had it. The first message was in by then. Until the person writes the
    /// next one, because whoever does that knows. What stays true of a folder that was no repository any more is `whySigned`.
    public var startNotice: String? { machine.startNotices[session] }

    /// What to say at a message that is `queued`, instead of only that. Nil when there is no more to say.
    public func note(for one: Outgoing) -> String? {
        guard one.state == .queued else { return nil }
        if let held, let refused = waitsFor?.refusal, refused.promptId == one.id {
            return ModelWords.queued(refused.refused, canStartOthers: held.count > 1 && held.needsSignature == false, isMonad: canAgree)
        }
        // The computer would give the agent a sentence in the place of each photo. A file every model reads.
        guard things(one.prompt.photos).photos > 0, photoOffer == .off(.blind) else { return nil }
        return PhotoWords.waitsForEyes(modelName, canChoose: canChoose, keepsModel: keepsModel)
    }
    /// Whether a choice helps such a message. Where its model was refused, that can be the same one again. For its photos it is another one.
    public func offersChoice(for one: Outgoing) -> Bool {
        guard note(for: one) != nil else { return false }
        return waitsFor?.refusal.promptId == one.id ? canChoose : wantsAnotherModel
    }

    /// Messages wait for a person there, from this phone or another one, and the next one that is sent goes behind them. Where
    /// messages are signed only one that was starts, and taking one back starts none.
    public var heldNotice: String? {
        guard openChoice == nil, let held, canSend || cannotWrite != nil && held.goesOnByItself else { return nil }
        // The line above says it.
        if held.heldFor == .asking, askingLine?.waiting != nil { return nil }
        return held.notice
    }
    /// The same for the list of them, where they can also only be read. Nil where the computer did not say why they wait.
    public var holdReason: String? { openChoice == nil ? held?.reason : nil }
    /// There too, whatever is known of it.
    public var whyOnHold: String {
        if asking?.isFree == true, waitsFor == nil, let words = AskingWords.hold(machine.heldFor(in: session), machine.heldMessages(in: session)) { return words }
        let more = machine.info?.supportsDetails == true ? "The conversation can say more." : "The computer does not report the reason."
        return holdReason ?? "A stop, an error or a restart can put the queue on hold. \(more)"
    }

    /// The first message that waits, and what it was signed for. Only the list of them says that, and no event does.
    private var firstWaiting: (id: String, word: SessionSummary.Permissions)?

    /// The messages of which the log says that they wait until the session asks, each with the place where it says so last.
    private var keptBack: [String: Int64] = [:]
    /// That holds until somebody chooses anew. Such a message can have been signed for this very word: by a phone that may not choose it any more.
    private func isKeptBack(_ id: String) -> Bool { keptBack[id].map { $0 > machine.lastChange(in: session) } ?? false }

    /// Whether a new message gets anywhere, where not everything asks. Nil as long as it is not known, and where nothing waits for that.
    private var canFirstStart: Bool? {
        guard machine.heldFor(in: session) == .asking, let first = machine.heldIds(in: session)?.first else { return nil }
        if isKeptBack(first) { return false }
        return firstWaiting.flatMap { $0.id == first ? $0.word == asking?.word : nil }
    }

    private func readFirst() async {
        guard screens > 0, machine.heldFor(in: session) == .asking, machine.heldIds(in: session)?.first != firstWaiting?.id,
            machine.info?.capabilities.contains("queue-signatures-v1") == true,
            let first = try? await machine.client.queue(in: session, signatures: true).prompts.first, let word = first.permissions
        else { return }
        firstWaiting = (first.id, word)
    }

    /// Under the place to write. The line above it says when they start by themselves, and not this.
    public var whatSendingStarts: String? { canSend && canFirstStart == true ? AskingWords.startsFirst : nil }

    /// Where they are listed, at one of them. Nil in a session that asks, and where only the signature is known.
    public func signature(_ message: WaitingQueue.Message) -> String? {
        guard let asking, asking.isFree else { return nil }
        return AskingWords.signature(message, in: asking.word, isKeptBack: isKeptBack(message.id))
    }

    /// Under them: what comes of taking one back, and what a signature means there.
    public func about(_ queue: WaitingQueue) -> String {
        if asking?.isFree == true { return AskingWords.takingBack }
        let words = FolderWords.waiting(isSigned: isSigned)
        return queue.held && queue.prompts.count > 1 && !isSigned && summary?.writable == true ? "Taking one back can start the others. \(words)" : words
    }

    /// What the app says of a row that is no message and no step. Nil for any other.
    public func note(on row: TranscriptRow) -> RowNote? {
        var note = RowNote(row.content, info: machine.info, mine: deviceId, hasReason: canAgree || modelDecides)
        let isNoFault = RowNote.isNoFault(row, in: window.rows)
        if row.held != nil || isNoFault {
            note?.words = row.held == nil ? ModelWords.computerSays : ModelWords.messageHeld
            note?.isNoFault = isNoFault
            return note
        }
        guard canChangeProvider, case .failure = row.content else { return note }
        let last = sure ?? wasSure.flatMap { lastChoice <= $0.seq ? $0 : nil }
        note?.provider = RowNote.provider(of: row, in: window.rows, isFromStart: isAtStart, now: lastChoice < row.position ? last?.backend : nil)
        return note
    }

    /// What the news of the session say, where they are of a time that the rows here have. Else nobody knows whether there is a change between the two.
    private var sure: Seen? {
        guard let summary, let first = isAtStart ? 0 : window.rows.first?.position, first <= summary.lastSeq, summary.lastSeq <= logEnd else { return nil }
        return Seen(backend: summary.backend, seq: summary.lastSeq)
    }

    // MARK: Who says yes

    /// Nil where nothing is known of the session.
    public var asking: Asking? { machine.asking(in: session) }
    private var wish: Wish? { machine.wishes[session] }

    /// Has the session ask. It needs no finger, and goes on when the conversation is closed.
    public func askAgain() {
        (problem, saidNotYet) = (nil, nil)
        machine.askAgain(session)
    }
    /// A try did not do it. The next ones follow by themselves, and mostly end in the same way.
    func isNotConfirmed() {
        guard let words = askingLine?.notYet, words != saidNotYet else { return }
        saidNotYet = words
        isNew(.notYet)
    }
    /// What was said of that since the last tap.
    @ObservationIgnored private var saidNotYet: String?
    /// The computer does not know the session any more.
    func cannotAsk(_ why: String) { problem = why }

    /// Above the place to write, for as long as not everything asks here, or a tap on its button is not confirmed. Nil where the session asks, and on
    /// a phone that was removed: a tap would do nothing there.
    public var askingLine: AskingWords.Line? {
        guard machine.reach != .unpaired, let asking, asking.isFree || wish != nil else { return nil }
        let isAnswering = machine.isAnswering(session), isStopped = asking.word == .auto && isAnswering
        let until = summary?.permissionsUntil.flatMap { time in Ago.parse(time).map { (time, over: machine.now.timeIntervalSince($0)) } }
        var line = AskingWords.Line(first: AskingWords.name(asking), button: isStopped ? AskingWords.stopAndAsk : AskingWords.askMe, isBusy: wish != nil)
        line.notYet = wish?.failure.map { AskingWords.notYet(AskingWords.isWaitedOut($0) ? nil : machine.words(for: $0)) }
        let count = machine.startsWhenItAsks(in: session)
        if count > 0 { line.waiting = AskingWords.waiting(count, until: until.flatMap { $0.over < 0 ? Ago.until($0.0, now: machine.now) : nil }) }
        if !asking.isSure || !asking.isKnown { line.risk = AskingWords.risk }
        line.isLate = until.map { $0.over >= 60 } == true
        guard !line.hasTaps else { return line }
        line.more =
            if questions.contains(where: canAnswer) { AskingWords.yours } else if asking.word == .auto, isPlanning {
                isAnswering ? AskingWords.isPlanning : AskingWords.stillPlans
            } else if isAnswering { AskingWords.anHourAfter } else if line.isLate { AskingWords.isLate(machine.name) } else {
                until.map { AskingWords.asksAgain(Ago.until($0.0, now: machine.now)) }
            }
        return line
    }

    private func canAnswer(_ item: QuestionItem) -> Bool { summary?.writable == true && !machine.isKeyGone && item.card?.allowOnce != nil }

    /// The time at which it was to ask again is over, and the computer has not said that it does. For each such time it is asked once.
    public func lookAfterItsTime() async {
        guard let line = askingLine, line.isLate, let until = summary?.permissionsUntil, until != lookedAfter else { return }
        lookedAfter = until
        await machine.find(session, again: true)
    }
    @ObservationIgnored private var lookedAfter: String?

    /// What VoiceOver says when the line comes, when it goes, and when it is another one.
    public var spokenAsking: String? {
        guard let asking else { return nil }
        if let askingLine { return askingLine.first }
        return asking.isSure && summary?.mode == .interactive ? AskingWords.asksNow : permissions
    }

    // MARK: Choosing who says yes

    /// Whether somebody else than a person can be chosen here at all. Only where the session surely asks: from one word to the other it goes by way of
    /// that. In fix mode and in a review it is not a person's to choose.
    public var canChooseWho: Bool {
        guard canChoose, machine.info?.supportsModes == true, isAskingNow, let summary else { return false }
        return summary.mode == .interactive && summary.state != .closed && !summary.archived
    }
    /// The computer has said so, and nothing is under way that could change it.
    private var isAskingNow: Bool { wish == nil && asking == Asking(word: .ask, isSure: true) }
    /// Whether "Ask me" is what holds here. Else a tap on it makes sure.
    public var surelyAsks: Bool { isAskingNow && !isWordInDoubt }
    /// Why nothing can be chosen at all just then, in the place of a row that does nothing.
    private var whyNotNow: String? {
        if canChooseWho { return nil }
        if let absence = machine.absence { return absence }
        return isAskingNow ? AskingWords.notPossible : AskingWords.waitsForAsking(machine.name)
    }
    /// The rows are open. They end with a choice, with the way back, or when somebody else has chosen meanwhile, and not with the sheet, which iOS
    /// closes while the phone is folded.
    public var showsWhoDecides: Bool {
        get { isWhoOpen && asking?.isFree != true || wordPage != nil }
        set {
            if newValue != isWhoOpen { (wordOutcome, lastLook) = (nil, nil) }
            isWhoOpen = newValue
        }
    }
    private var isWhoOpen = false
    /// Somebody chose, here or on another phone. When the session asks again, they are not there by themselves.
    func rowsAreOver() { showsWhoDecides = false }
    /// In the computer's order, by its last answer.
    public var freeChoices: [FreeChoice] {
        guard machine.info?.supportsModes == true else { return [] }
        var all = FreeChoice.all(options?.permissions, own: whyNotNow.map { .other($0) } ?? (isAnswerRunning ? .running : nil))
        if couldModelNot, let index = all.firstIndex(where: { $0.id == .auto && $0.why == nil }) { all[index].note = AskingWords.modelCannot }
        return all
    }
    /// That it waits does not say so: a question can be open between two answers, and that is none against a choice.
    private var isAnswerRunning: Bool { summary?.state == .running || summary?.state == .waiting && isTurnOpen }
    /// By the log, as far as it came.
    private var isTurnOpen = false
    /// The newest change of who says yes in the log ended for the model, and that is still the one.
    private var couldModelNot: Bool { newestEnd.map { $0.reason == "model" && $0.seq == machine.lastChange(in: session) && $0.seq > lastChoice } ?? false }
    private var newestEnd: (reason: String?, seq: Int64)?

    /// What the chosen one means, until the person has decided. It is another page than `agreement`, and neither takes the place of the other.
    public private(set) var wordPage: AgreementPage? {
        get { wordOpen.page }
        set { wordOpen.page = newValue }
    }
    @ObservationIgnored private let wordOpen: OpenPage
    /// What it is about. It stays when the page is gone, because the screen of it goes a moment later.
    public private(set) var wordOnPage: SessionSummary.Permissions?
    /// Goes up with each choice that counted: the sheet closes then, and the line of the conversation says the rest.
    public private(set) var wordsChosen = 0
    /// What came of the last one, where it did not count.
    private var wordOutcome: String?
    /// The same above the rows, unless one of them says it.
    public var wordNotice: String? {
        if isWordInDoubt { return AskingWords.notSureWhether(machine.name) }
        return wordOutcome.flatMap { words in freeChoices.contains { $0.why == words } ? nil : words }
    }
    /// A choice went out, and nobody knows whether it arrived. Only to have it ask makes sure.
    public var isWordInDoubt: Bool { machine.lostChoices.contains(session) }
    /// The tap on that did not do it yet.
    public var isAskingAgain: Bool { wish != nil }
    /// In the place of the yes, where this phone cannot give one.
    public var whyNoWord: String? { machine.isKeyGone ? AskingWords.noKey : nil }

    /// The person can have allowed it at the computer just now, and no news say that. Gives what is to be said aloud of it. Without `word` there is no row
    /// yet.
    @discardableResult
    public func lookAgainWhoCan(_ word: SessionSummary.Permissions? = nil) async -> String? {
        guard lastLook == nil || lastLook?.words != nil else { return nil }
        let before = freeChoices.first { $0.id == word }?.why
        wordOutcome = nil
        lastLook = word.map { LastLook(row: $0, why: before) }
        let isAnswered = await readWhoCan()
        let words = isAnswered ? word.map { FreeChoice.shown(at: $0, before: before, in: freeChoices) } : FolderWords.noAnswer(machine.name)
        lastLook?.words = words
        return words
    }
    public private(set) var lastLook: LastLook?
    /// What this phone may choose here, and which of the messages that wait were signed for it. When the rows are there, and that is also after the page.
    /// Whether the computer said the first.
    @discardableResult
    public func readWhoCan() async -> Bool {
        let isAnswered = await askForOptions()
        guard machine.heldMessages(in: session) > 0, let queue = try? await machine.client.queue(in: session, signatures: true) else { return isAnswered }
        signedFor = Dictionary(queue.prompts.compactMap { one in one.permissions.map { (one.id, $0) } }) { $1 }
        return isAnswered
    }
    @ObservationIgnored private var signedFor: [String: SessionSummary.Permissions] = [:]

    /// Opens the page. Nothing is chosen by it.
    public func openPage(for word: SessionSummary.Permissions) {
        guard wordPage == nil, let paragraphs = whatItMeans(word) else { return }
        (wordOutcome, wordOnPage) = (nil, word)
        wordPage = AgreementPage(title: AskingWords.name(word), paragraphs: paragraphs)
    }

    /// The text of the page as it is now. Nil where it cannot be chosen.
    private func whatItMeans(_ word: SessionSummary.Permissions) -> [String]? {
        guard canChooseWho, let choice = freeChoices.first(where: { $0.id == word }), choice.why == nil, let summary, let folder = summary.project else { return nil }
        let waiting = machine.heldIds(in: session).map { $0.count { signedFor[$0] != word } } ?? machine.heldMessages(in: session)
        // Of what Claude Code can start itself, nothing is asked about before that is over.
        let hasWorkflows = summary.backend == "claude-acp" && offer?.efforts.contains(ModelWords.ultracode) == true
        return AskingWords.page(
            word, in: Exact.name(folder.name, onMac: machine.isMac), on: machine.name, .session(hasQuestion: !questions.isEmpty, waiting: waiting),
            hasWorkflows: hasWorkflows, endsUltracode: isUltracode, says: choice.says)
    }

    /// Back to the rows. Nothing was sent, and nothing is remembered.
    public func leaveWordPage() { if wordPage?.isBusy == false { wordPage = nil } }

    /// The yes under the page, for one finger. Whatever comes of it, there is no other one without another tap.
    public func agreeToWord() async {
        guard let page = wordPage, let word = wordOnPage, page.canSign, !page.isBusy, whyNoWord == nil else { return }
        guard isStillSo(word) else { return }
        let reason = AskingWords.reason(
            ofChoosing: word, title: summary?.title, folder: Exact.name(summary?.project?.name ?? "", onMac: machine.isMac), on: machine.name)
        wordPage?.isBusy = true
        var isOut = false
        let answer = await machine.choose(
            word, whoDecidesIn: session, reason: reason,
            mayAsk: { self.wordPage?.isRead == true && self.whatItMeans(word) == page.paragraphs && self.screens > self.leaving && self.machine.isOn },
            onSending: { isOut = $0 })
        switch answer {
        case .success: asking?.isFree == true ? wordCounted() : backToTheRows(AskingWords.asksAgainMeanwhile)
        case .failure(.refused(_, "nonce_refused", _)): wordPage?.stays(AskingWords.didNotCount)
        // It needs a number and a finger before it goes out, and what fails there is not said of the choice.
        case .failure(let failure) where !isOut: if isStillSo(word) { wordPage?.stays(machine.words(for: failure)) }
        case .failure(let failure) where failure.mayHaveRun:
            // A new number for the page would say nothing of the request that is perhaps still under way.
            machine.lostChoices.insert(session)
            await machine.find(session, again: true)
            if asking?.isFree == true {
                machine.lostChoices.remove(session)
                wordCounted()
            } else { backToTheRows(nil) }
        case .failure(let failure):
            backToTheRows(machine.words(for: failure))
            await readAnew(after: failure)
            await loadOptions()
        }
    }

    /// Else the page has the text of now, unread, or it goes, and the rows say why.
    private func isStillSo(_ word: SessionSummary.Permissions) -> Bool {
        guard let now = whatItMeans(word) else {
            wordPage = nil
            return false
        }
        if now == wordPage?.paragraphs { return true }
        wordPage = AgreementPage(title: AskingWords.name(word), paragraphs: now, note: AskingWords.changedMeanwhile)
        return false
    }

    private func wordCounted() {
        (wordPage, wordOutcome, isWhoOpen) = (nil, nil, false)
        wordsChosen += 1
    }
    /// They are open under the page. News that came while the choice was under way can have closed them.
    private func backToTheRows(_ words: String?) {
        if wordPage != nil { isWhoOpen = asking?.isFree != true }
        (wordPage, wordOutcome) = (nil, words)
    }

    // MARK: Said aloud

    /// What VoiceOver has to say by itself, once each time that it comes. It is kept here, because the screen is another one after folding.
    private enum Unsaid: Hashable {
        case problem, taken, start, notYet
        case message(String)
    }
    @ObservationIgnored private var unsaid: Set<Unsaid> = []
    /// Goes up with each, also when its words are those of before.
    public private(set) var newsSoFar = 0

    private func isNew(_ what: Unsaid) {
        // Whoever opens it later reads what stands there.
        guard screens > leaving else { return }
        unsaid.insert(what)
        newsSoFar += 1
    }

    /// What of it was not said yet and still holds.
    public func takeNews() -> String? {
        guard screens > leaving else { return nil }
        var said: [String?] = []
        if unsaid.remove(.problem) != nil { said.append(problem) }
        if unsaid.remove(.notYet) != nil { said.append(askingLine?.notYet) }
        // Where a notice of the computer stands for one, that says it. When it goes without having been said, because the message is on screen by
        // then, it is said here.
        for one in outbox where !machine.hasNotice(of: one.id) && unsaid.remove(.message(one.id)) != nil { said.append(one.why.map { "Your message: \($0)" }) }
        if unsaid.remove(.taken) != nil { said.append(takenNotice) }
        if unsaid.remove(.start) != nil {
            said.append(startNotice)
            machine.saidAtStart.insert(session)
        }
        if let hold {
            if saidHold.map(hold.goesOn) != true { said.append(heldNotice) }
            saidHold = hold
        }
        var news: [String] = []
        for words in said.compactMap(\.self) where !news.contains(words) { news.append(words) }
        return news.isEmpty ? nil : news.joined(separator: "\n")
    }

    /// Whoever does not see that messages wait for a person would wait for an answer that cannot come.
    public struct Hold: Equatable {
        fileprivate let waitsFor: WaitsFor?
        fileprivate let hasReason: Bool
        /// Empty where the computer did not name them.
        fileprivate let ids: Set<String>

        /// How many they are is no news.
        fileprivate func goesOn(since before: Hold) -> Bool {
            (waitsFor, hasReason) == (before.waitsFor, before.hasReason) && (ids.isEmpty || before.ids.isEmpty || !ids.isDisjoint(with: before.ids))
        }
    }
    /// Nil also while the line is away. `takeNews` knows whether it is the one of before.
    public var hold: Hold? {
        heldNotice == nil ? nil : Hold(waitsFor: waitsFor, hasReason: holdReason != nil, ids: Set(machine.heldIds(in: session) ?? []))
    }
    /// The last one that was said or read, until it is known to be over.
    @ObservationIgnored private var saidHold: Hold?

    /// The notice of the computer has said it.
    func wasSaid(_ message: String) { unsaid.remove(.message(message)) }

    private func sayWhatFailed(since before: [Outgoing]) {
        // What the phone had kept was so before.
        guard isDraftLoaded else { return }
        for one in outbox where one.why != nil && before.first(where: { $0.id == one.id })?.state != one.state {
            // Only because it is being taken back. What comes of that is said there.
            if case .unsure = one.state, withdrawing.contains(one.id) { continue }
            isNew(.message(one.id))
        }
    }

    // MARK: On screen

    /// Each `open` goes with a `close`.
    public func open() async {
        let isFirst = screens == 0
        screens += 1
        if isFirst {
            // What stands there is read with the rest. Only of how it began the person had read something else right before.
            unsaid = []
            if let hold { saidHold = hold }
            if startNotice != nil, !machine.saidAtStart.contains(session) { isNew(.start) }
        }
        // On this one nobody has read it yet.
        agreement?.readAnew()
        wordPage?.readAnew()
        cameOnScreen()
        guard loop == nil else { return }
        if !isDraftLoaded {
            let kept = (try? await machine.store.draft(for: session)) ?? ""
            let sent = (try? await machine.store.outbox(for: session)).map(Kept.init)
            if !isDraftLoaded {
                // What was chosen since is newer.
                files.merge(sent?.files ?? [:]) { now, _ in now }
                if isFieldEmpty {
                    draft = kept
                    tray.show(sent?.photos ?? [], files: files, saying: sent?.missing.map(PhotoWords.notLoadedAnyMore))
                }
                outbox = (sent.map { Self.found($0, on: machine.name) } ?? []) + outbox
                taken = (sent?.taken ?? []) + taken
                isDraftLoaded = true
                // That is said once.
                if sent?.missing != nil { keep() }
                // What the phone could not keep is not here any more, and the list would go on about it.
                machine.say(undelivered: Self.undelivered(outbox), in: session)
            }
        }
        await resumeFeed()
    }

    /// `isRenewal`: the computer refused the last feed for good and can refuse this one too. Whoever reads further up stays
    /// there until it takes the connection.
    func resumeFeed(isRenewal: Bool = false) async {
        guard screens > 0, !isEnded, loop == nil else { return }
        await stopping?.value
        // What is known is enough to begin with, and is asked for again once the feed is connected. A computer that sleeps
        // does not answer for a long time, and what the phone has of the conversation would not be shown until then.
        if machine.reach != .unpaired, summary == nil { await machine.find(session) }
        // The session lookup can itself be the first request the computer refuses.
        if machine.reach == .unpaired {
            // The saved conversation remains readable. Do not create a feed or probe the computer.
            let rows = (try? await machine.store.rows(of: session, limit: window.limit)) ?? []
            guard screens > 0, !isEnded, loop == nil, machine.reach == .unpaired else { return }
            link = .ended(Words.of(.removed, machine.name))
            if !rows.isEmpty { await take(.reset(rows)) }
            return
        }
        guard loop == nil, screens > 0, !isEnded else { return }
        link = .connecting
        let feed = SessionFeed(session: session, source: machine.client, store: machine.store, clock: ContinuousClock(), backoff: backoff)
        self.feed = feed
        loop = Task {
            async let _ = watchOptions()
            await feed.start()
            var held: [TranscriptRow]?
            for await news in feed.news {
                guard self.feed === feed else { return }
                if isRenewal, link != .live, !window.isAtEnd, case .reset(let rows) = news {
                    held = rows
                    continue
                }
                if news == .connected, let rows = held {
                    held = nil
                    await take(.reset(rows))
                    guard self.feed === feed else { return }
                }
                await take(news)
            }
        }
    }

    /// A refusal for good ends the feed, but what caused it can be put right. The old feed stays until somebody asks again,
    /// because older rows are read with it.
    func renewFeed() async {
        guard case .ended = link, machine.reach != .unpaired else { return }
        stopFeed()
        await resumeFeed(isRenewal: true)
    }

    private func stopFeed() {
        guard let feed else { return }
        loop?.cancel()
        (self.feed, loop, isCatchingUp) = (nil, nil, false)
        stopping = Task { await feed.stop() }
    }

    func pairingRefused() {
        stopFeed()
        link = .ended(Words.of(.removed, machine.name))
    }

    public func close() async {
        (screens, leaving) = (max(0, screens - 1), max(0, leaving - 1))
        guard screens == 0 else { return }
        (opened, shownWhole) = ([], [])
        (agreement, showsAllModels) = (nil, false)
        (wordPage, showsWhoDecides) = (nil, false)
        choosing.end()
        queueRevision = UUID()
        stopFeed()
        link = .connecting
        await stopping?.value
    }

    /// Each screen says for itself whether something lies over it, from when it comes: of two the old one can be the last to say something.
    public func enter(_ screen: UUID, isCovered: Bool) { covered[screen] = isCovered }

    /// What a screen says after it has gone counts no more. Nobody would take it back.
    public func cover(_ isCovered: Bool, on screen: UUID) {
        guard let before = covered[screen], before != isCovered else { return }
        if isCovered { readNotices = machine.noticesSoFar }
        covered[screen] = isCovered
    }

    /// This screen has gone, and `close` follows. It counts at once, or a finger would be asked for until then over what is there instead. Whoever
    /// left has read the notice, unless it came while something lay over it. While the phone is folded another screen has it.
    public func leave(_ screen: UUID) {
        leaving += 1
        inSight = inSight.filter { $0.screen != screen }
        looks = looks.filter { $0.key.screen != screen }
        let wasCovered = covered.removeValue(forKey: screen) == true
        guard covered.isEmpty else { return }
        if !wasCovered || machine.noticesSoFar == readNotices { machine.forgetNotice() }
        readNotices = nil
    }

    /// The question of Face ID and Touch ID has only the last name of the folder, so what it is about has to be there to be seen.
    private var isOnScreen: Bool { screens > leaving && machine.isOn && !covered.values.contains(true) }

    /// The outbox is below the end of the conversation, and somebody can have scrolled up while the photos went out. `row`: its photos together, or the
    /// card of one file. Five cards can be higher than the screen, so one of them in sight is enough.
    public func sees(_ message: String, _ isSeen: Bool, on screen: UUID, by row: UUID) {
        let one = Sight(message: message, screen: screen, row: row)
        if isSeen { inSight.insert(one) } else { inSight.remove(one) }
    }

    /// What such a photo or card looks like there, each time that this changes. One that was seen stays seen for as long as that screen is there: on a
    /// small one five of them have no room at once.
    public func shows(_ look: PhotoLook, for sha256: String, of message: String, on screen: UUID) {
        // Nobody signs any more what has left meanwhile.
        looks = looks.filter { one in outbox.contains { $0.id == one.key.message } }
        let square = Square(sha256: sha256, message: message, screen: screen)
        if looks[square] != .seen { looks[square] = look }
    }

    /// How those photos and files of a message look that nobody has seen yet, on a screen that has the message in sight. Nil where none has. Of two
    /// screens, as there are while the phone is folded, the one that lacks fewer counts.
    private func unseen(_ place: Place) -> [(what: Attachment, look: PhotoLook)]? {
        let all = photos(of: place)
        return inSight.filter { $0.message == place.message }.map { sight in
            all.map { (what: $0, look: looks[Square(sha256: $0.sha256, message: sight.message, screen: sight.screen)] ?? .loading) }.filter { $0.look != .seen }
        }.min { $0.count < $1.count }
    }
    private func photos(of place: Place) -> [Attachment] { outbox.first { $0.id == place.message }?.prompt.photos ?? [] }

    /// What a finger is for is what was on screen: each photo, as a picture, and each file, as the card with its name and its beginning. At this moment at
    /// least half of the place of the photos is there, or half of one card. Of words the question itself is enough.
    private func isInSight(_ place: Place) -> Bool { place.photosFor == nil || unseen(place)?.isEmpty == true }

    /// What was not signed says so here at each message, so nobody has to be told to open the conversation.
    func cameOnScreen() { if isOnScreen { machine.forgetNotAsked(in: session) } }

    /// Its computer is gone from this phone, or is another one now.
    func end() async {
        isEnded = true
        screens = 0
        keep()
        await writing?.value
        await close()
    }

    func phoneUnlocked() async { await feed?.phoneUnlocked() }

    func networkChanged() async {
        guard machine.reach != .unpaired else { return }
        await feed?.retryNow()
        // Not waited for: after this one the other computers are asked, and one that sleeps does not answer for a long time.
        Task {
            await renewFeed()
            await machine.find(session)
        }
    }

    private static let unsure = "Not sure whether it arrived."
    private static func notThere(on machine: String) -> String { "This message is not on \(machine)." }
    private var notThere: String { Self.notThere(on: machine.name) }
    /// Of one that waited here and does not go out by itself any more.
    private static func notSent(on machine: String) -> String { "\(notThere(on: machine)) It was not sent." }
    private var notSent: String { Self.notSent(on: machine.name) }

    /// How the messages that the phone has kept stand there after a new start of the app.
    private static func found(_ kept: Kept, on machine: String) -> [Outgoing] {
        kept.outbox.map { message in
            // What was on its way when the app ended may have arrived or not. Of the others the computer has said it.
            let state: Outgoing.State = switch message.state {
            case .sent, .queued, .withdrawn: message.state
            // It is not there, and no more is said. The reason was true at its moment, and "Again" gives the one of now.
            case .failed where kept.isExact == true: .failed(notThere(on: machine))
            // It can be old by now, so it goes out only when the person says so. The app ended, or the computer was paired anew.
            case .waiting(isUnsure: false): .failed(notSent(on: machine))
            case .waiting, .sending, .failed, .unsure: .unsure(unsure)
            }
            return Outgoing(prompt: message.prompt, state: state, after: message.after)
        }
    }

    /// What the list says at a session with these messages. Nil while each is on the computer, on its way or taken back. What is surely not there
    /// goes before what is in doubt.
    private static func undelivered(_ messages: [Outgoing]) -> String? {
        let states = messages.map(\.state)
        if states.contains(where: { if case .failed = $0 { true } else { false } }) { return "The agent did not get a message." }
        return states.contains(where: { if case .unsure = $0 { true } else { false } }) ? "Not sure whether a message arrived." : nil
    }

    /// The same of what the phone has kept, for a list whose conversations nobody has opened since the app started.
    static func undelivered(in kept: Data, on machine: String) -> String? { undelivered(found(Kept(kept), on: machine)) }

    /// The photos and files that it needs. Nil where this version cannot read it, and so cannot know.
    nonisolated static func photos(in kept: Data) -> Set<String>? { Kept.read(kept)?.named }

    private var waitsNoMore: String { "This message does not wait on \(machine.name) any more." }
    /// A message that could not go out for so long may not be what the person wants any more. iOS can stop the app for hours meanwhile.
    private static let longestWait = 300.0
    private static let started = "This message has started already, so it cannot be taken back."
    private static let startedAlready = "This message has started already, so it was not sent again."
    private static let anotherCame = "Another message came after this one, so it was not sent."
    private static let stopFailed = "Stop may not have worked, so the agent may go on."
    /// A message cannot go out before it is known whether it has to be signed.
    public var canSend: Bool {
        !isEnded && machine.reach != .unpaired && summary?.writable == true && cannotWrite == nil && !(isSigned && machine.isKeyGone)
    }
    /// Where not everything asks, the computer takes a message only signed for that very word, and only from a phone that it allows to choose it.
    private var cannotWrite: String? {
        if wish != nil { return AskingWords.waits }
        guard let asking, asking.isFree else { return nil }
        let button = askingLine?.button ?? AskingWords.askMe
        if !asking.isKnown || options?.permissions?.first(where: { $0.id == asking.word })?.offered == false { return AskingWords.cannotWrite(asking, button) }
        // It would only wait behind that one, and the finger would be for nothing.
        return canFirstStart == false ? AskingWords.takeBackFirst(button) : nil
    }

    /// Where a phone cannot write, the place to write goes, but not with something in it.
    public var showsComposer: Bool { summary?.writable != false || hasSomething }
    /// Something to send: words, a photo or a file.
    public var hasSomething: Bool { !tray.isEmpty || !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    /// What is in the field can go out as it is.
    public var canSendThis: Bool { hasSomething && canSend && tray.making == 0 && whyNotThese == nil }
    /// Nothing is written and nothing is chosen, so a message can come back into the field.
    public var isFieldEmpty: Bool { draft.isEmpty && tray.isEmpty }

    /// Why nothing can be sent, for where one writes. Nil when it can.
    public var whyNotSend: String? {
        if canSend { return nil }
        // Before the others, because to pair again changes nothing of it.
        if let summary, !summary.writable { return FolderWords.readOnly(isClosed: summary.state == .closed) }
        // Nothing that is done at the computer helps that phone, and nobody tells it any more who says yes there.
        if machine.reach == .unpaired { return "\(machine.name) removed this phone. Pair it again to write here." }
        if let cannotWrite { return cannotWrite }
        if isSigned, machine.isKeyGone { return "This phone has no key any more. Pair it again to write here." }
        return "\(machine.name) has not said yet what this session is, so nothing can be sent."
    }

    /// The first that there is, in the one place that it has below the field. `isLoading`: photos load for longer than a moment.
    public func underTheField(isLoading: Bool) -> String? {
        if let whyNotSend { return [whyNotSend, whyTheButtonDoesNothing].compactMap(\.self).joined(separator: " ") }
        return photoNotice ?? (isLoading ? PhotoWords.loading(tray.reading) : nil)
    }

    private func take(_ news: SessionFeed<ContinuousClock>.News) async {
        switch news {
        case .reset(let rows):
            isCatchingUp = false
            let items = await renderer.render(Array(rows.suffix(window.limit)))
            // The log can go on much later than it ended here.
            wasSure = nil
            window = TranscriptWindow(newest: rows)
            rendered = Dictionary(uniqueKeysWithValues: items.map { ($0.id, $0) })
            note(rows)
            show()
            turn = rows.last(where: \.isPrompt)?.position
            arrived(rows)
            isEmpty = false
            let hasStart = (try? await machine.store.place(of: session)?.hasStart) ?? false
            // A complete cache can still contain earlier rows outside this window.
            isAtStart = rows.count < window.limit && (hasStart || machine.reach == .unpaired)
        case .rows(let rows):
            isCatchingUp = false
            let items = await renderer.render(rows)
            let first = window.rows.first?.position
            window.update(rows)
            if window.rows.count == window.limit, window.rows.first?.position != first { isAtStart = false }
            for item in items { rendered[item.id] = item }
            note(rows)
            show()
            turn = rows.last(where: \.isPrompt)?.position ?? turn
            arrived(rows)
        case .context(let now): context = now
        case .commands(let now): commands = now
        case .planning(let now): isPlanning = now == true
        case .turn: Task { await machine.find(session) }
        case .reading: isCatchingUp = true
        case .connected:
            isCatchingUp = false
            link = .live
            connections += 1
            Task { await machine.isThere() }
            askForOlderAgain()
            if let stop = unstopped, stop.hasFailed || problem != nil {
                // Nothing sends a Stop again that did not get through. What it was to end can be over, and only the computer knows that.
                let words = problem
                Task {
                    await machine.find(session, again: true)
                    // Whoever has tapped Stop again meanwhile was told something newer.
                    if problem == words { sayStopFailed() }
                }
            } else {
                problem = nil
                Task { await machine.find(session, again: machine.isLeftOut(session)) }
            }
            Task {
                await askForTaken()
                await checkSent()
                await checkQueued()
                await checkHold()
                await readFirst()
            }
        case .disconnected(let failure, _):
            queueRevision = UUID()
            link = .lost(machine.words(for: failure))
            isWorthSaying = failure.isWorthSaying
        case .ended(let failure):
            isCatchingUp = false
            link = .ended(Words.of(failure, machine.name))
        }
        if let end = (try? await machine.store.place(of: session))?.cursor, end != logEnd { logEnd = end }
        if let isOpen = try? await machine.store.turnIsOpen(in: session), isOpen != isTurnOpen { isTurnOpen = isOpen }
        if let sure { wasSure = sure }
    }

    private func show() {
        let now = window.rows.compactMap { rendered[$0.position] }
        rendered = Dictionary(uniqueKeysWithValues: now.map { ($0.id, $0) })
        items = now.filter { !isElsewhere($0.row) }
        isAtEnd = window.isAtEnd
    }

    /// A message that went back stands where it waits, or where it went out later, and not a second time where the agent did not get it.
    private func isElsewhere(_ row: TranscriptRow) -> Bool {
        guard row.wentBack == true else { return false }
        let names = Self.names(row)
        return names.contains { messages[$0] ?? 0 > row.position } || outbox.contains { names.contains($0.id) }
    }

    /// The ids by which a message that the agent did not get goes out later: its own, and that of the one in its place.
    private static func names(_ row: TranscriptRow) -> [String] { row.promptId.map { [$0, LostMessage.id(insteadOf: row.position)] } ?? [] }

    /// Whether this message among `items` did not reach the agent. Its text would be nowhere without it.
    public func didNotArrive(_ row: Int64) -> Bool { items.contains { $0.id == row && $0.row.wentBack == true } }

    /// What can be done about it there.
    public func lost(_ row: Int64) -> LostMessage {
        guard canSend, isAtEnd, outbox.isEmpty, let one = items.first(where: { $0.id == row })?.row else { return .none }
        return LostMessage(one, in: window.rows, hasLeft: one.promptId.map { hasLeft[$0] == one.lastSeq } ?? false)
    }

    /// What this phone knows of the text files of this conversation, by their hash. It comes where they come in: when one is chosen, from the disk, with
    /// their rows, from the queue, or with their bytes. None goes while the conversation is in memory: a message has only hashes, and can come back by many ways.
    private var files: [String: KnownFile] = [:]
    public func file(_ sha256: String) -> KnownFile? { files[sha256] }

    /// Before `show`, which goes by it.
    private func note(_ rows: [TranscriptRow]) {
        for row in rows {
            for one in row.pictures ?? [] { if let file = one.file, files[one.sha256] == nil { files[one.sha256] = file } }
            if let held = row.held, held.heldFor == .asking { keptBack[held.promptId] = max(keptBack[held.promptId] ?? 0, row.position) }
            switch row.content {
            case .prompt(_, let id?): messages[id] = max(messages[id] ?? 0, row.position)
            case .refused(let what) where row.position > refusals[what.promptId]?.seq ?? 0: refusals[what.promptId] = Refusal(what: what, seq: row.position)
            case .options(let change) where row.position > lastChoice:
                (lastChoice, newestChoice) = (row.position, Seen(backend: change.backend, seq: row.position))
                if case .unsureYes(let yes) = outcome, isRow(row, of: yes) { outcome = nil }
                isSeen(on: change.backend, isNow: false)
            case .permissions(let change):
                machine.noted(change, at: row.position, in: session)
                if row.position > newestEnd?.seq ?? 0 { newestEnd = (change.reason, row.position) }
            default: break
            }
        }
    }

    /// Rows before the first one. The screen asks when one gets near it. Rows at the end go for them when there are many, so
    /// for someone who is at the end only as many come as a screen may need to be full.
    public func loadOlder(isAtTheEnd: Bool = false) async {
        guard let first = window.rows.first?.position, !isAtStart, !isLoadingOlder, !isAtTheEnd || window.rows.count < 40 else { return }
        (isLoadingOlder, missesOlder) = (true, false)
        let connection = connections
        defer { isLoadingOlder = false }
        do {
            // Leave room for the visible rows and the scroll anchor when prepending a full page.
            let limit = window.limit / 2
            let rows: [TranscriptRow]
            let gone: [Int64: Int64]
            if let feed {
                let older = try await feed.older(than: first, limit: limit)
                (rows, gone) = (older.rows, older.gone)
            } else if machine.reach == .unpaired {
                rows = try await machine.store.rows(of: session, before: first, limit: limit)
                gone = [:]
            } else { return }
            let items = await renderer.render(rows)
            // An open step has its beginning now, and with it another number.
            for (end, step) in gone {
                if opened.remove(end) != nil { opened.insert(step) }
                if shownWhole.remove(end) != nil { shownWhole.insert(step) }
            }
            // The window can be another one by now. The end of the step goes from there too: the store says that only once, and nothing would change the
            // row again.
            guard window.rows.first?.position == first else {
                window.extend(withOlder: [], insteadOf: Set(gone.keys))
                show()
                return
            }
            let wasAtEnd = window.isAtEnd
            if rows.isEmpty || (machine.reach == .unpaired && rows.count < limit) { isAtStart = true }
            window.extend(withOlder: rows, insteadOf: Set(gone.keys))
            for item in items { rendered[item.id] = item }
            note(rows)
            takeIn(rows)
            // Whoever went back to the end meanwhile stays there. The page counts all the same: it can have the beginning of a step
            // whose end is here, and the store says that only once.
            if Task.isCancelled, wasAtEnd { await jumpToEnd() }
            show()
        } catch let failure as MachineFailure {
            missesOlder = true
            // A request that this phone ended says nothing about the computer.
            if Task.isCancelled { return }
            // It was asked for on the line of before, and there is a new one by now.
            if connections != connection { return askForOlderAgain() }
            // These are asked for again by themselves, and a Stop is not, so what is said of that stays.
            if unstopped == nil { problem = machine.words(for: failure) }
        } catch {}
    }

    private func askForOlderAgain() {
        guard missesOlder else { return }
        (missesOlder, olderRetries) = (false, olderRetries + 1)
    }

    /// Back to the newest rows, after a look at old ones.
    public func jumpToEnd() async {
        guard !window.isAtEnd, let rows = try? await machine.store.rows(of: session, limit: window.limit) else { return }
        let items = await renderer.render(rows)
        window = TranscriptWindow(newest: rows)
        rendered = Dictionary(uniqueKeysWithValues: items.map { ($0.id, $0) })
        isAtStart = false
        show()
    }

    // MARK: Writing

    public func send() async {
        guard !isUnseenUnsaid else { return }
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard canSendThis else { return }
        let photos = tray.attachments
        // Whoever writes on has read both.
        problem = nil
        outcomeWasRead()
        machine.startNotices[session] = nil
        let same = taken.first { $0.prompt.says(text, with: photos.map(\.sha256)) }
        var one = same.map { Outgoing(prompt: $0.prompt, state: .sending, after: $0.after) } ?? new(text, with: photos)
        // Before anything is waited for, or a later one could be faster.
        let place = queueUp(one.prompt, for: asking?.word, isUnsure: same?.mayRun == true, wasTakenBack: same != nil)
        defer { leave(place) }
        one.state = atFirst(place, one.prompt)
        // Taken back once more at its row it is among them already.
        outbox = outbox.filter { $0.id != one.id } + [one]
        taken.removeAll { !$0.mayRun || $0.prompt.id == one.id }
        draft = ""
        tray.clear()
        await goOut(from: place)
    }

    private func new(_ text: String, with photos: [Attachment] = [], _ state: Outgoing.State = .sending) -> Outgoing {
        Outgoing(prompt: NewPrompt(text: text, attachments: photos), state: state, after: summary?.lastSeq)
    }

    /// What stands at a message that was just sent.
    private func atFirst(_ place: Place, _ prompt: NewPrompt) -> Outgoing.State {
        line.first === place ? atItsTurn(place, prompt) : .waiting(isUnsure: place.isUnsure)
    }

    /// What stands at a message whose turn it is. One with photos or files has not gone out until all of them are there: until then it can be taken back,
    /// and after an end of the app nobody doubts where it is.
    private func atItsTurn(_ place: Place, _ prompt: NewPrompt) -> Outgoing.State {
        guard let first = prompt.photos.firstIndex(where: { !machine.photos.isThere($0.sha256) }) else { return .sending }
        bringing = (place, PhotoOnItsWay(message: prompt.id, number: first + 1, count: prompt.photos.count))
        return .waiting(isUnsure: place.isUnsure)
    }

    /// The computer gave it back and would not take it again, so it is a new one from here on, in the same place.
    private func renew(_ place: Place) {
        guard let index = outbox.firstIndex(where: { $0.id == place.message }) else { return }
        var other = new(outbox[index].prompt.text, with: outbox[index].prompt.photos)
        (place.message, place.isUnsure) = (other.id, false)
        other.state = atFirst(place, other.prompt)
        outbox[index] = other
    }

    /// The same message, with the same id: if it did arrive, it is not said twice.
    public func sendAgain(_ id: String) async { await sendAgain(id, for: asking?.word) }

    private func sendAgain(_ id: String, for word: SessionSummary.Permissions?) async {
        guard canSend, !withdrawing.contains(id), let one = outbox.first(where: { $0.id == id }), whyNotAgain(one.prompt) == nil else { return }
        let isUnsure: Bool
        switch one.state {
        case .failed: isUnsure = false
        case .unsure: isUnsure = true
        case .waiting, .sending, .sent, .queued, .withdrawn: return
        }
        problem = nil
        outcomeWasRead()
        let place = queueUp(one.prompt, for: word, isUnsure: isUnsure, wasTakenBack: false)
        defer { leave(place) }
        set(atFirst(place, one.prompt), of: id)
        await goOut(from: place)
    }

    // MARK: A no with words

    /// They go out as a message, and not with the answer.
    public var wordsGoAlone: Bool { asking?.isFree == true }
    /// Whether somebody can write them at a question. Where nothing can be sent they would only stay here.
    public var offersNote: Bool { !wordsGoAlone || canSend }

    /// In a session that asks the words go with the no. In any other one nobody signed them for what holds there, and in the queue they would hold up
    /// every later message. So the no goes alone there, and then they do. They are here before that, so they are never lost.
    public func deny(_ item: QuestionItem, sending words: String?) async {
        let text = words?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard wordsGoAlone, !text.isEmpty else {
            _ = await machine.answer(item, yes: false, note: text.isEmpty ? nil : words)
            return
        }
        let one = new(text, .failed(AskingWords.noGoesFirst)), word = asking?.word
        // "Again" would be faster than the no.
        withdrawing.insert(one.id)
        outbox.append(one)
        var end = MachineModel.Answered.refused
        _ = await machine.answer(item, yes: false) { end = $0 }
        withdrawing.remove(one.id)
        switch end {
        case .accepted where canSend: await sendAgain(one.id, for: word)
        case .accepted: set(.failed(whyKept ?? notSent), of: one.id)
        case .refused: set(.failed(AskingWords.noDidNotCount), of: one.id)
        case .inDoubt: set(.failed(AskingWords.noIsInDoubt), of: one.id)
        }
    }

    /// Sends a message in the place of one that the agent did not get, by the row of that. It is a new one: the computer sends the old one no more.
    /// What is being written stays. The computer is asked first, because it can know more than this phone.
    public func sendAnew(_ row: Int64) async {
        guard !isSendingAnew, lost(row) == .again, let old = items.first(where: { $0.id == row })?.row.prompt, whyNotAgain(old) == nil else { return }
        (isSendingAnew, problem) = (true, nil)
        let (id, word, knewHold) = (LostMessage.id(insteadOf: row), asking?.word, machine.heldMessages(in: session) > 0)
        let why = await whyNotAnew(old.id, after: row)
        isSendingAnew = false
        guard canSend else { return }
        // Meanwhile the person can have sent something else.
        problem = why ?? (lost(row) == .again ? nil : Self.anotherCame)
        guard problem == nil else { return }
        // All of it as the log has it: another phone can send the very same one.
        let prompt = NewPrompt(id: id, text: old.text, attachments: old.photos)
        let place = queueUp(prompt, for: word, isUnsure: false, wasTakenBack: false)
        place.knowsHold = knewHold
        defer { leave(place) }
        outbox.append(Outgoing(prompt: prompt, state: atFirst(place, prompt), after: row))
        taken.removeAll { $0.prompt.id == id }
        await goOut(from: place)
    }

    /// The words of a message for which the model had no room, and all that was with them, in the field again. There it can be made shorter, or only a part of
    /// a file goes. The old one stays where it is, and what is sent from the field is a new one: no other phone can send that one too.
    public func writeAnew(_ row: Int64) {
        guard isFieldEmpty, lost(row) == .chooseFirst, let old = items.first(where: { $0.id == row })?.row.prompt else { return }
        putBack(old)
        // Nothing leaves the outbox by that, and one without words changes no draft, so nothing else would write it to the disk.
        keep()
    }

    /// First the queue and then the log: a message goes back into the queue in the same step in which the log says that nobody got it. So one that
    /// is not in the queue and has not started after that is nowhere.
    private func whyNotAnew(_ id: String, after row: Int64) async -> String? {
        let noAnswer = "\(machine.name) did not say whether it still waits, so it was not sent."
        guard let queue = try? await machine.client.queue(in: session, signatures: false) else { return noAnswer }
        if queue.prompts.contains(where: { [id, LostMessage.id(insteadOf: row)].contains($0.id) }) { return "This message waits on \(machine.name) already." }
        var log = MessageLog(), before: Int64?
        // A page can begin within a long turn, and then the message of that turn is on the one before. One that came later is enough.
        while log.newest <= row, before ?? .max > row {
            guard let page = try? await machine.client.events(of: session, before: before) else { return noAnswer }
            log.take(page)
            if page.isFirst { break }
            guard let first = page.start, first < before ?? .max else { return noAnswer }
            before = first
        }
        guard log.newest > row else { return nil }
        let last = log.last(insteadOf: max(row, log.number(of: id) ?? row))
        if last == row { return Self.anotherCame }
        guard let end = log.end(of: last), end.becomes != .goesOn else { return Self.startedAlready }
        return "This message was sent again already, and the agent did not get it then either."
    }

    private func queueUp(_ prompt: NewPrompt, for word: SessionSummary.Permissions?, isUnsure: Bool, wasTakenBack: Bool) -> Place {
        let place = Place(
            message: prompt.id, word: word ?? .ask, since: machine.now, knowsHold: machine.heldMessages(in: session) > 0, isAfterStop: isStopped, isUnsure: isUnsure,
            wasTakenBack: wasTakenBack, photosFor: prompt.photos.isEmpty ? nil : runs)
        line.append(place)
        return place
    }

    /// The person stopped the turn here, and no other one has begun since. In a turn that has more rows than are here, all since then have to be
    /// here to know that.
    private var isStopped: Bool { stops.values.contains { turn ?? window.rows.first?.position ?? 0 <= $0 } }

    /// What is on the computer waits for a person, as far as this phone knows. After a stop here the news of that can take a while.
    private var isOnHold: Bool { machine.heldMessages(in: session) > 0 || isStopped }

    /// Asked before each request of a message, because each can let a queue go on that waits for a person: also the one that asks for
    /// something back. False when it has no place in the line any more: it was stopped or taken back, or is in the conversation by an earlier
    /// try. Also when the turn failed since the tap, or somebody else stopped it, and where somebody else says yes there by now. Then the message
    /// stays here, and its row says so.
    private func goesOn(_ place: Place) -> Bool {
        guard line.contains(where: { $0 === place }) else { return false }
        let why = notWithPhotos(place).map { PhotoWords.notSent($0, inDoubt: place.isUnsure) } ?? notFor(place).map { unsent(place, $0) }
        guard why != nil || isOnHold && !place.knowsHold && !(place.isAfterStop && isStopped) else { return true }
        let others = heldBack(behind: place)
        if let why {
            set(why, of: place.message)
            leave(place)
        } else { keepBack(place) }
        stay(others, after: place)
        return false
    }

    /// By what the computer says, and not by the title that stands at the chat: that one names a server only where the computer has two.
    private var runs: Runs {
        let now = byNow, backend = now?.backend
        return Runs(
            backend: backend, model: now?.model, whom: now.flatMap(whoHasIt)?.description ?? backend.flatMap(LoopModel.init)?.provider,
            address: backend.flatMap(provided)?.mark)
    }

    /// Why its photos and files do not go to what the chat is on now. Neither goes to somebody else than at the tap. An agent that cannot see gets a
    /// sentence in the place of each photo, and nobody might tell the person. Files are for every model, and not for every computer.
    private func notWithPhotos(_ place: Place) -> String? {
        guard let then = place.photosFor else { return nil }
        let now = runs, isSameModel = (now.backend, now.model) == (then.backend, then.model)
        // That the computer says it only now of the same model, or not any more, is no change.
        let isOther = now.whom != then.whom && !(isSameModel && (now.whom == nil || then.whom == nil))
        let isElsewhere = if let now = now.address, let then = then.address { now != then } else { false }
        if isOther || isElsewhere { return isSameModel ? PhotoWords.isWithSomebodyElse(on: machine.name) : PhotoWords.runsOn(modelName) }
        let what = things(photos(of: place))
        return (what.photos > 0 ? PhotoWords.fact(photoOffer, modelName, on: machine.name) : nil)
            ?? (what.files > 0 ? PhotoWords.fact(fileOffer, nil, on: machine.name, .file) : nil) ?? (isModelInDoubt ? PhotoWords.noAnswer(on: machine.name) : nil)
    }

    /// No answer came to the choice of another model, and what this phone knows is not that one. So the chat is on either of them. Which effort it has makes
    /// no difference to photos.
    private var isModelInDoubt: Bool {
        guard optionsProblem != nil, let now = byNow else { return false }
        return switch outcome {
        case .unsure(let change, _): change.model.map { !$0.isSameId(now.model) } ?? false
        case .unsureMove(let asked, _): !asked.isSameId(now.backend)
        case .unsureYes(let yes): !yes.backend.isSameId(now.backend)
        default: false
        }
    }
    /// The person has read what came of the last choice. Of photos that are on their way it is still true, and without it they would go to whatever the chat
    /// was on before.
    private func outcomeWasRead() { if !isModelInDoubt || !line.contains(where: { $0.photosFor != nil }) { outcome = nil } }

    /// Why it does not go into the session as that is now. What was read for one word is agreed to for no other one, but where a person is asked it
    /// can always go: that is more careful than what they read.
    private func notFor(_ place: Place) -> String? {
        if wish != nil { return AskingWords.notSent }
        guard let asking else { return place.word == .ask ? nil : AskingWords.notSent }
        guard asking.isFree else { return nil }
        guard asking.isKnown else { return AskingWords.notSent }
        if cannotWrite != nil { return AskingWords.couldNotWrite }
        return asking.word == place.word ? nil : AskingWords.notSent(in: asking.word)
    }

    /// Why nothing can be sent, in the words for a message that stays here.
    private var whyKept: String? {
        guard let whyNotSend, whyNotSend == cannotWrite else { return whyNotSend }
        return wish == nil && asking?.isKnown == true ? AskingWords.couldNotWrite : AskingWords.notSent
    }

    /// For those behind a message that did not go out, where each needs a finger. The next question would come at once, without a tap and in the very same
    /// words, and be taken for a repeat of the first. So they do not go out by themselves either. From the end, as in `stop`.
    private func outOfLine(behind place: Place) -> [Place] {
        guard let index = line.firstIndex(where: { $0 === place }) else { return [] }
        let others = Array(line[(index + 1)...])
        others.reversed().forEach(leave)
        return others
    }

    /// Those behind a message that did not go out, and that stay here with it. Where the agent asks each goes for itself. But "And the second one?"
    /// means nothing without the photos before it.
    private func heldBack(behind place: Place) -> [Place] { place.word == .ask && place.photosFor == nil ? [] : outOfLine(behind: place) }

    /// What stands at them. Each can have been taken back meanwhile. `why`: where that message had photos and nobody has to sign.
    private func stay(_ others: [Place], after place: Place, _ why: String = PhotoWords.behind) {
        for other in others {
            guard case .waiting? = outbox.first(where: { $0.id == other.message })?.state else { continue }
            if let whyKept {
                set(unsent(other, whyKept), of: other.message)
            } else if other.word != .ask, !isSigned {
                // It asks by now, and nobody has to be told of a finger.
                keepBack(other)
            } else if place.photosFor != nil, !isSigned {
                set(unsent(other, why), of: other.message)
            } else { needsFinger(other) }
        }
    }

    /// It goes out only when the person says so once more.
    private func keepBack(_ place: Place) {
        guard let prompt = outbox.first(where: { $0.id == place.message })?.prompt else { return leave(place) }
        set(place.isUnsure ? .unsure(withPhotos(Self.unsure, prompt)) : .failed(withPhotos(notSent, prompt)), of: place.message)
        leave(place)
    }

    /// `words`, and what is said of the photos of a message that did not go out: nobody may think that they are nowhere.
    private func withPhotos(_ words: String, _ prompt: NewPrompt) -> String { [words, stayThere(prompt)].compactMap(\.self).joined(separator: " ") }
    /// Nil where none is there.
    private func stayThere(_ prompt: NewPrompt) -> String? { machine.photos.stay(prompt.photos, on: machine.name, as: things) }

    /// Waits for its turn, and sends it then.
    private func goOut(from place: Place) async {
        // What was taken back must not run beside what is said instead of it.
        for other in taken where other.mayRun && taken.contains(other) {
            guard goesOn(place) else { return }
            await settle(other) { self.goesOn(place) }
        }
        if line.first !== place, line.contains(where: { $0 === place }) { await withCheckedContinuation { place.turn = $0 } }
        // What was taken back and sent again after this one can still wait on the computer from its first try, and would run before this one.
        // So that is asked for as well, each once, whatever comes of it. When a request for one is under way, its answer is waited for.
        var asked: [Place] = []
        while goesOn(place), let other = line.first(where: { other in
            (other.isUnsure && other.wasTakenBack || asks[other.message] != nil) && !asked.contains { $0 === other }
        }) {
            asked.append(other)
            let id = other.message
            let answer = await askBack(id, after: outbox.first { $0.id == id }?.after) { self.goesOn(place) }
            guard other === place else { continue }
            switch answer {
            case .started(let seq): return startedBefore(id, at: seq)
            case .absent: place.isUnsure = false
            case .back, .returned, .lost, .unknown: break
            }
        }
        guard let one = outbox.first(where: { $0.id == place.message }) else { return }
        await deliver(one, from: place)
    }

    /// The next one is on its way from here on, so it cannot be taken back as one that waits, unless it has photos that go first.
    private func leave(_ place: Place) {
        if bringing?.place === place { bringing = nil }
        guard let index = line.firstIndex(where: { $0 === place }) else { return }
        line.remove(at: index)
        place.turn?.resume()
        place.turn = nil
        guard index == 0, let next = line.first else { return }
        if let prompt = outbox.first(where: { $0.id == next.message })?.prompt { set(atItsTurn(next, prompt), of: next.message) }
        next.turn?.resume()
        next.turn = nil
    }

    /// For one that somebody took back. What was written after its photos would go out without them. `why`: what stands at those behind it.
    private func leaveTakenBack(_ place: Place, _ why: String = PhotoWords.behindTaken) {
        let others = place.photosFor == nil ? [] : outOfLine(behind: place)
        leave(place)
        stay(others, after: place, why)
    }

    /// Said until the computer can be asked, or until the message is in the conversation.
    public var takenNotice: String? {
        switch taken.count(where: \.mayRun) {
        case 0: nil
        case 1: "The message you took back may have arrived and may still run. Sent again unchanged, it runs only once."
        case let count: "\(count) messages you took back may have arrived and may still run. Sent again unchanged, each runs only once."
        }
    }

    /// At a message that was taken back while something else was in the field.
    public var restoresLater: String {
        let isOnlyPhotos = !tray.isEmpty && draft.allSatisfy(\.isWhitespace)
        return "Taken back. Restore when \(isOnlyPhotos ? "no \(tray.things.many) are in the message field any more" : "the message field is empty")."
    }

    /// Takes a message back. It is in the field again, unless something else is there.
    public func takeBack(_ id: String) async {
        guard var one = outbox.first(where: { $0.id == id }), withdrawing.insert(id).inserted else { return }
        defer {
            withdrawing.remove(id)
            // Something else is in the field, so it stays where it is, and only the words at it say so.
            if case .unsure? = outbox.first(where: { $0.id == id })?.state { isNew(.message(id)) }
        }
        problem = nil
        if case .waiting(let isUnsure) = one.state {
            // Of one in doubt nobody knows yet whether it can be taken back.
            if let place = line.first(where: { $0.message == id }) { leaveTakenBack(place, isUnsure ? PhotoWords.behind : PhotoWords.behindTaken) }
            // It is nowhere but here, so there is nobody to ask.
            guard isUnsure else { return giveBack(one, mayRun: false) }
            one.state = .unsure(Self.unsure)
            set(one.state, of: id)
        }
        switch one.state {
        case .waiting, .sending, .sent: return
        case .withdrawn: restore(one)
        case .failed: if isFieldEmpty { giveBack(one, mayRun: false) }
        case .queued, .unsure:
            guard one.state == .queued || isFieldEmpty else { return }
            let knewHold = isOnHold
            switch await askBack(id, after: one.after, onceMoreIf: { knewHold || !self.isOnHold }) {
            case .back:
                // It can have been taken back before, without an answer. It does not run now, and the computer would not take it again.
                taken.removeAll { $0.prompt.id == id }
                restore(one)
            case .started(let seq):
                // In the conversation it can be seen, and one that went back meanwhile here.
                guard outbox.contains(where: { $0.id == id }), !isBack(id, since: seq) else { return }
                problem = Self.started
                if !letGo(id, startedAt: seq) { set(.sent, of: id) }
            case .absent: giveBack(one, mayRun: false)
            case .returned, .lost: return
            // One that waits for sure keeps its place, so that it can be tried again.
            case .unknown(let why?) where one.state == .queued: problem = machine.words(for: why)
            case .unknown: giveBack(one, mayRun: true)
            }
        }
    }

    /// Whether the message that this row names waits still, and can be taken back there.
    public func canTakeBack(_ row: Int64) -> Bool {
        guard summary?.writable == true, let id = heldMessage(row) else { return false }
        return machine.heldIds(in: session)?.contains(id) == true && !withdrawing.contains(id)
    }

    /// Whether this row needs a button for it. Where the message itself stands below the conversation, it has one there, once a tap does something.
    public func offersTakeBack(_ row: Int64) -> Bool {
        guard canTakeBack(row) else { return false }
        guard let one = outbox.first(where: { $0.id == heldMessage(row) }) else { return true }
        if isAtEnd { return false }
        return switch one.state {
        case .waiting, .queued: true
        case .sending, .sent: false
        case .withdrawn, .failed, .unsure: isFieldEmpty
        }
    }

    /// Of a message below the conversation. Each is looked at once: the words of one id never change.
    public func unseen(of one: Outgoing) -> Unseen? {
        if let known = unseenBelow[one.id] { return known }
        let unseen = Unseen(one.prompt.text)
        unseenBelow[one.id] = .some(unseen)
        return unseen
    }
    @ObservationIgnored private var unseenBelow: [String: Unseen?] = [:]
    /// What stands below a message that can still go out. Nil where all of it can be seen, and all of its files.
    public func unseenNote(for one: Outgoing) -> String? {
        switch one.state {
        case .sending, .sent: nil
        case .waiting, .queued, .withdrawn, .failed, .unsure: unseen(of: one) != nil || hasUnseen(one.prompt.photos) ? WrittenWords.messageHasUnseen : nil
        }
    }
    /// The same in the conversation, where the agent did not get it.
    public func unseenNote(on item: ConversationItem) -> String? {
        guard item.unseen != nil || hasUnseen(item.row.attachments), offersTakeBack(item.id) || didNotArrive(item.id) && [.again, .chooseFirst].contains(lost(item.id)) else { return nil }
        return WrittenWords.messageHasUnseen
    }

    /// One of its files does, as far as this phone has looked at them.
    private func hasUnseen(_ files: [Attachment]) -> Bool { files.contains { file($0.sha256)?.note?.hasUnseen == true } }

    private func heldMessage(_ row: Int64) -> String? { items.first { $0.id == row }?.row.held?.promptId }

    /// Takes back the message that this row names.
    public func takeBack(row: Int64) async {
        guard canTakeBack(row), let id = heldMessage(row) else { return }
        await takeBack(waiting: id)
    }

    /// The same where they are listed. One that is on its way, or taken back already, is about to leave the list.
    public func canTakeBack(waiting id: String) -> Bool {
        guard summary?.writable == true, !withdrawing.contains(id) else { return false }
        return switch outbox.first(where: { $0.id == id })?.state {
        case .sending, .sent, .withdrawn: false
        case .waiting, .queued, .failed, .unsure, nil: true
        }
    }

    /// Takes back one that waits there. It can be one that never was among those here, as the first one of a session or one of another phone, and then
    /// it comes from the queue. From there on it is like any that waits, so it is not lost when no answer comes.
    public func takeBack(waiting id: String) async {
        guard canTakeBack(waiting: id) else { return }
        problem = nil
        if let one = outbox.first(where: { $0.id == id }) {
            // The computer says that it waits there, whatever was known of it here.
            if one.why != nil { set(.queued, of: id) }
        } else {
            // One that starts right after the answer has a higher number in the log than this.
            let after = known, one: (prompt: NewPrompt, files: [String: KnownFile])?
            do { one = try await machine.client.message(ofWaiting: id, in: session) } catch { return problem = machine.words(for: error) }
            guard let one else { return problem = waitsNoMore }
            // No row of it was here yet. What is known already can say more than a size.
            files.merge(one.files) { mine, _ in mine }
            if !outbox.contains(where: { $0.id == id }) {
                outbox.insert(Outgoing(prompt: one.prompt, state: .queued, after: after), at: 0)
            }
        }
        await takeBack(id)
    }

    /// The computer is back, and can be asked for what was taken back without it.
    private func askForTaken() async {
        for one in taken where one.mayRun {
            var (knewHold, startsNone) = (isOnHold, false)
            // In a queue that waits for a person, taking one back can start the others, and nobody does anything now. Where messages
            // are signed it starts none. The computer says which it is, and without its answer nothing is done.
            do {
                if try await machine.client.session(session).needsSignature {
                    startsNone = true
                } else {
                    let queue = try await machine.client.queue(in: session, signatures: false)
                    if queue.held, queue.prompts.count > 1, queue.prompts.contains(where: { $0.id == one.prompt.id }) { continue }
                    // What is on hold there now lets nothing go on when this one goes, so the news of that hold are no reason to stop.
                    knewHold = knewHold || queue.held
                }
            } catch .refused(_, "not_found", _) {
                // An older computer cannot say what waits.
            } catch { continue }
            // By now it can have been sent again, or be asked for already. Who asks for it deals with the answer. To wait for that one
            // and ask once more would go by a queue as it was before. So would asking at all, when the turn was stopped since. Except where
            // messages are signed, and by the news still are: it can have been switched while the answer was on its way.
            if asks[one.prompt.id] == nil, taken.contains(where: { $0.prompt.id == one.prompt.id && $0.mayRun }), knewHold || !isOnHold || startsNone && isSigned {
                await settle(one) { false }
            }
        }
    }

    /// A message that the computer has started leaves with its row. When the conversation begins after that one, no row comes.
    private func checkSent() async {
        for one in outbox where one.state == .sent {
            switch await lookUp(one.id, after: one.after) {
            case .started(let seq): _ = letGo(one.id, startedAt: seq)
            case .returned(let seq, let waits, _): goesBack(one.id, at: seq, waits: waits)
            case .lost(let seq, let prompt): loses(one.id, at: seq, prompt: prompt)
            case .absent where outbox.contains(one): set(.unsure(Self.unsure), of: one.id)
            case .back, .absent, .unknown: break
            }
        }
    }

    /// How often the computer is asked for one message when the answer says each time how it was before the message went back.
    private static let mostTries = 3

    /// A message leaves the queue also when somebody else takes it back or closes the session, and nothing in the conversation
    /// says so. One that has just started comes with the news.
    private func checkQueued() async {
        for _ in 0..<Self.mostTries { guard await compareQueue() else { return } }
    }

    /// Whether a message went back since the queue was asked for, so that it has to be asked for again.
    private func compareQueue() async -> Bool {
        let (waiting, back) = (outbox.filter { $0.state == .queued }, returned)
        guard screens > 0, !waiting.isEmpty || !back.isEmpty, let queue = try? await machine.client.queue(in: session, signatures: false) else { return false }
        let own = queue.prompts.filter { $0.deviceId == deviceId }.map(\.id)
        for (id, one) in back where returned[id]?.since == one.since {
            returned[id] = nil
            if !queue.prompts.contains(where: { $0.id == id }) { hasLeft[id] = one.seq }
            if own.contains(id) {
                // It is the first one there, and it is as the log has it: the queue gives only a part.
                outbox.insert(Outgoing(prompt: one.prompt, state: .queued, after: one.seq), at: 0)
            } else if one.wasHere, one.seq <= newest, !window.rows.contains(where: { $0.promptId == id }) {
                // The computer would only say that the old one has started.
                outbox.insert(new(one.prompt.text, with: one.prompt.photos, .failed(waitsNoMore)), at: 0)
            }
        }
        var isOld = false
        for one in waiting where !queue.prompts.contains(where: { $0.id == one.id }) {
            switch await lookUp(one.id, after: one.after) {
            case .started(let seq): _ = letGo(one.id, startedAt: seq)
            case .returned(let seq, let waits, _) where seq > one.after ?? 0:
                goesBack(one.id, at: seq, waits: waits)
                isOld = true
            case .lost(let seq, let prompt): loses(one.id, at: seq, prompt: prompt)
            case .returned where outbox.contains(one), .absent where outbox.contains(one): set(.failed(waitsNoMore), of: one.id)
            case .back, .returned, .absent, .unknown: break
            }
        }
        return isOld
    }

    /// Somebody chose another model or effort. What waited for that can have gone out by now. What was refused after it still waits.
    private func chose() { if due != nil, openRefusal == nil { openChoice = UUID() } }

    /// This phone did, and `due` is what that answers. No event says it where the model is the one of before, and any other can take a while. One that
    /// was here before the answer has counted already, and the computer was asked by then.
    private func chose(_ due: Due?) {
        guard let due, lastChoice <= due.known else { return }
        lastChoice = due.known
        chose()
    }

    /// A queue that stays as it is after a choice makes no news, so the computer is asked. All of its answer counts, unless it has said more since.
    private func checkHold() async {
        guard let choice = openChoice, let queue = try? await machine.client.queue(in: session, signatures: false), openChoice == choice else { return }
        machine.heard(queue, of: session)
        openChoice = nil
    }

    /// The agent did not get this message. `waits`: it is in the queue again. Any other is only in the log until the queue says more.
    /// Each time counts once: the same rows come with every connection, and by then the message can have been taken back.
    @discardableResult
    private func goesBack(_ id: String, at seq: Int64, waits: Bool) -> Bool {
        if let index = taken.firstIndex(where: { $0.prompt.id == id }) {
            guard seq > taken[index].after ?? 0 else { return false }
            (taken[index].after, taken[index].mayRun) = (seq, true)
            return true
        }
        guard let index = outbox.firstIndex(where: { $0.id == id }), seq > outbox[index].after ?? 0 else { return false }
        outbox[index].after = seq
        if outbox[index].isOnlyHere { return false }
        if waits {
            outbox[index].state = .queued
        } else {
            returned[id] = Returned(prompt: outbox[index].prompt, seq: seq, wasHere: true)
            drop([id])
        }
        // It has a place on the computer, so it goes out no more from here.
        line.first { $0.message == id }.map(leave)
        return true
    }

    /// The agent did not get this message, and nothing sends it any more. Its text stands in the conversation and can go out from there, as a new
    /// message. So can what is in the field: the computer would only say of the old one that it has started. Each time counts once here too.
    private func loses(_ id: String, at seq: Int64) {
        returned[id] = nil
        taken.removeAll { $0.prompt.id == id && seq > $0.after ?? 0 }
        guard let index = outbox.firstIndex(where: { $0.id == id }), seq > outbox[index].after ?? 0 else { return }
        outbox[index].after = seq
        if outbox[index].isOnlyHere { return }
        drop([id])
        line.first { $0.message == id }.map(leave)
    }

    /// The same, as the log says it to who asks.
    private func loses(_ id: String, at seq: Int64, prompt: Int64) {
        guard let one = outbox.first(where: { $0.id == id }), seq > one.after ?? 0, !one.isOnlyHere else { return }
        // Its rows come with the news.
        if seq > newest { return set(.sent, of: id) }
        loses(id, at: seq)
        // They are further up, and it would be nowhere to be seen.
        guard prompt < window.rows.first?.position ?? 0 else { return }
        let anew = NewPrompt(id: LostMessage.id(insteadOf: prompt), text: one.prompt.text, attachments: one.prompt.photos)
        outbox.insert(Outgoing(prompt: anew, state: .failed(waitsNoMore), after: prompt), at: 0)
    }

    private func settle(_ one: Taken, onceMoreIf mayAsk: @escaping () -> Bool) async {
        let answer = await askBack(one.prompt.id, after: one.after, onceMoreIf: mayAsk)
        guard let index = taken.firstIndex(where: { $0.prompt.id == one.prompt.id }) else { return }
        switch answer {
        case .back: taken.remove(at: index)
        case .started(let seq) where seq <= newest && !isBack(one.prompt.id, since: seq):
            taken.remove(at: index)
            problem = "The message you took back has started already."
        case .absent: taken[index].mayRun = false
        // One that has just started comes with the news, and one that went back since is asked for again.
        case .started, .returned, .lost, .unknown: break
        }
    }

    /// Asks the computer to give a message back. Who asks while that is under way gets the same answer. When that one leaves it
    /// open, it says only how things were when the other one asked, so who joined asks once more, unless the turn was stopped meanwhile.
    private func askBack(_ id: String, after: Int64?, onceMoreIf mayAsk: @escaping () -> Bool) async -> Answer {
        if let other = asks[id] {
            let answer = await other.value
            guard case .unknown = answer, mayAsk() else { return answer }
            if let next = asks[id], next != other { return await next.value }
        }
        let ask = Task {
            let answer = await withdraw(id, after: after, onceMoreIf: mayAsk)
            if case .back = answer {
                returned[id] = nil
                if let one = askedFor[id], !outbox.contains(where: { $0.id == id }) { outbox.insert(one, at: 0) }
                if let place = line.first(where: { $0.message == id }) {
                    renew(place)
                } else if withdrawing.contains(id) {
                    set(.withdrawn, of: id)
                } else if let index = outbox.firstIndex(where: { $0.id == id && $0.state == .queued }) {
                    // It was to go out again, and lost its place when the news said that it waited there.
                    outbox[index] = new(outbox[index].prompt.text, with: outbox[index].prompt.photos, .failed(notSent))
                }
            }
            return answer
        }
        asks[id] = ask
        defer { if asks[id] == ask { (asks[id], askedFor[id]) = (nil, nil) } }
        return await ask.value
    }

    /// `mayAsk`: whether one more request may go out that can start others.
    private func withdraw(_ id: String, after: Int64?, onceMoreIf mayAsk: () -> Bool) async -> Answer {
        // The refusals that were known when it was asked for.
        var known = after ?? 0
        for _ in 0..<Self.mostTries {
            // The news that it left the queue can be here before the answer.
            let didWait = outbox.contains { $0.id == id && $0.state == .queued }
            do {
                try await machine.client.withdraw(prompt: id, from: session)
                return .back
            } catch {
                switch error {
                // It does not wait there: it has started, or it never came.
                case .refused(_, "not_found", _), .refused(_, "not_queued", _):
                    switch await lookUp(id, after: after) {
                    // Or it did wait there, and somebody took it back. That can have been this phone, when the answer was lost on the way.
                    case .absent where didWait: return .back
                    case .returned(let seq, _, let isClosed) where isClosed || seq <= known: return .back
                    // It ran when it was asked for, and it can wait there by now. What the person has in the field would run a second time.
                    case .returned(let seq, let waits, _):
                        known = seq
                        // Of any other the next answer says whether it did wait.
                        if waits { goesBack(id, at: seq, waits: true) }
                    // Nothing runs any more, so it is as if the computer had given it back.
                    case .lost: return .back
                    case .started(let seq) where isBack(id, since: seq): break
                    case let answer: return answer
                    }
                case .refused(_, "not_writable", _):
                    await readAnew(after: error)
                    // It can still wait there, unless the session is closed: what waited then never runs.
                    switch await lookUp(id, after: after) {
                    case .returned(_, _, isClosed: true), .lost: return .back
                    case .absent(isClosed: false), .returned, .unknown: return .unknown(error)
                    case let answer: return answer
                    }
                default: return .unknown(error)
                }
            }
            // Alone in a queue, it lets no other one go on.
            guard machine.heldMessages(in: session) == 1 || mayAsk() else { break }
        }
        return .unknown(nil)
    }

    /// The message that was refused, as the computer names it.
    private static func refusal(in event: LogEvent) -> String? { event.kind == .error ? OptionRefused(payload: event.payload)?.promptId : nil }

    /// Whether a message that the agent did not get is in the queue again, as the log says. Where it says neither, only the queue knows.
    private static func waits(_ becomes: LogEvent.Becomes?, _ refused: OptionRefused?) -> Bool { becomes == .waits || becomes == nil && refused?.waits != nil }

    /// What the log of the computer says of a message, the newest of it. Not every row of it was on this phone, so it is read back to where
    /// the message was sent. A close of before says nothing: a message at the computer opens a closed session again, and its log keeps the close.
    private func lookUp(_ id: String, after: Int64?) async -> Answer {
        var closed: Int64 = 0, log = MessageLog(), before: Int64?
        while true {
            let page: EventPage
            do { page = try await machine.client.events(of: session, before: before) }
            catch .refused(_, "not_found", _) { return .absent(isClosed: true) }
            catch { return .unknown(nil) }
            closed = max(closed, page.events.last { $0.kind == .closed }?.seq ?? 0)
            log.take(page)
            if let event = page.events.last(where: { $0.kind == .prompt && MessageLog.id(of: $0) == id || Self.refusal(in: $0) == id }) {
                let isRefusal = event.kind != .prompt
                guard let end = isRefusal ? event : log.end(of: event.seq) else { return .started(event.seq) }
                if end.becomes == .dropped, let prompt = end.notSent {
                    // It can have gone out once more, from this phone or another one, and that one can be lost as well.
                    let last = log.last(insteadOf: prompt), end = last == prompt ? end : log.end(of: last)
                    guard let end, end.becomes == .dropped else { return .started(last) }
                    return .lost(end.seq, prompt: last)
                }
                return .returned(end.seq, waits: Self.waits(end.becomes, isRefusal ? OptionRefused(payload: end.payload) : nil), isClosed: closed > end.seq)
            }
            guard !page.isFirst, let first = page.start, first > after ?? 0, first < before ?? .max else {
                return .absent(isClosed: closed > log.newest)
            }
            before = first
        }
    }

    /// Lets go of a message that is older than the rows that came: the news do not bring it any more. Not when they brought meanwhile that it
    /// went back after that.
    private func letGo(_ id: String, startedAt seq: Int64) -> Bool {
        guard seq <= newest, !isBack(id, since: seq), outbox.contains(where: { $0.id == id }) else { return false }
        drop([id])
        return true
    }

    /// They are in the conversation.
    private func drop(_ ids: Set<String>) {
        for var one in outbox where ids.contains(one.id) && asks[one.id] != nil {
            one.state = .queued
            askedFor[one.id] = one
        }
        outbox.removeAll { ids.contains($0.id) }
    }

    /// What the log said is old: the news brought a refusal of after that.
    private func isBack(_ id: String, since seq: Int64) -> Bool {
        (outbox.first { $0.id == id }?.after ?? taken.first { $0.prompt.id == id }?.after ?? returned[id]?.seq ?? 0) > seq
    }

    /// For the same message once more: it is on its way into the conversation, or was said long ago.
    private func startedBefore(_ id: String, at seq: Int64) {
        guard !isBack(id, since: seq) else { return }
        if letGo(id, startedAt: seq) { problem = Self.startedAlready } else { set(.sent, of: id) }
    }

    /// For a message that the computer did not take back. While something else is in the field, it keeps its place.
    private func giveBack(_ one: Outgoing, mayRun: Bool) {
        guard outbox.contains(where: { $0.id == one.id }) else { return }
        guard isFieldEmpty else {
            set(mayRun ? .unsure(withPhotos(Self.unsure, one.prompt)) : .failed(withPhotos(notThere, one.prompt)), of: one.id)
            return
        }
        taken.append(Taken(prompt: one.prompt, after: one.after, mayRun: mayRun))
        putBack(one.prompt)
        outbox.removeAll { $0.id == one.id }
    }

    private func restore(_ one: Outgoing) {
        guard outbox.contains(where: { $0.id == one.id }) else { return }
        guard isFieldEmpty else { set(.withdrawn, of: one.id); return }
        putBack(one.prompt)
        outbox.removeAll { $0.id == one.id }
    }

    /// Into the field, with its photos and files.
    private func putBack(_ prompt: NewPrompt) {
        draft = prompt.text
        tray.show(prompt.photos, files: files, stay: stayThere(prompt))
    }

    // MARK: Photos and text files

    public var computer: MachineModel? { machine }
    public var written: String { draft }
    /// An edit like any other: a message that was tried or taken back before is a new one after it.
    public func removeUnseen() { draft = Unseen(draft)?.removed ?? draft }

    /// What stands at a message while its photos and files are on their way. Nil for any other: that one waits for the message before it.
    public func sendingPhotos(of one: Outgoing) -> String? {
        guard let onItsWay, onItsWay.message == one.id, case .waiting(let isUnsure) = one.state else { return nil }
        return PhotoWords.sending(onItsWay, isSigned: isSigned, inDoubt: isUnsure, things(one.prompt.photos))
    }

    /// The photos and files go first, one after the other. None of this is the message, so a line that breaks here leaves no doubt about that. False when the
    /// message does not go out.
    private func bring(_ prompt: NewPrompt, from place: Place) async -> Bool {
        let photos = prompt.photos
        for (index, photo) in photos.enumerated() where !machine.photos.isThere(photo.sha256) {
            guard goesOn(place) else { return false }
            bringing = (place, PhotoOnItsWay(message: place.message, number: index + 1, count: photos.count))
            do throws(MachineFailure) {
                // One that is not here was on the computer already. When it is not there any more, the computer says so.
                if let photo = try await kept(photo.sha256), goesOn(place) { try await machine.photos.bring(photo) }
            } catch {
                // Taken back or stopped meanwhile: whoever did that has said what became of it.
                guard line.contains(where: { $0 === place }) else { return false }
                let others = heldBack(behind: place)
                set(notThrough(error, inDoubt: place.isUnsure, things([photo])), of: place.message)
                stay(others, after: place)
                return false
            }
        }
        repeat {
            // While it waits for that it has not gone out, and can be taken back like one whose last photo is on its way.
            if isChoosing, line.contains(where: { $0 === place }) {
                bringing = (place, PhotoOnItsWay(message: place.message, number: photos.count, count: photos.count))
                set(.waiting(isUnsure: place.isUnsure), of: place.message)
            }
            await choiceIsOver()
            guard goesOn(place) else { return false }
            bringing = nil
            // From here on it can have arrived, and the disk has to say so before it goes out.
            set(.sending, of: place.message)
            await writing?.value
        } while isChoosing
        return goesOn(place)
    }

    /// While another model is being chosen on this phone nobody knows whom a message would go to. The computer can have the choice before its answer is
    /// here.
    private func choiceIsOver() async {
        if !isChoosing { return }
        // Another one can have begun by the time that this is heard.
        for await _ in Observations({ self.isChoosing }) where !isChoosing { return }
    }

    private func notThrough(_ failure: MachineFailure, inDoubt: Bool, _ what: Things) -> Outgoing.State {
        if failure == .locked { return PhotoWords.locked(inDoubt: inDoubt) }
        return PhotoWords.notSent(PhotoWords.notThrough(failure, isOn: machine.isOn, machine.words(for: failure), what), inDoubt: inDoubt)
    }

    /// One that this phone has: in the field, or in a message that is not known to be on the computer. Nil where it has it no more.
    private func kept(_ sha256: String) async throws(MachineFailure) -> (any Attached)? {
        // The computer goes by the bytes, so what a row called a text and is none goes to it all the same.
        func attached(_ bytes: Data) -> any Attached {
            if files[sha256] != nil, let file = TextFile(bytes) { return file }
            return Photo(jpeg: bytes)
        }
        if let known = unsaved[sha256] ?? machine.photos.jpeg(sha256) { return attached(known) }
        // The disk says nothing while the phone is locked.
        do { return try await machine.store.picture(sha256, in: session).map { attached($0) } } catch { throw .locked }
    }

    /// Those of them that this phone does not have.
    private func lacking(_ photos: [Attachment]) async -> [Attachment] {
        var all: [Attachment] = []
        for photo in photos where (try? await kept(photo.sha256)) == nil { all.append(photo) }
        return all
    }

    /// Whether photos can go with the next message.
    public var photoOffer: PhotoOffer {
        guard let info = machine.info, let now = byNow else { return .off(.notSaid) }
        guard info.supportsPhotos else { return .none }
        let ofModel = now.model.flatMap { model in listed(now).first { $0.id.isSameId(model) && $0.seesPictures != nil }?.seesPictures }
        let sees = (areOptionsOfNow ? options?.seesPictures : nil) ?? ofModel ?? info.backends?.entry(now.backend)?.seesPictures
        return sees == nil && info.isMissing(now.backend) ? .off(.notOffered) : PhotoOffer(sees)
    }
    /// The answer about the options can be of the model of before.
    private var areOptionsOfNow: Bool { newsBeforeOptions?.backend == summary?.backend && newsBeforeOptions?.runsOn == summary?.runsOn }
    /// The session on what its next message runs on. The answer to a choice on this phone is here before the news of it.
    private var byNow: SessionSummary? {
        guard var now = summary, let options, areOptionsOfNow else { return summary }
        // Where the options name no model, that is no change.
        (now.backend, now.model) = (options.backend ?? now.backend, options.model ?? now.model)
        return now
    }
    /// The chat has this model for good, so nobody is told to choose another one for its photos.
    private var keepsModel: Bool { summary.map { MachineInfo.keepsItsModel($0.backend) } ?? false }
    private var modelName: String { byNow.map { Exact.shown(model(of: $0)) } ?? "" }

    /// Photos by the model, and files by the computer.
    private func whyNot(_ what: Things, _ moment: PhotoWords.Moment) -> String? {
        let ofPhotos = what.photos > 0 ? PhotoWords.why(photoOffer, modelName, on: machine.name, canChoose: canChoose, keepsModel: keepsModel, moment) : nil
        return ofPhotos ?? (what.files > 0 ? PhotoWords.why(fileOffer, nil, on: machine.name, canChoose: false, moment, .file) : nil)
    }
    public var whyNotThese: String? {
        let gone = tray.gone
        return whyNot(tray.things, .chosen) ?? (gone.count > 0 ? PhotoWords.goneFromTheField(machine.name, gone) : nil) ?? whyTooMuch
    }
    public var whyNoMore: String? { photoOffer == .none ? nil : whyNot(1, .adding) ?? whyFull }
    /// With another model it could, and one can be chosen.
    public var wantsAnotherModel: Bool { canChoose && !keepsModel && [.off(.blind), .off(.notKnown)].contains(photoOffer) }
    /// The same of a message that is not sent. Its files need no other one.
    public func wantsAnotherModel(for prompt: NewPrompt) -> Bool { wantsAnotherModel && things(prompt.photos).photos > 0 }
    /// Why a message cannot go out once more with its photos and files, as that is now. Another try would only bring the same refusal.
    public func whyNotAgain(_ prompt: NewPrompt) -> String? { whyNot(things(prompt.photos), .again) }

    public func readyPhoto(_ sha256: String, longest: Int) -> CGImage? { machine.photos.ready(sha256, longest: longest) }

    public func photo(_ sha256: String, longest: Int, isFirst: Bool) async throws(PhotoMiss) -> CGImage {
        do throws(PhotoMiss) {
            return try await machine.photos.image(sha256, longest: longest, isFirst: isFirst) { (try? await kept(sha256))?.bytes }
        } catch {
            if error == .gone { tray.lost(sha256) }
            if error == .unreadable { await isNoPhoto(sha256) }
            throw error
        }
    }

    public func readyText(_ sha256: String) -> FileText? { machine.photos.readyText(sha256) }

    public func text(_ sha256: String, isFirst: Bool) async throws(PhotoMiss) -> FileText {
        do throws(PhotoMiss) {
            return try await machine.photos.text(sha256, isFirst: isFirst) { (try? await kept(sha256))?.bytes }
        } catch {
            if error == .gone { tray.lost(sha256) }
            throw error
        }
    }

    /// The app before photos kept only the address of what a message had, so a text file looks like a photo until its bytes are here. From then on it is
    /// one, also for a model that sees none.
    private func isNoPhoto(_ sha256: String) async {
        guard files[sha256] == nil, let bytes = (try? await kept(sha256))?.bytes, TextFile(bytes) != nil else { return }
        let file = KnownFile(size: Int64(bytes.count))
        files[sha256] = file
        tray.isFile(sha256, file)
        keep()
    }

    private func deliver(_ one: Outgoing, from place: Place) async {
        // The app can end at any moment. Whoever starts it then must not find this text in the field, as if it had never gone out.
        await writing?.value
        guard goesOn(place) else { return }
        // Nobody has to be in front of the phone for photos, where nobody has to sign.
        let done = place.photosFor == nil || isSigned ? nil : machine.keepsGoing()
        defer { done?() }
        if place.photosFor != nil { guard await bring(one.prompt, from: place) else { return } }
        // It can be another one by now, in the same place.
        guard let one = outbox.first(where: { $0.id == place.message }) else { return }
        let isTooOld = machine.now.timeIntervalSince(place.since) > Self.longestWait
        guard !isEnded, !isTooOld else {
            let why = isTooOld ? "\(notThere) It waited here for more than 5 minutes." : notThere, others = isEnded ? [] : heldBack(behind: place)
            set(place.isUnsure ? .unsure(Self.unsure) : .failed(why), of: one.id)
            return stay(others, after: place)
        }
        // Since the tap. Nobody should confirm what cannot go out. Of one that can have arrived the computer still says what became of it.
        if let summary, !summary.writable, !place.isUnsure { return set(.failed(FolderWords.readOnly(isClosed: summary.state == .closed)), of: one.id) }
        // Its row can come a moment later than photos that were all there already, and so can their pictures.
        if isSigned, isOnScreen, !isInSight(place) { await machine.waitsOut(.milliseconds(500)) }
        if isSigned, let why = await whyNeverSigned(one.prompt) {
            guard goesOn(place) else { return }
            let others = heldBack(behind: place)
            set(unsent(place, why), of: one.id)
            return stay(others, after: place)
        }
        // Where it asks by now it goes as any message there. The words for the finger are of the same moment.
        let word = asking?.isFree == true ? place.word : .ask
        let folder = FolderWords.reason(ofMessageTo: summary, reads: readsUnasked, on: machine.name, onMac: machine.isMac)
        do {
            let receipt = try await machine.client.send(
                one.prompt, to: session, word: word, reason: !isSigned ? nil : word == .ask ? folder : AskingWords.reason(ofMessageFor: word, on: machine.name),
                ifCurrent: { self.goesOn(place) }, mayAsk: { self.isOnScreen && self.isInSight(place) && !(self.isChoosing && place.photosFor != nil) },
                onSending: { place.isOut = $0 })
            // With an answer it has its place on the computer. What is asked for from here on is for its row alone.
            if receipt.id == one.id, receipt.state == .withdrawn { leaveTakenBack(place) } else { leave(place) }
            // It can be in the log already, and what that says of it is newer.
            let isOpen = outbox.contains { $0.id == one.id && $0.state == .sending }
            guard receipt.id == one.id else {
                if isOpen { set(.unsure(Self.unsure), of: one.id) }
                return
            }
            switch receipt.state {
            case .queued:
                set(.queued, of: one.id)
                // It can have left the queue again before this was read, and then the news of that are over.
                await checkQueued()
            case .started: if isOpen { set(.sent, of: one.id) }
            case .withdrawn:
                restore(one)
                problem = "This message was taken back. Send it again only if you want a new turn."
            default: if isOpen { set(.unsure(Self.unsure), of: one.id) }
            }
            // The same message once more can have started long ago, and can have come back since. So can one that another phone sent too: the
            // computer says of that one only that it started.
            guard receipt.state == .started, place.isUnsure || LostMessage.isInsteadOfOne(one.id) else { return }
            switch await lookUp(one.id, after: one.after) {
            case .started(let seq): startedBefore(one.id, at: seq)
            case .returned(let seq, let waits, _): if goesBack(one.id, at: seq, waits: waits) { await checkQueued() }
            case .lost(let seq, let prompt): loses(one.id, at: seq, prompt: prompt)
            case .back, .absent, .unknown: break
            }
        } catch {
            // Whoever took it out of the line meanwhile has said what became of it.
            guard line.contains(where: { $0 === place }) else { return }
            if case .refused(_, "attachment_missing", _) = error { return await lacksPhotos(one, from: place) }
            let why = machine.words(for: error)
            // An earlier try can have arrived, whatever became of this one.
            let isUnsure = error.mayHaveRun && place.isOut || place.isUnsure
            if error == .notAsked {
                needsFinger(place)
            } else if isUnsure, case .notConfirmed = error {
                // That nothing was sent is true of this try alone.
                set(.unsure("Not confirmed. This try was not sent, but an earlier one may have arrived."), of: one.id)
            } else if error == .locked, place.photosFor != nil {
                set(PhotoWords.locked(inDoubt: isUnsure), of: one.id)
            } else if case .notConfirmed = error, place.photosFor != nil {
                set(.failed(PhotoWords.notConfirmed("the message was not sent", on: machine.name)), of: one.id)
            } else {
                set(isUnsure ? .unsure(error.isDoubt ? Self.unsure : "\(Self.unsure) \(why)") : .failed(why), of: one.id)
            }
            let isUnsigned = if case .refused(_, "signature_required", _) = error { true } else { error == .notAsked }
            let others = isUnsigned ? outOfLine(behind: place) : heldBack(behind: place)
            // This one is not signed by itself: "Again" does it, when the person says so.
            await readAnew(after: error)
            // Only now it is known whether that helps the others.
            stay(others, after: place)
        }
    }

    /// Why no finger helps such a message, however long somebody waits or looks. Nil where one can, or where nobody knows yet.
    private func whyNeverSigned(_ prompt: NewPrompt) async -> String? {
        for photo in prompt.photos {
            let looks = looks.filter { ($0.key.message, $0.key.sha256) == (prompt.id, photo.sha256) }.values
            if looks.contains(.missed(.unreadable)) { return PhotoWords.neverShown(things([photo])) }
            // A picture can be here without its bytes. Where a square still waits for them, that asks the computer already.
            guard looks.contains(where: { ![.loading, .missed(.missed)].contains($0) }), await !lacking([photo]).isEmpty else { continue }
            if await machine.photos.isGone(photo.sha256) { return PhotoWords.nowhere(on: machine.name, things([photo])) }
        }
        return nil
    }

    /// The computer looks whether it knows the message before it looks for the photos, so no earlier try arrived either. Nothing goes out by itself:
    /// the person may have to sign it once more.
    private func lacksPhotos(_ one: Outgoing, from place: Place) async {
        let photos = one.prompt.photos
        machine.photos.forget(photos.map(\.sha256))
        let others = heldBack(behind: place), nowhere = things(await lacking(photos))
        set(.failed(nowhere.count == 0 ? PhotoWords.missing(on: machine.name, things(photos)) : PhotoWords.nowhere(on: machine.name, nowhere)), of: one.id)
        stay(others, after: place)
    }

    /// What stands at a message that cannot go out. An earlier try can have arrived all the same.
    private func unsent(_ place: Place, _ why: String) -> Outgoing.State { place.isUnsure ? .unsure("\(Self.unsure) \(why)") : .failed(why) }

    /// Such a refusal says that what this phone knew of the session was old. No news say it where a folder went off the list.
    private func readAnew(after failure: MachineFailure) async {
        let codes = ["signature_required", "not_writable", "session_closed", "permissions_changed", "permissions_refused", "nonce_refused"]
        guard case .refused(_, let code, _) = failure, codes.contains(code) else { return }
        await machine.find(session, again: true)
        // Whether this phone may write there is in none of the news.
        if code == "permissions_refused" { await loadOptions() }
    }

    /// It goes out with its own "Again" and no other way. That is said where the person is.
    private func needsFinger(_ place: Place) {
        set(place.isUnsure ? .unsure(FolderWords.notAskedAgain) : .failed(FolderWords.notAsked), of: place.message)
        if !isOnScreen {
            machine.sayNotAsked(place.message, in: session, isUnsure: place.isUnsure)
        } else if !isInSight(place) {
            problem = whyUnseen(place)
        }
    }
    private func whyUnseen(_ place: Place) -> String {
        guard let all = unseen(place) else { return PhotoWords.notInSight(inDoubt: place.isUnsure, things(photos(of: place))) }
        func those(_ isMeant: (PhotoLook) -> Bool) -> Things { things(all.filter { isMeant($0.look) }.map { $0.what }) }
        let (loading, missed) = (those { $0 == .loading }, those(\.isMissed))
        // Nothing brings it by itself, so whoever waits for it waits for nothing.
        if loading.count == 0, missed.count > 0 { return PhotoWords.didNotCome(missed) }
        return all.contains { $0.look == .drawn } ? PhotoWords.notEachSeen(those { _ in true }) : PhotoWords.notThereYet(loading)
    }

    private func set(_ state: Outgoing.State, of id: String) {
        guard let index = outbox.firstIndex(where: { $0.id == id }) else { return }
        outbox[index].state = state
    }

    private func arrived(_ rows: [TranscriptRow]) {
        let isNewChoice = lastChoice > newest && rows.contains { $0.position == lastChoice }
        // Another turn began, so the queue went on. A hold after that is a new one, and whoever sent something before did not know of it.
        if rows.contains(where: { $0.isPrompt && $0.position > newest }) { for place in line { place.knowsHold = false } }
        newest = max(newest, rows.last?.position ?? 0)
        // The last word on a message counts: that it started, or that it is back.
        let said = Set(rows.filter { $0.wentBack != true && isNewest($0) }.compactMap(\.promptId))
        if problem == Self.started, outbox.contains(where: { said.contains($0.id) }) { problem = nil }
        forgetStop()
        // The row of one that the computer gave back is late, and its text is here alone.
        drop(said.subtracting(outbox.filter(\.isOnlyHere).map(\.id)))
        // Its answer can be lost, and it takes most of a minute until the phone gives that up.
        for place in line where said.contains(place.message) { leave(place) }
        // Whoever sees it there and says the same again means it.
        taken.removeAll { said.contains($0.prompt.id) }
        for id in said { returned[id] = nil }
        takeIn(rows)
        if isNewChoice {
            chose()
            Task { await checkHold() }
        }
    }

    private func isNewest(_ row: TranscriptRow) -> Bool { row.promptId.map { messages[$0] == row.position } ?? false }

    /// The messages among these rows that went back. One that is not here any more, because its start was enough to let go of it or because it is
    /// of another phone, is looked for in the queue.
    private func takeIn(_ rows: [TranscriptRow]) {
        var (isTaken, isOpen) = (false, false)
        for row in rows where row.wentBack == true && isNewest(row) {
            guard let prompt = row.prompt else { continue }
            let id = prompt.id
            if row.becomes == .dropped {
                loses(id, at: row.lastSeq)
                continue
            }
            let waits = Self.waits(row.becomes, refusals[id].flatMap { $0.seq == row.lastSeq ? $0.what : nil })
            if taken.contains(where: { $0.prompt.id == id }) {
                isTaken = goesBack(id, at: row.lastSeq, waits: waits) || isTaken
            } else if outbox.contains(where: { $0.id == id }) {
                isOpen = goesBack(id, at: row.lastSeq, waits: waits) || isOpen
            } else {
                returned[id] = Returned(prompt: prompt, seq: row.lastSeq)
                isOpen = true
            }
        }
        if isTaken { Task { await askForTaken() } }
        if isOpen { Task { await checkQueued() } }
    }

    /// Not with every letter.
    private func keepDraft() {
        typing?.cancel()
        typing = Task {
            try? await Task.sleep(for: .milliseconds(300))
            if !Task.isCancelled { keep() }
        }
    }

    /// The field, and what left it and is not in the conversation yet. All of it together, and once for all that changes together: a message goes
    /// from one to the other, and wherever the app ends, it is in one of them. At once, because leaving a conversation must not lose a message.
    private func keep() {
        guard isDraftLoaded, !willWrite else { return }
        willWrite = true
        writing = Task { [before = writing] in
            // One after the other, or an older one could be the last.
            await before?.value
            willWrite = false
            typing?.cancel()
            var all = Kept(outbox: outbox, taken: taken)
            if !tray.attachments.isEmpty { all.photos = tray.attachments }
            all.miss(tray.unfinished)
            all.note(files)
            let named = all.named
            unsaved = unsaved.filter { named.contains($0.key) }
            let (new, text) = (unsaved, draft)
            let data = outbox.isEmpty && taken.isEmpty && tray.isEmpty ? nil : try? JSONEncoder().encode(all)
            do {
                try await machine.store.save(draft: text, outbox: data, photos: new, naming: named, for: session)
                for sha256 in new.keys { unsaved[sha256] = nil }
            } catch where !new.isEmpty {
                // A disk without room for photos can still have it for the words, and for what became of a message.
                try? await machine.store.save(draft: text, outbox: data, naming: named, for: session)
            } catch {}
        }
    }

    /// Ends the turn that is on the screen, also when that is not the latest news. Only where no turn is known at all, it ends whichever runs.
    public func stop() async {
        // What has not gone out would do so by itself later, and start again what the person stops now. From the end, or each one that goes
        // would give its turn to the next.
        for place in line.reversed() where !place.isOut { keepBack(place) }
        await stopTurn()
    }

    private func stopTurn() async {
        let (stop, tapped) = (UUID(), turn ?? newest)
        // Where the row of its turn is not here yet, whichever runs is meant until there is an answer.
        (problem, stops[stop]) = (nil, turn ?? .max)
        let (turn, sent) = (turn, outbox.filter { $0.state == .sent }.map(\.id))
        // These may have arrived as well. That is enough to know their rows by, and not to stop once more for them without a tap.
        let unsure = outbox.filter { if case .unsure = $0.state { true } else { false } }.map(\.id) + line.filter(\.isOut).map(\.message)
        do {
            let now = try await machine.client.cancel(session, turn: turn)
            // The log went as far as this then, so the turn is known as the one that was stopped once its row comes.
            guard let turn else { return stops[stop] = max(tapped, now.lastSeq) }
            // The next message can have started before the news of it came, and that turn was not meant. One that is about to end can
            // still be said to run, so the log says which one it is.
            guard [.running, .waiting].contains(now.state) else { return }
            let page = try await machine.client.events(of: session, limit: 20)
            guard let other = page.events.last(where: { $0.kind == .prompt && $0.seq > turn }) else { return }
            // Its row can take a while. Whoever is told of that turn and stops once more means it.
            self.turn = max(self.turn ?? 0, other.seq)
            // What this phone sent is on the screen too, and only its number was not here yet.
            if let id = MessageLog.id(of: other), sent.contains(id) { return await stopTurn() }
            say(
                "\(machine.name) works on another message by now. If you want to stop that too, look at it and stop it again.",
                of: Unstopped(turn: other.seq, sent: [], hasFailed: false))
        } catch {
            say(machine.words(for: error), of: Unstopped(turn: tapped, sent: sent + unsure, hasFailed: true))
            Task { await readAnew(after: error) }
        }
        // It stopped nothing, or nobody knows whether it did. So a queue that is on hold later can be news to the person, also for what they
        // sent meanwhile.
        stops[stop] = nil
    }

    /// That a Stop came to nothing is said for as long as what it was to end goes on. That can be over before the answer is here.
    private func say(_ words: String, of stop: Unstopped) {
        if !isOver(stop) { (problem, unstopped) = (words, stop) }
    }

    /// The agent goes on. Only why the Stop did not get through is over by now.
    private func sayStopFailed() {
        if let stop = unstopped, stop.hasFailed { say(Self.stopFailed, of: stop) }
    }

    /// Nothing works there any more, or another turn has begun.
    private func isOver(_ stop: Unstopped) -> Bool {
        // Another program can close a session while its turn waits for an answer, and only that question tells of the turn then.
        let isClosed = summary?.state == .closed && machine.questions.contains { $0.sessionId == session }
        return !isWorking && !isClosed || turn ?? 0 > max(stop.turn, stop.sent.compactMap { messages[$0] }.max() ?? 0)
    }

    /// Called with everything that is heard of the session.
    func forgetStop() {
        if let unstopped, isOver(unstopped) { problem = nil }
    }

    // MARK: What it runs on

    /// The program that does the work there. Nil where the computer does not say which one it is.
    public var harness: String? { summary.flatMap { machine.info?.harness(of: $0.backend)?.name } }
    /// That of the next message, as `model` is. Nil for the vendor's own.
    public var effort: String? { ModelItem.unlessOwn(summary?.effort).map(ModelWords.name(ofEffort:)) }
    /// Who has the chat, as the title above its model says it: the name in the id where nobody says more. Nil for Claude Code on its own models,
    /// and from a computer without providers-v1.
    public var provider: String? {
        guard let summary, machine.info?.supportsProviders == true, let loop = LoopModel(summary.backend) else { return nil }
        return provided(summary.backend).map { ModelWords.title($0, on: machine.name, isAlone: entries.hasOneProviderHere) } ?? Exact.shown(loop.provider)
    }
    /// Paid by use, as far as the computer knows. When not, nothing is said of it.
    public var isPaid: Bool { summary.flatMap { provided($0.backend) }?.paid == true }
    /// `model` and what stands beside it, to VoiceOver.
    public var spokenModel: String? { model.map { ModelWords.spokenModel($0, effort: effort, isPaid: isPaid) } }
    /// What is marked, to VoiceOver after a tap that changed it: the sheet only moves the mark.
    public var spokenChoice: String? {
        guard let offer else { return nil }
        for group in offer.groups { if let item = group.items.first(where: { $0.id == offer.markedModel }) { return ModelWords.chosen(item.name, under: group.title) } }
        return nil
    }
    private var entries: [MachineInfo.Backend] { (machine.info?.backends ?? []) + (options?.own ?? []) }
    /// By the entry of the model, or by another one of the same provider when that is gone. A chat on an address of its own shares only the name with
    /// those.
    private func provided(_ backend: String) -> MachineInfo.Provider? {
        guard let loop = LoopModel(backend) else { return nil }
        return entries.first { $0.id == backend }?.provider ?? (loop.hasAddress ? nil : entries.lazy.compactMap(\.provider).first { $0.id == loop.provider })
    }
    /// Whether the computer can be asked for another model or effort. An older one knows nothing of that.
    public var canChoose: Bool { machine.info?.supportsSessionOptions == true && machine.reach.isHopeful && summary?.writable == true }

    private var offer: SessionOffer? {
        guard let options, let present else { return nil }
        return SessionOffer(options, on: present, info: machine.info, machine: machine.name)
    }
    /// What the chat is on by the last answer. An older computer says it only of the session.
    private var present: String? { options?.backend ?? summary?.backend }
    /// The models of its agent, by the list of the chat and by that of the computer.
    private var listed: [ModelChoice] { summary.map(listed) ?? options?.models ?? [] }
    private func listed(_ now: SessionSummary) -> [ModelChoice] { (options?.models ?? []) + (machine.info?.backends?.entry(now.backend)?.models ?? []) }
    /// Whether its model says who gets it, so that it can go only to the others that say the same.
    private var modelDecides: Bool { summary.map { MachineInfo.Backend.modelDecides($0.backend, listed) } ?? false }
    /// Then, in the words of the computer. Nil where it does not say it of this one: the name in front of an id is no promise of anybody.
    public var whoGetsIt: String? { whoHasIt?.description.map(Exact.shown) }
    /// The entry with those words. The name beside them is of the same one, because it can say who is paid too.
    private var whoHasIt: ModelChoice? { summary.flatMap(whoHasIt) }
    private func whoHasIt(_ now: SessionSummary) -> ModelChoice? {
        let listed = listed(now)
        guard MachineInfo.Backend.modelDecides(now.backend, listed), let model = now.model else { return nil }
        return listed.first { $0.id.isSameId(model) && $0.description != nil }
    }
    /// The page with all models is open. It ends with a choice or with the way back, and not with the sheet, which iOS closes while the phone is folded.
    public var showsAllModels = false {
        didSet { if !showsAllModels { modelSearch = "" } }
    }
    public var modelSearch = ""
    public var allModels: String? { modelDecides ? modelGroups.all : nil }
    /// Whether it is on the computer's own loop, where it can go to a model of any provider. Else it has only those of its own.
    private var canChangeProvider: Bool { summary.map { machine.info?.canChangeProvider(on: $0.backend) == true } ?? false }
    /// Whether its model is named by the whole id, and somebody agrees to who gets the chat with that. It is so too where it is the only one.
    private var canAgree: Bool { summary.map { machine.info?.canAgree(on: $0.backend) == true } ?? false }
    /// What of the sheet stays as it is while the person chooses: everything that makes something else move when it changes. What is marked does not.
    private struct OnSheet {
        var groups: [ModelGroup]
        /// For all but its groups.
        var offer: SessionOffer?
        var turnNote: String?
    }
    private var onSheet: OnSheet { choosing.frozen ?? ofNow }
    private var ofNow: OnSheet {
        let offer = offer
        // Where it keeps its model there is nothing to choose.
        let isFixed = offer?.modelsNote == ModelWords.keepsItsModel
        let turnNote = !isWorking || isFixed ? nil : canChangeProvider ? ModelWords.nextUsesTheNewOne : ModelWords.fromTheNextOn
        return OnSheet(groups: offer?.groups ?? [], offer: offer, turnNote: turnNote)
    }
    /// Empty until the computer has said it.
    public var modelGroups: [ModelGroup] { onSheet.groups }
    /// The row of what the next message runs on, by its id. It can be the first one, which only says it and cannot be chosen.
    public var markedModel: String? { offer?.markedModel }
    /// Those beside "Default".
    public var efforts: [String] { onSheet.offer?.efforts ?? [] }
    /// Nil is "Default". One that is not among `efforts` is marked nowhere.
    public var markedEffort: String? { offer?.markedEffort }
    /// Not every list has the vendor's own effort, and without it that cannot be asked for.
    public var canChooseDefault: Bool { onSheet.offer?.canChooseDefault == true }
    /// Stands in the place of the efforts.
    public var effortsNote: String? { onSheet.offer?.effortsNote }
    public var showsEfforts: Bool { onSheet.offer?.showsEfforts == true }
    private var isUltracode: Bool { markedEffort == ModelWords.ultracode && summary?.backend == "claude-acp" }
    /// Below them: what the marked one does, where its name does not say it.
    public var effortNote: String? { isUltracode ? ModelWords.howUltracodeIs(asks: asking?.isFree != true) : nil }
    /// Below the models: why there are no others.
    public var modelsNote: String? { onSheet.offer?.modelsNote }
    /// Below them while a turn runs: what a choice counts for.
    public var turnNote: String? { onSheet.turnNote }
    /// There is no answer yet, and one is on its way.
    public var isAskingOptions: Bool { canChoose && options == nil && !hasMissedOptions }
    /// What went wrong, for where the model is chosen.
    public var optionsProblem: String? {
        switch outcome {
        case .refused(let why): return why
        // A later answer can show that it did.
        case .unsure(let change, let before) where options.map({ !$0.has(change) || $0.runsOn == before }) ?? true: return ModelWords.unsure(machine.name)
        case .overtaken where isOvertaken: return holder.map(ModelWords.overtaken)
        case _ where isOvertaken: return holder.map(ModelWords.unsure)
        // That the mark is there says nothing when it was there before.
        case .unsureMove(let backend, let before) where !backend.isSameId(present) || backend.isSameId(before): return ModelWords.unsure(machine.name)
        case .unsureAgain(let message) where machine.heldIds(in: session)?.contains(message) == true: return ModelWords.unsureAgain
        case .unsureYes(let yes) where !yes.isDone(on: present): return ModelWords.unsureYes(machine.name)
        default: return options == nil && hasMissedOptions ? ModelWords.noOptions(machine.name) : nil
        }
    }
    /// Whether the chat is on another model than those of before and of the tap, whatever became of that. Where it is on the one of before and no
    /// answer came, nobody knows.
    private var isOvertaken: Bool {
        switch outcome {
        case .overtaken(let backend): !backend.isSameId(present)
        case .unsureMove(let backend, let before): !backend.isSameId(present) && before?.isSameId(present) != true
        case .unsureYes(let yes): !yes.backend.isSameId(present) && yes.before?.isSameId(present) != true
        default: false
        }
    }
    /// The model that the chat is on, and who has it.
    private var holder: (model: String, provider: String)? {
        guard let present, let loop = LoopModel(present) else { return nil }
        return (entries.entry(present)?.models?.first?.name ?? loop.model, provided(present)?.name ?? loop.provider)
    }
    /// Once the chat was on the model of the tap, what somebody chooses after that is not said of the tap. A row that is not of now can be from before
    /// the choice that overtook it.
    private func isSeen(on backend: String?, isNow: Bool) {
        switch outcome {
        case .overtaken(let asked) where isNow && asked.isSameId(backend): outcome = nil
        case .unsureMove(let asked, _) where asked.isSameId(backend): outcome = nil
        case .unsureYes(let yes) where yes.isDone(on: backend): outcome = nil
        default: break
        }
    }
    /// What went wrong with the last tap there, for the conversation: the sheet can be closed before the answer comes. Only what does not say itself
    /// what it is about has other words here.
    public var choiceProblem: String? {
        switch outcome {
        case .refused(let why): ModelWords.didNotCount(MachineModel.sentence(why))
        case .unsureMove where isOvertaken, .unsureYes where isOvertaken: holder.map(ModelWords.unsureChange)
        case .unsure, .unsureMove, .unsureAgain: optionsProblem == nil ? nil : ModelWords.unsureChange
        case .overtaken, .unsureYes: optionsProblem
        case .effortLost, .same, nil: nil
        }
    }
    /// What else came of the last tap there. Only for as long as it is so.
    public var optionsNotice: String? {
        switch outcome {
        case .effortLost where markedEffort == nil: ModelWords.effortLost
        case .same where waitsFor != nil: ModelWords.nothingChanged
        default: nil
        }
    }

    /// What the options depend on, as far as this phone hears of it.
    private struct Occasion: Equatable {
        var connection: Int
        var backend: String
        var runsOn: RunsOn
        /// The newest row that says that one was chosen, or was not accepted.
        var row: Int64
        /// The newest event while no turn runs. The vendor names the efforts of a model only once that ran.
        var rest: Int64?
        /// The models of its agent in the list of the computer. That is read for other reasons too, and when it says something else of who gets the chat
        /// and who pays, the options do so by then.
        var listed: [ModelChoice]?
        /// Whether this phone may write where not everything asks is in no news, and it counts only there.
        var word: SessionSummary.Permissions?
    }

    private var occasion: Occasion? {
        guard canChoose, link == .live, let summary else { return nil }
        return Occasion(
            connection: connections, backend: summary.backend, runsOn: summary.runsOn,
            row: max(lastChoice, refusals.values.map(\.seq).max() ?? 0), rest: isWorking ? nil : summary.lastSeq,
            listed: machine.info?.backends?.entry(summary.backend)?.models, word: asking?.word)
    }

    /// Reads them each time that they can be others, for as long as the conversation is on screen.
    private func watchOptions() async {
        var last: Occasion?
        for await now in Observations({ self.occasion }) {
            guard var now else { continue }
            // That a turn begins changes nothing.
            now.rest = now.rest ?? last?.rest
            guard now != last else { continue }
            last = now
            await loadOptions()
        }
    }

    /// For the sheet, when it opens: now and a moment later, because the computer answers with what it knows and looks again meanwhile.
    public func optionsOpened() async {
        await readLists()
        await machine.pause(.seconds(canAgree ? 2 : 1))
        if !Task.isCancelled { await readLists() }
    }

    /// Where the chat can go to any provider, the rows are those of the computer's list. That says too whether a local model in Claude Code is there.
    private func readLists() async {
        guard canChoose, canAgree else { return await loadOptions() }
        async let list = machine.readOffer()
        await loadOptions()
        _ = await list
    }

    /// For a pull, and for a tap on something that cannot be chosen: the person may have put it right just now, and waits for the rows to change. It is
    /// over when the answer is there. As when the sheet opens, the lists are read once more a moment later.
    public func lookAgain() async {
        choosing.end()
        secondLook?.cancel()
        let first = Task { await readLists() }
        // It is there from the start, so that the sheet can end it also while the first one still waits for its answer.
        secondLook = Task { [weak self, machine] in
            await first.value
            guard !Task.isCancelled, self?.canAgree == true else { return }
            await machine.pause(.seconds(2))
            if !Task.isCancelled { await self?.readLists() }
        }
        await first.value
    }

    /// The person is choosing, as `NewSessionModel.touched` has it. While there are no rows yet, none can move away.
    public func touched(stays: Bool = false) { if options != nil { choosing.touched(ofNow, stays: stays) } }
    /// The finger that moves the page was heard as it came down. After a pull there is nothing to keep: what it pulled for is seen at once.
    public func scrolled(stays: Bool) { if !stays, choosing.frozen != nil { touched() } }

    /// The person can ask for it too, where nothing came.
    public func loadOptions() async { await askForOptions() }

    /// Whether an answer came, or comes with the change that is under way.
    @discardableResult
    private func askForOptions() async -> Bool {
        guard canChoose else { return false }
        guard isChoosing else { return await readOptions() }
        // The answer could be from before that change, and nobody would know.
        isReadDue = true
        return true
    }

    /// Whether an answer came.
    @discardableResult
    private func readOptions() async -> Bool {
        isReadDue = false
        let (asked, news) = (optionsOrder.ask(), summary)
        hasMissedOptions = false
        guard let found = try? await machine.client.options(of: session) else {
            hasMissedOptions = true
            return false
        }
        if optionsOrder.takes(asked) {
            (options, newsBeforeOptions) = (found, news)
            isSeen(on: present, isNow: true)
        }
        return true
    }

    /// From the next message on. Only what was tapped is asked for, once, and what the computer says of it is shown. While one is under way no
    /// other begins. False when it did not count, as far as this phone knows: `optionsProblem` says why, unless nothing could be asked for.
    @discardableResult
    public func choose(model: String? = nil, effort: String? = nil) async -> Bool {
        guard canChoose, !isChoosing else { return false }
        // What came of a tap is seen at once, as the efforts of another model. Only the rows stay, because the next tap is where the finger was.
        defer { choosing.renew { $0.offer = offer } }
        let (change, now, due, last, on, seq) = (ChangeOptions(model: model, effort: effort), summary, due, outcome, present, heard?.seq ?? 0)
        let news = now?.runsOn
        // The list and the news come one after the other, and either can be old. What held is what the newer one says.
        let before = news == newsBeforeOptions?.runsOn ? options?.runsOn ?? news : news
        // What holds already would change nothing there, where both say so. An effort that was not accepted can be lost, and only the list is old.
        if options?.has(change) == true, options?.runsOn == news, model == nil || waitsFor?.refusal.refused != .effort {
            nothingChanged(after: last)
            return true
        }
        (isChoosing, outcome) = (true, nil)
        optionsOrder.drop()
        do {
            let answer = try await machine.client.choose(model: model, effort: effort, in: session)
            if canChangeProvider, let model, let loop = on.flatMap(LoopModel.init) {
                guard await take(answer, of: "native:\(loop.provider)/\(model)", before: on, after: now, seq) else {
                    await chosen(isDone: false, for: due)
                    return false
                }
            } else {
                (options, newsBeforeOptions) = (answer, now)
            }
        } catch {
            if !error.mayHaveRun { outcome = .refused(machine.words(for: error)) }
            await readAnew(after: error)
            // The list that it was chosen from can be old, or it counted without an answer.
            await readOptions()
            if error.mayHaveRun { outcome = .unsure(change, before: before) }
        }
        let isDone = optionsProblem == nil
        if isDone, let now = options {
            if now.runsOn == before {
                nothingChanged(after: last)
            } else {
                chose(due)
                let isLost = model != nil && ModelItem.unlessOwn(before?.effort) != nil && ModelItem.unlessOwn(now.effort) == nil
                outcome = isLost ? .effortLost : nil
            }
        }
        isChoosing = false
        if isReadDue { Task { await loadOptions() } }
        return isDone
    }

    /// Worth a word only while a message waits for another choice. That an effort was lost before is still so.
    private func nothingChanged(after last: Outcome?) {
        outcome =
            if waitsFor != nil { .same } else if case .effortLost = last { last } else { nil }
    }

    /// For whoever closes the sheet: the problem and the notice were read by then. What comes of a tap after that is said in the conversation.
    public func forgetOptionsProblem() {
        outcomeWasRead()
        choosing.end()
        secondLook?.cancel()
    }

    // MARK: Who gets the chat

    /// A tap on a row. Where somebody agrees to who gets the chat, the model is asked for by its whole id and with nothing else, and nothing changes
    /// before that agreement. While one is under way no other begins.
    public func choose(_ item: ModelItem) async -> Choice {
        guard canAgree else {
            guard item.isReady, let model = item.choice?.id else { return .failed }
            return await choose(model: model) ? .done : .failed
        }
        guard canChoose, !isChoosing, let now = summary else { return .failed }
        guard item.isReady else {
            await lookAgain()
            return .failed
        }
        touched()
        // The marked one sends what waits for a choice, and without that it would change nothing. The list and the news come one after the other, and
        // either can be old.
        let (due, before, seq) = (due, present, heard?.seq ?? 0), isMarked = item.backend.isSameId(before)
        if isMarked, due == nil, now.backend.isSameId(present) || now.backend.isSameId(newsBeforeOptions?.backend) {
            outcome = nil
            return .done
        }
        (isChoosing, outcome, agreement) = (true, nil, nil)
        optionsOrder.drop()
        let choice: Choice
        do {
            let answer = try await machine.client.choose(backend: item.backend, in: session)
            choice = await take(answer, of: item.backend, before: before, after: now, seq) ? .done : .failed
        } catch {
            if error.needsAgreement {
                choice = await ask(about: item.backend) ? .asks : .failed
            } else if error.mayHaveRun {
                choice = await didCount(item.backend, before: before, since: seq, for: isMarked ? due : nil) ? .done : .failed
            } else {
                await refused(error)
                choice = .failed
            }
        }
        await chosen(isDone: choice == .done, for: due)
        return choice
    }

    /// What of the sentence on the page is on screen, each time that this changes: also when something covers it, and then it is nothing. `page` is
    /// the id for which it was measured. The same for the page that says what a choice of who says yes means.
    public func saw(_ reading: Reading, of page: AgreementPage.ID) {
        openPage.saw(reading, of: page)
        wordOpen.saw(reading, of: page)
    }

    /// In the place of the yes, where this phone cannot give one.
    public var whyNoYes: String? { machine.isKeyGone ? ModelWords.noKey : nil }

    /// The yes under the sentence, for one question of Face ID or Touch ID. Whatever comes of it, there is no other one without another tap. True
    /// when the chat goes on at this model.
    @discardableResult
    public func agree() async -> Bool {
        guard let page = agreement, let entry = page.entry, let yes, page.canSign, whyNoYes == nil, !isChoosing else { return false }
        let (now, due, before, seq) = (summary, due, present, heard?.seq ?? 0)
        (isChoosing, outcome) = (true, nil)
        agreement?.isBusy = true
        optionsOrder.drop()
        var isOut = false, isDone = false
        do {
            let answer = try await machine.client.agree(
                entry, in: session, machine: machine.name, mayAsk: { self.agreement?.isRead == true && self.screens > self.leaving && self.machine.isOn },
                onSending: { isOut = $0 })
            // Whatever holds by now, there is no other yes under this page.
            agreement = nil
            isDone = await take(answer, of: entry.id, before: before, after: now, seq)
        } catch {
            isDone = await counted(yes, despite: error, isOut: isOut, since: seq)
            if isDone { agreement = nil }
        }
        await chosen(isDone: isDone, for: due)
        return isDone
    }

    /// Nothing is sent, and nothing is remembered: the next tap on that model asks again.
    public func notNow() { if agreement?.isBusy == false { agreement = nil } }

    /// The newest that this phone heard of what the chat is on, by the news of the session or by the log.
    private var heard: Seen? { newest([summary.map { Seen(backend: $0.backend, seq: $0.lastSeq) }, newestChoice]) }
    private func newest(_ all: [Seen?]) -> Seen? { all.compactMap(\.self).max { $0.seq < $1.seq } }

    /// Whether what was heard since then names another model than an answer. An answer about the options has no number, so either can be the newer one.
    private func isAgainst(_ backend: String, since seq: Int64) -> Bool { heard.map { $0.seq > seq && !$0.backend.isSameId(backend) } ?? false }

    /// What the chat is on by the session itself, whose answer has a number, or by what was heard after that. Nil when no answer came.
    private func askSession() async -> String? {
        guard let found = await machine.find(session, again: true) else { return nil }
        return newest([Seen(backend: found.backend, seq: found.lastSeq), heard])?.backend
    }

    /// Where the session does not say which of the two is the newer one, nobody knows, and a yes to the tap would be a guess. So it is the one that is not
    /// the model of the tap. Nil where nothing was heard since then.
    private func otherThan(_ asked: String, _ said: String?, since seq: Int64) -> String? {
        if let said, !asked.isSameId(said) { return said }
        return heard.flatMap { $0.seq > seq ? $0.backend : nil }
    }

    /// The answer to a change, and whether the chat is on that model. The computer names another one where somebody chose that while it looked for this
    /// one. A computer without details-v1 does not name any, so the session is asked, and where that says nothing the change counted. `now` and `seq`
    /// are what this phone had heard at the tap.
    private func take(_ answer: SessionOptions, of backend: String, before: String?, after now: SessionSummary?, _ seq: Int64) async -> Bool {
        (options, newsBeforeOptions) = (answer, now)
        let said = answer.backend ?? backend
        if answer.backend == nil || isAgainst(said, since: seq) {
            if let holds = await askSession() {
                isOn(holds)
            } else if isAgainst(said, since: seq) {
                isOn(otherThan(backend, said, since: seq))
                outcome = .unsureMove(backend, before: before)
                return false
            } else {
                isOn(said)
            }
        }
        if backend.isSameId(present) { return true }
        outcome = .overtaken(backend)
        return false
    }

    /// After a tap: what waits for this choice waits no more, or the computer says what else it waits for. The choice of somebody else that holds in
    /// its place has sent it too.
    private func chosen(isDone: Bool, for due: Due?) async {
        isChoosing = false
        if isReadDue { Task { await loadOptions() } }
        guard isDone || isOvertaken else { return }
        chose(due)
        await checkHold()
    }

    /// The computer said no, and nothing changed. The list that it was chosen from can be old.
    private func refused(_ failure: MachineFailure) async {
        let isGone = if case .refused(_, "model_unavailable", _) = failure { Words.saysNoReason(failure) } else { false }
        outcome = .refused(isGone ? ModelWords.notOfferedNow(machine.name) : machine.words(for: failure))
        await readAnew(after: failure)
        async let list = machine.readOffer()
        await readOptions()
        _ = await list
    }

    /// Whether a change counted to which no answer came. That the chat is on this model says nothing when it was at the tap. Then it was to send a
    /// message, that of `due`, and only the queue knows, unless the chat is on another one by now.
    private func didCount(_ backend: String, before: String?, since seq: Int64, for due: Due?) async -> Bool {
        let now = await settled(isRead: await readOptions(), backend, since: seq)
        if let message = due?.message, now.map(backend.isSameId) != false {
            let queue = now == nil ? nil : try? await machine.client.queue(in: session, signatures: false)
            if let queue, !queue.held || !queue.prompts.contains(where: { $0.id == message }) { return true }
            outcome = .unsureAgain(message)
            return false
        }
        if backend.isSameId(now) { return true }
        outcome = .unsureMove(backend, before: before)
        return false
    }

    /// What the chat is on after a tap on `asked` without an answer: by the options, if they were read, or by what was heard since then. Nil when there
    /// is neither. A computer without details-v1 says it only of the session.
    private func settled(isRead: Bool, _ asked: String, since seq: Int64) async -> String? {
        let said = isRead ? options?.backend : nil
        if let said, !isAgainst(said, since: seq) { return said }
        var now = isRead ? await askSession() : nil
        now = now ?? otherThan(asked, said, since: seq)
        isOn(now)
        return now
    }

    /// The options have to go by what the session or the log says. What else they say of the model is of another one then: the id names the model, and the
    /// list of the computer says whether that sees photos.
    private func isOn(_ backend: String?) {
        guard let backend, var now = options, !backend.isSameId(now.backend) else { return }
        (now.backend, now.model, now.seesPictures) = (backend, LoopModel(backend)?.model ?? now.model, nil)
        options = now
    }

    /// Opens the page for this model, with who gets the chat and what stands for that as one entry has them now. Nothing was changed yet, so without
    /// that there is only the list again.
    private func ask(about backend: String, note: String? = nil) async -> Bool {
        async let list = machine.readOffer()
        let isRead = await readOptions(), isListed = await list
        agreement = nil
        guard screens > 0 else { return false }
        let entry = isRead && isListed ? entries.entry(backend) : nil
        guard let entry, entry.provider?.ask.isEmpty == false else {
            outcome = .refused(ModelWords.nobodyNamed(machine.name))
            return false
        }
        (agreement, yes) = (AgreementPage(entry, note: note), AskedYes(backend: entry.id, before: present, since: known))
        return true
    }

    /// What becomes of the page when the yes got no 200, and whether that counted all the same. `isOut`: it went out. Before that it needs a number and
    /// a finger, and what fails there is not said of the yes.
    private func counted(_ yes: AskedYes, despite failure: MachineFailure, isOut: Bool, since seq: Int64) async -> Bool {
        switch failure {
        case _ where !isOut, .refused(_, "signature_invalid", _): agreement?.stays(machine.words(for: failure))
        case .refused(_, "nonce_refused", _): agreement?.stays(ModelWords.tooLate)
        // The settings are others since the page opened. What they say now is read before anything is signed, also when it reads the same.
        case _ where failure.needsAgreement: _ = await ask(about: yes.backend, note: ModelWords.settingsChanged(machine.name))
        case _ where failure.mayHaveRun:
            async let log = try? machine.client.events(of: session)
            let isRead = await readOptions()
            let changes = (await log?.events ?? []).filter { $0.kind == .optionsChanged }
                .compactMap { event in OptionsChanged(payload: event.payload).map { (at: event.seq, to: $0) } }
            let isInLog = changes.contains { yes.isDone(by: $0.to, at: $0.at, mine: deviceId) } || window.rows.contains { isRow($0, of: yes) }
            // The two were asked for at once, and a choice can lie between them. Or only the log says what the chat is on.
            if let last = changes.last { newestChoice = newest([newestChoice, Seen(backend: last.to.backend, seq: last.at)]) }
            let now = await settled(isRead: isRead, yes.backend, since: seq)
            if yes.isDone(on: now) || isInLog && yes.backend.isSameId(now) { return true }
            (agreement, outcome) = (nil, isInLog ? .overtaken(yes.backend) : .unsureYes(yes))
        default:
            agreement = nil
            await refused(failure)
        }
        return false
    }

    /// Whether this row of the conversation is that yes.
    private func isRow(_ row: TranscriptRow, of yes: AskedYes) -> Bool {
        if case .options(let change) = row.content { yes.isDone(by: change, at: row.position, mine: deviceId) } else { false }
    }
}
