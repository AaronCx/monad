import Foundation
import MonadKit
import Observation

/// A session of any computer, as the list shows it.
public struct SessionItem: Identifiable, Equatable, Sendable {
    public var summary: SessionSummary
    /// By its name, where the computer said it.
    public var model: String?
    public var machineId: String
    /// Which computer that is, where the id is not enough.
    let computerKeys: String
    public var machine: String
    public var isReachable: Bool
    /// That a message there did not get through, in words. Which one and why stands in the conversation.
    public var undelivered: String?
    /// Where not everything asks a person: who does, in a few words. Nil for any other.
    public var whoDecides: String?

    public var id: String { "\(machineId) \(summary.id)" }
    /// What was said last, without the marks of Markdown.
    public var line: String? { summary.lastLine.map { MarkdownDocument($0).plain } }
}

public struct SearchItem: Identifiable, Equatable, Sendable {
    public var hit: SearchHit
    public var machineId: String
    public var machine: String
    /// Its place in the answer of the computer: the parts of one long message all have the same number.
    public var place: Int
    public var id: String { "\(machineId) \(hit.sessionId) \(hit.firstSeq) \(place)" }
    public var snippet: String { MarkdownDocument(hit.snippet).plain }
}

/// All computers of this phone.
@Observable @MainActor
public final class AppModel {
    public private(set) var machines: [MachineModel] = [] {
        didSet {
            if !machines.elementsEqual(oldValue, by: { $0 === $1 }) { clearSearch() }
        }
    }
    public private(set) var problem: String?
    /// Only this computer, or all of them.
    public var filter: String? {
        didSet { if filter != oldValue { clearSearch() } }
    }
    public private(set) var searchText = ""
    public private(set) var hits: [SearchItem]?
    private var missed: Set<String> = []
    /// The chosen computers that did not search, by name: they were not there, or their answer did not come. What is not in
    /// `hits` can still be on one of these.
    public var unsearched: [String] { machines.filter { missed.contains($0.id) }.map(\.name) }
    public private(set) var isLoaded = false

    public let environment: AppEnvironment
    public let lock: Lock
    /// Adding a computer. There is one, whoever looks at it.
    @ObservationIgnored public private(set) lazy var pairing = PairingModel(self)
    /// Called with the id of a computer right before it goes: somebody took it off this phone, or one with other keys takes its place. What
    /// is open of it has to be closed then, or the same session is asked for at whoever has this id next.
    @ObservationIgnored public var onLeave: (_ machineId: String) -> Void = { _ in }
    private var saved: [SavedMachine] = []
    private var isActive = false
    @ObservationIgnored private(set) var searching: Task<Void, Never>?
    private static let place = "computers"
    /// An earlier version had a pairing of its own here, for mixed sessions.
    private static let formerPlace = "mixed-app-machine"

    public init(_ environment: AppEnvironment) {
        self.environment = environment
        lock = Lock(environment)
    }

    /// Reads the Keychain. It cannot be read while the phone is locked, and then nothing is thrown away.
    public func load() async {
        do {
            saved = try savedNow()
            problem = nil
        } catch {
            problem = "The computers of this phone cannot be read now. Unlock it and open the app again."
            return
        }
        // Nothing opens that one any more. What cannot be deleted now is there at the next start.
        if (try? environment.secrets.read(Self.formerPlace)) ?? nil != nil { try? environment.secrets.delete(Self.formerPlace) }
        machines = saved.compactMap { one in machines.first { $0.id == one.credentials.machineId } ?? model(of: one) }
        nameApart()
        isLoaded = true
        if isActive { machines.forEach { $0.start() } }
    }

    private func model(of saved: SavedMachine) -> MachineModel? {
        // A copy that cannot be opened is no reason to have no computer.
        let file = environment.folder?.appending(path: "\(saved.credentials.machineId).sqlite")
        let phone = saved.credentials
        guard let store = (try? MachineStore(file: file, owner: phone.computerKeys)) ?? (try? MachineStore()) else { return nil }
        let machine = MachineModel(saved, store: store, environment: environment) { [weak self] door in
            // Two changes can come here in the wrong order, so the newest is read when it is written.
            Task { @MainActor in self?.remember(door: door.known, of: phone) }
        }
        guard let machine else { return nil }
        machine.renamed = { [weak self, weak machine] in
            self?.nameApart()
            self?.remember(name: machine?.plainName, of: phone)
        }
        machine.homesChanged = { [weak self] in self?.remember(homes: $0, of: phone) }
        machine.onRefusal = { [weak self, weak machine] in
            guard let self, let machine, self.machine(machine.id) === machine, hits != nil else { return }
            hits?.removeAll { $0.machineId == machine.id }
            if filter == nil || filter == machine.id { missed.insert(machine.id) }
        }
        return machine
    }

