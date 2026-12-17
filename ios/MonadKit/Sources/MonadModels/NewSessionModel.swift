import Foundation
import MonadKit
import Observation

/// What a new session will be.
@Observable @MainActor
public final class NewSessionModel {
    public struct ModelItem: Identifiable, Equatable, Sendable {
        public var backend: String
        public var choice: ModelChoice?
        public var name: String
        /// It runs on the computer itself, and costs nothing.
        public var isLocal: Bool
        public var isReady: Bool
        public var id: String { "\(backend) \(choice?.id ?? "")" }
    }

    public var text = ""
    public var machine: MachineModel? {
        didSet { if machine?.id != oldValue?.id { Task { await load() } } }
    }
    /// Nil for a chat without a project.
    public var project: Project?
    public var model: ModelItem? {
        didSet { if let efforts = model?.choice?.efforts, !efforts.contains(effort ?? "") { effort = efforts.last } else if model?.choice?.efforts?.isEmpty ?? true { effort = nil } }
    }
    public var effort: String?
    /// It changes files by itself, always in a copy.
    public var isFix = false
    public var inItsOwnCopy = true
    public private(set) var problem: String?
    public private(set) var isBusy = false

    private let app: AppModel
    /// The same for every try, so that a session is not started twice when an answer is lost.
    private var prompt = NewPrompt(text: "")

    public init(_ app: AppModel, machine: MachineModel? = nil) {
        self.app = app
        self.machine = machine ?? app.machines.first { $0.id == app.filter } ?? app.machines.first { $0.reach.isOnline } ?? app.machines.first
    }

    public var machines: [MachineModel] { app.machines }
    public var projects: [Project] { (machine?.projects ?? []).sorted { ($0.lastSessionAt ?? "", $1.name) > ($1.lastSessionAt ?? "", $0.name) } }

    public var models: [ModelItem] {
        (machine?.info?.backends ?? []).flatMap { backend in
            let isLocal = backend.id.hasPrefix("native:")
            let isReady = [.ready, .unknown].contains(backend.state)
            let choices = backend.models ?? []
            if choices.isEmpty { return [ModelItem(backend: backend.id, choice: nil, name: backend.name, isLocal: isLocal, isReady: isReady)] }
            return choices.map { ModelItem(backend: backend.id, choice: $0, name: $0.name, isLocal: isLocal, isReady: isReady) }
        }
    }

    public func load() async {
        await machine?.loadProjects()
        if machine?.info == nil { await machine?.refresh() }
        if !projects.contains(where: { $0.id == project?.id }) { project = projects.first }
        if !models.contains(where: { $0.id == model?.id }) { model = models.first { $0.isReady } }
    }

    public var canStart: Bool {
        !isBusy && model?.isReady == true && machine?.reach.isOnline == true && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && (!isFix || project != nil)
    }

    /// Asks for a fingerprint, and gives the session that began.
    public func start() async -> SessionItem? {
        guard canStart, let machine, let model else { return nil }
        (isBusy, problem) = (true, nil)
        defer { isBusy = false }
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if prompt.text != text { prompt = NewPrompt(text: text) }
        let new = NewSession(
            projectId: project?.id, backend: model.backend, model: model.choice?.id, effort: effort, mode: isFix ? .fix : .interactive,
            ownCopy: project != nil && (isFix || inItsOwnCopy), prompt: prompt)
        switch await machine.start(new) {
        case .success(let summary): return SessionItem(summary: summary, machineId: machine.id, machine: machine.name, isReachable: true)
        case .failure(let failure):
            problem = Words.of(failure, machine.name)
            return nil
        }
    }
}
