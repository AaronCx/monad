import MonadKit
import Observation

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
    /// Who gets a chat on it. Nil where the computer does not say it, and for Claude Code on its own models.
    public var provider: MachineInfo.Provider?
    /// Only the chat that ran on it can go back to it.
    public var isOwn = false
    /// Who gets the chat depends on the model alone, and `note` says it, the title of its group. The app marks no such model by itself.
    public var saysWhoGetsIt = false
    /// A built-in provider can also send messages to a remote endpoint.
    public var isNative: Bool { Self.isNative(backend) }
    static func isNative(_ backend: String) -> Bool { backend.hasPrefix("native:") }
    /// Claude Code on a local model, in the place of Claude.
    static func isLocal(_ backend: String) -> Bool { backend.hasPrefix("claude-local:") }
    public var id: String { "\(backend) \(choice?.id ?? "")" }

    /// Claude Code has a value for the vendor's own effort in its lists, and that is what no effort at all means too.
    public static let vendorsOwn = "default"
    static func unlessOwn(_ effort: String?) -> String? { effort == vendorsOwn ? nil : effort }
    /// `note`, where it does not stand above the row already, as the title of its group.
    public var noteInRow: String? { saysWhoGetsIt ? nil : note }
    /// Those that can be chosen beside "Default".
    public var efforts: [String] { (choice?.efforts ?? []).compactMap(Self.unlessOwn) }

    /// All of a computer in its order, also those that cannot be chosen now.
    static func all(in info: MachineInfo?) -> [ModelItem] { info.map { info in (info.backends ?? []).flatMap { all(of: $0, on: info) } } ?? [] }

    fileprivate static func all(of entry: MachineInfo.Backend, on info: MachineInfo) -> [ModelItem] {
        let isReady = entry.canBeChosen
        // A computer without harness-v1 says it of Claude always, so there it means nothing.
        let isUnchecked = isReady && entry.state == .unknown && info.supportsHarnesses
        guard let choices = entry.models, !choices.isEmpty else {
            return [
                ModelItem(
                    backend: entry.id, choice: nil, name: entry.name, note: isReady ? ModelWords.ownModel : nil, isReady: isReady, isUnchecked: isUnchecked)
            ]
        }
        let saysWhoGetsIt = MachineInfo.Backend.modelDecides(entry.id, choices)
        return choices.map {
            var item = ModelItem($0, on: entry.id, provider: entry.provider, isReady: isReady, isUnchecked: isUnchecked)
            item.saysWhoGetsIt = saysWhoGetsIt
            return item
        }
    }

    /// Whether the same stands below its name, by its bytes: Swift takes two spellings of an accent for the same.
    func isSaid(as other: ModelItem) -> Bool { (note ?? "").utf8.elementsEqual((other.note ?? "").utf8) }
}

extension ModelItem {
    /// One that the computer names.
    init(_ choice: ModelChoice, on backend: String, provider: MachineInfo.Provider? = nil, isReady: Bool = true, isUnchecked: Bool = false) {
        let note = choice.description.flatMap { $0.isEmpty ? nil : $0 }
        self.init(backend: backend, choice: choice, name: choice.name, note: note, isReady: isReady, isUnchecked: isUnchecked, provider: provider)
    }
}

/// The parts of the id of a model of monad's own loop, as in "native:pc/qwen", or of a local one in Claude Code, as in "claude-local:pc/qwen".
struct LoopModel {
    let provider, model: String
    /// A chat that was begun at the computer on an address of its own keeps its model.
    let hasAddress: Bool

    init?(_ backend: String) {
        let isNative = ModelItem.isNative(backend)
        guard isNative || ModelItem.isLocal(backend), let colon = backend.firstIndex(of: ":"), let slash = backend.firstIndex(of: "/") else { return nil }
        let rest = backend[slash...].dropFirst(), address = isNative ? rest.range(of: "@http") : nil
        provider = String(backend[colon..<slash].dropFirst())
        (model, hasAddress) = (String(rest[..<(address?.lowerBound ?? rest.endIndex)]), address != nil)
    }
}

