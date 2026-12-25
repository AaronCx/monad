import Foundation
import MonadKit
import Observation

/// One page of the picker: a folder, and the folders in it.
@Observable @MainActor
public final class FolderModel {
    public enum State: Equatable, Sendable {
        case loading
        case level
        /// It can be asked for once more.
        case failed(String)
        /// A phone cannot use this folder now, or one on the way to it. The only way on is back to the start.
        case gone(String)
    }

    public struct Row: Identifiable, Equatable, Sendable {
        /// Its place in the answer. Two names can be equal for Swift.
        public let id: Int
        public let name: String
        /// "repository" or "registered".
        public let detail: String?
        /// The page that a tap opens. Nil where the computer goes no deeper.
        public let step: FolderStep?
        /// For the search, without capitals and accents.
        fileprivate let plain: String
    }

    public let step: FolderStep
    /// The name of the area, as it is shown. Nil when the computer does not name it any more.
    public let area: String?
    public private(set) var state = State.loading
    /// Another read of a page that is there had no answer. What was read before still stands there.
    public private(set) var problem: String?
    /// Why there is no answer, or none that is new, whichever of the two says it.
    public var failure: String? {
        switch state {
        case .failed(let words), .gone(let words): words
        case .loading, .level: problem
        }
    }
    /// How many of them there were. After a tap on "Again" the next one can have the same words.
    public private(set) var failures = 0
    /// All of the answer, in its order. It is read again only when the folders changed or the person wants it, so no row moves by itself.
    public private(set) var rows: [Row] = []
    /// Those that the search finds, and all without one.
    public private(set) var hits: [Row] = []
    public var search = "" { didSet { if search != oldValue { find() } } }
    /// Which parts of the path were on screen.
    public var reading = Reading()

    private let machine: MachineModel
    private var level: FolderLevel?
    @ObservationIgnored private var order = AnswerOrder()
    /// Those that are under way.
    private var reads = 0
    /// `folderNews` as the last answer was asked for. It stays while another page covers this one, and nobody watches then.
    @ObservationIgnored private var heard: Int?

    init(machine: MachineModel, step: FolderStep, area: String?) { (self.machine, self.step, self.area) = (machine, step, area) }

    // MARK: What stands there

    private func shown(_ name: String) -> String { Exact.name(name, onMac: machine.isMac) }

    public var title: String { step.folder.path.last.map(shown) ?? area ?? FolderWords.folder }
    /// The names as they are, for the text that writes out by itself what nobody would see. Empty for an area.
    public var path: String {
        let path = step.folder.path.joined(separator: "/")
        return machine.isMac ? path.precomposedStringWithCanonicalMapping : path
    }
    /// Above the path.
    public var within: String? { area.map { FolderWords.within([$0]) } }
    public var spokenPath: String { FolderWords.spoken([area].compactMap(\.self) + step.folder.path.map(shown)) }

    /// While it is read.
    public var readingNotice: String { FolderWords.reading(title) }

    /// Above the rows: which folders are not among them.
    public var notices: [String] {
        guard let level else { return [] }
        return (level.more ? [FolderWords.onlyTheFirst(rows.count)] : []) + (level.unreadable > 0 ? [FolderWords.unreadable(level.unreadable)] : [])
            + (rows.contains { $0.step == nil } ? [FolderWords.noDeeper] : [])
    }

    /// Beside the button. They come first in the answer, so it has all of them unless the last one is one too.
    public var repositories: String? {
        guard let level else { return nil }
        return FolderWords.repositories(level.folders.count(where: \.repository), isAll: level.unreadable == 0 && !(level.more && level.folders.last?.repository == true))
    }

    /// In the place of the rows, when there are none.
    public var emptyNotice: String? {
        guard let level, hits.isEmpty else { return nil }
        if rows.isEmpty { return level.unreadable == 0 ? FolderWords.isEmpty : nil }
        return FolderWords.noHit(title, isAll: !level.more && level.unreadable == 0)
    }

    /// For VoiceOver, once they are there.
    public var countNotice: String { FolderWords.folders(hits.count) }

    /// An area itself is no place for a session.
    public var hasButton: Bool { !step.folder.isArea }
    /// Only a folder whose whole path was on screen.
    public var canUse: Bool {
        if case .gone = state { return false }
        return hasButton && reading.isComplete
    }
    public var useLabel: String { FolderWords.use(Exact.path(step.folder.path, onMac: machine.isMac)) }

    // MARK: Reading

    /// Whenever the page comes on screen. What was read stays, and a read that ended with the page begins anew.
    public func load() async { if state == .loading { await read() } }

    /// The same for as long as the page is on screen, and once more whenever the folders of the computer changed. One read at a time, and one
    /// after it, however often that was said.
    public func watch() async {
        await load()
        for await (news, isFree) in Observations({ (self.machine.folderNews, self.reads == 0) }) where isFree && news != heard { await read() }
    }

    /// The person wants it, by a pull or after a failure. What was said of the last read goes meanwhile, or nobody would see that a tap in vain did
    /// something. A page that goes away before the answer reads it when it is back.
    public func again() async {
        if case .failed = state { state = .loading }
        (problem, heard) = (nil, nil)
        await read()
    }

    private func read() async {
        reads += 1
        defer { reads -= 1 }
        let (question, news) = (order.ask(), machine.folderNews)
        let answer = await machine.folders(in: step.folder)
        // The page went away, or it was asked once more meanwhile.
        guard !Task.isCancelled, order.takes(question) else { return }
        // Also without an answer: only other news, or the person, ask once more.
        heard = news
        let before = failure
        problem = nil
        defer { if failure != nil, failure != before { failures += 1 } }
        switch answer {
        case .success(let level):
            self.level = level
            rows = level.folders.enumerated().map { index, folder in
                Row(
                    id: index, name: shown(folder.name), detail: folder.projectId != nil ? FolderWords.isRegistered : folder.repository ? FolderWords.isRepository : nil,
                    step: step.folder.going(into: folder.name).map { FolderStep(folder: $0, repository: folder.repository, projectId: folder.projectId) }, plain: folder.name.plain)
            }
            state = .level
            find()
        case .failure(let failure):
            if case .refused(_, "project_unavailable", _) = failure {
                (level, rows, hits) = (nil, [], [])
                state = .gone(machine.words(for: failure))
                return
            }
            let words = if case .unreachable = failure { FolderWords.noAnswer(machine.name) } else { machine.words(for: failure) }
            if level == nil { state = .failed(words) } else { problem = words }
        }
    }

    private func find() {
        let words = search.trimmingCharacters(in: .whitespacesAndNewlines).plain
        hits = words.isEmpty ? rows : rows.filter { $0.plain.contains(words) }
    }
}

extension String {
    /// For a search, without capitals, accents and wide letters.
    var plain: String { folding(options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive], locale: nil) }
}
