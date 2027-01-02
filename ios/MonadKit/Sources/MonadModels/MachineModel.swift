import Foundation
import MonadKit
import Observation

/// A question, with its card read.
public struct QuestionItem: Identifiable, Equatable, Sendable {
    public let question: Question
    /// Nil when this version of the app cannot read it.
    public let card: QuestionCard?
    public let machineId: String
    public let machine: String
    public let session: String
    public let id: ID
    /// This phone said yes to the same just before, and that was another question.
    public let isAgain: Bool

    /// Swift strings can compare equal with different bytes. The signed card uses the bytes.
    /// A fresh nonce for the very same question does not change what the person saw.
    public struct ID: Hashable, Sendable {
        fileprivate let pairing: UUID
        private let session, key, card, computer: Data
        private let sequence: Int64

        init(_ question: Question, pairing: UUID, computer: String) {
            self.pairing = pairing
            self.computer = Data(computer.utf8)
            session = Data(question.sessionId.utf8)
            key = Data(question.key.utf8)
            card = Data(question.card.utf8)
            sequence = question.seq
        }
    }
}

/// One computer: whether it can be reached, its sessions and its open questions, as they change.
@Observable @MainActor
public final class MachineModel: Identifiable {
    public enum Reach: Equatable, Sendable {
        case connecting
        case online
        /// Since when, as far as this phone knows, and why.
        case off(since: Date?, MachineFailure)
        /// The computer itself said that it removed this phone. That is for good: whoever pairs it again gets another `MachineModel`.
        case unpaired

        public var isOnline: Bool { self == .online }
        /// Nothing speaks against it.
        public var isHopeful: Bool { self == .online || self == .connecting }
    }

    public let id: String
    /// Which computer this is, where the id is not enough.
    let computerKeys: String
    private var ownName: String
    /// Set when another computer of this phone has the same name.
    var isNamesake = false
    /// Set when the first part of the address is the same as well, as it can be with computers of two tailnets, or when neither has one.
    var isTwin = false
    @ObservationIgnored var renamed: () -> Void = {}
    @ObservationIgnored var onRefusal: () -> Void = {}
    /// Where it is at home, and where this phone found it, or something else about its way is new.
    @ObservationIgnored var homesChanged: (SavedHomes) -> Void = { _ in }
    /// The first part of its name in Tailscale. Empty for one that had none when this phone was paired.
    private let host: String
    public var name: String { isTwin || isNamesake && host.isEmpty ? "\(nameWithHost) \u{B7} \(id.suffix(8))" : nameWithHost }
    var nameWithHost: String { isNamesake && !host.isEmpty ? "\(ownName) (\(host))" : ownName }
    var plainName: String { ownName }
    /// The key that a finger unlocks is void: until it is paired again, nothing can be confirmed. What needs no finger goes on.
    public let isKeyGone: Bool
    public private(set) var reach = Reach.connecting
    /// By which way requests go there.
    public private(set) var way: WayNow
    /// The same for whoever shows it. A way that was only chosen can lead nowhere, as when the phone leaves the house with Tailscale off. So this is the one
    /// from before until the stream is open on the new one.
    private(set) var openWay: WayNow
    /// What VoiceOver said last of it, or what stood there when the list of computers was opened.
    @ObservationIgnored var saidOfWay: String?
    private(set) var accessGeneration = UUID()
    /// A reconnect has no queue event for a queue that emptied while we were away.
    private var machineFeedOpen = false
    /// This phone cut the stream because it goes there in another way now, and the new one has not said everything yet. What the old one said is
    /// shown until then, or all that speaks of a queue would blink.
    @ObservationIgnored private var isMoving = false
    /// The sessions whose queue is known from before the move, and of which the new stream has said nothing yet.
    @ObservationIgnored private var unnamed: Set<String> = []
    @ObservationIgnored private var askingForQueues: Task<Void, Never>?
    /// How often its feed was opened, also after a move. What failed before that is worth another try.
    private(set) var feeds = 0
    /// The stream is open, though not everything may have been read since.
    @ObservationIgnored private var isStreamOpen = false
    private var queueVerification: UUID?
    var queueConnection: UUID? { machineFeedOpen ? queueVerification : nil }
    /// The messages that wait in a session, and how many they are: one that this version cannot read waits too.
    private struct Queue: Equatable {
        /// They wait for a person.
        var isHeld: Bool
        var count: Int
        var ids: [String]
        var heldFor: HeldFor?
    }
    private var queues: [String: Queue] = [:]
    /// Nil also when it is not known.
    private func queue(in session: String, isHeld: Bool) -> Queue? { machineFeedOpen ? queues[session].flatMap { $0.isHeld == isHeld ? $0 : nil } : nil }
    /// Zero also when it is not known.
    func heldMessages(in session: String) -> Int { queue(in: session, isHeld: true)?.count ?? 0 }
    /// Nil when it does not wait for a person, and when that is not known.
    func heldIds(in session: String) -> [String]? { queue(in: session, isHeld: true)?.ids }
    /// Nil also where the computer does not say it.
    func heldFor(in session: String) -> HeldFor? { queue(in: session, isHeld: true)?.heldFor }
    /// What the computer answered of a queue, for somebody who knows that no news of it came since the question.
    func heard(_ queue: WaitingQueue, of session: String) {
        queues[session] = Queue(isHeld: queue.held, count: queue.prompts.count, ids: queue.prompts.map(\.id), heldFor: queue.heldFor)
    }
    /// Goes up when the folders of the computer changed, and when that can have been missed. Whoever shows some of them reads them anew.
    private(set) var folderNews = 0
    @ObservationIgnored private var readingOpen: Task<Void, Never>?
    private(set) var mixedGeneration = UUID()
    private var ended = false
    /// Newest first.
    public private(set) var sessions: [SessionSummary] = []
    public private(set) var questions: [Question] = []
    /// The computer gave its list of them since the app came on screen, and was not asked for it in vain since. A short break
    /// of the line changes nothing.
    private(set) var knowsQuestions = false
    /// The keys of those that this version of the app cannot read.
    private(set) var unreadableQuestions: Set<String> = []
    public private(set) var info: MachineInfo? { didSet { made = nil } }
    @ObservationIgnored private var made: (name: String, offer: ModelOffer)?
    /// What a session can be started on, by the newest answer. The page for it reads this dozens of times whenever it is drawn, and opencode alone
    /// can have 160 models, so it is made once.
    var offer: ModelOffer {
        // Both are read also where it is made already, or nobody would hear that they changed.
        let (info, name) = (info, name)
        if let made, made.name.isSameId(name) { return made.offer }
        let offer = ModelOffer(info, on: name)
        made = (name, offer)
        return offer
    }
    /// Claude Code is ready, and the newest answer does not say who gets a message: the last look of the computer is too old, and with that answer a new one
    /// began. A program in its place has no version, and of that the computer never says it.
    private var isWhoLacking: Bool {
        guard let claude = info?.backends?.entry("claude-acp") else { return false }
        return claude.state == .ready && claude.version != nil && claude.receiver == nil
    }
    /// How many answers in a row were like that. An older computer never says it, so after six nobody waits for it, until one says it.
    @ObservationIgnored private var answersWithoutWho = 0
    @ObservationIgnored private var lastWithoutWho = Date.distantPast
    private static let enough = 6
    /// Whether the next answer can have it.
    var saysWhoSoon: Bool { isWhoLacking && answersWithoutWho < Self.enough }
    /// An answer came.
    private func countWho() {
        guard isWhoLacking else { return answersWithoutWho = 0 }
        // Long after another one it is like that on every computer, because its last look is too old by then. So only answers soon after each other count.
        let now = environment.now()
        if answersWithoutWho < Self.enough, now.timeIntervalSince(lastWithoutWho) > 60 { answersWithoutWho = 0 }
        (answersWithoutWho, lastWithoutWho) = (answersWithoutWho + 1, now)
    }
    /// Somebody waited for it for long enough. However slow the computer is, nobody does that twice.
    func nobodyWaitsForWho() { answersWithoutWho = max(answersWithoutWho, Self.enough) }
    /// For `Exact.name`: an accent apart from its letter is the same name there.
    public var isMac: Bool { info?.platform == "darwin" }
    @ObservationIgnored private var infoOrder = AnswerOrder()
    public private(set) var hasMore = false
    /// Of sessions that did not begin as the person had read it on the sheet, and in which they wrote nothing since: in a folder that was no repository
    /// any more, or without asking, by an earlier try. Only while the app runs.
    var startNotices: [String: String] = [:]
    /// Those of them where VoiceOver has said so.
    @ObservationIgnored var saidAtStart: Set<String> = []
    /// What the list says of each session with a message that did not get through. It goes with the last of them: sent again, taken back, or found in
    /// the conversation after all.
    private var undelivered: [String: String] = [:]
    /// Only a change counts, or the list would be drawn anew with every message.
    func say(undelivered words: String?, in session: String) { if undelivered[session] != words { undelivered[session] = words } }

