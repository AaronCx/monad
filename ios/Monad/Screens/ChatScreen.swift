import MonadKit
import SwiftUI

struct ChatScreen: View {
    var name = ""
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
    @Environment(\.dynamicTypeSize) private var type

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
        .background { Look.page.ignoresSafeArea() }
        .bottomBar {
            VStack(spacing: Look.Gap.small) {
                if let question { PermissionCard(card: question, session: title, machine: machine) }
                // With very large letters the question needs the place. A no can have a note.
                if question == nil || !type.isAccessibilitySize { composer }
            }
        }
        .navigationBarTitleDisplayMode(.inline)
        // What scrolls under the title does not show through it.
        .toolbarBackground(Look.page, for: .navigationBar)
        .toolbarBackgroundVisibility(.visible, for: .navigationBar)
        .toolbar {
            ToolbarItem(placement: .principal) {
                VStack(spacing: 0) {
                    Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(Look.ink).lineLimit(1)
                    Text(verbatim: place).font(.caption2.monospaced()).foregroundStyle(Look.quiet).lineLimit(1)
                }
            }
            ToolbarItem(placement: .topBarTrailing) { Button("Changes", systemImage: "plus.forwardslash.minus") {} }
            ToolbarItem(placement: .topBarTrailing) {
                Button {} label: { StateRing(activity, context: context?.share, name: name, size: 24) }.accessibilityHint("Shows the session")
            }
        }
        .tint(Look.act)
    }

    private func isStep(_ index: Int) -> Bool {
        guard rows.indices.contains(index), case .tool = rows[index].content else { return false }
        return true
    }

    private var composer: some View {
        VStack(alignment: .leading, spacing: Look.Gap.small) {
            TextField("Message", text: $draft, prompt: Text("Message").foregroundStyle(Look.quiet), axis: .vertical)
                .lineLimit(1...6).foregroundStyle(Look.ink)
            if activity != .idle { Text("Sent when this turn ends").font(.caption).foregroundStyle(Look.quiet) }
            HStack(spacing: Look.Gap.small) {
                Button {} label: { Text(verbatim: "/").font(.title3.monospaced().weight(.medium)).frame(minWidth: 32, minHeight: 32) }
                    .foregroundStyle(Look.quiet).accessibilityLabel("Commands")
                Button {} label: { Chip(text: model) }.buttonStyle(.plain).accessibilityHint("Chooses another model")
                Spacer(minLength: 0)
                Button {} label: {
                    Image(systemName: activity == .idle ? "arrow.up" : "stop.fill").resizable().scaledToFit().fontWeight(.bold)
                        .foregroundStyle(activity == .idle ? Look.onAct : Look.page).frame(width: 15, height: 15)
                        .frame(width: 38, height: 38).background(activity == .idle ? Look.act : Look.ink, in: .circle)
                }
                .accessibilityLabel(activity == .idle ? "Send" : "Stop")
            }
        }
        .padding(.leading, Look.Gap.large).padding([.trailing, .vertical], Look.Gap.small).padding(.top, 4)
        .card()
    }
}
