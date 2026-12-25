import Foundation

// Where a session can start (decision record 0014, "Folders of an area"). The computer names areas, and a phone looks into them
// one level at a time. No answer has the path of an area.

/// A folder of an area: the names on the way to it, the outermost first and exactly as they came. None for the area itself.
public struct FolderRef: Codable, Hashable, Sendable {
    /// The computer takes no more names than this.
    private static let deepest = 32

    public var areaId: String
    public var path: [String]

    public init(areaId: String, path: [String]) {
        self.areaId = areaId
        self.path = path
    }

    /// By their bytes. Two spellings of one accent are equal for Swift, and can be two folders on the computer.
    public static func == (a: Self, b: Self) -> Bool {
        a.areaId.utf8.elementsEqual(b.areaId.utf8) && a.path.elementsEqual(b.path) { $0.utf8.elementsEqual($1.utf8) }
    }

    public var isArea: Bool { path.isEmpty }

    /// Nil where the computer goes no deeper.
    public func going(into name: String) -> FolderRef? { path.count < Self.deepest ? FolderRef(areaId: areaId, path: path + [name]) : nil }

    /// Nil for the area itself.
    public var above: FolderRef? { isArea ? nil : FolderRef(areaId: areaId, path: path.dropLast()) }
}

/// A folder that the computer lets a phone look into.
public struct Area: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    /// Two can have the same.
    public var name: String

    public init(id: String, name: String) {
        self.id = id
        self.name = name
    }
}

/// A folder of an area in which a phone started a session, and which is not registered.
public struct RecentFolder: Hashable, Sendable {
    public var folder: FolderRef
    public var repository: Bool
    public var lastSessionAt: String

    public init(folder: FolderRef, repository: Bool, lastSessionAt: String) {
        self.folder = folder
        self.repository = repository
        self.lastSessionAt = lastSessionAt
    }
}

extension RecentFolder: Decodable {
    private enum Key: CodingKey { case repository, lastSessionAt }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: Key.self)
        self.init(
            folder: try FolderRef(from: decoder), repository: try fields.decode(Bool.self, forKey: .repository),
            lastSessionAt: try fields.decode(String.self, forKey: .lastSessionAt))
    }
}

/// What the computer says without being asked about a folder: those that are registered, where a phone may look, and where it was last.
public struct ProjectList: Decodable, Sendable {
    public var projects: [Project]
    /// Empty from a computer without folders-v1, like the next one.
    public var areas: [Area]
    /// The newest first.
    public var recent: [RecentFolder]

    private enum Key: CodingKey { case projects, areas, recent }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: Key.self)
        projects = try fields.decode(Lenient<Project>.self, forKey: .projects).items
        areas = (try? fields.decodeIfPresent(Lenient<Area>.self, forKey: .areas))?.items ?? []
        recent = (try? fields.decodeIfPresent(Lenient<RecentFolder>.self, forKey: .recent))?.items ?? []
    }
}

/// The folders right in another one, in the computer's order: repositories first, then by name. Hidden ones and links are left out.
public struct FolderLevel: Decodable, Sendable {
    public struct Folder: Decodable, Sendable {
        public var name: String
        public var repository: Bool
        /// Of one that is registered.
        public var projectId: String?
    }

    public var folders: [Folder]
    /// There are others that the answer has no room for.
    public var more: Bool
    /// Folders that this version of the app cannot read.
    public var unreadable: Int

    private enum Key: CodingKey { case folders, more }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: Key.self)
        let list = try fields.decode(Lenient<Folder>.self, forKey: .folders)
        (folders, unreadable) = (list.items, list.unreadable)
        more = try fields.decode(Bool.self, forKey: .more)
    }
}
