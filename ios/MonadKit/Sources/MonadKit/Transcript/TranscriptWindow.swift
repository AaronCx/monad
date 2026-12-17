/// The rows that a screen holds: a stretch of the conversation, never all of it. It follows the end as long as the end is
/// in it, and lets go at one side what it takes in at the other.
public struct TranscriptWindow: Equatable, Sendable {
    public private(set) var rows: [TranscriptRow]
    /// Whether the newest row is in it.
    public private(set) var isAtEnd: Bool
    public let limit: Int

    public init(newest rows: [TranscriptRow] = [], limit: Int = 300) {
        self.limit = limit
        self.rows = Array(rows.suffix(limit))
        isAtEnd = true
    }

    /// New rows, and new versions of known ones. A new one that does not follow on this window stays outside.
    public mutating func update(_ changed: [TranscriptRow]) {
        for row in changed {
            let index = firstIndex(notBefore: row.position)
            if index < rows.count, rows[index].position == row.position {
                rows[index] = row
            } else if index == rows.count, isAtEnd {
                rows.append(row)
            }
        }
        if isAtEnd, rows.count > limit { rows.removeFirst(rows.count - limit) }
    }

    /// Rows from right before the window. The newest ones go when there is no room.
    ///
    /// `gone`: rows that were the ends of older ones, and are in them now.
    public mutating func extend(withOlder older: [TranscriptRow], insteadOf gone: Set<Int64> = []) {
        if !gone.isEmpty { rows.removeAll { gone.contains($0.position) } }
        guard let first = rows.first?.position ?? older.last.map({ $0.position + 1 }) else { return }
        rows.insert(contentsOf: older.filter { $0.position < first }, at: 0)
        if rows.count > limit {
            rows.removeLast(rows.count - limit)
            isAtEnd = false
        }
    }

    /// Rows from right after the window; `reachesEnd` when none come after those.
    public mutating func extend(withNewer newer: [TranscriptRow], reachesEnd: Bool) {
        let last = rows.last?.position ?? -1
        rows.append(contentsOf: newer.filter { $0.position > last })
        isAtEnd = reachesEnd
        if rows.count > limit { rows.removeFirst(rows.count - limit) }
    }

    private func firstIndex(notBefore position: Int64) -> Int {
        // Nearly always the last one.
        if let last = rows.last, last.position <= position { return last.position == position ? rows.count - 1 : rows.count }
        var (low, high) = (0, rows.count)
        while low < high {
            let middle = (low + high) / 2
            if rows[middle].position < position { low = middle + 1 } else { high = middle }
        }
        return low
    }
}
