import Foundation
import MonadKit

/// Where a session starts.
public enum Place: Equatable, Sendable {
    /// In a new folder of its own, with nothing in it.
    case chat
    case project(Project)
    /// One of an area that is not registered: every session there asks, and works on the files themselves.
    case folder(PickedFolder)

    public enum ID: Hashable, Sendable { case chat, project(String), folder(FolderRef) }
    /// The same place, whatever else is said of it by now.
    public var id: ID {
        switch self {
        case .chat: .chat
        case .project(let project): .project(project.id)
        case .folder(let picked): .folder(picked.ref)
        }
    }

    public var project: Project? { if case .project(let project) = self { project } else { nil } }
    public var picked: PickedFolder? { if case .folder(let picked) = self { picked } else { nil } }
    var ref: FolderRef? { project?.folder ?? picked?.ref }
    private var projectId: String? { project?.id ?? picked?.projectId }
    /// Also as another kind: a registered folder can have been picked before that, or since it is not registered any more.
    func isSameFolder(as other: Place) -> Bool { id == other.id || ref != nil && ref == other.ref || projectId != nil && projectId == other.projectId }
}

public struct PickedFolder: Equatable, Sendable {
    public var ref: FolderRef
    /// In one that is none most agents read everything without asking. Nil while nobody knows it, and then nothing starts there.
    public var repository: Bool?
    /// Of the project that is there, by what the level above says of it. With one area inside another the list can name the same folder by
    /// another way.
    var projectId: String?

    public init(ref: FolderRef, repository: Bool?) { (self.ref, self.repository) = (ref, repository) }
}

/// Where a person wants to start first. A place that has neither is a chat.
struct Star: Codable, Equatable {
    var projectId: String?
    /// Also of a registered one that is in an area: so it is found when it is not registered any more.
    var folder: FolderRef?
    /// Of the project, for when the computer does not name it any more.
    var name: String?

    init(_ place: Place) { (projectId, folder, name) = (place.project?.id, place.ref, place.project?.name) }

    func isAt(_ place: Place) -> Bool {
        if case .chat = place { return projectId == nil && folder == nil }
        return projectId != nil && projectId == place.project?.id || folder != nil && folder == place.ref
    }
}

/// A folder in the picker. What it is says the row that was tapped: the answer about a folder has only those in it.
public struct FolderStep: Hashable, Sendable {
    public let folder: FolderRef
    public let repository: Bool?
    public let projectId: String?

    public init(folder: FolderRef, repository: Bool? = nil, projectId: String? = nil) {
        (self.folder, self.repository, self.projectId) = (folder, repository, projectId)
    }
}

/// A page behind the sheet of a new session.
public enum NewSessionPage: Hashable, Sendable {
    /// The two of the picker.
    case first
    case level(FolderStep)
    /// All models of the chosen harness.
    case models
}

/// "Other folder": what can be chosen without a look into an area, and the areas.
public struct FirstPage: Equatable, Sendable {
    public struct Row: Identifiable, Equatable, Sendable {
        public let id: String
        public let name: String
        public let step: FolderStep
    }

    public var used: [FolderRow] = []
    /// Empty when the sheet shows them all.
    public var registered: [FolderRow] = []
    public var areas: [Row] = []
    /// What to do on the computer where no area is named.
    public var hint: String?
}

/// What a computer said last of where a session can start.
struct KnownFolders {
    /// The one used last first, and those that never were by name.
    let projects: [Project]
    let areas: [Area]
    let recent: [RecentFolder]
    /// Whether a folder is a repository: as the list has it, or what a look said since.
    var repositories: [FolderRef: Bool]
    /// How many projects have each name, as it is shown.
    private let names: [String: Int]

    enum Standing: Equatable {
        case good
        /// A picked one: the computer would start it as this project.
        case registered(Project)
        /// The lists do not say why. It can be moved away, or not be registered any more.
        case gone
    }

    init(_ list: ProjectList, isMac: Bool) {
        projects = list.projects.sorted { ($0.lastSessionAt ?? "", $1.name) > ($1.lastSessionAt ?? "", $0.name) }
        (areas, recent) = (list.areas, list.recent)
        repositories = Dictionary(recent.map { ($0.folder, $0.repository) }) { first, _ in first }
        names = list.projects.reduce(into: [:]) { $0[Exact.name($1.name, onMac: isMac), default: 0] += 1 }
    }

