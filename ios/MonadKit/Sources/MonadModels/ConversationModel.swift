import Foundation
import MonadKit
import Observation

/// One conversation on screen.
@Observable @MainActor
public final class ConversationModel: Identifiable {
    /// A message that is not in the log yet.
    public struct Outgoing: Identifiable, Equatable, Codable, Sendable {
        public enum State: Equatable, Codable, Sendable {
            case sending
            /// On the computer, and any moment in the conversation.
            case sent
            /// On the computer, until the turn ends.
            case queued
            case failed(String)
        }

        public var prompt: NewPrompt
        public var state: State
        public var id: String { prompt.id }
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

    public private(set) var items: [ConversationItem] = []
    public private(set) var link = Link.connecting
    /// Nothing is known yet, not even an old copy.
    public private(set) var isEmpty = true
    public private(set) var isAtStart = false
    public private(set) var isAtEnd = true
    public private(set) var context: ContextUse?
    public private(set) var commands: [SlashCommand] = []
    public private(set) var outbox: [Outgoing] = [] {
        didSet { if outbox != oldValue { keepOutbox() } }
    }
    public private(set) var options: SessionOptions?
    public private(set) var problem: String?
    /// What is written and not sent. It survives the end of the app.
    public var draft = "" {
        didSet { if draft != oldValue, isDraftLoaded { keepDraft() } }
    }

    private let backoff: Backoff
    private let renderer = Renderer()
    @ObservationIgnored private var window = TranscriptWindow()
    @ObservationIgnored private var rendered: [Int64: ConversationItem] = [:]
    @ObservationIgnored private var feed: SessionFeed<ContinuousClock>?
    @ObservationIgnored private var loop: Task<Void, Never>?
    @ObservationIgnored private var keeping: Task<Void, Never>?
    @ObservationIgnored private var isDraftLoaded = false
    /// A message that was taken back and may have arrived all the same. Sent again unchanged, it is the same message.
    @ObservationIgnored private var taken: NewPrompt?
    @ObservationIgnored private var isEnded = false
    @ObservationIgnored private var isLoadingOlder = false
    /// How many screens show it. When the phone is folded or unfolded, the new one is there before the old one goes.
    @ObservationIgnored private var screens = 0

    init(session: String, machine: MachineModel, backoff: Backoff) {
        self.session = session
        self.machine = machine
        self.backoff = backoff
    }

    public var summary: SessionSummary? { machine.summary(of: session) }
    /// None while the computer is out of reach: they could not be answered.
    public var questions: [QuestionItem] { machine.reach.isHopeful ? machine.questionItems.filter { $0.question.sessionId == session } : [] }

    /// A message can be sent: it goes out now, or when the turn ends.
    public var isWorking: Bool { [.running, .waiting].contains(summary?.state) }
    /// A message alone can change files there, so it is signed.
    public var isSigned: Bool { summary?.mode == .fix }

    // MARK: On screen

    /// Each `open` goes with a `close`.
    public func open() async {
        screens += 1
        guard loop == nil else { return }
        if !isDraftLoaded {
            let kept = (try? await machine.store.draft(for: session)) ?? ""
            let sent = (try? await machine.store.outbox(for: session)).flatMap { try? JSONDecoder().decode([Outgoing].self, from: $0) } ?? []
            if !isDraftLoaded {
                if draft.isEmpty { draft = kept }
                // What was on its way when the app ended may have arrived or not.
                outbox = sent.map { $0.state == .queued ? $0 : Outgoing(prompt: $0.prompt, state: .failed(Self.unsure)) } + outbox
                isDraftLoaded = true
            }
        }
        await machine.find(session)
        guard loop == nil, screens > 0, !isEnded else { return }
        let feed = SessionFeed(session: session, source: machine.client, store: machine.store, clock: ContinuousClock(), backoff: backoff)
        self.feed = feed
        loop = Task {
            await feed.start()
            for await news in feed.news { await take(news) }
        }
    }

    public func close() async {
        screens = max(0, screens - 1)
        guard screens == 0 else { return }
        let feed = feed
        (self.feed, loop) = (nil, nil)
        await feed?.stop()
        link = .connecting
    }

    /// Its computer is gone from this phone, or is another one now.
    func end() async {
        isEnded = true
        screens = 0
        keeping?.cancel()
        if isDraftLoaded { try? await machine.store.save(draft: draft, for: session) }
        await close()
    }

    func networkChanged() async {
        await feed?.retryNow()
        await machine.find(session)
    }

    private static let unsure = "Not sure whether it arrived."
    /// A message cannot go out before it is known whether it has to be signed.
    public var canSend: Bool { summary != nil && !(isSigned && machine.isKeyGone) }