    /// The sessions with a Stop that came to nothing.
    @ObservationIgnored var unstopped: [String: ConversationModel.Unstopped] = [:]
    /// The photos of each session that the disk has not taken yet, by their hash. The conversation lets go of those that nothing there names any more.
    @ObservationIgnored var unsaved: [String: [String: Data]] = [:]
    /// Those of a session that is off the list go too, or memory would fill up with them. Whoever has it open can still send them.
    private func forgetUnsaved() {
        unsaved = unsaved.filter { session, _ in conversations[session]?.model != nil || summary(of: session)?.archived == false }
    }

    private let pairedClient: MachineClient
    /// Requests, including stream reconnects, belong to one uninterrupted pairing.
    public var client: MachineClient {
        let generation = accessGeneration
        return pairedClient.whilePaired(onRefusal: { [weak self] _ in self?.refusedPairing() }) { [weak self] in
            guard let self else { return false }
            return !ended && reach != .unpaired && generation == accessGeneration
        }
    }
    /// A computer that has removed this phone has nothing more to do.
    func removeThisDevice() async throws(MachineFailure) {
        if reach == .unpaired { return }
        try await client.removeThisDevice()
        // The computer has revoked access even if the phone cannot update the Keychain yet.
        refusedPairing()
    }
    let store: MachineStore
    /// The photos of all its conversations. They go with the pairing.
    @ObservationIgnored public private(set) lazy var photos = PhotoShelf(
        client: { [weak self] in self?.client }, isHopeful: { [weak self] in self?.reach.isHopeful == true })
    private let environment: AppEnvironment
    private let transport: WaysTransport
    /// How it goes there while it is not at home.
    private let away: AwayTransport
    /// The address that this phone signs for it leads into Tailscale. If not, it can only be found where it said that it is.
    private let isTailnetSigned: Bool
    @ObservationIgnored private var following: Task<Void, Never>?
    /// The app wants news of it. The loop can have ended by itself all the same, after a refusal for good.
    @ObservationIgnored private(set) var isOn = false
    @ObservationIgnored private var loop: Task<Void, Never>?
    @ObservationIgnored private var losing: Task<Void, Never>?
    /// It began when an open line broke, and the pause before the next try is part of it.
    @ObservationIgnored private var losesAfterPause = false
    @ObservationIgnored private var lastFailure: MachineFailure?
    /// Whether all of it came.
    @ObservationIgnored private var refreshing: Task<Bool, Never>?
    /// Why the last reading did not bring everything.
    @ObservationIgnored private var missed: MachineFailure?
    /// Reads again what did not come, for as long as the stream is open.
    @ObservationIgnored private var rereading: Task<Void, Never>?
    /// What happened while everything was read anew: it is newer than what was read.
    @ObservationIgnored private var meanwhile: [MachineEvent] = []
    /// How often the phone was unlocked.
    @ObservationIgnored private var unlocks = 0
    @ObservationIgnored private var stream: ReconnectingStream<ContinuousClock>?
    @ObservationIgnored private var next: String?
    /// The last session of the last page that was read. Of those behind it nothing is known but what is on the phone. Nil where
    /// something on that page could not be read, because then nobody knows where it ended.
    @ObservationIgnored private var oldest: SessionSummary?
    /// Goes up with every page that came. The end of the list asks for the next one each time, also where one brought nothing new.
    public private(set) var pages = 0
    /// When something was last heard of a session. A page that was asked for before that is older.
    private var heard: [String: Int] = [:]
    @ObservationIgnored private var hearings = 0
    /// Nothing was read since the stream was opened.
    @ObservationIgnored private var isNewConnection = false
    /// What was heard before this is from an earlier connection, in which some news can have been missed.
    private var freshFrom = 0
    @ObservationIgnored private var lastSeen: Date?
    /// A view asks for one while it is drawn, so it must not be told when they change.
    @ObservationIgnored private var conversations: [String: Weak] = [:]
    private struct Weak { weak var model: ConversationModel? }

    /// `onDoor` is that of `MachineClient`.
    init?(_ saved: SavedMachine, store: MachineStore, environment: AppEnvironment, onDoor: @escaping @Sendable (Door) -> Void = { _ in }) {
        let key = try? environment.key(saved.key)
        isKeyGone = key == nil
        let (changes, changed) = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
        let signKey = Base64URL.decode(saved.credentials.proof.signKey) ?? Data()
        let away = AwayTransport(
            tailnet: environment.transport(), address: saved.credentials.address, named: saved.homes?.tailnet, signKey: signKey,
            relay: saved.homes?.relay, net: environment.homeNet
        ) { changed.yield() }
        let transport = WaysTransport(
            tailnet: away, signKey: signKey, homes: saved.homes ?? SavedHomes(), isAlone: Self.isHomeAlone(besides: away), net: environment.homeNet
        ) { changed.yield() }
        let requestKey = KeptRequestKey(handle: saved.credentials.proof.requestKey, find: environment.requestKey)
        guard let client = MachineClient(saved.credentials, key: key ?? VoidKey(), requestKey: requestKey, transport: transport, onDoor: onDoor) else { return nil }
        (id, computerKeys) = (saved.credentials.machineId, saved.credentials.computerKeys)
        ownName = saved.name
        let tailnetHost = saved.credentials.tailnetHost
        (host, isTailnetSigned) = (tailnetHost?.split(separator: ".").first.map(String.init) ?? "", tailnetHost != nil)
        pairedClient = client
        self.store = store
        (self.transport, self.away) = (transport, away)
        self.environment = environment
        (way, openWay) = (transport.now, transport.now)
        following = Task { [weak self] in for await _ in changes { self?.wayChanged() } }
        // With what is known of a relay.
        seeWay(isOpen: true)
    }

    public var now: Date { environment.now() }
    func pause(_ time: Duration) async { await environment.pause(time) }
    func waitsOut(_ time: Duration) async { await environment.waitsOut(time) }
    func keepsGoing() -> @MainActor @Sendable () -> Void { environment.keepsGoing() }

    // MARK: Staying in touch

    /// Shows what the phone has, and then what the computer says, for as long as the app is on screen.
    public func start() {
        isOn = true
        // Somebody can have chosen anew meanwhile, and the answer that a late one would stop is one of which nobody here knows.
        wishes = wishes.filter { now.timeIntervalSince($0.value.since) <= Self.longestWish }
        wishes.keys.forEach(goOnAsking)
        connect()
        for conversation in conversations.values { conversation.model?.cameOnScreen() }
    }

    /// Only what waits for the key goes on. The streams and the conversations know that of themselves: each of them signs on its own, and the
    /// key can work again between two of them.
    func phoneUnlocked() async {
        unlocks += 1
        // The Keychain takes nothing while the phone is locked.
        homesChanged(homes)
        if missed == .locked { readAgainNow() }
        askNow()
        await stream?.phoneUnlocked()
        for conversation in conversations.values { await conversation.model?.phoneUnlocked() }
    }

    private func connect() {
        guard isOn, loop == nil, reach != .unpaired, !ended else { return }
        knowsQuestions = false
        loop = Task { await run() }
    }

