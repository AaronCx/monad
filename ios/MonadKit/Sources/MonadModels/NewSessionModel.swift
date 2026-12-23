import Foundation
import MonadKit
import Observation

/// What a new session will be.
@Observable @MainActor
public final class NewSessionModel {
    public var text = ""
    private var selectedMachine: MachineModel?
    public var machine: MachineModel? {
        get { selectedMachine }
        set {
            guard selectedMachine !== newValue else { return }
            selectedMachine = newValue
            // A folder belongs to its computer, and so does what is said of it there.
            lookup?.cancel()
            listOrder.drop()
            (place, doubt, known, held, order, isSilent, trail) = (nil, nil, nil, nil, [], false, [])
            (star, keptStar, knowsStar, pickerLists) = (nil, nil, false, nil)
            model = nil
            quiet?.cancel()
            (quiet, frozen, tapped, isSeen) = (nil, nil, nil, false)
            lookAgain()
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
    /// Where it starts. Nil until the computer has said what it has or the person has chosen: a chat can be chosen before that. `choose` sets it.
    public internal(set) var place: Place?
    var doubt: Doubt?
    /// Nil until the first answer.
    var known: KnownFolders?
    /// An answer for which it is not the moment.
    @ObservationIgnored var held: ProjectList?
    /// The places of the rows.
    var order: [Place] = []
    /// The last question about the folders had no answer.
    var isSilent = false
    var star: Star?
    /// What the phone has of it.
    @ObservationIgnored var keptStar: Star?
    @ObservationIgnored private var knowsStar = false
    @ObservationIgnored var saving: Task<Void, Never>?
    /// Asks what the lists do not say of the chosen place.
    @ObservationIgnored var lookup: Task<Void, Never>?
    @ObservationIgnored var listOrder = AnswerOrder()
    /// The way through the picker, for the stack of the sheet. A choice ends it.
    public var trail: [FolderPage] = []
    /// What the computer had said when the picker was opened.
    var pickerLists: KnownFolders?

    /// The last call of `load` and the last computer. What was asked for before that ends there.
    @ObservationIgnored private var loading = UUID()
    /// Stays as it was chosen, whatever the computer says of it later. The next one is chosen by the person. Only the app's own first choice can
    /// be made anew (`isOpen`).
    public var model: ModelItem? {
        didSet {
            isOpen = false
            guard model?.id != oldValue?.id else { return }
            let before = harness(of: oldValue)
            lastHarness = model.flatMap { shown.harness(of: $0.backend)?.id }
            // It stays only where the new one has it too, and never for another harness.
            if lastHarness != before || !efforts.contains(effort ?? "") { effort = nil }
        }
    }
    /// That of the model, by its id. A computer that was updated can name another one by now.
    public var harness: String? { harness(of: model) }
    private func harness(of model: ModelItem?) -> String? { model.flatMap { shown.harness(of: $0.backend)?.id ?? lastHarness } }
    /// The one that it was chosen from, for where the computer does not name its backend any more.
    private var lastHarness: String?
    /// Nil is the vendor's own, and then none is sent. A higher one costs more, so only the person takes it.
    public var effort: String? {
        didSet {
            isOpen = false
            if effort == ModelItem.vendorsOwn { effort = nil }
        }
    }
    /// The app chose from an answer that can be from long ago, and an earlier harness is off there. What comes after that one can be of another
    /// provider, and perhaps a paid one. So the choice is made again from each answer, until the person touches any of it, or the computer has
    /// said how things are now.
    private var isOpen = false
    /// The computer has answered twice since the sheet asked it first, so it has looked meanwhile.
    @ObservationIgnored private var isSeen = false
    /// It changes files by itself, always in a copy. Only for a registered folder, like the next one: elsewhere neither counts.
    public var isFix = false
    public var inItsOwnCopy = true
    public private(set) var problem: String?
    /// The problem is the chosen folder, and goes with it.
    @ObservationIgnored private var isOfPlace = false
    public private(set) var isBusy = false

    /// What stood there when the person began to choose. It stands there until that is over, so that no row moves away from under a finger.
    private(set) var frozen: ModelOffer?
    /// Ends the choosing.
    @ObservationIgnored private var quiet: Task<Void, Never>?
    /// The harness that was tapped although it cannot be chosen.
    private var tapped: String?
    /// The reads, for as long as `watch` runs. The next round of them begins when this one is cancelled.
    @ObservationIgnored private var round: Task<Void, Never>?
    /// There is a read to do once the person is not choosing and no start is under way.
    @ObservationIgnored private var isDue = false

    let app: AppModel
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

    // For the screens that know no place yet. They go with these.
    public var projects: [Project] { known?.projects ?? [] }
    /// Nil for a chat, and while nothing is chosen.
    public var project: Project? {
        get { place?.project }
        set { choose(newValue.map(Place.project) ?? .chat) }
    }
    public var projectUnavailable: Bool { project != nil && named == nil }

    // MARK: What it can run on

    /// By the newest answer. What can be started is judged by this one, and never by what stands there from before.
    private var offer: ModelOffer { ModelOffer(machine?.info) }
    /// What stands on the sheet.
    public var shown: ModelOffer { frozen ?? offer }
    /// All of the newest answer in one list, also what cannot be chosen.
    public var models: [ModelItem] { ModelItem.all(in: machine?.info) }
    /// There is no answer yet, and one can come. Why a computer is away is said elsewhere.
    public var isAsking: Bool { machine.map { $0.info == nil && $0.reach.isHopeful } ?? false }

    /// The models of the chosen harness.
    public var modelGroups: [ModelGroup] {
        var groups = shown.harnesses.first { $0.id == harness }?.groups ?? []
        // A harness that named no model when it was chosen can name some by now. What was chosen is none of them, so it stands above them.
        if let model, model.choice == nil, let own = shown.find(model), let index = groups.firstIndex(where: { $0.items.contains { $0.backend == own.backend } }),
            !groups[index].items.contains(where: { $0.id == own.id }) {
            groups[index].items.insert(own, at: 0)
        }
        return groups
    }

    /// The computer cannot say whether the chosen one works, which is said beside it.
    public var isUnchecked: Bool { model.flatMap(shown.find)?.isUnchecked == true }

    /// Those of the chosen model beside "Default".
    public var efforts: [String] { model.map { shown.find($0) ?? $0 }?.efforts ?? [] }
    /// With one that its model has no more, there has to be a "Default" to tap, or nothing could be started for good.
    public var showsEfforts: Bool { !efforts.isEmpty || effort != nil }

    /// The harness of which the sheet says why it cannot be chosen, by its id.
    public var explained: String? { shown.harnesses.first { $0.id == tapped && $0.state == .off }?.id }

    /// The chosen one as the computer has it now. While the sheet is open it can learn the models of a backend that named none, or what else
    /// one of them offers, as from the first session. `model` stays as it was chosen, or the same start would be another request.
    private var chosen: ModelItem? { model.flatMap(offer.find) }
    public var modelUnavailable: Bool { model != nil && chosen == nil }
    /// Where nobody knows what the model has, nothing speaks against an effort.
    private var effortUnavailable: Bool { effort.map { chosen?.choice?.efforts?.contains($0) == false } ?? false }

    /// Why nothing can be started with what is chosen. The app takes no other one by itself: that can be one of another provider.
    public var modelNotice: String? {
        guard let model, let machine else { return nil }
        let name = Exact.shown(chosen?.name ?? model.name)
        if modelUnavailable {
            guard let off = offer.off(model.backend) else { return ModelWords.gone(name, machine.name) }
            return off.hint.map(Exact.shown) ?? ModelWords.off(name, machine.name)
        }
        return effortUnavailable ? ModelWords.effortGone(name) : nil
    }

    /// The first of the computer that can be chosen. One that was not checked is as good as a ready one: the next can be of another provider,
    /// and perhaps a paid one.
    private var firstChoice: ModelItem? { (model == nil || isOpen) && frozen == nil ? offer.harnesses.first { $0.state != .off }?.items.first : nil }
    private func chooseFirst() {
        guard let firstChoice else { return }
        if firstChoice.id != model?.id { model = firstChoice }
        let isOpen = !isSeen && offer.harnesses.first?.state == .off
        // Whoever watches would hear of it each time.
        if isOpen != self.isOpen { self.isOpen = isOpen }
    }

    /// One that cannot be chosen says why, and is looked at: the person may have put it right just now.
    public func choose(harness id: String) {
        guard let one = shown.harnesses.first(where: { $0.id == id }) else { return }
        isOpen = false
        tapped = one.state == .off ? id : nil
        if one.state == .off {
            choosingEnded()
            lookAgain()
        } else if id != harness {
            model = one.items.first
        }
    }

    /// The person is choosing: a touch, a scroll, or VoiceOver on something that can be chosen. It is over 5 s after the last of these.
    /// `stays`: it goes on until the next call, as while VoiceOver is there.
    public func touched(stays: Bool = false) {
        // A scroll says it again and again, and nothing is drawn anew for that.
        if frozen == nil { (frozen, isOpen) = (offer, false) }
        quiet?.cancel()
        quiet = stays ? nil : Task { [weak self, pause = app.environment.pause] in
            await pause(.seconds(5))
            if !Task.isCancelled { self?.choosingEnded() }
        }
    }

    /// At once, as when the person goes on to write.
    public func choosingEnded() {
        quiet?.cancel()
        (quiet, frozen) = (nil, nil)
        takeHeld()
        chooseFirst()
        lookIfDue()
    }

    // MARK: Reading again

    /// Reads what the computer offers, as long as the sheet is on screen: whoever calls this ends it. What is wrong there is often being put
    /// right while somebody waits for it. Each call begins with two reads, so the sheet calls it only while the app is in front, and once more
    /// when it is there again.
    public func watch() async {
        async let first: Void = chooseWhenItCan()
        while !Task.isCancelled {
            let round = Task { await look() }
            self.round = round
            await withTaskCancellationHandler { await round.value } onCancel: { round.cancel() }
        }
        await first
    }

    /// The first answer with something in it can also come with everything else that is read of a computer.
    private func chooseWhenItCan() async {
        for await _ in Observations({ self.firstChoice }) { chooseFirst() }
    }

    /// Now and 2 s later: monadd answers with what it saw last, and looks only then. After that only while nobody can say that the chosen one
    /// can be started.
    private func look() async {
        isDue = false
        var answers = 0
        var pauses: [Duration] = [.seconds(5), .seconds(15)]
        while !Task.isCancelled {
            var isFirst = false
            // An older computer does not say how its harnesses stand, so there is nothing to wait for.
            let isOlder = machine?.info?.supportsHarnesses == false
            if isOlder ? answers == 0 : answers < 2 || chosen?.isUnchecked != false {
                if frozen != nil || isBusy {
                    isDue = true
                } else if await machine?.readOffer() == true {
                    answers += 1
                    isFirst = answers == 1
                    if answers == 2 {
                        isSeen = true
                        chooseFirst()
                        isOpen = false
                    }
                }
            }
            await app.environment.pause(isFirst ? .seconds(2) : pauses.isEmpty ? .seconds(30) : pauses.removeFirst())
        }
    }

    /// Where nobody watches there is no round, and nothing is read.
    private func lookAgain() { round?.cancel() }
    private func lookIfDue() { if isDue { lookAgain() } }

    public func load() async {
        guard let selected = machine else { return }
        let request = UUID()
        loading = request
        if !knowsStar {
            let kept = await selected.star()
            guard machine === selected else { return }
            if !knowsStar { (star, keptStar, knowsStar) = (kept, kept, true) }
        }
        // It says whether there are other folders than the registered ones.
        if selected.info == nil { await selected.refresh() }
        await readFolders()
        guard loading == request, machine === selected, app.machine(selected.id) === selected else { return }
        chooseFirst()
    }

    /// What was wrong with the last place is not said of the next one.
    func placeChosen() {
        if isOfPlace { (problem, isOfPlace) = (unsure.isEmpty ? nil : Self.earlier, false) }
    }

    /// What came when it was not the moment for it.
    private func takeHeld() { if let held { take(held) } }

    public var canStart: Bool {
        guard let machine, app.machine(machine.id) === machine, !machine.isKeyGone, model != nil, !modelUnavailable, !effortUnavailable, named != nil
        else { return false }
        return !isBusy && machine.reach.isOnline && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// Asks for a fingerprint, and gives the session that began.
    public func start() async -> SessionItem? {
        // What stands on the sheet at the tap. The person confirms the words of this one, and the same one is sent.
        guard canStart, let machine, let model, let named else { return nil }
        (isBusy, isOpen, problem, isOfPlace) = (true, false, nil, false)
        defer {
            isBusy = false
            takeHeld()
            lookIfDue()
        }
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        var new = NewSession(
            projectId: named.place.project?.id, folder: named.place.picked?.ref, backend: model.backend, model: model.choice?.id, effort: effort,
            mode: named.isFix ? .fix : .interactive, ownCopy: named.isInCopy, prompt: NewPrompt(text: text))
        if let attempt, attempt.computer == ObjectIdentifier(machine) {
            var retry = new
            retry.prompt.id = attempt.request.prompt.id
            if retry == attempt.request, retry.prompt.text.utf8.elementsEqual(attempt.request.prompt.text.utf8) { new = retry }
        }
        attempt = (ObjectIdentifier(machine), new)
        isSent = false
        switch await machine.start(new, reason: FolderWords.reason(named), onSending: { self.isSent = $0 }) {
        case .success(let summary):
            unsure.remove(new.prompt.id)
            if named.place.picked?.repository == true, summary.needsSignature { machine.openedUnasked.insert(summary.id) }
            return machine.item(summary)
        case .failure(let failure):
            let isRecorded = if case .refused(_, let code, _) = failure {
                ["start_failed", "project_rules_unreadable", "folder_changed", "model_unavailable", "effort_unavailable", "not_writable", "session_closed", "queue_full"].contains(code)
            } else { false }
            let isUnsure = failure.mayHaveRun && isSent && !isRecorded
            // What stands on the sheet was not so any more.
            if case .refused(_, let code, _) = failure, ["model_unavailable", "effort_unavailable", "backend_unavailable", "start_failed"].contains(code) {
                isDue = true
            }
            // It looked at the folder itself, so no list can speak for it after that, and only the person can take it again.
            if case .refused(_, let code, _) = failure, ["project_unavailable", "folder_changed"].contains(code), place?.id == named.place.id {
                (doubt, isOfPlace) = (.unusable, true)
                Task { await readFolders() }
            }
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