    /// Whether another one has this name too, which is that of `project` as it is shown.
    func isTwin(_ project: Project, _ name: String) -> Bool { names[name, default: 0] > (self.project(project.id) == nil ? 0 : 1) }

    func hasProject(named name: String) -> Bool { names[name] != nil }

    func project(_ id: String) -> Project? { projects.first { $0.id == id } }
    private func project(at folder: FolderRef) -> Project? { projects.first { $0.folder == folder } }

    func standing(of place: Place) -> Standing {
        switch place {
        case .chat: .good
        case .project(let project): self.project(project.id) == nil ? .gone : .good
        case .folder(let picked):
            (picked.projectId.flatMap(project) ?? project(at: picked.ref)).map(Standing.registered) ?? (areas.contains { $0.id == picked.ref.areaId } ? .good : .gone)
        }
    }

    /// The same place with what is so of it now.
    func renewed(_ place: Place) -> Place {
        switch place {
        case .chat: return place
        case .project(let old): return .project(project(old.id) ?? old)
        case .folder(var picked):
            picked.repository = repositories[picked.ref] ?? picked.repository
            return .folder(picked)
        }
    }

    /// The same for one that the person takes from a row or a page. Those can have been read before the list or after it. So where the two do
    /// not agree nobody knows it, and somebody has to look.
    func taken(_ place: Place) -> Place {
        guard case .folder(var picked) = place, let said = picked.repository, let known = repositories[picked.ref], said != known else { return renewed(place) }
        picked.repository = nil
        return .folder(picked)
    }

    /// A folder that was picked and is registered by now is the project: it is the same one, and more careful. The other way round nothing is
    /// taken by itself, because without a copy the agent works on the files.
    func place(of star: Star) -> Place {
        if let project = star.projectId.flatMap(project) ?? star.folder.flatMap(project(at:)) { return .project(project) }
        if let id = star.projectId { return .project(Project(id: id, name: star.name ?? id, folder: star.folder)) }
        return star.folder.map { renewed(.folder(PickedFolder(ref: $0, repository: nil))) } ?? .chat
    }

    /// What the app chooses while the person has not: a picked folder only where the star is.
    func first(_ star: Star?) -> Place { star.map(place(of:)) ?? projects.first.map(Place.project) ?? .chat }

    /// The one with the star, and then up to five by when they were used. An older computer has no other way to a folder, so there it is all.
    /// The chosen one has its row in any case.
    func rows(_ star: Star?, chosen: Place, all: Bool) -> [Place] {
        let starred = star.map(place(of:))
        let used = projects.map { ($0.lastSessionAt ?? "", Place.project($0)) } + recent.map { ($0.lastSessionAt, .folder(PickedFolder(ref: $0.folder, repository: $0.repository))) }
        let others = used.sorted { $0.0 > $1.0 }.map(\.1).filter { starred?.isSameFolder(as: $0) != true }
        let rows = ([starred].compactMap(\.self) + (all ? others : Array(others.prefix(5)))).filter { $0 != .chat }
        return chosen == .chat || rows.contains { $0.id == chosen.id } ? rows : [chosen] + rows
    }
}

/// The place of a start with all that is said of it, taken at one moment: what stands on the sheet, what the person confirms and what is sent
/// come from the same one.
struct NamedPlace {
    var place: Place
    /// The name of a project, or the way to a picked folder.
    var name: String
    /// The way to a project whose name another one has too.
    var path: String?
    /// Where the way begins, when there are several areas, or when the way alone could be the name of a registered folder.
    var area: String?
    var machine: String
    /// What the computer says of the agent. Nil from an older one.
    var readsUnasked: Bool?
    /// Both only in a registered folder.
    var isFix = false
    var isInCopy = false
    /// Who says yes there. Only in the registered folder itself is it another one than `ask`.
    var word = SessionSummary.Permissions.ask

    /// In words that are read as one name: the way to it, where its name is that of another one too.
    var whichOne: String { path ?? name }
}
