#if DEBUG
import Foundation

extension FakeMachine {
    /// A folder on the disk of the stand-in, with those in it.
    public struct Folder: Sendable {
        public var name: String
        public var isRepository: Bool
        /// Of a registered one that the list of projects names by its way in another area. With one area inside another there are two ways.
        public var projectId: String?
        public var folders: [Folder]

        public init(_ name: String, isRepository: Bool = false, projectId: String? = nil, _ folders: [Folder] = []) {
            self.name = name
            self.isRepository = isRepository
            self.projectId = projectId
            self.folders = folders
        }
    }
}

/// The areas of the stand-in for the computer. The rules are monadd's: `level`, `recent` and `pick` in packages/engine/src/projects.ts. Which
/// folders are registered says the list of projects, and for another way to one of them the folder itself.
struct FakeFolders: Sendable {
    typealias Folder = FakeMachine.Folder

    /// Where phones started, and when last. Each folder has one id for good.
    struct Pick: Sendable {
        let folder: FolderRef
        let id = UUID().uuidString.lowercased()
        var at: String
    }

    var areas: [(area: Area, folders: [Folder])]
    private(set) var picks: [Pick]

    init(_ areas: [(area: Area, folders: [Folder])], picks: [Pick]) { (self.areas, self.picks) = (areas, picks) }

    /// Nil for what the request may not have, whatever is there.
    static func ref(_ body: JSONValue?) -> FolderRef? {
        guard case .object(let fields)? = body, Set(fields.keys) == ["areaId", "path"], let area = fields["areaId"]?.string, UUID(uuidString: area) != nil,
            let path = fields["path"]?.array, path.count <= 32, path.allSatisfy({ (1...255).contains($0.string?.utf16.count ?? 0) })
        else { return nil }
        return FolderRef(areaId: area, path: path.compactMap(\.string))
    }

    private static func isClosed(_ name: String) -> Bool {
        name.isEmpty || name.hasPrefix(".") || name == "node_modules" || name.contains(/[\/\\\p{Cc}]/)
    }

    /// Those right in it. Nil where no phone may look.
    private func folders(in ref: FolderRef) -> [Folder]? {
        var folders = areas.first { $0.area.id == ref.areaId }?.folders
        for name in ref.path { folders = Self.isClosed(name) ? nil : folders?.first { $0.name.utf8.elementsEqual(name.utf8) }?.folders }
        return folders
    }

    func folder(at ref: FolderRef) -> Folder? {
        guard let above = ref.above, let name = ref.path.last, !Self.isClosed(name) else { return nil }
        return folders(in: above)?.first { $0.name.utf8.elementsEqual(name.utf8) }
    }

    /// monadd goes by the path of a folder, and not by the way that a phone names.
    func project(at ref: FolderRef, among projects: [Project]) -> Project? {
        projects.first { $0.folder == ref } ?? folder(at: ref)?.projectId.flatMap { id in projects.first { $0.id == id } }
    }

    func level(_ ref: FolderRef, projects: [Project]) -> JSONValue? {
        let english = Locale(identifier: "en")
        let all = folders(in: ref)?.filter { !Self.isClosed($0.name) }
            .sorted { $0.isRepository != $1.isRepository ? $0.isRepository : $0.name.compare($1.name, locale: english) == .orderedAscending }
        return all.map { all in
            let rows = all.prefix(5_000).map { folder -> JSONValue in
                let id = projects.first { $0.id == folder.projectId || $0.folder == FolderRef(areaId: ref.areaId, path: ref.path + [folder.name]) }?.id
                return ["name": .string(folder.name), "repository": .bool(folder.isRepository), "projectId": id.map(JSONValue.string) ?? .null]
            }
            return ["folders": .array(rows), "more": .bool(all.count > rows.count)]
        }
    }

    func recent(projects: [Project]) -> [JSONValue] {
        let known = picks.sorted { $0.at > $1.at }.compactMap { pick -> JSONValue? in
            guard let folder = folder(at: pick.folder), project(at: pick.folder, among: projects) == nil else { return nil }
            return [
                "areaId": .string(pick.folder.areaId), "path": .array(pick.folder.path.map(JSONValue.string)), "repository": .bool(folder.isRepository),
                "lastSessionAt": .string(pick.at),
            ]
        }
        return Array(known.prefix(10))
    }

    /// The id that a session there names its folder by.
    mutating func pick(_ folder: FolderRef, at time: String) -> String {
        let index = picks.firstIndex { $0.folder == folder } ?? picks.endIndex
        if index == picks.endIndex { picks.append(Pick(folder: folder, at: time)) } else { picks[index].at = time }
        return picks[index].id
    }
}
#endif