    public func stop() async {
        isOn = false
        // Whoever waits for the next try finds that there is none.
        askNow()
        streamClosed()
        queueVerification = nil
        let loop = loop
        self.loop = nil
        loop?.cancel()
        refreshing?.cancel()
        losing?.cancel()
        losing = nil
        await stream?.stop()
        await loop?.value
    }

    public func networkChanged() async {
        guard reach != .unpaired, !ended else { return }
        // First, so that whatever goes out now goes where the computer is now. The streams that the second one lets go of go by what the first one finds.
        if isOn {
            away.lookAgain(isAtHome: transport.now.isHome)
            transport.lookAgain()
        }
        await tryNow()
        for conversation in conversations.values { await conversation.model?.networkChanged() }
    }

    /// No reason to wait for the next try, whichever it is, and one after a refusal for good.
    private func tryNow() async {
        guard loop != nil else { return connect() }
        giveUpReading()
        readAgainNow()
        // The next try goes out now, so the rest of the pause does not count.
        if losing != nil, losesAfterPause { giveTime() }
        await stream?.retryNow()
    }

    /// Ends the pause before the next reading, where there is one.
    private func readAgainNow() {
        guard rereading != nil else { return }
        rereading?.cancel()
        // What was refused before says nothing of this one.
        (rereading, missed) = (nil, nil)
        readAgain()
    }

    /// For good: nothing of it goes on, and its file can be opened by another one or be deleted.
    func end() async {
        ended = true
        accessGeneration = UUID()
        mixedGeneration = UUID()
        await stop()
        for conversation in conversations.values { await conversation.model?.end() }
        unsaved = [:]
        following?.cancel()
        transport.close()
        await store.close()
    }

    private func run() async {
        // Nobody has opened a conversation yet that would say it. The app can have ended while a message was on its way. Whoever has one open knows it
        // better than the disk.
        if sessions.isEmpty, let kept = try? await store.outboxes() {
            for (session, data) in kept where conversations[session]?.model == nil {
                say(undelivered: ConversationModel.undelivered(in: data, on: name), in: session)
            }
            try? await store.sweep(naming: ConversationModel.photos(in:))
        }
        if sessions.isEmpty, let known = try? await store.sessions() { sessions = known.filter { !$0.archived } }
        guard !Task.isCancelled, reach != .unpaired, !ended else { return }
        let stream = ReconnectingStream(after: nil, clock: ContinuousClock(), backoff: environment.backoff) { [weak self, client] _ in
            // While the loop below waits for what it asked when the last connection was new, it has not heard that it broke.
            await self?.giveUpReading()
            return try await client.openMachineStream()
        }
        self.stream = stream
        if Task.isCancelled { return }
        await stream.start()
        for await item in stream.items {
            if Task.isCancelled || reach == .unpaired { break }
            switch item {
            case .opened:
                (isStreamOpen, isNewConnection) = (true, true)
                seeWay(isOpen: true)
                // The new stream names each queue that has messages. One that emptied meanwhile it does not name.
                queues = isMoving ? queues.filter { conversations[$0.key]?.model != nil } : [:]
                unnamed = Set(queues.keys)
                // What was asked before the break can be answered as it was then, or never.
                if let refreshing {
                    refreshing.cancel()
                    _ = await refreshing.value
                    if Task.isCancelled { break }
                }
                // What changes while this is read waits in the stream, so it is applied after.
                await refresh()
                // A refresh shared across a reconnect can already have verified this pairing.
                // Always give the new feed a fresh read identity, even in that case.
                if !Task.isCancelled, !ended, reach != .unpaired {
                    // After a move it goes on instead: the same pairing said all of it.
                    if queueVerification != nil, !isMoving { queueVerification = UUID() }
                    (machineFeedOpen, isMoving) = (true, false)
                    feeds += 1
                    askForQueues()
                    // Nobody tells what was changed while there was no line.
                    if info?.supportsDetails == true { folderNews += 1 }
                }
            case .event(let event):
                guard let event = try? MachineEvent(event) else { continue }
                await take(event)
            // This one has no numbers: what it says at its start is everything, so it is opened again like any that broke.
            case .slow:
                break
            // That is of this phone. What is known of the computer stays as it was, also when a line broke right before.
            case .locked:
                streamClosed()
                losing?.cancel()
                losing = nil
            case .lost(let failure, let retryIn):
                // That an open line broke does not say what is there now. Until the next try has said so, nobody answers. The same after a move, which
                // says nothing of the computer.
                let isBreak = failure == .moved || isStreamOpen && (failure == .lineBroke || failure == .lineClosed)
                streamClosed(hasMoved: failure == .moved)
                if isBreak {
                    lose(.unreachable("The line broke, and nobody has answered since."), nextTryIn: retryIn, hasMoved: failure == .moved)
                } else {
                    lose(failure)
                }
            case .ended(let failure):
                streamClosed()
                lose(failure)
            }
        }
        // It ended by itself, so there can be another one.
        if !Task.isCancelled { (loop, self.stream) = (nil, nil) }
    }

    private func streamClosed(hasMoved: Bool = false) {
        isMoving = hasMoved && machineFeedOpen
        (isStreamOpen, machineFeedOpen) = (false, isMoving)
        rereading?.cancel()
        askingForQueues?.cancel()
        (rereading, askingForQueues) = (nil, nil)
    }

    /// The new stream says nothing of a queue that emptied on the way. So the computer is asked for each that it has not named yet.
    private func askForQueues() {
        guard !unnamed.isEmpty else { return }
        askingForQueues = Task { [asked = unnamed] in
            for session in asked {
                let queue = try? await client.queue(in: session, signatures: false)
                // News of it are newer than this. Until there are some it stays unnamed: the stream can still name it as it is here.
                guard !Task.isCancelled, unnamed.contains(session) else { continue }
                let before = queues[session]
                if let queue { heard(queue, of: session) } else { queues[session] = nil }
                if queues[session] != before { conversations[session]?.model?.queueChanged() }
            }
        }
    }

    /// `nextTryIn`: only where an open line broke. The computer was there right before, and no try has failed since. `hasMoved`: this phone cut that
    /// line, because it goes there in another way now. All that asks whether the computer is there would blink if anybody heard of it.
    private func lose(_ failure: MachineFailure, nextTryIn pause: Duration? = nil, hasMoved: Bool = false) {
        guard !ended, reach != .unpaired else { return }
        lastFailure = failure
        if failure.isRemoval {
            streamClosed()
            queueVerification = nil
            losing?.cancel()
            losing = nil
            accessGeneration = UUID()
            reach = .unpaired
            (questions, unreadableQuestions, wishes) = ([], [], [:])
            lastSettlement = nil
            answerNotice = outstandingAnswers > 0 ? "Could not confirm the answer. \(Words.of(failure, name))" : nil
            notAsked = []
            outstandingAnswers = 0
            onRefusal()
            for entry in conversations.values { entry.model?.pairingRefused() }
            if let stream { Task { await stream.stop() } }
        } else if reach.isHopeful {
            // Most breaks are over before anyone has to know. It counts from the first try that failed, and after a break from the next one.
            if !hasMoved { reach = .connecting }
            if losing == nil || losesAfterPause || pause != nil { giveTime(after: pause) }
        } else if !hasMoved {
            reach = .off(since: lastSeen, failure)
        }
    }

    /// Nobody is told that the computer is away before this time is over. Whatever was given before, it counts from now, or from the end of the
    /// pause.
    private func giveTime(after pause: Duration? = nil) {
        losing?.cancel()
        losesAfterPause = pause != nil
        losing = Task { [waitsOut = environment.waitsOut, time = (pause ?? .zero) + environment.patience] in
            await waitsOut(time)
            if Task.isCancelled { return }
            losing = nil
            // Nobody has answered on the new way.
            if isMoving { (isMoving, machineFeedOpen) = (false, false) }
            if let lastFailure { reach = .off(since: lastSeen, lastFailure) }
        }
    }

    private func found() {
        guard !ended, reach != .unpaired else { return }
        losing?.cancel()
        losing = nil
        (reach, lastSeen) = (.online, environment.now())
    }

    /// Everything anew. Who asks while that is under way gets the same.
    public func refresh() async { _ = await readAll() }

