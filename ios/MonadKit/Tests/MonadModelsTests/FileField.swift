import CoreGraphics
import Foundation
import MonadKit
import Synchronization

@testable import MonadModels

/// A field with nothing around it: what can be chosen there, and what is asked and said.
@MainActor final class FileField: TakesPhotos {
    let tray = PhotoTray()
    var written = "" { didSet { unseenWords = Self.unseen(in: written) } }
    private(set) var unseenWords: Unseen?
    var saidUnseen: String?
    func removeUnseen() { written = Unseen(written)?.removed ?? written }
    var photoOffer = PhotoOffer.open
    var whyNoMore: String?
    var whyNotThese: String? { whyTooMuch }
    var computer: MachineModel? { nil }
    /// The bytes that went to whoever keeps them.
    private(set) var made: [Data] = []

    init() { tray.made = { [weak self] in self?.made.append($0.bytes) } }

    func file(_ sha256: String) -> KnownFile? { tray.items.first { $0.sha256 == sha256 }?.file?.known }
    func readyPhoto(_ sha256: String, longest: Int) -> CGImage? { nil }
    func photo(_ sha256: String, longest: Int, isFirst: Bool) async throws(PhotoMiss) -> CGImage { throw .missed }
    func readyText(_ sha256: String) -> FileText? { nil }
    func text(_ sha256: String, isFirst: Bool) async throws(PhotoMiss) -> FileText { throw .missed }

    var names: [String] { tray.attachments.map(\.name) }
    /// What the cards say of their sizes.
    var sizes: [Int?] { tray.items.map { $0.file?.known?.size } }
    /// As files of a message that was taken back, with these sizes. Their bytes are of no interest.
    func show(_ sizes: Int64?...) {
        let all = sizes.indices.map { Attachment(sha256: "\($0)", name: "\($0).log") }
        tray.show(all, files: Dictionary(uniqueKeysWithValues: zip(all, sizes).map { ($0.sha256, KnownFile(size: $1)) }))
    }
    /// Until nothing is read any more.
    func answer(_ choice: TrayQuestion.Choice?) async {
        if let question { answer(question, choice) }
        await tray.isOver()
    }
}

/// How often what was asked for.
final class Asked: Sendable {
    private let all = Mutex<[String]>([])
    var log: [String] { all.withLock(\.self) }
    func note(_ one: String) { all.withLock { $0.append(one) } }
}

extension FileLoad {
    /// One that is here at once. `note`: what is to be said of it.
    static func text(_ name: String, _ words: String, note: FileNote = FileNote(), behind gate: Gate? = nil, asked: Asked = Asked()) -> FileLoad {
        FileLoad(name: name) { _ async throws(FileMiss) in
            asked.note(name)
            if let gate { await gate.wait() }
            guard let file = TextFile(Data(words.utf8)) else { throw .noText }
            return ReadFile(name: name, file: file, note: note)
        } photo: { _ async throws(FileMiss) in throw .noText }
    }

    /// One that does not come as a text. Its pages, and itself as a picture, are photos with the numbers from `first` on.
    static func miss(_ name: String, _ miss: FileMiss, first: UInt8 = 1, asked: Asked = Asked()) -> FileLoad {
        FileLoad(name: name) { mayWait async throws(FileMiss) in
            asked.note(mayWait ? "waits" : "looks")
            throw miss
        } photo: { page async throws(FileMiss) in
            asked.note(page.map { "page \($0)" } ?? "picture")
            return .tiny(first + UInt8(page ?? 0))
        }
    }

    /// A log that is longer than any message can be, as this app offers it.
    static func long(_ name: String, broken: Int = 0) -> FileLoad {
        var note = FileNote()
        note.broken = broken
        guard let first = TextFile(lines("a first line", 18_904)), let last = TextFile(theLast) else { return .miss(name, .noText) }
        return .miss(name, .asks(.tooLong(first: first, last: last), note))
    }
    static let theLast = Data("a middle one\n".utf8) + lines("its last \u{FFFD}", 18_903)
    static func lines(_ line: String, _ count: Int) -> Data { Data(String(repeating: line + "\n", count: count).utf8) }
}
