import Foundation

/// What changed in a file, line by line, with a little of what did not.
public struct LineDiff: Hashable, Sendable {
    public struct Line: Hashable, Sendable {
        public enum Kind: Hashable, Sendable { case same, removed, added }
        public var kind: Kind
        public var text: String
        /// Its number before and after the change, from 1.
        public var old: Int?
        public var new: Int?

        /// As it is drawn. On a card a hidden character must not look like its typed escape, as in a command.
        public func shown(onCard: Bool) -> String {
            text.isEmpty ? " " : onCard ? Exact.forApproval(text) : Exact.shown(text)
        }
    }

    public struct Hunk: Hashable, Sendable, Identifiable {
        public var lines: [Line]
        /// How many lines before it, from the last hunk or the beginning, are on both sides and not here.
        public var leftOut = 0
        public var id: Int { lines.first.map { ($0.old ?? 0) * 2 + ($0.new ?? 0) } ?? 0 }
    }

    public private(set) var hunks: [Hunk] = []
    /// The same after the last one.
    public private(set) var leftOutAtEnd = 0
    /// Without the old text all lines are new, as in a file that was not there.
    private let isOldKnown: Bool
    public private(set) var added = 0
    public private(set) var removed = 0
    /// Lines that read the same end differently, or one of the texts has no line end after its last line.
    public private(set) var changesLineEnds = false
    /// How many lines that read the same get a carriage return at their end.
    private var newReturns = 0

    /// Above this many lines that differ on both sides, they are shown as gone and new, without looking for what they share:
    /// that takes time with the square of them.
    static let limit = 1500

    public init(_ change: FileChange) {
        self.init(from: change.old, to: change.new, skipped: change.skipped ?? 0)
    }

    /// `skipped`: how many lines of the file are before both texts.
    public init(from old: String?, to new: String, context: Int = 3, skipped: Int = 0) {
        isOldKnown = old != nil
        // Each line that is another one gets a number, once, and then only the numbers are compared: two lines can begin with
        // the same thousand letters.
        var numbers: [Source: Int] = [:]
        func lines(_ text: String) -> [(text: Substring, end: Source.End, number: Int)] {
            Self.lines(text).map { line in
                let next = numbers.count
                let number = numbers[line.source, default: next]
                if number == next { numbers[line.source] = next }
                return (line.source.text, line.end, number)
            }
        }
        let before = lines(old ?? "")
        let after = lines(new)
        var start = 0
        while start < before.count, start < after.count, before[start].number == after[start].number { start += 1 }
        var end = 0
        while end < before.count - start, end < after.count - start, before[before.count - 1 - end].number == after[after.count - 1 - end].number { end += 1 }
        let gone = Array(before[start..<(before.count - end)])
        let come = Array(after[start..<(after.count - end)])

        var all: [Line] = []
        for index in max(0, start - context)..<start {
            all.append(Line(kind: .same, text: String(before[index].text), old: index + 1, new: index + 1))
        }
        var middle = Self.middle(gone, come, oldStart: start, newStart: start)
        // Where every line ends in a carriage return, one more says nothing new. Anywhere else it is a character like others:
        // after a backslash it can make two commands of one.
        let isUsual = !before.isEmpty && before.allSatisfy { $0.end == .returnAndFeed }
        for index in middle.indices where !isUsual && middle[index].kind != .same {
            let end = middle[index].new.map { after[$0 - 1].end } ?? before[middle[index].old! - 1].end
            if end == .returnAndFeed { middle[index].text += "\r" }
        }
        all += middle
        for step in 0..<min(end, context) {
            let (oldIndex, newIndex) = (before.count - end + step, after.count - end + step)
            all.append(Line(kind: .same, text: String(before[oldIndex].text), old: oldIndex + 1, new: newIndex + 1))
        }
        let same = (0..<start).map { ($0, $0) } + middle.filter { $0.kind == .same }.map { ($0.old! - 1, $0.new! - 1) }
            + (0..<end).map { (before.count - 1 - $0, after.count - 1 - $0) }
        newReturns = same.count { before[$0].end != .returnAndFeed && after[$1].end == .returnAndFeed }
        // Where nothing was before or after, there were no line ends either.
        changesLineEnds = !before.isEmpty && !after.isEmpty && (
            same.contains { before[$0].end != after[$1].end } || isUsual && come.contains { $0.end == .feed })
        added = all.count { $0.kind == .added }
        removed = all.count { $0.kind == .removed }
        // An unknown offset can still arrive in a card that the phone can only deny.
        // Use relative lines if absolute numbers or their combined hunk id would overflow.
        if skipped > 0, skipped <= Int.max / 3 - max(before.count, after.count) {
            for index in all.indices {
                all[index].old = all[index].old.map { $0 + skipped }
                all[index].new = all[index].new.map { $0 + skipped }
            }
        }
        hunks = Self.hunks(of: all, context: context, leftOut: max(0, start - context))
        leftOutAtEnd = before.count - hunks.reduce(0) { $0 + $1.leftOut + $1.lines.count { $0.kind != .added } }
    }

