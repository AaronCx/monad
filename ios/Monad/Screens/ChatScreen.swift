import MonadKit
import SwiftUI

struct ChatScreen: View {
    var title: String
    var place: String
    var model: String
    var rows: [TranscriptRow]
    var context: ContextUse?
    var activity: StateRing.Activity
    var question: QuestionCard?
    var machine: String
    /// Rows that are open when the screen appears.
    var open: Set<Int64> = []
    @State private var draft = ""

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                    let isStep = isStep(index)
                    ConversationRow(row: row, continuesUp: isStep && self.isStep(index - 1), continuesDown: isStep && self.isStep(index + 1), isOpen: open.contains(row.id))
                        .padding(.bottom, isStep && self.isStep(index + 1) ? 0 : Look.Gap.large)
                }
            }
            .frame(maxWidth: Look.readingWidth)
            .padding(.horizontal, Look.Gap.large)
            .frame(maxWidth: .infinity)
        }
        .defaultScrollAnchor(.bottom)
        .background(Look.paper)
        .safeAreaInset(edge: .bottom, spacing: 0) { foot }
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                VStack(spacing: 0) {
                    Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(Look.ink).lineLimit(1)
                    Text(verbatim: place).font(.caption2.monospaced()).foregroundStyle(Look.quiet).lineLimit(1)
                }
            }
            ToolbarItem(placement: .topBarTrailing) { Button("Changes", systemImage: "plus.forwardslash.minus") {} }
            ToolbarItem(placement: .topBarTrailing) {
                Button {} label: { StateRing(activity, context: context?.share, size: 24) }.accessibilityHint("Shows the session")
            }
        }
        .tint(Look.accent)
    }

    private func isStep(_ index: Int) -> Bool {
        guard rows.indices.contains(index), case .tool = rows[index].content else { return false }
        return true
    }

    private var foot: some View {
        VStack(spacing: Look.Gap.small) {
            if let question { PermissionCard(card: question, session: title, machine: machine) }
            composer
        }
        .frame(maxWidth: Look.readingWidth)
        .padding(.horizontal, Look.Gap.medium).padding(.vertical, Look.Gap.small)
        .frame(maxWidth: .infinity)
        .background(Look.paper.opacity(0.94))
    }

    private var composer: some View {
        VStack(alignment: .leading, spacing: Look.Gap.small) {
            TextField("Message", text: $draft, prompt: Text(activity == .idle ? "What next?" : "Goes out when this turn ends").foregroundStyle(Look.quiet), axis: .vertical)
                .lineLimit(1...6).foregroundStyle(Look.ink)
            HStack(spacing: Look.Gap.small) {
                Button("Commands", systemImage: "slash.circle") {}.labelStyle(.iconOnly).font(.title3).foregroundStyle(Look.quiet)
                Button {} label: { Chip(text: model, symbol: "dial.medium") }.buttonStyle(.plain)
                Spacer()
                Button(activity == .idle ? "Send" : "Stop", systemImage: activity == .idle ? "arrow.up" : "stop.fill") {}
                    .labelStyle(.iconOnly).font(.body.bold()).foregroundStyle(Look.paper)
                    .frame(width: 36, height: 36).background(activity == .idle ? Look.accent : Look.ink, in: .circle)
            }
        }
        .padding(.leading, Look.Gap.large).padding([.trailing, .vertical], Look.Gap.small).padding(.top, 2)
        .card()
    }
}
