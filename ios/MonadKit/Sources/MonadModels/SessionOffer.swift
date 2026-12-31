import MonadKit

/// What stands on the sheet where the model of a session is chosen, by what the computer said last of it.
struct SessionOffer: Equatable {
    /// One for each provider where the chat can go to any of them, and one for each sentence of who gets it where the model decides that. Else it is
    /// one, without a title, and its first row can be one that says what runs now and cannot be chosen.
    let groups: [ModelGroup]
    /// The id of a row.
    let markedModel: String
    /// Those that can be chosen beside "Default".
    let efforts: [String]
    /// Nil is "Default". It is not always among those above: a model can lose one, or nobody knows them.
    let markedEffort: String?
    /// The computer takes only what its list names, and not every list names the vendor's own.
    let canChooseDefault: Bool
    /// What stands there instead of efforts.
    let effortsNote: String?
    /// Below the models: why there are no others.
    let modelsNote: String?

    var showsEfforts: Bool { !efforts.isEmpty || effortsNote != nil || canChooseDefault && markedEffort != nil }

    /// `machine`: the name that the app has for the computer, where that is not its own.
    init(_ options: SessionOptions, on backend: String, info: MachineInfo?, machine: String? = nil) {
        let modelDecides = MachineInfo.Backend.modelDecides(backend, options.models)
        modelsNote = modelDecides ? ModelWords.staysWithWhoGetsIt : info.flatMap { Self.note(for: backend, $0) }
        if let info, info.canChangeProvider(on: backend) {
            let loop = (info.backends ?? []).filter { $0.id == "native" || ModelItem.isNative($0.id) }
            groups = ModelGroup.byProvider(loop, own: options.own ?? [], present: backend, on: machine ?? info.name)
            // Two providers can have a model of the same name.
            markedModel = groups.flatMap(\.items).first { $0.backend == backend }?.id ?? ""
            (efforts, markedEffort, canChooseDefault, effortsNote) = ([], nil, false, nil)
            return
        }
        // An id of monad's own loop names the model as well, and the rows have to stay the same ones when that changes.
        let place = ModelItem.isNative(backend) ? String(backend.prefix { $0 != "/" }) : backend
        // Of a chat on a local model in Claude Code the computer names that one also while it takes no choice of it.
        let models = info?.isMissing(backend) == true ? [] : options.models
        var rows = models.map {
            var row = ModelItem($0, on: place)
            row.saysWhoGetsIt = modelDecides
            return row
        }
        let listed: [String]?
        let marked: ModelItem
        if let model = options.model {
            let present = models.first { $0.id == model }
            let note = ModelItem.isLocal(backend) ? ModelWords.localNotOffered : ModelWords.notOffered
            let gone = ModelChoice(id: model, name: info?.model(model, of: backend) ?? model, description: note, efforts: [])
            marked = ModelItem(present ?? gone, on: place, isReady: present != nil)
            listed = (present ?? gone).efforts
        } else {
            let harness = info?.harness(of: backend)?.name ?? info?.backend(backend) ?? backend
            marked = ModelItem(backend: place, choice: nil, name: ModelWords.runsItsOwn(harness), note: nil, isReady: false, isUnchecked: false)
            // Any will do that one of them has: nobody knows which one runs.
            listed = models.flatMap { $0.efforts ?? [] }.reduce(into: []) { if !$0.contains($1) { $0.append($1) } }
        }
        if !marked.isReady { rows.insert(marked, at: 0) }
        groups = modelDecides ? ModelGroup.bySentence(rows, off: [], of: place) : [ModelGroup(id: place, items: rows)]
        markedModel = marked.id
        efforts = (listed ?? []).compactMap(ModelItem.unlessOwn)
        markedEffort = ModelItem.unlessOwn(options.effort)
        canChooseDefault = listed?.contains(ModelItem.vendorsOwn) == true
        // Of one that the list lacks the computer does not say when they come.
        effortsNote = listed == nil && !marked.isNative && !modelDecides ? ModelWords.effortsNotKnown : nil
    }

    private static func note(for backend: String, _ info: MachineInfo) -> String? {
        guard info.supportsProviders else { return nil }
        if MachineInfo.keepsItsModel(backend) { return ModelWords.keepsItsModel }
        if ModelItem.isNative(backend) { return nil }
        guard let own = info.harness(of: backend) else { return nil }
        let hasAnother = info.backends?.contains { $0.canBeChosen && info.harness(of: $0.id).map { $0.id != own.id } == true }
        return hasAnother == true ? ModelWords.runsOnlyThese(own.name) : nil
    }
}

extension MachineInfo {
    /// Whether a chat on this can never have another model: a local one in Claude Code, and one of monad's own loop with an address of its own.
    static func keepsItsModel(_ backend: String) -> Bool { ModelItem.isLocal(backend) || LoopModel(backend)?.hasAddress == true }
    /// Whether a chat on this can go to a model of any provider.
    func canChangeProvider(on backend: String) -> Bool { ModelItem.isNative(backend) && canAgree(on: backend) }
    /// Whether a person can agree in the chat to who gets it, by naming its model. A local model in Claude Code stays with that one.
    func canAgree(on backend: String) -> Bool { supportsProviders && LoopModel(backend)?.hasAddress == false }
    /// Whether a chat on this is on a local model in Claude Code that the list does not have now, as while its server is off. It can have no other one,
    /// and the computer takes no choice of this one then.
    func isMissing(_ backend: String) -> Bool { ModelItem.isLocal(backend) && backends?.entry(backend) == nil }
}

/// The model and effort of the next message, as the computer goes by them: for it no effort is another one than the vendor's own by its name.
struct RunsOn: Equatable {
    var model, effort: String?
}

extension SessionSummary {
    var runsOn: RunsOn { RunsOn(model: model, effort: effort) }
}

extension SessionOptions {
    var runsOn: RunsOn { RunsOn(model: model, effort: effort) }

    /// Whether the next message runs on that already. The present model named once more drops an effort that it has lost.
    func has(_ change: ChangeOptions) -> Bool {
        guard (change.model ?? model) == model else { return false }
        let now = ModelItem.unlessOwn(effort)
        if let effort = change.effort { return ModelItem.unlessOwn(effort) == now }
        guard let now, let model = change.model, let listed = models.first(where: { $0.id == model })?.efforts else { return true }
        return listed.contains(now)
    }
}
