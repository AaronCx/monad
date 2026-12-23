import MonadKit

/// What stands on the sheet where the model of a session is chosen, by what the computer said last of it.
struct SessionOffer: Equatable {
    /// One, without a title, today. Its first row can be one that says what runs now and cannot be chosen.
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

    var showsEfforts: Bool { !efforts.isEmpty || effortsNote != nil || canChooseDefault && markedEffort != nil }

    init(_ options: SessionOptions, on backend: String, info: MachineInfo?) {
        // An id of monad's own loop names the model as well, and the rows have to stay the same ones when that changes.
        let place = String(backend.prefix { $0 != "/" })
        var rows = options.models.map { ModelItem($0, on: place) }
        let listed: [String]?
        let marked: ModelItem
        if let model = options.model {
            let present = options.models.first { $0.id == model }
            let gone = ModelChoice(id: model, name: info?.model(model, of: backend) ?? model, description: ModelWords.notOffered, efforts: [])
            marked = ModelItem(present ?? gone, on: place, isReady: present != nil)
            listed = (present ?? gone).efforts
        } else {
            let harness = info?.harness(of: backend)?.name ?? info?.backend(backend) ?? backend
            marked = ModelItem(backend: place, choice: nil, name: ModelWords.runsItsOwn(harness), note: nil, isReady: false, isUnchecked: false)
            // Any will do that one of them has: nobody knows which one runs.
            listed = options.models.flatMap { $0.efforts ?? [] }.reduce(into: []) { if !$0.contains($1) { $0.append($1) } }
        }
        if !marked.isReady { rows.insert(marked, at: 0) }
        groups = [ModelGroup(id: place, items: rows)]
        markedModel = marked.id
        efforts = (listed ?? []).compactMap(ModelItem.unlessOwn)
        markedEffort = ModelItem.unlessOwn(options.effort)
        canChooseDefault = listed?.contains(ModelItem.vendorsOwn) == true
        effortsNote = listed == nil && !marked.isNative ? ModelWords.effortsNotKnown : nil
    }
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