    /// For a card, above the lines. An empty old text is a known one.
    public var aboutOldText: String? {
        isOldKnown ? nil : "The old text is not known. If this file exists, all of it is replaced." + (hunks.isEmpty ? " The new text is empty." : "")
    }

    /// For a card, before the hunk with this index, or after the last one.
    public func aboutLeftOut(before index: Int) -> String? {
        let count = index < hunks.count ? hunks[index].leftOut : leftOutAtEnd
        if count == 0 { return nil }
        let place = hunks.isEmpty ? "" : index == 0 ? " above" : index < hunks.count ? " in between" : " below"
        return count == 1
            ? "1 line\(place) is not shown, \(changesLineEnds ? "its text" : "it") stays as it is."
            : "\(count) lines\(place) are not shown, \(changesLineEnds ? "their text stays as it is" : "they stay as they are")."
    }

    /// What the letters do not show, in words.
    public var aboutLineEnds: String? {
        guard changesLineEnds else { return nil }
        let returns = newReturns == 1 ? "1 line now ends" : "\(newReturns) lines now end"
        return (hunks.isEmpty ? "Only the line ends change." : "The line ends change too.") + (newReturns == 0 ? "" : #" \#(returns) in a carriage return (\u{D})."#)
    }

    /// A line and how it ends. Two are the same when their bytes are: Swift also calls two letters the same that look it.
    private struct Source: Hashable {
        enum End { case none, feed, returnAndFeed }
        var text: Substring

        static func == (a: Source, b: Source) -> Bool {
            a.text.utf8.withContiguousStorageIfAvailable { a in
                b.text.utf8.withContiguousStorageIfAvailable { b in
                    a.count == b.count && (a.isEmpty || memcmp(a.baseAddress!, b.baseAddress!, a.count) == 0)
                }
            }?.flatMap(\.self) ?? a.text.utf8.elementsEqual(b.text.utf8)
        }

        func hash(into hasher: inout Hasher) {
            let isDone: Void? = text.utf8.withContiguousStorageIfAvailable { hasher.combine(bytes: UnsafeRawBufferPointer($0)) }
            if isDone == nil { Array(text.utf8).withUnsafeBytes { hasher.combine(bytes: $0) } }
        }
    }

    private static func lines(_ text: String) -> [(source: Source, end: Source.End)] {
        var lines: [(source: Source, end: Source.End)] = []
        let bytes = text.utf8
        var start = bytes.startIndex
        while start < bytes.endIndex {
            guard let feed = bytes[start...].firstIndex(of: 0x0A) else {
                lines.append((Source(text: text[start...]), .none))
                break
            }
            let last = feed > start ? bytes.index(before: feed) : feed
            let isPair = last < feed && bytes[last] == 0x0D
            lines.append((Source(text: text[start..<(isPair ? last : feed)]), isPair ? .returnAndFeed : .feed))
            start = bytes.index(after: feed)
        }
        return lines
    }

    private static func middle(
        _ gone: [(text: Substring, end: Source.End, number: Int)], _ come: [(text: Substring, end: Source.End, number: Int)], oldStart: Int, newStart: Int
    ) -> [Line] {
        var removals: Set<Int> = Set(gone.indices)
        var insertions: Set<Int> = Set(come.indices)
        if gone.count <= limit, come.count <= limit {
            (removals, insertions) = ([], [])
            for change in come.map(\.number).difference(from: gone.map(\.number)) {
                switch change {
                case .remove(let offset, _, _): removals.insert(offset)
                case .insert(let offset, _, _): insertions.insert(offset)
                }
            }
        }
        var lines: [Line] = []
        var (old, new) = (0, 0)
        while old < gone.count || new < come.count {
            if old < gone.count, removals.contains(old) {
                lines.append(Line(kind: .removed, text: String(gone[old].text), old: oldStart + old + 1, new: nil))
                old += 1
            } else if new < come.count, insertions.contains(new) {
                lines.append(Line(kind: .added, text: String(come[new].text), old: nil, new: newStart + new + 1))
                new += 1
            } else {
                lines.append(Line(kind: .same, text: String(gone[old].text), old: oldStart + old + 1, new: newStart + new + 1))
                old += 1
                new += 1
            }
        }
        return lines
    }

    /// `leftOut`: how many lines there are before these.
    private static func hunks(of lines: [Line], context: Int, leftOut: Int) -> [Hunk] {
        let changes = lines.indices.filter { lines[$0].kind != .same }
        guard let first = changes.first else { return [] }
        var hunks: [Hunk] = []
        var (start, end) = (max(0, first - context), first)
        var gap = leftOut + start
        func add() {
            hunks.append(Hunk(lines: Array(lines[start...min(lines.count - 1, end + context)]), leftOut: gap))
        }
        for index in changes.dropFirst() {
            // Where nothing would be left out between them, two are one.
            if index - end > 2 * context + 1 {
                add()
                gap = index - end - 2 * context - 1
                start = index - context
            }
            end = index
        }
        add()
        return hunks
    }
}
