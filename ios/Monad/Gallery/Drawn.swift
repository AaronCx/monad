#if DEBUG
import SwiftUI

/// How often a screen was drawn. One that is never done with it, because what it measures changes what it measures, looks
/// right and answers nobody. `-traces YES` also says why, each time.
@MainActor
enum Drawn {
    private(set) static var counts: [String: Int] = [:]
    private static let traces = UserDefaults.standard.bool(forKey: "traces")

    static func count(_ screen: String, why: () -> Void = {}) {
        counts[screen, default: 0] += 1
        if traces { why() }
    }
}

/// The counts, for a test to read. It is drawn by the clock and not by what it counts.
struct DrawnCounts: View {
    var body: some View {
        TimelineView(.periodic(from: .now, by: 0.5)) { _ in
            Text(verbatim: Drawn.counts.sorted { $0.key < $1.key }.map { "\($0.key) \($0.value)" }.joined(separator: ", "))
                .font(.system(size: 6)).opacity(0.02).accessibilityIdentifier("drawn").allowsHitTesting(false)
        }
    }
}
#endif