    /// Two computers with the same name have to be told apart wherever something is allowed on one of them.
    private func nameApart() {
        for machine in machines { machine.isNamesake = machines.count { $0.plainName == machine.plainName } > 1 }
        for machine in machines { machine.isTwin = machines.count { $0.nameWithHost == machine.nameWithHost } > 1 }
    }

    // MARK: The app on screen

    /// The app is in front again. At once, and only the rest in `becomeActive`: VoiceOver says what waited under the cover when that goes, and what iOS asked
    /// the person meanwhile has its answer by then.
    public func isBack() { if isLoaded { pairing.cameBack() } }

    public func becomeActive() async {
        isActive = true
        if !isLoaded { await load() }
        pairing.cameBack()
        for machine in machines {
            machine.start()
            await machine.networkChanged()
        }
    }

    /// Its keys can be used again. That can come after the app was on screen already, and what asked before that got nowhere.
    public func phoneUnlocked() async {
        if isActive, !isLoaded { await load() }
        pairing.phoneUnlocked()
        for machine in machines { await machine.phoneUnlocked() }
    }

    /// The lists stop while nobody looks. An open conversation goes on until the phone suspends the app, and from where it was
    /// when the app is back, so that it does not begin anew.
    public func becomeInactive() async {
        isActive = false
        pairing.wentAway()
        for machine in machines {
            // Someone can be back before all of them have ended.
            if isActive { return }
            await machine.stop()
            if isActive { machine.start() }
        }
    }

    public func networkChanged() async {
        for machine in machines { await machine.networkChanged() }
    }

    /// As when the app ends: the files can be opened by another one.
    func end() async {
        pairing.end()
        for machine in machines { await machine.end() }
    }

    // MARK: Computers

    /// The Keychain does not answer, or does not take something.
    struct NoKeychain: Error {}

    /// What the Keychain has, read now: what was read before can be nothing only because the phone was locked.
    private func savedNow() throws -> [SavedMachine] {
        let data: Data?
        do { data = try environment.secrets.read(Self.place) } catch { throw NoKeychain() }
        guard let data else { return [] }
        if let known = try? JSONDecoder().decode([SavedMachine].self, from: data) { return known }
        // Nobody should be kept from pairing for good. What cannot be read is put aside, but not a list with tokens: no computer takes
        // one any more, and all that it could still do is leak.
        let hasTokens = (try? JSONDecoder().decode([ComputerWithToken].self, from: data)) != nil
        do {
            if !hasTokens { try environment.secrets.write(data, as: Self.place + ".unreadable") }
            try environment.secrets.delete(Self.place)
        } catch { throw NoKeychain() }
        return []
    }

    func savedComputer(_ machineId: String) throws -> SavedMachine? {
        try savedNow().first { $0.credentials.machineId == machineId }
    }

    func add(_ credentials: Credentials, name: String, key: any DeviceKey, homes: SavedHomes? = nil) async throws {
        try await add(credentials, name: name, handle: environment.handle(key), homes: homes)
    }

    /// `handle` is the one of the approval key. `homes`: where the pairing found the computer, if that was at home.
    func add(_ credentials: Credentials, name: String, handle: Data, homes: SavedHomes? = nil) async throws {
        let one = SavedMachine(credentials: credentials, name: name, key: handle, homes: homes)
        let all = try savedNow().filter { $0.credentials.machineId != credentials.machineId } + [one]
        do { try environment.secrets.write(JSONEncoder().encode(all), as: Self.place) } catch { throw NoKeychain() }
        saved = all
        if let old = machines.firstIndex(where: { $0.id == credentials.machineId }) {
            if machines[old].computerKeys != credentials.computerKeys { onLeave(credentials.machineId) }
            // It lets go of the file first, with what was written and not sent.
            await machines.remove(at: old).end()
        }
        guard saved.contains(where: { $0.credentials == credentials }), machine(credentials.machineId) == nil else { throw NoKeychain() }
        guard let model = model(of: one) else { throw SigningFailure.unsignable }
        machines.append(model)
        nameApart()
        if isActive { model.start() }
    }