/// Models that stand together, with a title that says who gets a chat there. Without a title nobody is named.
public struct ModelGroup: Identifiable, Equatable, Sendable {
    public var id: String
    /// To be shown as it is.
    public var title: String?
    public var items: [ModelItem]
    /// What of it cannot be chosen, and why. It stands below the others.
    public var off: [ModelOffer.Off] = []
}

extension [MachineInfo.Backend] {
    /// Then the computer names it well enough.
    var hasOneProviderHere: Bool { Set(compactMap(\.provider).filter(\.here).map(\.id)).count == 1 }
}

extension ModelGroup {
    /// Models of which each says who gets the chat, once under each such sentence, in the computer's order. What stands before the first "/" of an id is
    /// who has the model, so two of them stay apart also where the same is said of both, and that name is the title where nothing is said. What is off
    /// and any other model come last, in one group without a title: there nobody is named.
    static func bySentence(_ items: [ModelItem], off: [ModelOffer.Off], of harness: String) -> [ModelGroup] {
        var groups: [ModelGroup] = [], others = ModelGroup(id: harness, items: [], off: off)
        for item in items {
            let who = item.choice.flatMap { $0.id.contains("/") ? String($0.id.prefix { $0 != "/" }) : nil } ?? "", title = item.note ?? who
            guard item.saysWhoGetsIt, !title.isEmpty else {
                others.items.append(item)
                continue
            }
            let id = "\(who)/\(item.note ?? "")"
            if let index = groups.firstIndex(where: { $0.id == id }) {
                groups[index].items.append(item)
            } else {
                groups.append(ModelGroup(id: id, title: Exact.shown(title), items: [item]))
            }
        }
        return groups + (others.items.isEmpty && others.off.isEmpty ? [] : [others])
    }

    /// The models of monad's own loop under who gets a chat there, in the computer's order. What names nobody comes last, without a title. For a
    /// chat: `own` are those that only it can choose, and `present` is what it is on, which has its row however that stands.
    static func byProvider(_ entries: [MachineInfo.Backend], own: [MachineInfo.Backend] = [], present: String? = nil, on machine: String) -> [ModelGroup] {
        let own = own.filter { one in !entries.contains { $0.id == one.id } }
        let isAlone = (entries + own).hasOneProviderHere
        var groups: [ModelGroup] = [], nobody = ModelGroup(id: "", items: [])
        /// The first group of each provider, by the name in the ids of its models.
        var first: [String: Int] = [:]
        func place(_ id: String, of provider: String, _ title: String) -> Int {
            if let index = groups.firstIndex(where: { $0.id == id }) { return index }
            groups.append(ModelGroup(id: id, title: title, items: []))
            first[provider] = first[provider] ?? groups.count - 1
            return groups.count - 1
        }
        func add(_ entry: MachineInfo.Backend, isOwn: Bool, to group: inout ModelGroup) {
            let isReady = entry.canBeChosen
            guard isReady || entry.id == present else { return group.off.append(ModelOffer.Off(entry)) }
            for choice in entry.models ?? [] {
                // That nobody looked at its server is said at a start.
                var item = ModelItem(choice, on: entry.id, provider: entry.provider, isReady: isReady, isUnchecked: entry.state == .unknown && present == nil)
                item.isOwn = isOwn
                if !isReady { item.note = entry.hint } else if isOwn { item.note = ModelWords.onlyHere }
                group.items.append(item)
            }
        }
        for (entry, isOwn) in entries.map({ ($0, false) }) + own.map({ ($0, true) }) {
            guard let provider = entry.provider else {
                add(entry, isOwn: isOwn, to: &nobody)
                continue
            }
            let title = ModelWords.title(provider, on: machine, isAlone: isAlone)
            // The settings can change between two answers, and then one name stands for two.
            add(entry, isOwn: isOwn, to: &groups[place("\(provider.id) \(title)", of: provider.id, title)])
        }
        if let present, let loop = LoopModel(present), !(groups + [nobody]).contains(where: { $0.items.contains { $0.backend == present } }) {
            let choice = ModelChoice(id: loop.model, name: loop.model, description: ModelWords.notOffered)
            let index = first[loop.provider] ?? place(loop.provider, of: loop.provider, Exact.shown(loop.provider))
            groups[index].items.insert(ModelItem(choice, on: present, isReady: false), at: 0)
        }
        return groups + (nobody.items.isEmpty && nobody.off.isEmpty ? [] : [nobody])
    }
}