    private func take(_ news: SessionFeed<ContinuousClock>.News) async {
        switch news {
        case .reset(let rows):
            let items = await renderer.render(Array(rows.suffix(window.limit)))
            window = TranscriptWindow(newest: rows)
            rendered = Dictionary(uniqueKeysWithValues: items.map { ($0.id, $0) })
            show()
            arrived(rows)
            isEmpty = false
            isAtStart = (try? await machine.store.place(of: session)?.hasStart) ?? false
        case .rows(let rows):
            let items = await renderer.render(rows)
            window.update(rows)
            for item in items { rendered[item.id] = item }
            show()
            arrived(rows)
        case .context(let now): context = now
        case .commands(let now): commands = now
        case .connected:
            link = .live
            problem = nil
        case .disconnected(let failure, _): link = .lost(Words.of(failure, machine.name))
        case .ended(let failure): link = .ended(Words.of(failure, machine.name))
        }
    }

    private func show() {
        let now = window.rows.compactMap { rendered[$0.position] }
        rendered = Dictionary(uniqueKeysWithValues: now.map { ($0.id, $0) })
        items = now
        isAtEnd = window.isAtEnd
    }

    /// Rows before the first one. The screen asks when one gets near it. Rows at the end go for them when there are many, so
    /// for someone who is at the end only as many come as a screen may need to be full.
    public func loadOlder(isAtTheEnd: Bool = false) async {
        guard let feed, let first = window.rows.first?.position, !isAtStart, !isLoadingOlder, !isAtTheEnd || window.rows.count < 40 else { return }
        isLoadingOlder = true
        defer { isLoadingOlder = false }
        do {
            let older = try await feed.older(than: first)
            let items = await renderer.render(older.rows)
            // The window can be another one by now.
            guard window.rows.first?.position == first else { return }
            if older.rows.isEmpty { isAtStart = true }
            window.extend(withOlder: older.rows, insteadOf: older.gone)
            for item in items { rendered[item.id] = item }
            show()
        } catch let failure as MachineFailure {
            problem = Words.of(failure, machine.name)
        } catch {}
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
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, canSend else { return }
        let prompt = taken?.text == text ? taken! : NewPrompt(text: text)
        taken = nil
        outbox.append(Outgoing(prompt: prompt, state: .sending))
        draft = ""
        await deliver(prompt)
    }

    /// The same message, with the same id: if it did arrive, it is not said twice.
    public func sendAgain(_ id: String) async {
        guard let one = outbox.first(where: { $0.id == id }) else { return }
        set(.sending, of: id)
        await deliver(one.prompt)
    }

    /// Takes a message back. Its text is in the field again, unless something else is there.
    public func takeBack(_ id: String) async {
        guard let one = outbox.first(where: { $0.id == id }) else { return }
        if one.state == .queued {
            do { try await machine.client.withdraw(prompt: id, from: session) } catch MachineFailure.refused(404, _, _) {
                // It waits there no more: it went out, or the computer lost it.
                set(.failed(Self.unsure), of: id)
                return
            } catch {
                problem = Words.of(error, machine.name)
                return
            }
        }
        outbox.removeAll { $0.id == id }
        if one.state != .queued { taken = one.prompt }
        if draft.isEmpty { draft = one.prompt.text }
    }

    private func deliver(_ prompt: NewPrompt) async {
        do {
            let receipt = try await machine.client.send(prompt, to: session, isSigned: isSigned)
            // It can be in the log already.
            set(receipt.state == .queued ? .queued : .sent, of: prompt.id)
            // It can be in the conversation already, when it is the same message once more.
            arrived(window.rows)
        } catch {
            if case .unreachable = error { set(.failed("\(Self.unsure) \(Words.of(error, machine.name))"), of: prompt.id) } else { set(.failed(Words.of(error, machine.name)), of: prompt.id) }
        }
    }

    private func set(_ state: Outgoing.State, of id: String) {
        guard let index = outbox.firstIndex(where: { $0.id == id }) else { return }
        outbox[index].state = state
    }

    private func arrived(_ rows: [TranscriptRow]) {
        let said = Set(rows.compactMap { row in if case .prompt(_, let id) = row.content { id } else { nil } })
        outbox.removeAll { said.contains($0.id) }
    }

    /// Not with every letter.
    private func keepDraft() {
        keeping?.cancel()
        keeping = Task { [draft, session, store = machine.store] in
            try? await Task.sleep(for: .milliseconds(300))
            if !Task.isCancelled { try? await store.save(draft: draft, for: session) }
        }
    }

    /// At once, because leaving a conversation must not lose a message.
    private func keepOutbox() {
        guard isDraftLoaded else { return }
        let data = outbox.isEmpty ? nil : try? JSONEncoder().encode(outbox)
        Task { [session, store = machine.store] in try? await store.save(outbox: data, for: session) }
    }

    public func stop() async {
        do { try await machine.client.cancel(session) } catch { problem = Words.of(error, machine.name) }
    }

    public func loadOptions() async {
        if let found = try? await machine.client.options(of: session) { options = found }
    }

    public func choose(model: String? = nil, effort: String? = nil) async {
        do { options = try await machine.client.choose(model: model, effort: effort, in: session) } catch { problem = Words.of(error, machine.name) }
    }
}
