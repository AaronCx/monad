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

        /// As it is drawn in a conversation. On a card it is drawn like a line of a command.
        public var shown: String { text.isEmpty ? " " : Exact.shown(text) }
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
    /// The numbers are not those of the file: of the lines before the old text nothing is known.
    private let countsAnew: Bool
    /// An agent chooses how much of a file it sends, and nothing says where that begins and ends: both can be within a line of
    /// the file, and the line after it can move up. Only on a card, and not where the computer sent whole lines.
    private let isPart: Bool
    /// The computer says that it is one place of a longer file, with whole lines around it.
    private let isOnePlace: Bool
    /// A part of a file that goes and has nothing in its place.
    private let isGone: Bool
    /// A part with no text before and after: the file is written with what it already has.
    private let isSame: Bool
    public private(set) var added = 0
    public private(set) var removed = 0
    /// Every line end gets a carriage return, or every one loses it, and no line here shows that. Never on a card.
    private let isConverted: Bool
    /// True where the last line gets a line end, false where it loses it.
    private let lastEnd: Bool?
    /// The last line has no line end, before and after, on a card. That of a new file has none.
    private let isEndOpen: Bool

    /// Above this many lines that differ on both sides, they are shown as gone and new, without looking for what they share:
    /// that takes time with the square of them.
    static let limit = 1500

    public init(_ change: FileChange, onCard: Bool = true) {
        self.init(from: change.old, to: change.new, skipped: change.skipped ?? 0, onCard: onCard, isWhole: change.whole == .bool(true), isOnePlace: change.part == .bool(true))
    }

    /// `skipped`: how many lines of the file are before both texts.
    /// `onCard`: a line that only gets or loses its carriage return is a changed one, also where all do. An agent chooses how
    /// much of a file it sends, so all can be two. In a conversation nothing is allowed, and there a sentence says it.
    /// `isWhole`: the computer says that both texts are whole lines of the file.
    /// `isOnePlace`: it says that there is more of the file, so also lines that only come in are a part of it.
    public init(
        from old: String?, to new: String, context: Int = 3, skipped: Int = 0, onCard: Bool = true, isWhole: Bool = false, isOnePlace: Bool = false
    ) {
        isOldKnown = old != nil
        countsAnew = (isOnePlace || old?.isEmpty == false) && skipped == 0
        let (olds, news) = (Self.lines(old ?? ""), Self.lines(new))
        let isPart = onCard && (isOnePlace || !isWhole && !olds.isEmpty)
        (self.isPart, self.isOnePlace) = (isPart, isOnePlace)
        isSame = isPart && isOldKnown && olds.isEmpty && news.isEmpty
        isGone = isPart && isOldKnown && news.isEmpty && !isSame
        // A carriage return before a line feed is a character of its line like others: after a backslash it makes two commands
        // of one. Only in a conversation is it left out, where every line has it and keeps it.
        let (was, will) = (Set(olds.map(\.end)), Set(news.map(\.end)))
        let isUsual = !onCard && was == [.returnAndFeed] && !will.contains(.feed)
        isConverted = !onCard && Set([was.subtracting([.none]), will.subtracting([.none])]) == [[.feed], [.returnAndFeed]]
        let dropsReturns = isUsual || isConverted
        // Where nothing was before or after, there was no last line either.
        let isEnded = [olds, news].compactMap { $0.last.map { $0.end != .none } }
        lastEnd = isEnded.count == 2 && isEnded[0] != isEnded[1] ? isEnded[1] : nil
        isEndOpen = onCard && lastEnd == nil && (news.last ?? olds.last)?.end == Source.End.none
        // Each line that is another one gets a number, once, and then only the numbers are compared: two lines can begin with
        // the same thousand letters.
        var numbers: [Source: Int] = [:]
        func numbered(_ lines: [(source: Source, end: Source.End)]) -> [(text: Substring, number: Int)] {
            lines.enumerated().map { index, line in
                var source = line.source
                // The first line can go on before a part and the last one behind it. In another place it is another line of the
                // file, also with the same text, and none that stays.
                if isPart { (source.isFirst, source.isOpen) = (index == 0, line.end == .none) }
                if dropsReturns, line.end == .returnAndFeed { source.text = Substring(source.text.unicodeScalars.dropLast()) }
                let next = numbers.count
                let number = numbers[source, default: next]
                if number == next { numbers[source] = next }
                return (source.text, number)
            }
        }
        let before = numbered(olds)
        let after = numbered(news)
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
        all += Self.middle(gone, come, oldStart: start, newStart: start)
        for step in 0..<min(end, context) {
            let (oldIndex, newIndex) = (before.count - end + step, after.count - end + step)
            all.append(Line(kind: .same, text: String(before[oldIndex].text), old: oldIndex + 1, new: newIndex + 1))
        }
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
        if isSame { return "No line of this file changes." }
        // With `./old` and its line end for nothing, the line `rm -rf ./old` takes the next one, and that can be `~/work`. And
        // where the first line stays, it can be the end of a comment.
        let longer = "This can be a part of longer lines. What is before and after it in the file is not shown."
        let part = isPart ? isOnePlace ? "A part of the file. What is before and after it is not shown." : longer : nil
        let numbers = countsAnew && !hunks.isEmpty ? "The numbers count from the start of this part, not of the file." : nil
        // The rest of the file stays where only a part of it changes.
        let all = isPart ? "" : " If this file exists, all of it is replaced."
        let unknown = isOldKnown ? nil : "The old text is not known.\(all)\(hunks.isEmpty ? " The new text is empty." : "")"
        let words = [part, numbers, unknown].compactMap(\.self)
        return words.isEmpty ? nil : words.joined(separator: " ")
    }

    /// For a card, before the hunk with this index, or after the last one.
    public func aboutLeftOut(before index: Int) -> String? {
        let count = index < hunks.count ? hunks[index].leftOut : leftOutAtEnd
        if count == 0 { return nil }
        // What is said about the last line is about one of these.
        let isTextOnly = lastEnd != nil && index >= hunks.count
        let place = hunks.isEmpty ? "" : index == 0 ? " above" : index < hunks.count ? " in between" : " below"
        return count == 1
            ? "1 line\(place) is not shown, \(isTextOnly ? "its text" : "it") stays as it is."
            : "\(count) lines\(place) are not shown, \(isTextOnly ? "their text stays as it is" : "they stay as they are")."
    }

    /// What no line shows, in words.
    public var aboutLineEnds: String? {
        if isConverted { return "The line ends change too." }
        // Behind a part the line of the file can go on, or end there before and after. So nothing is said of that line.
        if isEndOpen {
            if !isPart { return "The last line does not end with a line break." }
            // Claude's Edit then takes the line end right behind the old text as well. Others leave it.
            return "This part ends without a line break.\(isGone ? " One right behind it can go too, and then the next line moves up." : "")"
        }
        if isGone { return "The line break at the end of this part goes too. Where the part begins within a line, the next line moves up." }
        let end = isPart ? "This part" : "The last line"
        return lastEnd.map { $0 ? "\(end) now ends with a line break." : "\(end) no longer ends with a line break." }
    }

    /// A line without its line feed. Two are the same when their bytes are: Swift also calls two letters the same that look it.
    private struct Source: Hashable {
        enum End { case none, feed, returnAndFeed }
        var text: Substring
        /// Of a part on a card: the first line, and one without a line end.
        var isFirst = false
        var isOpen = false

        static func == (a: Source, b: Source) -> Bool {
            guard a.isFirst == b.isFirst, a.isOpen == b.isOpen else { return false }
            return a.text.utf8.withContiguousStorageIfAvailable { a in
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
            let isPair = feed > start && bytes[bytes.index(before: feed)] == 0x0D
            lines.append((Source(text: text[start..<feed]), isPair ? .returnAndFeed : .feed))
            start = bytes.index(after: feed)
        }
        return lines
    }

    private static func middle(
        _ gone: [(text: Substring, number: Int)], _ come: [(text: Substring, number: Int)], oldStart: Int, newStart: Int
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