    /// Whether all of it came.
    private func readAll() async -> Bool {
        let isRead = await readOnce()
        if !isRead { readAgain() } else { await isThere() }
        guard isStreamOpen else { return isRead }
        // A conversation can have been refused for good as well. The news of the computer do not wait for it.
        for conversation in conversations.values { Task { await conversation.model?.renewFeed() } }
        return isRead
    }

    /// It has answered in another way than by its own stream, whose next try has no reason to wait then.
    func isThere() async { if isOn, !isStreamOpen { await tryNow() } }

    /// An answer that has not come by now can be one that never comes. Whoever waits for it goes on, and it is asked for again.
    private func giveUpReading() { if isStreamOpen { refreshing?.cancel() } }

    private func readOnce(again: Bool = false) async -> Bool {
        guard !ended, reach != .unpaired else { return false }
        if let refreshing { return await refreshing.value }
        let task = Task { await read(again: again) }
        refreshing = task
        return await task.value
    }

    /// Nothing else would ask before the next connection. Not in the loop of the stream, or its events would wait.
    private func readAgain() {
        guard isStreamOpen, rereading == nil else { return }
        knowsQuestions = false
        rereading = Task { [backoff = environment.backoff] in
            var failures = 0
            repeat {
                try? await Task.sleep(for: missed.map { backoff.pause(after: $0, failures: failures) } ?? backoff.delay(afterFailures: failures))
                failures += 1
                if Task.isCancelled { return }
            } while await !readOnce(again: true)
        }
    }

    private func read(again: Bool) async -> Bool {
        let before = unlocks
        // What was verified in this connection stays so while the rest is read again.
        if !again, !isMoving { queueVerification = nil }
        meanwhile = []
        // Another one can start while this one only saves what it read.
        var isReading = true
        defer { if isReading { refreshing = nil } }
        do {
            let asked = infoOrder.ask()
            let info = try await client.machine()
            guard !Task.isCancelled, !ended, reach != .unpaired else { return false }
            keep(info, asked: asked)
            // The feed and the verified machine info suffice. The list of questions may fail separately.
            if queueVerification == nil { queueVerification = UUID() }
            let page = try await client.sessions()
            // A host that has session reading and writing may not have the questions route yet.
            let list: QuestionList?
            do {
                list = try await client.questions()
            } catch .refused(404, "not_found", _) {
                list = nil
            }
            guard !Task.isCancelled, !ended, reach != .unpaired else { return false }
            (next, hasMore) = (page.next, page.next != nil)
            pages += 1
            // Those on later pages stay as they were. One of them can have been archived too, so one that is open is asked for.
            let gone = missing(in: page, after: nil)
            for (session, conversation) in conversations where conversation.model != nil && !page.sessions.contains(where: { $0.id == session }) {
                Task { await find(session, again: true) }
            }
            if isNewConnection {
                // The stream tells of each session from here on, and what it did not tell before it was open only this page says.
                hearings += 1
                (freshFrom, isNewConnection) = (hearings, false)
            }
            // Ahead of the sessions: in one that another program closed, only a question tells of the turn that goes on there.
            questions = (list?.questions ?? []).sorted { $0.seq < $1.seq }
            page.sessions.forEach { put($0) }
            drop(gone)
            knowsQuestions = true
            unreadableQuestions = list?.unreadable ?? []
            // Without its stream nothing would come after this, so then it is not said to be online.
            if isStreamOpen || !isOn { found() }
            (refreshing, isReading) = (nil, false)
            rereading?.cancel()
            rereading = nil
            // Without a pause between them, or something newer would come in between and lose.
            let later = meanwhile
            later.forEach(apply)
            try? await store.save(page.sessions + archived(gone))
            for event in later { await keep(event) }
            askNow()
            return true
        } catch {
            guard !Task.isCancelled else { return false }
            // Whoever unlocked the phone meanwhile does not say so again.
            missed = error == .locked && unlocks != before ? nil : error
            // While its stream is open, a computer that answers with a refusal is there all the same.
            switch error {
            case .refused, .startedBefore, .unreadable, .notConfirmed, .notThrough, .stranger: if !isStreamOpen { lose(error) }
            case .unreachable, .unpaired, .removed, .keyGone: lose(asKnown(error))
            // That is of this phone and says nothing of the computer.
            case .locked: break
            }
            return false
        }
    }

    /// The newest is read, however often it changed.
    private func wayChanged() {
        seeWay()
        homesChanged(homes)
    }

    private func seeWay(isOpen: Bool = false) {
        var now = transport.now
        now.hasRelay = away.relay != nil
        now.isRelay = !now.isHome && away.isRelay
        now.hasTailnet = away.hasTailnet
        now.isTailnetNamed = now.hasTailnet && !isTailnetSigned
        if way != now { way = now }
        if isOpen || (openWay.isHome, openWay.isRelay) == (now.isHome, now.isRelay), openWay != now { openWay = now }
    }

    /// What the phone keeps of where the computer is.
    private var homes: SavedHomes {
        var homes = transport.homes
        (homes.relay, homes.tailnet) = (away.relay, away.tailnet)
        return homes
    }

    private static func isHomeAlone(besides away: AwayTransport) -> Bool { !away.hasTailnet && away.relay == nil }

    /// Where it says that it is, all of it anew. A list that leaves no way to it is not taken: this phone could never hear a better one.
    private func takeWays(of info: MachineInfo) {
        guard isTailnetSigned || info.tailnet != nil || info.relay != nil || !info.homeAddresses.isEmpty else { return }
        away.set(tailnet: info.tailnet)
        away.set(relay: info.relay)
        transport.set(isAlone: Self.isHomeAlone(besides: away))
        transport.set(addresses: info.homeAddresses)
    }

    /// For whoever looks at the line about the way. Nothing else tells that the computer opened its door for the network at home, or that its firewall lets
    /// this phone in now.
    public func lookForWay() async {
        guard isOn, reach == .online else { return }
        // A way can be there since a moment ago, lead to another address by now, or be gone again. At home nobody would notice that of the other two.
        if info?.supportsWays == true { _ = await readOffer() }
        if transport.now.isSilent { transport.lookAgain() }
    }

    /// Only what it says of itself, and so what it offers for a session: that changes while nothing else does. Whether an answer came.
    func readOffer() async -> Bool { await askForOffer() == nil }

    /// The same for whoever has to say why nothing came. Nil: it is there.
    func askForOffer() async -> MachineFailure? {
        let asked = infoOrder.ask()
        do {
            let info = try await client.machine()
            guard !Task.isCancelled, !ended, reach != .unpaired else { return .unpaired }
            keep(info, asked: asked)
            return nil
        } catch { return error }
    }

    private func keep(_ info: MachineInfo, asked: Int) {
        guard infoOrder.takes(asked) else { return }
        if self.info?.supportsMixedSessions == true, !info.supportsMixedSessions { mixedGeneration = UUID() }
        self.info = info
        countWho()
        takeWays(of: info)
        // It stands in what a finger confirms. monadd checks the name in its settings, and sends that of a host as it is.
        let name = DeviceName.clean(info.name, fallback: ownName, atMost: 64)
        if name != ownName {
            ownName = name
            renamed()
        }
    }

    public func loadMore() async {
        var failures = 0
        while let cursor = next, !Task.isCancelled {
            let (before, asked) = (oldest, hearings)
            let failure: MachineFailure
            do { return await take(try await client.sessions(after: cursor), after: before, asked: asked) } catch { failure = error }
            // Once the computer is there again, everything is read anew.
            guard reach == .online else { return }
            // Whoever unlocks the phone brings the app back, and then the list is read anew.
            if failure == .locked { return }
            try? await Task.sleep(for: environment.backoff.pause(after: failure, failures: failures))
            failures += 1
        }
    }

    private func take(_ page: SessionPage, after before: SessionSummary?, asked: Int) async {
        let gone = missing(in: page, after: before).filter { before != nil && isOlder($0, asked: asked) }
        let news = page.sessions.filter { isOlder($0, asked: asked) }
        (next, hasMore) = (page.next, page.next != nil)
        news.forEach { put($0, asked: asked) }
        drop(gone)
        try? await store.save(news + archived(gone))
        pages += 1
    }

