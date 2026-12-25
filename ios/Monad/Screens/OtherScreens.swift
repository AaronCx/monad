import MonadModels
import SwiftUI

struct NeedsYouScreen: View {
    var app: AppModel
    var open: (String) -> Void

    var body: some View {
        QuestionList(
            items: app.questions, now: app.environment.now(), open: { open("\($0.machineId) \($0.question.sessionId)") },
            notice: app.notice, nothing: app.nothingWaits,
            isReadOnly: { app.machine($0.machineId)?.summary(of: $0.question.sessionId)?.writable == false },
            canNote: { app.machine($0.machineId)?.asking(in: $0.question.sessionId)?.isFree != true }
        ) { item, yes, note in
            _ = await app.machine(item.machineId)?.answer(item, yes: yes, note: note)
        }
        .navigationTitle("Needs you")
        .navigationBarTitleDisplayMode(.inline)
        .closeButton()
    }
}

/// Labels beside each other, and on the next line when there is no more room. A finger reaches further than a chip is drawn, and between
/// two lines is room for both.
struct Flow: Layout {
    var spacing = Look.Gap.small
    var lines = 2 * Chip.reach

    private func places(_ width: CGFloat, _ views: Subviews) -> (points: [CGPoint], size: CGSize) {
        var (x, y, height, widest): (CGFloat, CGFloat, CGFloat, CGFloat) = (0, 0, 0, 0)
        var points: [CGPoint] = []
        for view in views {
            let size = view.sizeThatFits(ProposedViewSize(width: width, height: nil))
            if x > 0, x + size.width > width { (x, y, height) = (0, y + height + lines, 0) }
            points.append(CGPoint(x: x, y: y))
            x += size.width + spacing
            widest = max(widest, x - spacing)
            height = max(height, size.height)
        }
        return (points, CGSize(width: widest, height: y + height))
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache _: inout ()) -> CGSize { places(proposal.width ?? .infinity, subviews).size }

    /// With the width that the size was reckoned with. `bounds` is only as wide as the longest line, and rounded: where that is a hair less, the
    /// last one of the line would go to another that has no room.
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache _: inout ()) {
        let width = proposal.width ?? .infinity
        for (view, point) in zip(subviews, places(width, subviews).points) {
            view.place(at: CGPoint(x: bounds.minX + point.x, y: bounds.minY + point.y), proposal: ProposedViewSize(width: width, height: nil))
        }
    }
}
