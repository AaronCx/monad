import Foundation
import MonadKit

/// What is asked about one of the files in the field, as it is to be shown at this moment.
public struct TrayQuestion: Identifiable, Equatable, Sendable {
    public enum Choice: Hashable, Sendable {
        case load
        /// In bytes.
        case first(Int), last(Int)
        /// So many, from the first one.
        case pages(Int)
        case text
    }
    /// Of the file.
    public let id: UUID
    public let title: String
    public let words: String
    public let choices: [Choice]
    /// Of the whole PDF.
    fileprivate var pages = 0

    /// What stands on a button.
    public func label(_ choice: Choice) -> String {
        switch choice {
        case .load: "Load it"
        case .first(let bytes): "Add the first \(FileWords.kilobytes(bytes))"
        case .last(let bytes): "Add the last \(FileWords.kilobytes(bytes))"
        case .pages(1) where pages == 1: "Add its page as a photo"
        case .pages(1): "Add the first of \(pages) pages as a photo"
        case .pages(pages): "Add all \(pages) pages as photos"
        case .pages(let count): "Add the first \(count) of \(pages) pages as photos"
        case .text: "Add its text"
        }
    }
    /// The button that takes the file out. Where nothing can be chosen there is only this one.
    public var end: String { choices.isEmpty ? "OK" : "Cancel" }
}

extension TakesPhotos {
    /// Words that somebody writes beside a part of a file have a place too.
    private static var spare: Int { 8 << 10 }
    /// Less of a file helps nobody.
    private static var least: Int { 16 << 10 }

    /// In bytes, for more words and files. Below zero it is too much. A file whose size nobody knows is left out: the computer has the last word.
    var textLeft: Int { TextFile.room - written.utf8.count - tray.items.compactMap(\.file?.known?.size).reduce(0, +) }
    /// Words alone never were counted here.
    private var hasFiles: Bool { tray.items.contains { $0.file?.known != nil } }

    /// The words and the files are longer than a message can be.
    var whyTooMuch: String? { hasFiles && textLeft < 0 ? FileWords.tooMuch : nil }

    /// What stands below the field about the files in it, for as long as they are there: what is to be said of each, and how much room is left once that
    /// matters.
    public var fileLines: [String] {
        guard hasFiles else { return [] }
        let left = textLeft
        return tray.items.flatMap { item in item.file.flatMap { file in file.known?.note.map { FileWords.lines($0, file.name) } } ?? [] }
            + (left < TextFile.room / 2 ? [FileWords.room(left)] : [])
    }

    /// How much of a chosen file "Keep a part" leaves, in bytes. Nil where it has too little for that. Where all of it is too much, as much as has room
    /// then, if this file alone can give so much. Else half of it: a model can have room for much less than the computer has.
    public func part(of item: PhotoTray.Item) -> Int? {
        guard let size = item.file?.known?.size, size >= 2 << 10 else { return nil }
        let fits = size + textLeft - Self.spare
        return (textLeft < 0 && fits >= Self.least ? fits : size / 2) & ~1023
    }
    public func part(of id: UUID) -> Int? { tray.items.first { $0.id == id }.flatMap(part(of:)) }

    /// The rest is taken out of the message. `text`: of the same file, as the screen shows it. So its bytes are here.
    public func keep(_ end: FileName.End, of id: UUID, _ text: FileText) {
        guard let item = tray.items.first(where: { $0.id == id }), let file = item.file, item.sha256 == text.file.sha256, let most = part(of: item),
            let left = end == .first ? text.file.first(most) : text.file.last(most)
        else { return }
        tray.shorten(id, to: left, as: FileName.part(end, of: file.name))
    }

    // MARK: A question

    /// One after the other, and none while another file is still read: each takes room and places that the next one can offer no more. So it is worked out
    /// when it is shown.
    public var question: TrayQuestion? {
        guard !tray.isReading, let item = tray.items.first(where: { $0.file?.asks != nil }), let file = item.file, let asks = file.asks else { return nil }
        let name = FileWords.quoted(file.name)
        switch asks {
        case .far(let bytes):
            let words = "It has \(FileWords.size(bytes)) and is not on this phone yet. All of it has to come here before any of it can be read."
            return TrayQuestion(id: item.id, title: "\(name) is large", words: words, choices: [.load])
        case .tooLong(_, let last):
            let left = textLeft, most = min(TextFile.longestPart, (left - Self.spare) & ~1023), title = "\(name) is too long"
            guard most >= Self.least else {
                let words = "Beside what is here there is no room for a part of it. Take a file out first, or write less."
                return TrayQuestion(id: item.id, title: title, words: words, choices: [])
            }
            let words = most == TextFile.longestPart
                ? "A message has room for 256 KB of words and files." : "Beside what is here there is room for \(FileWords.kilobytes(left))."
            return TrayQuestion(id: item.id, title: title, words: words, choices: [.first(most)] + (last == nil ? [] : [.last(most)]))
        case .scan(let pages, let text):
            let canSee = photoOffer == .open, more = canSee ? pages == 1 ? "It can go as a photo." : "They can go as photos." : whyNoMore
            return TrayQuestion(
                id: item.id, title: "\(name) has \(text == nil ? "no" : "little") text in it",
                words: FileWords.scan(pages, hasText: text != nil) + (more.map { " \($0)" } ?? ""),
                // Its own place becomes free.
                choices: (canSee ? [.pages(min(pages, tray.room + 1))] : []) + (text == nil ? [] : [.text]), pages: pages)
        }
    }

    /// `choice`: nil takes the file out. What is no answer any more changes nothing, and the question is there again with what can be chosen now.
    public func answer(_ asked: TrayQuestion, _ choice: TrayQuestion.Choice?) {
        guard let now = question, now.id == asked.id else { return }
        guard let choice else { return tray.remove(now.id) }
        guard now.choices.contains(choice) else { return }
        tray.answer(now.id, choice)
        // Whoever keeps the bytes has to be there until they are.
        Task {
            await tray.isOver()
            withExtendedLifetime(self) {}
        }
    }
}