    /// A session that was archived while the phone could not hear of it is only missing where the list had it.
    /// `before`: the last one of the page before. The list goes by their time, and by their names where that is the same.
    private func missing(in page: SessionPage, after before: SessionSummary?) -> [SessionSummary] {
        let (ids, last) = (Set(page.sessions.map(\.id)), page.sessions.last)
        // One that cannot be read is there all the same.
        oldest = page.unreadable == 0 ? last : nil
        if page.unreadable > 0 { return [] }
        func isBehind(_ one: SessionSummary, _ other: SessionSummary) -> Bool { (one.lastActiveAt, one.id) < (other.lastActiveAt, other.id) }
        return sessions.filter { known in
            !ids.contains(known.id) && before.map { isBehind(known, $0) } ?? true && (page.next == nil || last.map { !isBehind(known, $0) } ?? false)
        }
    }

    /// The conversation of one that is open goes on with what is known until the computer has said what it is now.
    private func drop(_ gone: [SessionSummary]) {
        for session in gone where conversations[session.id]?.model != nil { others[session.id] = session }
        sessions.removeAll { known in gone.contains { $0.id == known.id } }
        forgetUnsaved()
    }

    /// So that they are not on the list at the next start.
    private func archived(_ gone: [SessionSummary]) -> [SessionSummary] {
        gone.map { session in
            var session = session
            session.archived = true
            return session
        }
    }

    /// The same with what is known of the computer now. While its stream is open it is there, whatever becomes of one request: a start can take
    /// it longer than this phone waits.
    private func asKnown(_ failure: MachineFailure) -> MachineFailure { isStreamOpen ? failure.whileItIsThere : failure }

    /// Why something that was asked of it did not work. Once the pairing is over nothing goes out of this phone, and what is asked then has no
    /// reason of its own but that. `shown`: its name, where a screen shows that in another way.
    func words(for failure: MachineFailure, as shown: String? = nil) -> String {
        // The computer speaks of a question there, and that is not what this was. An answer to one has its words in `answer`.
        if case .refused(_, "nonce_refused", _) = failure { return info?.supportsModes == true ? AskingWords.didNotCount : "That took too long. Try it once more." }
        return Words.of(failure == .unpaired && reach == .unpaired ? .removed : asKnown(failure), shown ?? name, way: way)
    }

    func refusedPairing() { lose(.removed) }

    private func take(_ event: MachineEvent) async {
        found()
        if case .queue(let session, let held, let count, let ids, let heldFor) = event {
            // All of it anew, and so without a word where this one has none.
            let queue: Queue? = if let held, let count { Queue(isHeld: held, count: count, ids: ids ?? [], heldFor: heldFor) } else { nil }
            // After a move most of them are as they were, and whoever shows one would read it anew.
            if unnamed.remove(session) != nil, queues[session] == queue { return }
            queues[session] = queue
            conversations[session]?.model?.queueChanged()
            return
        }
        if refreshing != nil { meanwhile.append(event) }
        apply(event)
        await keep(event)
    }

    private func keep(_ event: MachineEvent) async {
        switch event {
        case .session(let summary): try? await store.save([summary])
        case .sessionGone(let id):
            if let known = others[id] { await keep(known) } else if conversations[id]?.model == nil { try? await store.forget(session: id) }
        default: break
        }
    }

    /// An archived one that is open is still read. At the next start it is not on the list.
    private func keep(_ session: SessionSummary) async {
        if session.archived, conversations[session.id]?.model == nil {
            try? await store.forget(session: session.id)
        } else {
            try? await store.save([session])
        }
    }

    private func apply(_ event: MachineEvent) {
        switch event {
        case .session(let summary):
            // The answer to a request comes over another line, and can overtake the news that the computer told before it.
            if summary.lastSeq >= self.summary(of: summary.id)?.lastSeq ?? 0 { put(summary) }
        case .sessionGone(let id):
            // It is archived. Its agent goes on, and what it asks still waits for a person. Where not everything asked the computer had it ask first,
            // after all that is known of it here, and no news say that.
            if asking(in: id)?.isFree == true {
                changes[id] = (newest(of: id) + 1, .ask)
                numbersAreVoid()
            }
            hear(id)
            conversations[id]?.model?.queueChanged()
            if var summary = summary(of: id) {
                summary.archived = true
                put(summary)
            }
            // The computer waits a moment before it tells what changed, and then it tells no more of this one.
            if conversations[id]?.model != nil { Task { await find(id, again: true) } }
        case .question(let question):
            questions.removeAll { $0.key == question.key }
            questions.append(question)
            questions.sort { $0.seq < $1.seq }
        case .unreadableQuestion(let key):
            unreadableQuestions.insert(key)
        case .questionSettled(let key, let by):
            unreadableQuestions.remove(key)
            if let question = questions.first(where: { $0.key == key }) {
                lastSettlement = (identity(question), by)
            }
            questions.removeAll { $0.key == key }
        case .foldersChanged:
            folderNews += 1
            readOpenSessions()
        // The proof of its stream says which machine it is.
        case .hello, .queue, .other:
            break
        }
    }

    /// Whether a phone may write to a session goes with its folder, and no news of the session itself come for that alone. One read at a time, and
    /// all of them once more when there were news meanwhile, however many.
    private func readOpenSessions() {
        guard readingOpen == nil else { return }
        readingOpen = Task {
            var seen: Int?
            while seen != folderNews, !ended {
                seen = folderNews
                for session in conversations.filter({ $0.value.model != nil }).keys { await find(session, again: true) }
            }
            readingOpen = nil
        }
    }

    /// `asked`: when it was asked for. News are as new as can be.
    private func hear(_ session: String, asked: Int? = nil) {
        if asked == nil { hearings += 1 }
        heard[session] = max(heard[session] ?? 0, asked ?? hearings)
    }

    private func isOlder(_ session: SessionSummary, asked: Int) -> Bool { heard[session.id] ?? 0 <= asked }

    private func put(_ summary: SessionSummary, asked: Int? = nil) {
        let wasFree = asking(in: summary.id)?.isFree == true
        defer { heardWhoSaysYes(in: summary.id, wasFree: wasFree) }
        hear(summary.id, asked: asked)
        // One that is archived while it is open is still known.
        if others[summary.id] != nil || summary.archived { others[summary.id] = summary }
        var all = sessions.filter { $0.id != summary.id }
        if !summary.archived { all.append(summary) }
        sessions = sorted(all)
        if summary.archived { forgetUnsaved() }
        conversations[summary.id]?.model?.forgetStop()
    }

    /// News can have come after a reply was written. So only what was asked for is taken from it, unless it is newer. It is saved
    /// here, because without the stream no news of it come.
    private func accept(_ reply: SessionSummary, for change: (inout SessionSummary) -> Void) async {
        var now = reply
        if let known = summary(of: reply.id), known.lastSeq >= reply.lastSeq {
            now = known
            change(&now)
        }
        put(now)
        await keep(now)
    }

    private func sorted(_ sessions: [SessionSummary]) -> [SessionSummary] {
        sessions.filter { !$0.archived }.sorted { ($0.pinned ? 1 : 0, $0.lastActiveAt, $0.id) > ($1.pinned ? 1 : 0, $1.lastActiveAt, $1.id) }
    }

    // MARK: Questions

    /// `by` as the computer said it. Nil when nobody answered.
    @ObservationIgnored private var lastSettlement: (id: QuestionItem.ID, by: String?)?
    @ObservationIgnored private var outstandingAnswers = 0
    /// What was answered from here, unless it is known that the answer did not arrive. The computer can have taken it.
    @ObservationIgnored private var tried: Set<QuestionItem.ID> = []
    /// The last yes from here in each session: to what, and to which question about it first.
    private var allowed: [String: (key: String, what: Data)] = [:]

    private func identity(_ question: Question) -> QuestionItem.ID {
        QuestionItem.ID(question, pairing: accessGeneration, computer: name)
    }

