import CoreGraphics

/// Which parts of a text were on screen, measured and not guessed: a jump to its end leaves out what it jumped over, and
/// what is under a keyboard, a bar or the edge of the screen was not seen.
public struct Reading: Equatable, Sendable {
    /// All of it was there, if not at once. Not any more when the lines break elsewhere, as after folding or turning the
    /// phone: what moved out of sight has to be seen again.
    public private(set) var isComplete = false
    private var total = 0.0
    private var width = 0.0
    private var seen: [(from: Double, to: Double)] = []
    private var viewport = CGRect.null
    private var boxSize = CGSize.zero

    public init() {}

    /// Nothing of it is on screen, as where something covers it, or nothing is known yet.
    public var isEmpty: Bool { total == 0 }

    /// Where the first part begins that was not seen. Nil when there is none, or nothing is known yet.
    public var firstUnseen: Double? {
        if isComplete || total == 0 { return nil }
        guard let first = seen.first, first.from <= 1 else { return 0 }
        return first.to
    }

    /// The inline card stays put above the keyboard. A card in the questions list can scroll through the viewport.
    public mutating func saw(text: CGRect, box: CGRect, in area: CGRect, inline: Bool, fade: CGFloat) {
        let margin = area.insetBy(dx: -1, dy: -1)
        guard !area.isEmpty, !box.isEmpty, !text.isEmpty, !inline || margin.contains(box),
            max(area.minX, box.minX) <= text.minX + 1, min(area.maxX, box.maxX) >= text.maxX - 1
        else { self = Reading(); return }
        if viewport != area || boxSize != box.size {
            self = Reading()
            (viewport, boxSize) = (area, box.size)
        }
        let top = max(area.minY, box.minY)
        let bottom = min(area.maxY, box.maxY - fade)
        saw(from: top - text.minY, to: bottom - text.minY, of: text.height, width: text.width)
    }

    /// The part that is visible now, in points from the beginning of a text of this height.
    public mutating func saw(from: Double, to: Double, of height: Double, width: Double = 0) {
        guard height > 0, height.isFinite, width.isFinite else { self = Reading(); return }
        // A different width can move lines around even when the total height stays the same.
        if abs(height - total) > 1 || self.width != width { (total, self.width, seen, isComplete) = (height, width, [], false) }
        if isComplete { return }
        let (from, to) = (max(0, from), min(height, to))
        guard to > from else { return }
        var merged: [(from: Double, to: Double)] = []
        for part in [(from: from, to: to)].sorted(by: { $0.from < $1.from }) {
            if let last = merged.last, part.from <= last.to + 0.5 { merged[merged.count - 1].to = max(last.to, part.to) } else { merged.append(part) }
        }
        seen = merged
        isComplete = merged.count == 1 && merged[0].from <= 1 && merged[0].to >= height - 1
    }

    public static func == (a: Reading, b: Reading) -> Bool {
        a.isComplete == b.isComplete && a.total == b.total && a.width == b.width && a.viewport == b.viewport
            && a.boxSize == b.boxSize && a.seen.elementsEqual(b.seen) { $0 == $1 }
    }
}
