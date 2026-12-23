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
        /// A built-in provider can also send messages to a remote endpoint.
        public var isNative: Bool { backend.hasPrefix("native:") }
        public var isReady: Bool
        public var id: String { "\(backend) \(choice?.id ?? "")" }
    }

    public var text = ""
    private var selectedMachine: MachineModel?
    public var machine: MachineModel? {
        get { selectedMachine }
        set {
            guard selectedMachine !== newValue else { return }
            selectedMachine = newValue
            project = nil
            choseProject = false
            model = nil
            isFix = false
            inItsOwnCopy = true
            loading = UUID()
            problem = unsure.isEmpty ? nil : Self.earlier
            let change = loading
            Task {
                guard loading == change else { return }
                await load()
            }
        }
    }
    /// Nil for a chat without a project.
    public var project: Project? {
        didSet { choseProject = true }
    }
    /// Choosing "No project" is a choice, even while the list is still loading.
    @ObservationIgnored private var choseProject = false
    private var loading: UUID? = UUID()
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
    /// Only an identical request on the same pairing can reuse an id after a lost reply.
    private var attempt: (computer: ObjectIdentifier, request: NewSession)?
    /// The ids of those that may have started a session, although no answer said so. What is written now can be another one.
    private var unsure: Set<String> = []
    /// The start that is under way went out. Before that nothing can have started.
    @ObservationIgnored private var isSent = false
    private static let earlier = "An earlier try may have started a session. Check the list of sessions."

    public init(_ app: AppModel, machine: MachineModel? = nil) {
        self.app = app
        // The sheet awaits the initial load. Only a subsequent computer selection schedules another one.
        selectedMachine = machine ?? app.machines.first { $0.id == app.filter } ?? app.machines.first { $0.reach.isOnline } ?? app.machines.first
    }

    public var machines: [MachineModel] { app.machines }
    public var projects: [Project] { (machine?.projects ?? []).sorted { ($0.lastSessionAt ?? "", $1.name) > ($1.lastSessionAt ?? "", $0.name) } }
    public var projectUnavailable: Bool {
        guard let project else { return false }
        return !projects.contains { $0.id == project.id }
    }

    public var models: [ModelItem] {
        (machine?.info?.backends ?? []).flatMap { backend in
            let isReady = [.ready, .unknown].contains(backend.state)
            let choices = backend.models ?? []
            if choices.isEmpty { return [ModelItem(backend: backend.id, choice: nil, name: backend.name, isReady: isReady)] }
            return choices.map { ModelItem(backend: backend.id, choice: $0, name: $0.name, isReady: isReady) }
        }
    }

    /// The chosen one as the computer has it now. While the sheet is open it can learn the models of a backend that named none, or what else
    /// one of them offers, as from the first session. `model` stays as it was chosen, or the same start would be another request.
    private var chosen: ModelItem? {
        guard let model else { return nil }
        return models.first { $0.id == model.id } ?? (model.choice == nil ? models.first { $0.backend == model.backend } : nil)
    }
    public var modelUnavailable: Bool { model != nil && chosen?.isReady != true }

    public func load() async {
        guard let selected = machine else { return }
        let request = UUID()
        loading = request
        await selected.loadProjects()
        if selected.info == nil { await selected.refresh() }
        guard loading == request, machine === selected, app.machine(selected.id) === selected else { return }
        if !choseProject { project = projects.first }
        if projectUnavailable {
            isFix = false
            inItsOwnCopy = true
        }
        if model == nil { model = models.first { $0.isReady } }
        loading = nil
    }

    public var canStart: Bool {
        guard loading == nil, let machine, app.machine(machine.id) === machine, !machine.isKeyGone, model != nil,
            !modelUnavailable, !projectUnavailable else { return false }
        return !isBusy && machine.reach.isOnline && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && (!isFix || project != nil)
    }

    /// Asks for a fingerprint, and gives the session that began.
    public func start() async -> SessionItem? {
        guard canStart, let machine, let model else { return nil }
        (isBusy, problem) = (true, nil)
        defer { isBusy = false }
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        var new = NewSession(
            projectId: project?.id, backend: model.backend, model: model.choice?.id, effort: effort, mode: isFix ? .fix : .interactive,
            ownCopy: project != nil && (isFix || inItsOwnCopy), prompt: NewPrompt(text: text))
        if let attempt, attempt.computer == ObjectIdentifier(machine) {
            var retry = new
            retry.prompt.id = attempt.request.prompt.id
            if retry == attempt.request, retry.prompt.text.utf8.elementsEqual(attempt.request.prompt.text.utf8) { new = retry }
        }
        attempt = (ObjectIdentifier(machine), new)
        isSent = false
        switch await machine.start(new, onSending: { self.isSent = $0 }) {
        case .success(let summary):
            unsure.remove(new.prompt.id)
            return machine.item(summary)
        case .failure(let failure):
            let isRecorded = if case .refused(_, let code, _) = failure {
                ["start_failed", "project_rules_unreadable", "folder_changed", "model_unavailable", "effort_unavailable", "not_writable", "session_closed", "queue_full"].contains(code)
            } else { false }
            let isUnsure = failure.mayHaveRun && isSent && !isRecorded
            if isRecorded {
                // The computer records these refusals against this id. A deliberate new Start can try again.
                attempt = nil
                unsure.remove(new.prompt.id)
            }
            if isUnsure { unsure.insert(new.prompt.id) }
            problem = words(for: failure, machine, isUnsure: isUnsure)
            return nil
        }
    }

    /// Whoever reads only that this try failed would start a second session beside one that runs.
    private func words(for failure: MachineFailure, _ machine: MachineModel, isUnsure: Bool) -> String {
        let words = machine.words(for: failure)
        if unsure.isEmpty { return words }
        if case .notConfirmed = failure {
            return "Not confirmed. This try was not sent, but an earlier one may have started a session. Check the list of sessions."
        }
        let doubt = isUnsure ? "The session may have started all the same. Check the list of sessions." : Self.earlier
        if failure.isDoubt { return doubt }
        return "\(MachineModel.sentence(words)) \(doubt)"
    }
}