    public var questionItems: [QuestionItem] {
        questions.map { question in
            let card = try? question.readCard(), last = allowed[question.sessionId]
            return QuestionItem(
                question: question, card: card, machineId: id, machine: name,
                session: question.sessionTitle ?? sessions.first { $0.id == question.sessionId }?.title ?? "A session",
                id: identity(question), isAgain: last.map { $0.key != question.key && $0.what == Self.what(card) } ?? false)
        }
    }

    /// What a yes is about, by its bytes. Two questions about one call, as when a sandbox stopped a command, differ only in their reason.
    private static func what(_ card: QuestionCard?) -> Data? {
        guard var card else { return nil }
        card.reason = nil
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        return try? encoder.encode(card)
    }

    /// What an answer did not do. The card that it was for can be gone by then, so it is said elsewhere too.
    private var answerNotice: String? {
        didSet {
            isAnswerSaid = false
            if answerNotice != nil { noticesSoFar += 1 }
        }
    }
    @ObservationIgnored private var isAnswerSaid = false
    private struct NotAsked {
        let message: String
        let session: String
        let isUnsure: Bool
        var isSaid = false
    }
    /// Messages that need a finger, and whose conversation was not on screen when their turn came.
    private var notAsked: [NotAsked] = []
    /// Two of them can have the same words, as for two sessions of one name, or when a second tap ends as the first one did. So whoever wants to know
    /// whether there is a new one compares this.
    private(set) var noticesSoFar = 0

    /// What did not go out, and is not said where the person is. Neither hides the other.
    public var notice: String? { together(answerNotice, notAsked) }
    public func forgetNotice() { (answerNotice, notAsked) = (nil, []) }

    /// What of it nobody has said aloud yet. Each is given once.
    func takeNotices() -> String? {
        let news = together(isAnswerSaid ? nil : answerNotice, notAsked.filter { !$0.isSaid })
        isAnswerSaid = true
        for index in notAsked.indices {
            notAsked[index].isSaid = true
            conversations[notAsked[index].session]?.model?.wasSaid(notAsked[index].message)
        }
        return news
    }

    private func together(_ answer: String?, _ notAsked: [NotAsked]) -> String? {
        var notices = [answer].compactMap(\.self)
        for one in notAsked {
            let words = FolderWords.notAsked(in: summary(of: one.session)?.title ?? "A session", isUnsure: one.isUnsure)
            if !notices.contains(words) { notices.append(words) }
        }
        return notices.isEmpty ? nil : notices.joined(separator: "\n")
    }

    func sayNotAsked(_ message: String, in session: String, isUnsure: Bool) {
        notAsked.append(NotAsked(message: message, session: session, isUnsure: isUnsure))
        noticesSoFar += 1
    }
    func hasNotice(of message: String) -> Bool { notAsked.contains { $0.message == message } }
    /// Nil for all of the session: its conversation is open, and says it at each of them.
    func forgetNotAsked(_ messages: [String]? = nil, in session: String) {
        notAsked.removeAll { $0.session == session && messages?.contains($0.message) != false }
    }

    /// The question as it was on screen, as far as this phone knows, also when its computer is out of reach. Its number can be a newer one: whoever
    /// writes words for a no takes a while, and any session that is made to ask makes the numbers of all void.
    private func open(_ item: QuestionItem) -> Question? {
        guard !ended, item.machineId == id, item.machine == name else { return nil }
        return questions.first { $0.key == item.question.key && identity($0) == item.id }
    }

    private func isOpen(_ item: QuestionItem) -> Bool { open(item) != nil }

    private func pending(_ item: QuestionItem) -> Bool { reach.isHopeful && isOpen(item) }

    /// The receipt says it, and the news of it can still be on their way.
    private func settle(_ item: QuestionItem, by: String?) {
        guard pending(item) else { return }
        let event = MachineEvent.questionSettled(key: item.question.key, by: by)
        if refreshing != nil { meanwhile.append(event) }
        apply(event)
    }

    /// What became of a yes or a no.
    enum Answered {
        case accepted
        /// It did not count, and no earlier try did.
        case refused
        /// It went out without an answer, or an earlier one did.
        case inDoubt
    }

    /// Says yes or no to what is on the card. Nil when it went through, or when nothing of the question is left and `notice`
    /// says why. A note is kept nowhere, so whoever wrote one is told when it did not go out.
    public func answer(_ item: QuestionItem, yes: Bool, note: String? = nil) async -> String? { await answer(item, yes: yes, note: note) { _ in } }

    func answer(_ item: QuestionItem, yes: Bool, note: String? = nil, onEnd: (Answered) -> Void) async -> String? {
        let isRetry = tried.contains(item.id)
        var ended = isRetry ? Answered.inDoubt : .refused
        defer { onEnd(ended) }
        /// Whoever reads that nothing was sent would not look whether the earlier try was taken.
        let notThisTry = "This try\(note == nil ? " was" : " and its note were") not sent, but an earlier one may have arrived. Check the conversation."
        guard item.id.pairing == accessGeneration else {
            if isRetry {
                answerNotice = "\(item.session): The pairing with \(name) changed. \(notThisTry)"
            } else if note != nil { answerNotice = "\(item.session): The pairing with \(name) changed, so your note was not sent." }
            return nil
        }
        func unsent(_ why: String) -> String { note == nil ? why : "\(Self.sentence(why)) Your note was not sent." }
        let noteInDoubt = note == nil ? "" : " Your note may not have arrived."
        /// That the pairing was refused meanwhile has been said, and not what became of the note.
        func addNote() { if let said = answerNotice { answerNotice = said + noteInDoubt } }
        /// `by` as the computer said it.
        func settled(by: String?) -> String {
            if by == nil { ended = .refused } else if by == "this" { ended = .inDoubt }
            let didNotCount = "so your \(yes ? "yes" : note == nil ? "no" : "no and your note") did not count."
            guard let by else {
                let why = "\(item.session): the agent took this question back or stopped,"
                return isRetry ? "\(why) so none of your answers counted.\(note == nil ? "" : " Your note was not sent.")" : "\(why) \(didNotCount)"
            }
            // The computer names whoever stopped the turn or closed the session as it names one who answered, this phone too. Another phone
            // can have the same name, so the name of this one means something only when it did try.
            if by == "this" || isRetry && by == DeviceName.clean(environment.phoneName) {
                return "\(item.session): This was answered or stopped already, perhaps by this phone. Check the conversation.\(noteInDoubt)"
            }
            let who = "\(item.session): this was answered or stopped already \(by == "computer" || by == "human" ? "on \(name)" : "by \(by)")"
            return isRetry ? "\(who). Your first try may not have counted. Check the conversation.\(noteInDoubt)" : "\(who), \(didNotCount)"
        }
        /// What is said when the question is over. Nil when that is not known, or when it only has another card now.
        var end: String? {
            if let lastSettlement, lastSettlement.id == item.id { return settled(by: lastSettlement.by) }
            guard isRetry, !questions.contains(where: { $0.key == item.question.key }) else { return nil }
            // Everything was read anew since, and it was not there. The first try can have done it, or somebody else, or the agent.
            return "\(item.session): this question does not wait any more. Your first try may have counted. Check the conversation.\(noteInDoubt)"
        }
        /// The question still waits, and only its computer is not there.
        func notSent() -> String {
            let why = if case .off(_, let failure) = reach { failure } else { lastFailure ?? .unreachable("") }
            let what = isRetry ? notThisTry : "Nothing was sent.\(note == nil ? "" : " Your note was not sent either.")"
            return "\(item.session): \(Self.sentence(Words.of(why, name, way: way))) \(what)"
        }
        answerNotice = nil
        if isKeyGone {
            answerNotice = unsent("This phone has no key for \(name) any more. Pair it again.")
            return answerNotice
        }
        // Its words would be signed for the answer alone, and hold up every later message there.
        if note != nil, asking(in: item.question.sessionId)?.isFree == true {
            answerNotice = unsent("\(item.session): \(AskingWords.noWords)")
            return answerNotice
        }
        guard let question = open(item) else {
            answerNotice = end ?? unsent("\(item.session): this question changed or does not wait any more on \(name). Check the current question.")
            return nil
        }
        guard reach.isHopeful else {
            answerNotice = notSent()
            return nil
        }
        guard let choice = yes ? item.card?.allowOnce : item.card?.reject else {
            answerNotice = unsent("This question has to be answered on \(name).")
            return answerNotice
        }
        tried.insert(item.id)
        outstandingAnswers += 1
        defer { if item.id.pairing == accessGeneration { outstandingAnswers -= 1 } }
        /// What fails while a number is asked for says nothing of the answer, which is still here then.
        var isSent = false
        do {
            let receipt = try await client.answer(
                question, with: choice, note: note, machine: name, ifPending: { [weak self] in self?.pending(item) == true },
                onSending: { [weak self] in
                    isSent = $0
                    // Not when the receipt is here: the next question can come before it. A second yes to the same can be refused, and its card is
                    // still the one that was asked again.
                    if $0, yes, let what = Self.what(item.card), self?.allowed[item.question.sessionId]?.what != what {
                        self?.allowed[item.question.sessionId] = (item.question.key, what)
                    }
                })
            guard item.id.pairing == accessGeneration else { return nil }
            settle(item, by: receipt.by)
            if receipt.accepted {
                ended = .accepted
                return nil
            }
            answerNotice = settled(by: receipt.by)
            return nil
        } catch {
            let isUnsure = error.mayHaveRun && isSent
            if isUnsure { ended = .inDoubt }
            if !isRetry, !isUnsure { tried.remove(item.id) }
            guard item.id.pairing == accessGeneration else {
                addNote()
                return nil
            }
            // Someone may have answered meanwhile, and then the question is another one or gone.
            if case .refused(_, "card_changed", _) = error, let end {
                answerNotice = end
                return nil
            }
            // Refused by this phone while the question is as it was: the connection went while the person confirmed.
            if case .refused(0, "card_changed", _) = error, isOpen(item) {
                answerNotice = notSent()
                return pending(item) ? answerNotice : nil
            }
            let isRead = if case .refused = error { await readAll() } else { false }
            guard item.id.pairing == accessGeneration else {
                addNote()
                return nil
            }
            var words = Words.of(asKnown(error), name, way: way)
            if isUnsure {
                let doubt = "Not sure whether your \(note == nil ? "answer" : "answer and your note") arrived."
                words = error.isDoubt ? doubt : "\(Self.sentence(words)) \(doubt)"
            } else if isRetry, case .notConfirmed = error {
                words = "Not confirmed. \(notThisTry)"
            } else if case .refused = error, let end {
                // This one did not count, and the question is over all the same.
                answerNotice = end
                return nil
            } else if isRetry, !isRead {
                // Only a new list says that the question still waits, and so that no earlier try counted. Why this one was turned
                // away is left out: "answer once more" is wrong then, and with very large letters the card needs the room.
                words = notThisTry
            } else {
                words = unsent(words)
                // It is known by now that the question still waits.
                ended = .refused
            }
            answerNotice = "\(item.session): \(words)"
            if pending(item) { return words }
            return nil
        }
    }

