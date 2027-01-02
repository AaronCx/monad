import Foundation
import MonadKit
import Observation

/// A text file in the field. Its card says the name and the size.
public struct ChosenFile: Equatable, Sendable {
    /// As it is sent, once it was read.
    public fileprivate(set) var name: String
    /// Its size and what is to be said of it. Nil until it was read.
    public fileprivate(set) var known: KnownFile?
    /// What only the person can say. Until they do it stands in the field, and nothing is sent. The note waits with it.
    fileprivate(set) var asks: FileQuestion?
    fileprivate var note = FileNote()
    public var isAsking: Bool { asks != nil }
}

/// How one that somebody picked is read.
public struct FileLoad: Sendable {
    public var name: String
    public var text: @Sendable (_ mayWait: Bool) async throws(FileMiss) -> ReadFile
    /// `page`: of a PDF, from 0. Nil where the file itself is the picture.
    public var photo: @Sendable (_ page: Int?) async throws(FileMiss) -> Photo

    public init(_ picked: PickedFile) {
        self.init(name: picked.name, text: { wait async throws(FileMiss) in try await picked.text(mayWait: wait) }) { page async throws(FileMiss) in
            try await picked.photo(page: page)
        }
    }
    public init(
        name: String, text: @escaping @Sendable (_ mayWait: Bool) async throws(FileMiss) -> ReadFile,
        photo: @escaping @Sendable (_ page: Int?) async throws(FileMiss) -> Photo
    ) { (self.name, self.text, self.photo) = (name, text, photo) }
}

/// The photos and the text files that somebody chose for a message and has not sent. They stand beside the words in the field.
@Observable @MainActor
public final class PhotoTray {
    /// Gives the finished JPEG of one that was chosen.
    public typealias Load = @Sendable () async throws -> Photo

    /// As many as the computer takes with a message.
    public nonisolated static let most = 5

    public struct Item: Identifiable, Equatable, Sendable {
        public let id: UUID
        /// Nil while it is loaded and made small.
        public fileprivate(set) var sha256: String?
        /// It is neither on this phone nor on the computer.
        public fileprivate(set) var isGone = false
        /// Nil of a photo.
        public fileprivate(set) var file: ChosenFile?
    }

    public private(set) var items: [Item] = []
    /// What became of a photo or a file. It stands until the next choice, one that is taken out, or an empty field.
    public private(set) var notice: String?
    /// The notice of a message that came back, where it says that all of it is on the computer.
    @ObservationIgnored private var stay: String?
    /// How many came by the last choice. It is another one each time, also where as many came.
    public struct Added: Equatable, Sendable {
        public var what: Things
        /// What is to be said of each new file. It stands below the field for as long as the file does, and is read out once.
        fileprivate var lines: [String]
        fileprivate var turn: Int
        var count: Int { what.count }
        public var words: String { ([PhotoWords.added(what)] + lines).joined(separator: " ") }
    }
    public private(set) var added: Added?
    /// Somebody tapped the button where it does nothing, and wants to know why.
    public var asksWhy = false

    /// Whoever has the tray keeps the bytes.
    @ObservationIgnored var made: (any Attached) -> Void = { _ in }
    @ObservationIgnored var changed: () -> Void = {}
    @ObservationIgnored private var loads: [(id: UUID, work: Work)] = []
    @ObservationIgnored private var underWay: (id: UUID, work: Endable<Come>)?
    @ObservationIgnored private var loop: Task<Void, Never>?
    /// Those with a question. The answer can be to read them once more.
    @ObservationIgnored private var asked: [UUID: FileLoad] = [:]
    /// Since the loop began. It is said in one piece when it ends.
    @ObservationIgnored private var tally = Tally()

    public var isEmpty: Bool { items.isEmpty }
    public var things: Things { things { _ in true } }
    /// Those that are read, or wait for that. One with a question waits for a person.
    public var reading: Things { things { $0.sha256 == nil && $0.file?.asks == nil } }
    public var isReading: Bool { reading.count > 0 }
    private func things(_ isMeant: (Item) -> Bool) -> Things {
        Things(photos: items.count { $0.file == nil && isMeant($0) }, files: items.count { $0.file != nil && isMeant($0) })
    }
    /// Those that cannot go out yet: they are read, or somebody is asked about them.
    var unfinished: Things { things { $0.sha256 == nil } }
    public var making: Int { unfinished.count }
    var gone: Things { things(\.isGone) }
    /// What is known of a text file. Nil of a photo, and of what is not here.
    func file(_ sha256: String) -> KnownFile? { items.first { $0.sha256 == sha256 }?.file?.known }
    /// For how many more there is room. A message of another program that was taken back can have more than this app chooses.
    public var room: Int { max(0, Self.most - items.count) }

    /// As a message names them. Photos go by their place among the photos, because iOS tells no names, and a message that is sent once more has to have
    /// the same.
    var attachments: [Attachment] {
        var photos = 0
        return items.compactMap { item in
            if item.file == nil { photos += 1 }
            return item.sha256.map { Attachment(sha256: $0, name: item.file?.name ?? "Photo \(photos).jpg") }
        }
    }

