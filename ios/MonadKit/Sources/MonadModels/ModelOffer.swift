import MonadKit

/// What a session can be started on or changed to: a model, or a harness that names none yet and runs its own.
public struct ModelItem: Identifiable, Equatable, Sendable {
    public var backend: String
    /// Nil for the harness's own.
    public var choice: ModelChoice?
    public var name: String
    /// Below the name: what the vendor says of the model, for `Exact.shown`, or what the app says of a harness that names none.
    public var note: String?
    public var isReady: Bool
    /// The computer cannot say whether it works. It can be chosen all the same.
    public var isUnchecked: Bool
    /// A built-in provider can also send messages to a remote endpoint.
    public var isNative: Bool { Self.isNative(backend) }
    static func isNative(_ backend: String) -> Bool { backend.hasPrefix("native:") }
    public var id: String { "\(backend) \(choice?.id ?? "")" }

    /// Claude Code has a value for the vendor's own effort in its lists, and that is what no effort at all means too.
    public static let vendorsOwn = "default"
    static func unlessOwn(_ effort: String?) -> String? { effort == vendorsOwn ? nil : effort }
    /// Those that can be chosen beside "Default".
    public var efforts: [String] { (choice?.efforts ?? []).compactMap(Self.unlessOwn) }

    /// All of a computer in its order, also those that cannot be chosen now.
    static func all(in info: MachineInfo?) -> [ModelItem] { info.map { info in (info.backends ?? []).flatMap { all(of: $0, on: info) } } ?? [] }

    fileprivate static func all(of entry: MachineInfo.Backend, on info: MachineInfo) -> [ModelItem] {
        let isReady = entry.state.canBeChosen
        // A computer without harness-v1 says it of Claude always, so there it means nothing.
        let isUnchecked = entry.state == .unknown && info.supportsHarnesses
        guard let choices = entry.models, !choices.isEmpty else {
            return [
                ModelItem(
                    backend: entry.id, choice: nil, name: entry.name, note: isReady ? ModelWords.ownModel : nil, isReady: isReady, isUnchecked: isUnchecked)
            ]
        }
        return choices.map { ModelItem($0, on: entry.id, isReady: isReady, isUnchecked: isUnchecked) }
    }
}

extension ModelItem {
    /// One that the computer names.
    init(_ choice: ModelChoice, on backend: String, isReady: Bool = true, isUnchecked: Bool = false) {
        let note = choice.description.flatMap { $0.isEmpty ? nil : $0 }
        self.init(backend: backend, choice: choice, name: choice.name, note: note, isReady: isReady, isUnchecked: isUnchecked)
    }
}

/// Models that stand together. Without a title they are all that there are.
public struct ModelGroup: Identifiable, Equatable, Sendable {
    public var id: String
    public var title: String?
    public var items: [ModelItem]
}

/// What a computer offers for a session, as its last answer had it, in the computer's order.
public struct ModelOffer: Equatable, Sendable {
    public enum State: Sendable { case ready, unchecked, off }

    /// An entry on which nothing can be started now: a harness that is not signed in, a server that is silent, a model without its key.
    public struct Off: Identifiable, Equatable, Sendable {
        /// The backend.
        public var id: String
        public var name: String
        /// Why, and what to do, in the computer's words. They are plain text for `Exact.shown`, with nothing to tap.
        public var hint: String?
    }

    public struct Harness: Identifiable, Equatable, Sendable {
        public var id: String
        public var name: String
        /// As its best entry stands.
        public var state: State
        /// Only what can be chosen. None where nothing can.
        public var groups: [ModelGroup]
        /// What of it does not work, also in one that does.
        public var off: [Off]

        var items: [ModelItem] { groups.flatMap(\.items) }
    }

    public private(set) var harnesses: [Harness] = []
    /// The computer said something, and nothing of it can start a session.
    public private(set) var noneWorks = false
    /// Whether there is a harness to choose or one to say something about. A computer without harness-v1 names none, so all that it has is in
    /// one without a name.
    public private(set) var showsHarnesses = false

    public init(_ info: MachineInfo?) {
        guard let info else { return }
        var found: [(id: String, name: String, entries: [MachineInfo.Backend])] = []
        for entry in info.backends ?? [] {
            let known = info.harness(of: entry.id)
            let (id, name) = info.supportsHarnesses ? (known?.id ?? entry.id, known?.name ?? entry.name) : ("", "")
            if let index = found.firstIndex(where: { $0.id == id }) { found[index].entries.append(entry) } else { found.append((id, name, [entry])) }
        }
        harnesses = found.map { id, name, entries in
            let items = entries.filter(\.state.canBeChosen).flatMap { ModelItem.all(of: $0, on: info) }
            return Harness(
                id: id, name: name, state: items.isEmpty ? .off : items.contains { !$0.isUnchecked } ? .ready : .unchecked,
                groups: items.isEmpty ? [] : [ModelGroup(id: id, items: items)],
                off: entries.filter { !$0.state.canBeChosen }.map { Off(id: $0.id, name: $0.name, hint: $0.hint) })
        }
        noneWorks = harnesses.allSatisfy { $0.state == .off }
        showsHarnesses = info.supportsHarnesses && (harnesses.count > 1 || harnesses.contains { $0.state == .off })
    }

    /// A model that was chosen from an earlier answer, as this one has it. Nil where nothing can be started on it now.
    func find(_ model: ModelItem) -> ModelItem? {
        let items = harnesses.flatMap(\.items)
        if let same = items.first(where: { $0.id == model.id }) { return same }
        // Its harness named no model then and names some now, as from the first session. It has its own all the same.
        guard model.choice == nil, var own = items.first(where: { $0.backend == model.backend }) else { return nil }
        (own.choice, own.name, own.note) = (nil, model.name, ModelWords.ownModelOfSeveral)
        return own
    }

    func off(_ backend: String) -> Off? { harnesses.flatMap(\.off).first { $0.id == backend } }

    func harness(of backend: String) -> Harness? {
        harnesses.first { one in one.items.contains { $0.backend == backend } || one.off.contains { $0.id == backend } }
    }
}
