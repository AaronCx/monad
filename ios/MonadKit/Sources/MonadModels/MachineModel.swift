import Foundation
import MonadKit
import Observation

/// A question, with its card read.
public struct QuestionItem: Identifiable, Equatable, Sendable {
    public var question: Question
    /// Nil when this version of the app cannot read it.
    public var card: QuestionCard?
    public var machineId: String
    public var machine: String
    public var session: String

    /// The same key can be on two computers.
    public var id: String { "\(machineId) \(question.key)" }
}

/// One computer: whether it can be reached, its sessions and its open questions, as they change.
@Observable @MainActor
public final class MachineModel: Identifiable {
    public enum Reach: Equatable, Sendable {
        case connecting
        case online
        /// Since when, as far as this phone knows, and why.
        case off(since: Date?, MachineFailure)
        case unpaired

        public var isOnline: Bool { self == .online }
        /// Nothing speaks against it.
        public var isHopeful: Bool { self == .online || self == .connecting }
    }

    public let id: String
    public private(set) var name: String
    public private(set) var reach = Reach.connecting
    /// Newest first.
    public private(set) var sessions: [SessionSummary] = []
    public private(set) var questions: [Question] = []
    /// What is there that this version of the app cannot read.
    public private(set) var unreadable = 0
    public private(set) var info: MachineInfo?
    public private(set) var projects: [Project] = []
    public private(set) var hasMore = false

    public let client: MachineClient
    let store: MachineStore
    private let environment: AppEnvironment
    private let transport: any Transport
    @ObservationIgnored private var loop: Task<Void, Never>?
    @ObservationIgnored private var losing: Task<Void, Never>?
    @ObservationIgnored private var lastFailure: MachineFailure?
    @ObservationIgnored private var stream: ReconnectingStream<ContinuousClock>?
    @ObservationIgnored private var next: String?
    @ObservationIgnored private var lastSeen: Date?
    /// A view asks for one while it is drawn, so it must not be told when they change.
    @ObservationIgnored private var conversations: [String: Weak] = [:]
    private struct Weak { weak var model: ConversationModel? }

    init?(_ saved: SavedMachine, store: MachineStore, environment: AppEnvironment) {
        guard let key = try? environment.key(saved.key) else { return nil }
        let transport = environment.transport()
        guard let client = MachineClient(saved.credentials, key: key, transport: transport) else { return nil }
        id = saved.credentials.machineId
        name = saved.name
        self.client = client
        self.store = store
        self.transport = transport
        self.environment = environment
    }

    // MARK: Staying in touch

    /// Shows what the phone has, and then what the computer says, for as long as the app is on screen.
    public func start() {
        guard loop == nil else { return }
        loop = Task { await run() }
    }

    public func stop() async {
        let loop = loop
        self.loop = nil
        loop?.cancel()
        losing?.cancel()
        losing = nil
        await stream?.stop()
        await loop?.value
    }

    public func networkChanged() async {
        await stream?.retryNow()
        for conversation in conversations.values { await conversation.model?.networkChanged() }
    }

    func close() async {
        await stop()
        (transport as? NetworkTransport)?.close()
    }

    private func run() async {
        if sessions.isEmpty, let known = try? await store.sessions() { sessions = known.filter { !$0.archived } }
        let stream = ReconnectingStream(after: nil, clock: ContinuousClock(), backoff: environment.backoff) { [client] _ in try await client.openMachineStream() }
        self.stream = stream
        if Task.isCancelled { return }
        await stream.start()
        for await item in stream.items {
            if Task.isCancelled { break }
            switch item {
            case .opened:
                // What changes while this is read waits in the stream, so it is applied after.
                await refresh()
            case .event(let event):
                guard let event = try? MachineEvent(event) else { continue }
                await take(event)
            case .lost(let failure, _): lose(failure)
            case .ended(let failure): lose(failure)
            }
        }
    }

    private func lose(_ failure: MachineFailure) {
        lastFailure = failure
        if failure == .unpaired {
            losing?.cancel()
            losing = nil
            reach = .unpaired
        } else if reach.isHopeful {
            // Most breaks are over before anyone has to know. It counts from the first try that failed.
            reach = .connecting
            if losing != nil { return }
            losing = Task { [patience = environment.patience] in
                try? await Task.sleep(for: patience)
                if Task.isCancelled { return }
                losing = nil
                if let lastFailure { reach = .off(since: lastSeen, lastFailure) }
            }
        } else {
            reach = .off(since: lastSeen, failure)
        }
    }

    private func found() {
        losing?.cancel()
        losing = nil
        (reach, lastSeen) = (.online, environment.now())
    }