extension [ModelGroup] {
    /// The words that lead to all of them, where they are too many for a sheet.
    var all: String? {
        let count = reduce(0) { $0 + $1.items.count }
        return count > 8 ? ModelWords.all(count) : nil
    }

    /// What has each of these words in its name or in its id, in any order. A title does not count: each of them says "this whole chat". One that is
    /// off is found by its name, and says why.
    func found(by search: String) -> [ModelGroup] {
        let words = search.plain.split(whereSeparator: \.isWhitespace)
        if words.isEmpty { return self }
        func isFound(_ names: String?...) -> Bool {
            let names = names.compactMap { $0?.plain }
            return words.allSatisfy { word in names.contains { $0.contains(word) } }
        }
        return compactMap { group in
            var group = group
            group.items.removeAll { !isFound($0.name, $0.choice?.id) }
            group.off.removeAll { !isFound($0.name) }
            return group.items.isEmpty && group.off.isEmpty ? nil : group
        }
    }
}

/// Where a model is chosen: the sheet of a new session, or that of a chat. Of a long list it has room for the marked one only, and all of them have a
/// page of their own, with a search.
@MainActor public protocol OffersModels: AnyObject, Observable {
    var modelGroups: [ModelGroup] { get }
    /// The id of a row.
    var markedModel: String? { get }
    /// The words that lead to that page. Nil while the sheet has room for all.
    var allModels: String? { get }
    /// What is looked for there. It is here, so that it is not lost when the phone is folded.
    var modelSearch: String { get set }
    func lookAgain() async
    func touched(stays: Bool)
    func scrolled(stays: Bool)
}

extension OffersModels {
    public var allModels: String? { modelGroups.all }
    /// What stands on the sheet: of a long list only the marked one, under who gets a chat there. What does not work is on the page.
    public var groupsOnSheet: [ModelGroup] {
        guard allModels != nil else { return modelGroups }
        return modelGroups.compactMap { group in
            group.items.first { $0.id == markedModel }.map { ModelGroup(id: group.id, title: group.title, items: [$0]) }
        }
    }
    /// What stands on the page.
    public var groupsOnPage: [ModelGroup] { modelGroups.found(by: modelSearch) }
    /// In the place of the models, where the search finds none.
    public var noHit: String? { groupsOnPage.isEmpty && !modelGroups.isEmpty ? ModelWords.noHit : nil }
    /// For VoiceOver, while something is looked for.
    public var hitsNotice: String? {
        if modelSearch.allSatisfy(\.isWhitespace) || modelGroups.isEmpty { return nil }
        let count = groupsOnPage.reduce(0) { $0 + $1.items.count + $1.off.count }
        return count == 0 ? ModelWords.noHit : ModelWords.models(count)
    }
}

/// What a computer offers for a session, as its last answer had it, in the computer's order.
public struct ModelOffer: Equatable, Sendable {
    public enum State: Sendable { case ready, unchecked, off }

