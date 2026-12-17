/// What changed in a file, line by line, with a little of what did not.
public struct LineDiff: Hashable, Sendable {
    public struct Line: Hashable, Sendable {
        public enum Kind: Hashable, Sendable { case same, removed, added }
        public var kind: Kind
        public var text: String
        /// Its number before and after the change, from 1.
        public var old: Int?
        public var new: Int?
    }

    public struct Hunk: Hashable, Sendable, Identifiable {
        public var lines: [Line]
        public var id: Int { lines.first.map { ($0.old ?? 0) * 2 + ($0.new ?? 0) } ?? 0 }
    }

    public private(set) var hunks: [Hunk] = []
    public private(set) var added = 0
    public private(set) var removed = 0

    /// Above this many lines that differ on both sides, they are shown as gone and new, without looking for what they share:
    /// that takes time with the square of them.
    static let limit = 1500

    public init(from old: String?, to new: String, context: Int = 3) {
        let before = Self.lines(old ?? "")
        let after = Self.lines(new)
        var start = 0
        while start < before.count, start < after.count, before[start] == after[start] { start += 1 }
        var end = 0
        while end < before.count - start, end < after.count - start, before[before.count - 1 - end] == after[after.count - 1 - end] { end += 1 }
        let gone = Array(before[start..<(before.count - end)])
        let come = Array(after[start..<(after.count - end)])

        var all: [Line] = []
        for index in max(0, start - context)..<start {
            all.append(Line(kind: .same, text: String(before[index]), old: index + 1, new: index + 1))
        }
        all += Self.middle(gone, come, oldStart: start, newStart: start)
        for step in 0..<min(end, context) {
            let (oldIndex, newIndex) = (before.count - end + step, after.count - end + step)
            all.append(Line(kind: .same, text: String(before[oldIndex]), old: oldIndex + 1, new: newIndex + 1))
        }
        added = all.count { $0.kind == .added }
        removed = all.count { $0.kind == .removed }
        hunks = Self.hunks(of: all, context: context)
    }

    private static func lines(_ text: String) -> [Substring] {
        if text.isEmpty { return [] }
        // A carriage return and a line feed are one character in Swift.
        var lines = text.split(omittingEmptySubsequences: false) { $0 == "\n" || $0 == "\r\n" }
        if lines.last?.isEmpty == true { lines.removeLast() }
        return lines
    }

    private static func middle(_ gone: [Substring], _ come: [Substring], oldStart: Int, newStart: Int) -> [Line] {
        var removals: Set<Int> = Set(gone.indices)
        var insertions: Set<Int> = Set(come.indices)
        if gone.count <= limit, come.count <= limit {
            (removals, insertions) = ([], [])
            for change in come.difference(from: gone) {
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
                lines.append(Line(kind: .removed, text: String(gone[old]), old: oldStart + old + 1, new: nil))
                old += 1
            } else if new < come.count, insertions.contains(new) {
                lines.append(Line(kind: .added, text: String(come[new]), old: nil, new: newStart + new + 1))
                new += 1
            } else {
                lines.append(Line(kind: .same, text: String(gone[old]), old: oldStart + old + 1, new: newStart + new + 1))
                old += 1
                new += 1
            }
        }
        return lines
    }

    private static func hunks(of lines: [Line], context: Int) -> [Hunk] {
        let changes = lines.indices.filter { lines[$0].kind != .same }
        guard let first = changes.first else { return [] }
        var hunks: [Hunk] = []
        var (start, end) = (max(0, first - context), first)
        for index in changes.dropFirst() {
            // Where nothing would be left out between them, two are one.
            if index - end > 2 * context + 1 {
                hunks.append(Hunk(lines: Array(lines[start...min(lines.count - 1, end + context)])))
                start = index - context
            }
            end = index
        }
        hunks.append(Hunk(lines: Array(lines[start...min(lines.count - 1, end + context)])))
        return hunks
    }
}
