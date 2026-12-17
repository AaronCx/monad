import MonadKit
import SwiftUI

/// One row of a conversation. What the person says has a shape; what the agent says is plain text, because it is most of the
/// screen; what the agent does hangs on a track, a line with a small ring for each step.
struct ConversationRow: View {
    var row: TranscriptRow
    /// Whether the rows around it are steps too, so that the track goes on.
    var continuesUp = false
    var continuesDown = false
    @State var isOpen = false

    var body: some View {
        switch row.content {
        case .prompt(let text, _): prompt(text)
        case .agent(let text, _): MarkdownView(blocks: MarkdownDocument(text).blocks).foregroundStyle(Look.ink)
        case .thought(let text, _): thought(text)
        case .tool(let call): ToolStep(call: call, continuesUp: continuesUp, continuesDown: continuesDown, isOpen: $isOpen)
        case .plan(let entries): plan(entries)
        case .stopped(let reason): note(reason == "cancelled" ? "You stopped it." : "It stopped: \(reason)", "stop.circle", Look.quiet)
        case .failure(let message): note(message, "exclamationmark.triangle", Look.failed)
        case .other(let kind): note(kind, "ellipsis.circle", Look.quiet)
        }
    }

    private func prompt(_ text: String) -> some View {
        HStack {
            Spacer(minLength: Look.Gap.wide * 2)
            Text(text).foregroundStyle(Look.ink)
                .padding(.horizontal, Look.Gap.large).padding(.vertical, Look.Gap.medium)
                .background(
                    Look.actWash,
                    in: .rect(cornerRadii: .init(topLeading: 18, bottomLeading: 18, bottomTrailing: 4, topTrailing: 18), style: .continuous))
        }
        .accessibilityElement(children: .combine).accessibilityLabel("You: \(text)")
    }

    private func thought(_ text: String) -> some View {
        VStack(alignment: .leading, spacing: Look.Gap.small) {
            Button { isOpen.toggle() } label: {
                Label("Thought for a moment", systemImage: isOpen ? "chevron.down" : "chevron.right")
            }
            .font(.footnote).foregroundStyle(Look.quiet)
            if isOpen { Text(text).font(.footnote).italic().foregroundStyle(Look.quiet) }
        }
    }

    private func plan(_ entries: [PlanEntry]) -> some View {
        VStack(alignment: .leading, spacing: Look.Gap.small) {
            ForEach(Array(entries.enumerated()), id: \.offset) { _, entry in
                let isDone = entry.status == .completed
                Label {
                    Text(entry.content).strikethrough(isDone, color: Look.quiet).foregroundStyle(isDone ? Look.quiet : Look.ink)
                } icon: {
                    Image(systemName: isDone ? "checkmark.circle.fill" : entry.status == .inProgress ? "circle.dotted" : "circle")
                        .foregroundStyle(isDone ? Look.done : entry.status == .inProgress ? Look.act : Look.quiet)
                }
                .font(.subheadline)
            }
        }
        .padding(Look.Gap.large).frame(maxWidth: .infinity, alignment: .leading).card()
    }

    private func note(_ text: String, _ symbol: String, _ tint: Color) -> some View {
        Label(text, systemImage: symbol).font(.footnote).foregroundStyle(tint).frame(maxWidth: .infinity)
    }
}

/// A tool call: a step on the track.
struct ToolStep: View {
    var call: ToolCall
    var continuesUp = false
    var continuesDown = false
    @Binding var isOpen: Bool
    @ScaledMetric(relativeTo: .subheadline) private var ring: CGFloat = 14

    var body: some View {
        HStack(alignment: .top, spacing: Look.Gap.medium) {
            track
            VStack(alignment: .leading, spacing: Look.Gap.small) {
                Button { isOpen.toggle() } label: { head }.buttonStyle(.plain)
                if isOpen { details.padding(.bottom, Look.Gap.small) }
            }
            .padding(.vertical, 6)
        }
        .accessibilityElement(children: .combine)
        .accessibilityHint(isOpen ? "Closes the details" : "Shows the details")
    }

    private var track: some View {
        VStack(spacing: 3) {
            Rectangle().fill(continuesUp ? Look.line : .clear).frame(width: 2, height: 7)
            node.frame(width: ring, height: ring)
            Rectangle().fill(continuesDown ? Look.line : .clear).frame(width: 2).frame(maxHeight: .infinity)
        }
        .frame(width: ring)
    }

    @ViewBuilder private var node: some View {
        switch call.status {
        case .completed: Circle().fill(Look.done).padding(1.5)
        case .failed: Image(systemName: "xmark").resizable().scaledToFit().fontWeight(.black).foregroundStyle(Look.failed).padding(2)
        case ToolCall.stopped, ToolCall.unknown: Circle().strokeBorder(Look.quiet, lineWidth: 2).padding(1)
        default:
            StateRing(call.isAsking ? .waiting : .working, size: 14)
        }
    }

    private var head: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(alignment: .firstTextBaseline, spacing: Look.Gap.small) {
                Text(verbatim: Exact.shown(call.title)).font(call.command == nil ? .subheadline : .subheadline.monospaced())
                    .lineLimit(isOpen ? nil : 1).foregroundStyle(Look.ink)
                Spacer(minLength: 0)
                counts
            }
            if let line = secondLine { Text(line).font(.footnote).foregroundStyle(call.status == .failed ? Look.failed : Look.quiet).lineLimit(2) }
        }
        .contentShape(.rect)
    }

    private var secondLine: String? {
        if let allowed = call.allowedInstead { return "Not what you allowed, which was: \(Exact.shown(allowed))" }
        return switch call.permission?.outcome {
        case .denied: "Denied by \(call.permission?.by == "human" ? "you" : call.permission?.by ?? "someone")"
        case .allowed where !call.isOver: "Allowed, running"
        case .unclear: "Answered. The log does not say how."
        default: call.purpose
        }
    }

    @ViewBuilder private var counts: some View {
        let diffs = call.changes.map { LineDiff($0) }
        if !diffs.isEmpty {
            HStack(spacing: Look.Gap.hair) {
                Text(verbatim: "+\(diffs.map(\.added).reduce(0, +))").foregroundStyle(Look.done)
                Text(verbatim: "\u{2212}\(diffs.map(\.removed).reduce(0, +))").foregroundStyle(Look.failed)
            }
            .font(.fact)
        }
    }

    @ViewBuilder private var details: some View {
        ForEach(call.changes, id: \.path) { DiffView(diff: LineDiff($0)) }
        if let output = call.output { MarkdownView(blocks: MarkdownDocument(output).blocks).font(.footnote) }
        if call.isCut { Text("The middle is left out here. The computer has all of it.").font(.caption).foregroundStyle(Look.quiet) }
    }
}