    /// An entry on which nothing can be started now: a harness that is not signed in, a server that is silent or has no model yet, a model without
    /// its key.
    public struct Off: Identifiable, Equatable, Sendable {
        /// The backend.
        public var id: String
        public var name: String
        /// Why, and what to do, in the computer's words. They are plain text for `Exact.shown`, with nothing to tap.
        public var hint: String?

        init(_ entry: MachineInfo.Backend) { (id, name, hint) = (entry.id, entry.name, entry.hint) }
    }

    public struct Harness: Identifiable, Equatable, Sendable {
        public var id: String
        public var name: String
        /// As its best entry stands.
        public var state: State
        /// Where the computer says who gets a chat, one for each provider, or for each sentence of the models. None where nothing can be chosen.
        public var groups: [ModelGroup]
        /// All of it that does not work, also in one that does. Each of the groups has its own.
        public var off: [Off]
        /// What the computer says of those that can be chosen, as that there are more of them. In its words, for `Exact.shown`, like those above.
        public var hints: [String]

        var items: [ModelItem] { groups.flatMap(\.items) }
    }

    public private(set) var harnesses: [Harness] = []
    /// The computer said something, and nothing of it can start a session.
    public private(set) var noneWorks = false
    /// Whether there is a harness to choose or one to say something about. A computer without harness-v1 names none, so all that it has is in
    /// one without a name.
    public private(set) var showsHarnesses = false

    /// `machine`: the name that the app has for the computer, where that is not its own.
    public init(_ info: MachineInfo?, on machine: String? = nil) {
        guard let info else { return }
        var found: [(id: String, name: String, entries: [MachineInfo.Backend])] = []
        for entry in info.backends ?? [] {
            let known = info.harness(of: entry.id)
            let (id, name) = info.supportsHarnesses ? (known?.id ?? entry.id, known?.name ?? entry.name) : ("", "")
            if let index = found.firstIndex(where: { $0.id == id }) { found[index].entries.append(entry) } else { found.append((id, name, [entry])) }
        }
        harnesses = found.map { id, name, entries in
            let groups =
                if entries.contains(where: { $0.provider != nil }) {
                    ModelGroup.byProvider(entries, on: machine ?? info.name)
                } else {
                    ModelGroup.bySentence(
                        entries.filter(\.canBeChosen).flatMap { ModelItem.all(of: $0, on: info) }, off: entries.filter { !$0.canBeChosen }.map(Off.init), of: id)
                }
            let items = groups.flatMap(\.items)
            return Harness(
                id: id, name: name, state: items.isEmpty ? .off : items.contains { !$0.isUnchecked } ? .ready : .unchecked,
                groups: items.isEmpty ? [] : groups, off: groups.flatMap(\.off),
                // Each model of a server is an entry of its own there, and says the same.
                hints: entries.filter(\.canBeChosen).compactMap(\.hint).reduce(into: []) { if !$0.contains($1) { $0.append($1) } })
        }
        noneWorks = harnesses.allSatisfy { $0.state == .off }
        showsHarnesses = info.supportsHarnesses && (harnesses.count > 1 || harnesses.contains { $0.state == .off })
    }

    /// A model that was chosen from an earlier answer, as this one has it. Nil where nothing can be started on it now.
    func find(_ model: ModelItem) -> ModelItem? {
        let items = harnesses.flatMap(\.items)
        if let same = items.first(where: { $0.id.isSameId(model.id) }) { return same }
        // Its harness named no model then and names some now, as from the first session. It has its own all the same.
        guard model.choice == nil, var own = items.first(where: { $0.backend == model.backend }) else { return nil }
        (own.choice, own.name, own.note, own.saysWhoGetsIt) = (nil, model.name, ModelWords.ownModelOfSeveral, false)
        return own
    }

    func off(_ backend: String) -> Off? { harnesses.flatMap(\.off).first { $0.id == backend } }

    func harness(of backend: String) -> Harness? {
        harnesses.first { one in one.items.contains { $0.backend == backend } || one.off.contains { $0.id == backend } }
    }
}