    /// Writes down what a computer said since it was paired. Whatever writes there reads it, changes it and writes it without an `await` in
    /// between, or two of them would lose what the first one wrote. `phone` is what this one was there when it heard it: a newer pairing
    /// with the same computer keeps its own. What cannot be written now is asked for once more after the next start,
    /// and where it is at home also when the phone is unlocked.
    func remember(door: String? = nil, name: String? = nil, homes: SavedHomes? = nil, of phone: Credentials) {
        guard var all = try? savedNow(),
            let index = all.firstIndex(where: { $0.credentials.machineId == phone.machineId && $0.credentials.deviceId == phone.deviceId })
        else { return }
        let before = all[index]
        if let door { all[index].credentials = all[index].credentials.with(door: door) }
        if let name { all[index].name = name }
        // A computer that knows no other way stays without them.
        if let homes, homes != all[index].homes ?? SavedHomes() { all[index].homes = homes }
        // Every answer of the computer says where it is at home.
        guard all[index] != before, let data = try? JSONEncoder().encode(all), (try? environment.secrets.write(data, as: Self.place)) != nil else { return }
        saved = all
    }

    #if DEBUG
    /// A computer that did not have to be paired, for the demo.
    public func adopt(_ credentials: Credentials, name: String, key: any DeviceKey, homes: SavedHomes? = nil) async {
        try? await add(credentials, name: name, key: key, homes: homes)
    }
    #endif

    /// Takes the phone off the computer, if it can be reached, and the computer off the phone in any case. Says when the
    /// computer still knows this phone.
    public func remove(_ machine: MachineModel) async -> String? {
        guard self.machine(machine.id) === machine else { return nil }
        var problem: String?
        do {
            try await machine.removeThisDevice()
        } catch where machine.reach == .unpaired {
            // The computer said meanwhile that it removed this phone.
        } catch {
            problem = "\(machine.name) could not be told. Run \"monad device revoke\" there as well."
        }
        guard self.machine(machine.id) === machine else { return nil }
        guard let all = try? savedNow().filter({ $0.credentials.machineId != machine.id }) else { return "The Keychain cannot be read now. Try it again." }
        do { try environment.secrets.write(JSONEncoder().encode(all), as: Self.place) } catch { return "The Keychain did not take the change." }
        saved = all
        let remainingHits = hits?.filter { $0.machineId != machine.id }
        onLeave(machine.id)
        machines.removeAll { $0.id == machine.id }
        if filter == machine.id { filter = nil }
        hits = remainingHits
        nameApart()
        await machine.end()
        if let folder = environment.folder, !saved.contains(where: { $0.credentials.machineId == machine.id }) {
            try? MachineStore.remove(folder.appending(path: "\(machine.id).sqlite"))
        }
        return problem
    }

    // MARK: What the list shows

    public var sessions: [SessionItem] {
        machines.filter { filter == nil || $0.id == filter }.flatMap { machine in
            machine.sessions.map(machine.item)
        }.sorted { ($0.summary.pinned ? 1 : 0, $0.summary.lastActiveAt, $0.id) > ($1.summary.pinned ? 1 : 0, $1.summary.lastActiveAt, $1.id) }
    }

    /// At a hit of the search, as in the row of the session. Nil also where this phone does not know that one.
    public func whoDecides(in item: SearchItem) -> String? { machine(item.machineId)?.whoDecides(in: item.hit.sessionId) }

    /// Of all computers, whatever the filter says: a question waits for a person. The one that waits longest first. None of
    /// a computer that is out of reach, because it could not be answered.
    public var questions: [QuestionItem] {
        machines.filter(\.reach.isHopeful).flatMap(\.questionItems).sorted {
            ($0.question.askedAt, $0.machineId, $0.question.key) < ($1.question.askedAt, $1.machineId, $1.question.key)
        }
    }

    /// What is said when there are no questions here. Of a computer that is out of reach nobody knows whether one waits there,
    /// nor of one that has not given its list yet: one that says nothing counts as out of reach only after a while.
    public var nothingWaits: String {
        func names(_ some: [MachineModel]) -> String { some.map(\.name).formatted(.list(type: .and).locale(Locale(identifier: "en"))) }
        let away = machines.filter { if case .off(_, let failure) = $0.reach { failure.isOutOfReach } else { false } }
        // It is there, or something at its address is.
        let mute = machines.filter { if case .off(_, let failure) = $0.reach { !failure.isOutOfReach } else { false } }
        let gone = machines.filter { $0.reach == .unpaired }
        let silent = machines.filter { $0.reach.isHopeful && !$0.knowsQuestions }
        var why: [String] = []
        if !away.isEmpty { why.append("\(names(away)) cannot be reached") }
        if !mute.isEmpty { why.append("\(names(mute)) \(mute.count == 1 ? "sends" : "send") nothing") }
        if !gone.isEmpty { why.append("\(names(gone)) removed this phone") }
        if !silent.isEmpty { why.append("\(names(silent)) \(silent.count == 1 ? "has" : "have") not answered yet") }
        let rest = why.isEmpty ? nil : "\(why.joined(separator: ", and ")), so a question can still wait there."
        let words = [unreadableQuestions, rest].compactMap(\.self)
        return ((words.isEmpty ? ["Nothing waits for you."] : words) + freeSessions).joined(separator: " ")
    }

