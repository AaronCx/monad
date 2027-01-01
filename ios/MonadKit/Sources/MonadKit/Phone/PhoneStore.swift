import Foundation

/// Why the disk did not take a chat, or did not let it go.
public enum PhoneSaveMiss: Error, Sendable {
    /// The disk is full.
    case full
    case other
}

/// The folder with the chats of this iPhone, one JSON file each, with the id of the chat as its name. What `MachineStore` has can always be thrown away. A
/// chat here has no original, so what cannot be read is left as it is, or put aside, and only an empty one goes by itself.
///
/// Nothing in here waits for anything, so one chat is written or deleted before the next begins.
public actor PhoneStore {
    /// One file, and what it gives.
    public enum Found: Equatable, Sendable {
        case chat(UUID, PhoneChat)
        case sealed(PhoneSealed)
    }

    private static let ending = ".json"
    /// Behind the name of a file that is no JSON at all, so that it is known by that.
    private static let aside = ".json.unreadable"

    private let folder: URL?
    private var isPrepared = false
    /// Those that the app has by now, in memory: found, written or deleted by it.
    private var known: Set<UUID> = []
    private var deleted: Set<UUID> = []
    #if DEBUG
    private var fault: (any Error)?
    #endif

    /// Without a folder they are in memory, with whoever shows them. Nothing is read or made before it is asked for.
    public init(folder: URL?) { self.folder = folder }

    /// Each file once, and none of a chat that is in the app already: what is there can be an answer that still comes, and its file is older.
    /// `later`: how many iOS did not give, as while the phone is locked. They are asked for again the next time.
    public func look() -> (found: [Found], later: Int) {
        guard let folder else { return ([], 0) }
        let names: [String]
        do {
            names = try FileManager.default.contentsOfDirectory(atPath: folder.path(percentEncoded: false))
        } catch CocoaError.fileReadNoSuchFile {
            return ([], 0)
        } catch {
            // Nobody knows how many there are. It must not look as if there were none.
            return ([], 1)
        }
        var found: [Found] = [], later = 0
        for name in names {
            let ending = name.dropFirst(36)
            guard let id = UUID(uuidString: String(name.prefix(36))), ending == Self.ending || ending == Self.aside, !known.contains(id) else { continue }
            let file = folder.appending(path: name)
            guard let date = try? file.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate else {
                later += 1
                continue
            }
            let time = PhoneChat.time(date)
            if ending == Self.aside {
                found.append(.sealed(PhoneSealed(id: id, seal: .damaged, changed: time, file: file)))
            } else if let data = try? Data(contentsOf: file) {
                if let one = Self.read(data, of: id, in: folder, at: time) { found.append(one) }
            } else {
                later += 1
                continue
            }
            known.insert(id)
        }
        return (found, later)
    }

    /// The whole chat, or nothing of it. One that was deleted stays so: an answer can still have been on its way to the disk.
    public func write(_ chat: PhoneChat, as id: UUID) throws(PhoneSaveMiss) {
        known.insert(id)
        guard let folder, !deleted.contains(id) else { return }
        do {
            #if DEBUG
            if let fault { throw fault }
            #endif
            if !isPrepared { try Self.prepare(folder) }
            isPrepared = true
            let data = try JSONEncoder().encode(chat), file = Self.file(id, Self.ending, in: folder)
            #if os(iOS)
            try data.write(to: file, options: [.atomic, .completeFileProtection])
            #else
            try data.write(to: file, options: .atomic)
            #endif
        } catch {
            throw Self.isFull(error) ? PhoneSaveMiss.full : .other
        }
    }

    /// From here on nothing is written for this id. That there is no file is no failure, because the chat may never have been saved. Where it fails the chat
    /// is still there, and can be written again.
    public func remove(_ id: UUID) throws(PhoneSaveMiss) {
        known.insert(id)
        deleted.insert(id)
        guard let folder else { return }
        do {
            for ending in [Self.ending, Self.aside] {
                do {
                    try FileManager.default.removeItem(at: Self.file(id, ending, in: folder))
                } catch CocoaError.fileNoSuchFile {}
            }
        } catch {
            deleted.remove(id)
            throw Self.isFull(error) ? PhoneSaveMiss.full : .other
        }
    }

    #if DEBUG
    /// For tests: a disk that takes no chat, and why. Nil takes all again. Whatever is deleted goes all the same, as from a full one.
    func refuse(_ why: (any Error)?) { fault = why }
    #endif

    // MARK: Files

    private static func file(_ id: UUID, _ ending: String, in folder: URL) -> URL { folder.appending(path: id.uuidString.lowercased() + ending) }

    /// Nil for an empty chat, of which nothing is kept.
    private static func read(_ data: Data, of id: UUID, in folder: URL, at time: String) -> Found? {
        let file = Self.file(id, Self.ending, in: folder)
        do {
            var chat = try JSONDecoder().decode(PhoneChat.self, from: data)
            if chat.changed.isEmpty { chat.changed = time }
            if !chat.isEmpty { return .chat(id, chat) }
            try? FileManager.default.removeItem(at: file)
            return nil
        } catch is PhoneChat.Newer {
            return .sealed(PhoneSealed(id: id, seal: .newer, changed: time))
        } catch {
            // Another version of the app may read one that is JSON, by the name that it has.
            if (try? JSONDecoder().decode(JSONValue.self, from: data)) != nil { return .sealed(PhoneSealed(id: id, seal: .unknown, changed: time)) }
            let aside = Self.file(id, Self.aside, in: folder)
            let isAside = (try? FileManager.default.moveItem(at: file, to: aside)) != nil
            return .sealed(PhoneSealed(id: id, seal: .damaged, changed: time, file: isAside ? aside : file))
        }
    }

    /// The folder, which is encrypted while the phone is locked, and is in no backup.
    private static func prepare(_ folder: URL) throws {
        var folder = folder
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        #if os(iOS)
        try FileManager.default.setAttributes(
            [.protectionKey: FileProtectionType.complete], ofItemAtPath: folder.path(percentEncoded: false))
        #endif
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try folder.setResourceValues(values)
    }

    /// Nobody promises in which layer of an error the reason is.
    private static func isFull(_ error: any Error) -> Bool {
        let error = error as NSError
        return switch (error.domain, error.code) {
        case (NSCocoaErrorDomain, CocoaError.fileWriteOutOfSpace.rawValue), (NSPOSIXErrorDomain, Int(ENOSPC)), (NSPOSIXErrorDomain, Int(EDQUOT)): true
        default: error.underlyingErrors.contains { isFull($0) }
        }
    }
}