    /// Everything anew.
    public func refresh() async {
        do {
            info = try await client.machine()
            let page = try await client.sessions()
            let list = try await client.questions()
            (next, hasMore) = (page.next, page.next != nil)
            // What is on later pages stays as it was.
            let oldest = page.next == nil ? nil : page.sessions.last?.lastActiveAt
            let ids = Set(page.sessions.map(\.id))
            sessions = sorted(page.sessions + sessions.filter { known in oldest.map { known.lastActiveAt < $0 } ?? false && !ids.contains(known.id) })
            (questions, unreadable) = (list.questions.sorted { $0.seq < $1.seq }, page.unreadable + list.unreadable)
            found()
            try? await store.save(page.sessions)
        } catch {
            if !Task.isCancelled { lose(error) }
        }
    }

    public func loadMore() async {
        guard let cursor = next, let page = try? await client.sessions(after: cursor) else { return }
        (next, hasMore) = (page.next, page.next != nil)
        page.sessions.forEach(put)
        try? await store.save(page.sessions)
    }

    private func take(_ event: MachineEvent) async {
        found()
        switch event {
        case .hello(let machineId):
            if machineId != id { lose(.unpaired) }
        case .session(let summary):
            put(summary)
            try? await store.save([summary])
        case .sessionGone(let id):
            sessions.removeAll { $0.id == id }
            questions.removeAll { $0.sessionId == id }
            if conversations[id]?.model == nil { try? await store.forget(session: id) }
        case .question(let question):
            questions.removeAll { $0.key == question.key }
            questions.append(question)
            questions.sort { $0.seq < $1.seq }
        case .questionSettled(let key, let by):
            settle(key, by: by)
        case .other:
            break
        }
    }

    private func put(_ summary: SessionSummary) {
        var all = sessions.filter { $0.id != summary.id }
        if !summary.archived { all.append(summary) }
        sessions = sorted(all)
    }

    private func sorted(_ sessions: [SessionSummary]) -> [SessionSummary] {
        sessions.filter { !$0.archived }.sorted { ($0.pinned ? 1 : 0, $0.lastActiveAt, $0.id) > ($1.pinned ? 1 : 0, $1.lastActiveAt, $1.id) }
    }

    // MARK: Questions

    public var questionItems: [QuestionItem] {
        questions.map { question in
            QuestionItem(
                question: question, card: try? question.readCard(), machineId: id, machine: name,
                session: question.sessionTitle ?? sessions.first { $0.id == question.sessionId }?.title ?? "A session")
        }
    }

    /// What became of the last questions: for a card that goes away without this phone having answered.
    public private(set) var settledBy: [String: String] = [:]

    private func settle(_ key: String, by: String?) {
        guard questions.contains(where: { $0.key == key }) else { return }
        questions.removeAll { $0.key == key }
        if let by { settledBy[key] = by }
    }

    /// Says yes or no to what is on the card. Nil when it went through, or why not.
    public func answer(_ item: QuestionItem, yes: Bool, note: String? = nil) async -> String? {
        guard let choice = yes ? item.card?.allowOnce : item.card?.reject else { return "This question has to be answered on \(name)." }
        do {
            let receipt = try await client.answer(item.question, with: choice, note: note)
            settle(item.question.key, by: receipt.accepted ? nil : receipt.by)
            if receipt.accepted { return nil }
            return "It was answered already\(receipt.by.map { $0 == "computer" ? " on \(name)" : " by \($0)" } ?? "")."
        } catch {
            // Someone may have answered meanwhile, and then the question is another one or gone.
            if case .refused = error { await refresh() }
            return Words.of(error, name)
        }
    }

    // MARK: Sessions

    public func summary(of session: String) -> SessionSummary? { sessions.first { $0.id == session } }

    /// The same one for as long as someone has it, so that two screens of it are never two connections.
    public func conversation(_ session: String) -> ConversationModel {
        if let known = conversations[session]?.model { return known }
        conversations = conversations.filter { $0.value.model != nil }
        let model = ConversationModel(session: session, machine: self, backoff: environment.backoff)
        conversations[session] = Weak(model: model)
        return model
    }

    public func loadProjects() async {
        if let found = try? await client.projects() { projects = found }
    }

    /// Nil, or why not.
    public func start(_ new: NewSession) async -> Result<SessionSummary, MachineFailure> {
        do {
            let summary = try await client.start(new)
            put(summary)
            return .success(summary)
        } catch {
            return .failure(error)
        }
    }

    public func mark(_ session: String, pinned: Bool? = nil, archived: Bool? = nil) async -> String? {
        do {
            put(try await client.mark(session, pinned: pinned, archived: archived))
            return nil
        } catch { return Words.of(error, name) }
    }

    public func rename(_ session: String, to title: String) async -> String? {
        do {
            put(try await client.rename(session, to: title.isEmpty ? nil : title))
            return nil
        } catch { return Words.of(error, name) }
    }
}