    /// How many sessions do not ask, by who decides there. Of all computers, as the questions.
    private var freeSessions: [String] {
        let all = machines.flatMap { machine in machine.sessions.map(machine.asking(of:)) }.filter(\.isFree)
        let known = [SessionSummary.Permissions.auto, .skip].map { word in all.filter { $0.word == word } }
        return (known + [all.filter { !$0.isKnown }]).compactMap { some in
            some.first.map { AskingWords.count(Asking(word: $0.word, isSure: some.allSatisfy(\.isSure)), some.count) }
        }
    }

    /// Somebody has to look at the computer for these.
    public var unreadableQuestions: String? {
        let asking = machines.filter { $0.reach.isHopeful && !$0.unreadableQuestions.isEmpty }.map(\.name)
        if asking.isEmpty { return nil }
        let names = asking.formatted(.list(type: .and).locale(Locale(identifier: "en")))
        return "\(names) \(asking.count == 1 ? "asks" : "ask") something that this version of the app cannot read. Look at the computer."
    }

    /// Why an answer did not count, of any computer. A notice that nobody has read yet does not hide the one of another.
    public var notice: String? {
        let notices = machines.compactMap(\.notice)
        return notices.isEmpty ? nil : notices.joined(separator: "\n")
    }
    public func forgetNotice() { machines.forEach { $0.forgetNotice() } }
    /// Another value with each that comes, also when its words are those of before. For VoiceOver, which then says what `takeNotices` gives.
    public var noticesSoFar: [Int] { machines.map(\.noticesSoFar) }
    /// Those that were not said yet, each once.
    public func takeNotices() -> String? {
        let news = machines.compactMap { $0.takeNotices() }
        return news.isEmpty ? nil : news.joined(separator: "\n")
    }

    public func machine(_ id: String) -> MachineModel? { machines.first { $0.id == id } }
    /// The computer of a session that was on the list. Nil when one with other keys has its id by now.
    public func machine(of item: SessionItem) -> MachineModel? { machines.first { $0.id == item.machineId && $0.computerKeys == item.computerKeys } }

    private func clearSearch() {
        searching?.cancel()
        searching = nil
        searchText = ""
        (hits, missed) = (nil, [])
    }

    /// Looks in the titles and conversations of the computers selected when the words were typed.
    public func search(_ text: String) {
        searching?.cancel()
        (hits, missed) = (nil, [])
        searchText = text
        let words = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard words.count > 1 else {
            searching = nil
            return
        }
        let destinations = machines.filter { filter == nil || $0.id == filter }.map { ($0, $0.accessGeneration) }
        searching = Task { [weak self] in
            // Not for every letter.
            try? await Task.sleep(for: .milliseconds(250))
            let isCurrent: @MainActor @Sendable (MachineModel, UUID) -> Bool = { [weak self] machine, generation in
                self?.machine(machine.id) === machine && machine.accessGeneration == generation
            }
            var batches: [(machine: MachineModel, generation: UUID, matches: [SearchHit])] = []
            for (machine, generation) in destinations {
                guard !Task.isCancelled else { return }
                guard machine.reach.isOnline, isCurrent(machine, generation) else { continue }
                let client = machine.client.whilePaired { !Task.isCancelled && isCurrent(machine, generation) }
                if let matches = try? await client.search(words) {
                    batches.append((machine, generation, matches))
                }
            }
            guard !Task.isCancelled else { return }
            let answered = batches.filter { isCurrent($0.machine, $0.generation) }
            let found = answered.flatMap { batch in
                batch.matches.enumerated().map { SearchItem(hit: $1, machineId: batch.machine.id, machine: batch.machine.name, place: $0) }
            }
            self?.hits = found.sorted { ($0.hit.ts, $1.place) > ($1.hit.ts, $0.place) }
            self?.missed = Set(destinations.map(\.0.id)).subtracting(answered.map(\.machine.id))
        }
    }
}