    /// The words of monadd itself end without a full stop.
    static func sentence(_ words: String) -> String { words.hasSuffix(".") || words.hasSuffix("?") ? words : "\(words)." }

    // MARK: Sessions

    /// Sessions that are on no page that was loaded: from a search, or archived.
    private var others: [String: SessionSummary] = [:]

    public func summary(of session: String) -> SessionSummary? { sessions.first { $0.id == session } ?? others[session] }

    func model(of session: SessionSummary) -> String? { info?.model(session.model, of: session.backend) ?? session.model }

    func item(_ session: SessionSummary) -> SessionItem {
        SessionItem(
            summary: session, model: model(of: session), machineId: id, computerKeys: computerKeys, machine: name, isReachable: reach.isHopeful,
            undelivered: undelivered[session.id], whoDecides: whoDecides(asking(of: session)))
    }

    /// What a session is has to be known before anything is sent to it. The news say it of one that is on the list, and nothing
    /// of an archived one, so that is asked for again. `again`: also of one that is on the list, where that can be old. Gives what the computer
    /// answered, also where the news know better.
    @discardableResult
    func find(_ session: String, again: Bool = false) async -> SessionSummary? {
        var isListed: Bool { sessions.contains { $0.id == session } }
        guard again || !isListed else { return nil }
        while !Task.isCancelled {
            let asked = hearings
            guard let found = try? await client.session(session) else { return nil }
            guard isOlder(found, asked: asked) else {
                // Something was heard of it meanwhile. It can be an earlier state, and nothing would correct that where no news come.
                if isListed { return found }
                continue
            }
            // Two can be under way, and the earlier answer can come last.
            guard found.lastSeq >= summary(of: session)?.lastSeq ?? 0 else { return found }
            guard isListed else {
                let wasFree = asking(in: session)?.isFree == true
                others[session] = found
                hear(session, asked: asked)
                heardWhoSaysYes(in: session, wasFree: wasFree)
                conversations[session]?.model?.forgetStop()
                return found
            }
            others[session] = found
            put(found, asked: asked)
            try? await store.save([found])
            return found
        }
        return nil
    }

    /// What a session has of a message. `why`: what the computer wrote there as it closed the session without it.
    enum Look: Equatable { case isThere, isNotThere(why: String?), unknown }

    /// First the queue and then the log, because what leaves the queue goes there.
    func look(for message: String, in session: String) async -> Look {
        guard let queue = try? await client.queue(in: session, signatures: false) else { return .unknown }
        if queue.prompts.contains(where: { $0.id == message }) { return .isThere }
        var before: Int64?, isClosed = false, why: String?
        while let page = try? await client.events(of: session, before: before) {
            if page.events.contains(where: { $0.kind == .prompt && MessageLog.id(of: $0) == message }) { return .isThere }
            isClosed = isClosed || page.events.contains { $0.kind == .closed }
            why = why ?? page.events.last { $0.kind == .error }?.payload["message"]?.string
            if page.isFirst { return .isNotThere(why: isClosed ? why : nil) }
            guard let first = page.start, first < before ?? .max else { break }
            before = first
        }
        return .unknown
    }

    // MARK: Who says yes

    /// The newest change of it in the log of each session, of those that were read here.
    private var changes: [String: (seq: Int64, to: SessionSummary.Permissions)] = [:]
    private(set) var wishes: [String: Wish] = [:]
    /// Sessions for which this phone chose who says yes, and no answer came. It lasts until one of them was made to ask after that.
    var lostChoices: Set<String> = []
    /// Those that are being asked for, each with the pause before its next try.
    @ObservationIgnored private var askings: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var pauses: [String: Task<Void, Never>] = [:]
    /// Somebody who comes back after that may not want it any more.
    private static let longestWish = 300.0

    /// The log and the news of a session both say it, each with its number, and the higher one counts. Nil where nothing is known of the session.
    public func asking(in session: String) -> Asking? { summary(of: session).map(asking(of:)) }

    func asking(of session: SessionSummary) -> Asking {
        let change = changes[session.id].flatMap { $0.seq > session.lastSeq ? $0.to : nil }
        return Asking(word: change ?? session.permissions ?? .ask, isSure: isCurrent(session.id))
    }

    /// In a list, where only a session that does not ask says it.
    func whoDecides(in session: String) -> String? { asking(in: session).flatMap(whoDecides) }
    private func whoDecides(_ asking: Asking) -> String? { asking.isFree ? AskingWords.name(asking) : nil }

    /// What archiving stops and starts there, because it has the session ask. Nil where one tap is enough.
    public func archiveNotice(_ session: String) -> String? {
        guard let asking = asking(in: session), asking.isFree else { return nil }
        return AskingWords.archiving(asking, isAnswering: isAnswering(session), starts: startsWhenItAsks(in: session))
    }

    /// What is known of it is what the computer said since the line to it is there. A short break changes nothing.
    private func isCurrent(_ session: String) -> Bool { reach.isHopeful && knowsQuestions && heard[session] ?? -1 >= freshFrom }

    /// It is on the list from before, and what was read since the line is there had nothing of it. Where that is still to be read, it says enough.
    func isLeftOut(_ session: String) -> Bool { reach.isHopeful && knowsQuestions && !isCurrent(session) }