    /// Their tiles are there at once. Ends when no photo is being made any more.
    func add(_ new: [Load]) async { await add(new.prefix(room).map { (Item(id: UUID()), .photo($0)) }) }

    /// Their cards are there at once. The picker of iOS has no limit for files, so what has no place is said.
    func add(files new: [FileLoad]) async {
        let chosen = new.prefix(room)
        tally.left += new.count - chosen.count
        var names = names()
        await add(
            chosen.map { load in
                let name = FileName.unlike(names, load.name)
                names.append(name)
                return (Item(id: UUID(), file: ChosenFile(name: name)), .file(load, mayWait: false))
            })
    }

    private func add(_ new: [(item: Item, work: Work)]) async {
        if new.isEmpty {
            // Where nothing is read, nothing else says it.
            if loop == nil { sayAll() }
            return
        }
        (notice, asksWhy) = (nil, false)
        items += new.map(\.item)
        begin(new.map { ($0.item.id, $0.work) })
        await isOver()
    }

    private func begin(_ new: [(id: UUID, work: Work)]) {
        loads += new
        changed()
        if loop == nil { loop = Task { await makeAll() } }
    }

    /// Nothing is read any more.
    func isOver() async { await loop?.value }

    private func names(but id: UUID? = nil) -> [String] { items.compactMap { $0.id == id ? nil : $0.file?.name } }

    // MARK: One after the other

    private enum Work: Sendable {
        case photo(Load)
        case file(FileLoad, mayWait: Bool)
        /// A page of a file, or a file that is a picture.
        case page(FileLoad, Int?)

        func done() async -> Come {
            switch self {
            case .photo(let load): return (try? await load()).map(Come.photo) ?? .noPhoto
            case .file(let load, let mayWait): do throws(FileMiss) { return .file(try await load.text(mayWait)) } catch { return .missed(error, load) }
            case .page(let load, let page): do throws(FileMiss) { return .photo(try await load.photo(page)) } catch { return .missed(error, load) }
            }
        }
    }
    private enum Come: Sendable { case photo(Photo), file(ReadFile), noPhoto, missed(FileMiss, FileLoad) }

    private struct Tally {
        var (came, twice) = (Things(), Things())
        /// Photos that did not come.
        var missed = 0
        /// Files that had no place.
        var left = 0
        /// What is said of each new file, and why another one is not there.
        var (lines, misses) = ([String](), [String]())
    }

    /// A large one takes much memory until it is small.
    private func makeAll() async {
        while !loads.isEmpty {
            let (id, work) = loads.removeFirst()
            guard items.contains(where: { $0.id == id }) else { continue }
            let running = Endable { await work.done() }
            underWay = (id, running)
            let come = await running.value()
            underWay = nil
            // Taken out meanwhile.
            guard let come, let index = items.firstIndex(where: { $0.id == id }) else { continue }
            switch come {
            case .photo(let photo): take(photo, at: index)
            case .file(let read): take(read, at: index)
            case .noPhoto:
                items.remove(at: index)
                tally.missed += 1
            case .missed(.isPicture, let load) where items[index].file != nil:
                items[index].file = nil
                loads.insert((id, .page(load, nil)), at: 0)
            case .missed(.asks(let question, let note), let load):
                items[index].file?.asks = question
                items[index].file?.note = note
                asked[id] = load
            case .missed(let miss, let load):
                items.remove(at: index)
                // Of several pages it is the same.
                if let why = FileWords.why(miss, load.name), !tally.misses.contains(why) { tally.misses.append(why) }
            }
            changed()
        }
        loop = nil
        sayAll()
    }

    private func take(_ one: any Attached, at index: Int, as file: ChosenFile? = nil) {
        let what: Things = file == nil ? 1 : .file
        if let other = items.firstIndex(where: { $0.sha256 == one.sha256 }) {
            if items[other].isGone {
                // It is here again. What the phone took for a photo can turn out to be a text.
                (items[other].isGone, items[other].file) = (false, items[other].file ?? file)
                made(one)
                tally.came += what
            } else { tally.twice += what }
            items.remove(at: index)
        } else {
            (items[index].sha256, items[index].file) = (one.sha256, file)
            made(one)
            tally.came += what
            if let file, let note = file.known?.note { tally.lines += FileWords.lines(note, file.name) }
        }
    }

    private func take(_ read: ReadFile, at index: Int) { take(read.file, at: index, as: chosen(read, at: index)) }

    private func chosen(_ read: ReadFile, at index: Int) -> ChosenFile {
        let note = read.note == FileNote() ? nil : read.note
        return ChosenFile(name: FileName.unlike(names(but: items[index].id), read.name), known: KnownFile(size: Int64(read.file.bytes.count), note: note))
    }

