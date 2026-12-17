/// Which parts of a text were on screen, measured and not guessed: a jump to its end leaves out what it jumped over, and
/// what is under a keyboard, a bar or the edge of the screen was not seen.
public struct Reading: Equatable, Sendable {
    /// All of it was there, if not at once. Not any more when the lines break elsewhere, as after folding or turning the
    /// phone: what moved out of sight has to be seen again.
    public private(set) var isComplete = false
    private var total = 0.0
    private var seen: [(from: Double, to: Double)] = []

    public init() {}

    /// Where the first part begins that was not seen. Nil when there is none, or nothing is known yet.
    public var firstUnseen: Double? {
        if isComplete || total == 0 { return nil }
        guard let first = seen.first, first.from <= 1 else { return 0 }
        return first.to
    }

    /// The part that is visible now, in points from the beginning of a text of this height.
    public mutating func saw(from: Double, to: Double, of height: Double) {
        guard height > 0 else { return }
        // With other letters or another width, the lines are in other places.
        if abs(height - total) > 1 { (total, seen, isComplete) = (height, [], false) }
        if isComplete { return }
        let (from, to) = (max(0, from), min(height, to))
        guard to > from else { return }
        var merged: [(from: Double, to: Double)] = []
        for part in (seen + [(from, to)]).sorted(by: { $0.from < $1.from }) {
            if let last = merged.last, part.from <= last.to + 0.5 { merged[merged.count - 1].to = max(last.to, part.to) } else { merged.append(part) }
        }
        seen = merged
        isComplete = merged.count == 1 && merged[0].from <= 1 && merged[0].to >= height - 1
    }

    public static func == (a: Reading, b: Reading) -> Bool {
        a.isComplete == b.isComplete && a.total == b.total && a.seen.elementsEqual(b.seen) { $0 == $1 }
    }
}