    /// A row of its log says it.
    func noted(_ change: PermissionsChanged, at seq: Int64, in session: String) {
        guard seq > changes[session]?.seq ?? 0 else { return }
        let wasFree = asking(in: session)?.isFree == true
        changes[session] = (seq, change.to)
        heardWhoSaysYes(in: session, wasFree: wasFree)
    }

    /// Where the log has the newest change that is known. Zero where it is not known to have one.
    func lastChange(in session: String) -> Int64 { changes[session]?.seq ?? 0 }

    private func heardWhoSaysYes(in session: String, wasFree: Bool) {
        guard let asking = asking(in: session) else { return }
        if asking.isFree {
            conversations[session]?.model?.rowsAreOver()
            return
        }
        // Not once more: each try makes the open numbers of all phones void.
        if let wish = wishes[session], wish.countsNews, newest(of: session) > wish.after { endWish(session) }
        // What is being read now has the numbers of after that, or the news of it are applied once more when it is there.
        if wasFree, refreshing == nil { numbersAreVoid() }
    }

    private func newest(of session: String) -> Int64 { max(summary(of: session)?.lastSeq ?? 0, changes[session]?.seq ?? 0) }

    /// A session that is made to ask takes the numbers of all open questions with it. With new ones a card stays as it is, and read.
    private func numbersAreVoid() {
        guard !questions.isEmpty else { return }
        Task {
            _ = await refreshing?.value
            await refresh()
        }
    }

    /// Whether an answer runs in a session in which not everything asks. That it waits does not say so: a question can be open between two answers.
    /// But only while one runs the computer does not say when it asks again.
    func isAnswering(_ session: String) -> Bool {
        guard let summary = summary(of: session) else { return false }
        return summary.state == .running || summary.state == .waiting && summary.permissionsUntil == nil
    }

    /// How many messages go out by it when this session is made to ask. After a stop or a failed answer none does, and where nothing asks an answer
    /// that runs goes on, and what stands behind it follows as it would have. Zero also when it is not known.
    func startsWhenItAsks(in session: String) -> Int {
        guard let word = asking(in: session)?.word, word != .ask else { return 0 }
        if let held = queue(in: session, isHeld: true) { return held.heldFor == .asking ? held.count : 0 }
        // The answer is stopped, and that is no Stop of a person's.
        return word == .auto && isAnswering(session) ? queue(in: session, isHeld: false)?.count ?? 0 : 0
    }

    /// Has a session ask, and goes on with that until the computer says that it does, for as long as the app is on screen. One more tap is a try at once.
    public func askAgain(_ session: String) {
        guard !ended, reach != .unpaired else { return }
        if wishes[session] == nil {
            // The first news of a session of which nothing is known can be of before it was free.
            let isKnown = summary(of: session) != nil
            wishes[session] = Wish(after: newest(of: session), since: now, countsNews: isKnown && !lostChoices.contains(session))
        } else { wishes[session]?.since = now }
        pauses[session]?.cancel()
        goOnAsking(session)
    }

    private func endWish(_ session: String) {
        wishes[session] = nil
        pauses[session]?.cancel()
    }

    /// Ends each pause. A request that is under way goes on.
    private func askNow() { pauses.values.forEach { $0.cancel() } }

    private func goOnAsking(_ session: String) {
        guard isOn, askings[session] == nil else { return }
        askings[session] = Task {
            var failures = 0
            while isOn, let wish = wishes[session] {
                let before = unlocks
                do throws(MachineFailure) {
                    let reply = try await client.askAgain(in: session)
                    // Somebody can have tapped anew after another change, and this answer is not to that.
                    if wishes[session]?.after == wish.after {
                        endWish(session)
                        lostChoices.remove(session)
                    }
                    let wasFree = asking(in: session)?.isFree == true
                    await accept(reply) { _ in }
                    // Else the news were first, or this was one try too many, and the numbers are void all the same.
                    if !wasFree { numbersAreVoid() }
                } catch {
                    guard wishes[session]?.after == wish.after else { continue }
                    if case .refused(_, "not_found", _) = error {
                        endWish(session)
                        conversations[session]?.model?.cannotAsk(words(for: error))
                        continue
                    }
                    wishes[session]?.failure = error
                    conversations[session]?.model?.isNotConfirmed()
                    // Whoever unlocked the phone meanwhile does not say so again.
                    if error == .locked, unlocks != before { continue }
                    let pause = Task { [time = environment.backoff.pause(after: error, failures: failures)] in _ = try? await Task.sleep(for: time) }
                    failures += 1
                    pauses[session] = pause
                    await pause.value
                    pauses[session] = nil
                }
            }
            askings[session] = nil
        }
    }

    /// The session as it is after that, or why not. `reason`, `mayAsk` and `onSending` as with a start.
    func choose(
        _ word: SessionSummary.Permissions, whoDecidesIn session: String, reason: String, mayAsk: @escaping @MainActor @Sendable () -> Bool,
        onSending: @escaping @MainActor @Sendable (_ isOut: Bool) -> Void
    ) async -> Result<SessionSummary, MachineFailure> {
        do {
            let reply = try await client.choose(word, whoDecidesIn: session, reason: reason, mayAsk: mayAsk, onSending: onSending)
            // Somebody can have had it ask again by now, and the news have said so already.
            await accept(reply) { _ in }
            return .success(summary(of: session) ?? reply)
        } catch { return .failure(error) }
    }

    /// The same one for as long as someone has it, so that two screens of it are never two connections.
    public func conversation(_ session: String) -> ConversationModel {
        if let known = conversations[session]?.model { return known }
        conversations = conversations.filter { $0.value.model != nil }
        let model = ConversationModel(session: session, machine: self, backoff: environment.backoff)
        conversations[session] = Weak(model: model)
        forgetUnsaved()
        return model
    }

    /// Where a session can start, as far as the computer says it without a look into its areas.
    @discardableResult
    public func loadProjects() async -> Result<ProjectList, MachineFailure> {
        do { return .success(try await client.projectList()) } catch { return .failure(error) }
    }

    func folders(in folder: FolderRef) async -> Result<FolderLevel, MachineFailure> {
        do { return .success(try await client.folders(in: folder)) } catch { return .failure(error) }
    }

    /// Where the person starts first here. What an app cannot read is no star.
    func star() async -> Star? {
        guard let kept = try? await store.star() else { return nil }
        return try? JSONDecoder().decode(Star.self, from: kept)
    }

    /// False when the phone does not keep it.
    func keep(_ star: Star?) async -> Bool {
        do {
            try await store.save(star: star.map { try JSONEncoder().encode($0) })
            return true
        } catch { return false }
    }

    /// The session, or why not. `reason` is what the person confirms. `onSending` is called when the start itself goes out. `word`, `isOneTry` and
    /// `mayAsk` as with the client.
    public func start(
        _ new: NewSession, word: SessionSummary.Permissions = .ask, reason: String, isOneTry: Bool = false, mayAsk: (@MainActor @Sendable () -> Bool)? = nil,
        onSending: @escaping @MainActor @Sendable (_ isOut: Bool) -> Void
    ) async -> Result<SessionSummary, MachineFailure> {
        do {
            let summary = try await client.start(new, word: word, reason: reason, isOneTry: isOneTry, mayAsk: mayAsk, onSending: onSending)
            // The agent can be done by now, and the news have said so already.
            await accept(summary) { _ in }
            return .success(self.summary(of: summary.id) ?? summary)
        } catch {
            return .failure(error)
        }
    }

    public func mark(_ session: String, pinned: Bool? = nil, archived: Bool? = nil) async -> String? {
        do {
            let reply = try await client.mark(session, pinned: pinned, archived: archived)
            await accept(reply) { known in
                if pinned != nil { known.pinned = reply.pinned }
                if archived != nil { known.archived = reply.archived }
            }
            return nil
        } catch { return words(for: error) }
    }

    public func rename(_ session: String, to title: String) async -> String? {
        do {
            let reply = try await client.rename(session, to: title.isEmpty ? nil : title)
            await accept(reply) { $0.title = reply.title }
            return nil
        } catch { return words(for: error) }
    }
}