    private func sayAll() {
        let said = [
            tally.missed > 0 ? PhotoWords.notLoaded(tally.missed) : nil, tally.misses.isEmpty ? nil : tally.misses.joined(separator: " "),
            tally.left > 0 ? FileWords.notAdded(tally.left) : nil, tally.twice.count > 0 ? PhotoWords.thereAlready(tally.twice) : nil,
        ].compactMap(\.self)
        if !said.isEmpty { notice = said.joined(separator: " ") }
        if tally.came.count > 0 { added = Added(what: tally.came, lines: tally.lines, turn: (added?.turn ?? 0) + 1) }
        tally = Tally()
    }

    // MARK: What a person says of one

    /// Only of what `TakesPhotos.question` offers.
    func answer(_ id: UUID, _ choice: TrayQuestion.Choice) {
        guard let index = items.firstIndex(where: { $0.id == id }), let file = items[index].file, let asks = file.asks, let load = asked.removeValue(forKey: id) else { return }
        items[index].file?.asks = nil
        // The name of the text of a PDF says that it is one.
        let name = file.note.pages > 0 ? FileName.text(of: file.name) : file.name
        func take(_ text: TextFile?, _ name: String) {
            if let text { self.take(ReadFile(name: name, file: text, note: file.note.of(text)), at: index) } else { items.remove(at: index) }
            changed()
            if loop == nil { sayAll() }
        }
        switch (choice, asks) {
        case (.first(let most), .tooLong(let first, _)): take(first.first(most), FileName.part(.first, of: name))
        case (.last(let most), .tooLong(_, let last)): take(last?.last(most), FileName.part(.last, of: name))
        case (.text, .scan(_, let text)): take(text, name)
        case (.pages(let count), .scan):
            items[index].file = nil
            let others = (1..<max(1, count)).map { page in (Item(id: UUID()), Work.page(load, page)) }
            items.insert(contentsOf: others.map(\.0), at: index + 1)
            begin([(id, .page(load, 0))] + others.map { ($0.0.id, $0.1) })
        // To load it.
        default: begin([(id, .file(load, mayWait: true))])
        }
    }

    /// A part of it goes, and the rest is taken out of the message.
    func shorten(_ id: UUID, to part: TextFile, as name: String) {
        guard let index = items.firstIndex(where: { $0.id == id }), let known = items[index].file?.known else { return }
        if items.contains(where: { $0.sha256 == part.sha256 && $0.id != id }) {
            items.remove(at: index)
            tally.twice += .file
        } else {
            (items[index].sha256, items[index].file) = (part.sha256, chosen(ReadFile(name: name, file: part, note: known.note?.of(part) ?? FileNote()), at: index))
            // That was said of the whole file.
            if notice == stay { notice = nil }
            made(part)
        }
        changed()
        if loop == nil { sayAll() }
    }

    /// The next one is made at once, also where iOS does not hear that nobody waits for this one.
    public func remove(_ id: UUID) {
        items.removeAll { $0.id == id }
        asked[id] = nil
        if underWay?.id == id { underWay?.work.end() }
        (notice, asksWhy) = (nil, false)
        changed()
    }

    /// Those of a message that is in the field again. `files`: what is known of its text files. All others are photos. `stay`: what is said of where they are.
    func show(_ all: [Attachment], files: [String: KnownFile] = [:], saying words: String? = nil, stay: String? = nil) {
        items = all.map { one in Item(id: UUID(), sha256: one.sha256, file: files[one.sha256].map { ChosenFile(name: one.name, known: $0) }) }
        asked = [:]
        (notice, self.stay, asksWhy) = (words ?? stay, stay, false)
    }

    /// Its bytes came, and it is no photo. It keeps the name by which it would have gone out.
    func isFile(_ sha256: String, _ known: KnownFile) {
        guard let index = items.firstIndex(where: { $0.sha256 == sha256 }), let name = attachments.first(where: { $0.sha256 == sha256 })?.name else { return }
        items[index].file = ChosenFile(name: name, known: known)
    }

    /// It is nowhere to be found. So what was said of where all of them are is not true any more.
    func lost(_ sha256: String) {
        guard let index = items.firstIndex(where: { $0.sha256 == sha256 }) else { return }
        items[index].isGone = true
        if notice == stay { notice = nil }
    }

    /// They went out.
    func clear() { show([]) }
}

/// Work that a person can end. Whoever waits for it goes on at once then, also where the work does not hear of it.
struct Endable<Value: Sendable>: Sendable {
    private let said: AsyncStream<Value>, says: AsyncStream<Value>.Continuation, work: Task<Void, Never>

    init(_ work: @escaping @Sendable () async -> Value) {
        let (said, says) = AsyncStream<Value>.makeStream()
        (self.said, self.says) = (said, says)
        self.work = Task {
            says.yield(await work())
            says.finish()
        }
    }

    func end() {
        work.cancel()
        says.finish()
    }

    /// Nil when it was ended. What was there just before that still comes, so whoever ends it keeps that in mind.
    func value() async -> Value? {
        for await one in said { return one }
        return nil
    }
}
