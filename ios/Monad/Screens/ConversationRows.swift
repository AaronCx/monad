import MonadKit
import MonadModels
import SwiftUI

/// One row of a conversation. What the person says has a shape; what the agent says is plain text, because it is most of the
/// screen; what the agent does hangs on a track, a line with a small ring for each step.
struct ConversationRow: View {
    var item: ConversationItem
    /// Whether the rows around it are steps too, so that the track goes on.
    var continuesUp = false
    var continuesDown = false
    @Binding var isOpen: Bool

    var body: some View {
        switch item.row.content {
        case .prompt(let text, _): PromptBubble(text: text)
        case .quoted: note("quote.opening", Look.quiet)
        case .agent: MarkdownView(blocks: item.blocks).foregroundStyle(Look.ink).textSelection(.enabled)
        case .thought: thought
        case .tool(let call): ToolStep(item: item, call: call, continuesUp: continuesUp, continuesDown: continuesDown, isOpen: $isOpen)
        case .plan(let entries): plan(entries)
        case .stopped: note("stop.circle", Look.quiet)
        case .failure: note("exclamationmark.triangle", Look.failed)
        case .other: note("ellipsis.circle", Look.quiet)
        }
    }

    private var thought: some View {
        VStack(alignment: .leading, spacing: Look.Gap.small) {
            Button { isOpen.toggle() } label: {
                Label("Thought for a moment", systemImage: isOpen ? "chevron.down" : "chevron.right")
            }
            .font(.footnote).foregroundStyle(Look.quiet)
            if isOpen { MarkdownView(blocks: item.blocks).font(.footnote).foregroundStyle(Look.quiet) }
        }
    }

    private func plan(_ entries: [PlanEntry]) -> some View {
        VStack(alignment: .leading, spacing: Look.Gap.small) {
            // The signs say what the agent says of its steps, and nobody checked that.
            Text("The agent's plan").font(.footnote).foregroundStyle(Look.quiet)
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

    /// The words of the app, and what the agent says under them, in quotes and beside a line, so that all of it is seen as such.
    @ViewBuilder private func note(_ symbol: String, _ tint: Color) -> some View {
        if let note = RowNote(item.row.content) {
            let label = Label(note.words, systemImage: symbol).font(.footnote).foregroundStyle(tint)
            if let said = note.said {
                VStack(alignment: .leading, spacing: Look.Gap.small) {
                    label
                    Said(text: said).font(.footnote).foregroundStyle(Look.quiet).textSelection(.enabled).padding(.leading, Look.Gap.medium)
                        .overlay(alignment: .leading) { Capsule().fill(Look.line).frame(width: 3) }
                }
                .frame(maxWidth: .infinity, alignment: .leading).accessibilityElement(children: .combine)
            } else {
                label.frame(maxWidth: .infinity)
            }
        }
    }
}

/// What the person said.
struct PromptBubble: View {
    var text: String

    var body: some View {
        HStack {
            Spacer(minLength: Look.Gap.wide * 2)
            Text(text).foregroundStyle(Look.ink).textSelection(.enabled)
                .padding(.horizontal, Look.Gap.large).padding(.vertical, Look.Gap.medium)
                .background(
                    Look.actWash,
                    in: .rect(cornerRadii: .init(topLeading: 18, bottomLeading: 18, bottomTrailing: 4, topTrailing: 18), style: .continuous))
        }
        .accessibilityElement(children: .combine).accessibilityLabel("You: \(text)")
    }
}

struct Counts: View {
    var added: Int
    var removed: Int

    var body: some View {
        HStack(spacing: Look.Gap.hair) {
            Text(verbatim: "+\(added)").foregroundStyle(Look.done)
            Text(verbatim: "\u{2212}\(removed)").foregroundStyle(Look.failed)
        }
        .font(.fact).fixedSize()
        .accessibilityElement().accessibilityLabel("\(added) lines added, \(removed) removed")
    }
}

extension EnvironmentValues {
    /// This phone, as the log of the conversation's computer has it.
    @Entry var deviceId = ""
}

/// A tool call: a step on the track.
struct ToolStep: View {
    @Environment(\.deviceId) private var deviceId
    var item: ConversationItem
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
                if !item.diffs.isEmpty { Counts(added: item.added, removed: item.removed) }
            }
            if let verdict { Label(verdict.text, systemImage: verdict.symbol).font(.footnote).foregroundStyle(verdict.isBad ? Look.failed : Look.quiet) }
            if let purpose = call.purpose { Said(text: purpose).font(.footnote).foregroundStyle(Look.quiet).lineLimit(2) }
        }
        .contentShape(.rect)
    }

    /// What became of a question about it. The app says this, and what the agent says is in quotes.
    private var verdict: (text: String, symbol: String, isBad: Bool)? {
        if let allowed = call.allowedInstead { return ("Not what you allowed, which was: \(Exact.quoted(Exact.shown(allowed)))", "exclamationmark.triangle", true) }
        return switch call.permission?.outcome {
        case .denied: ("Denied \(Words.who(call.permission?.by, device: call.permission?.deviceId, mine: deviceId))", "hand.raised", true)
        case .allowed where Words.isUnasked(call.permission?.by, device: call.permission?.deviceId):
            (call.isOver ? "Ran without a question" : "Runs without a question", "bolt", false)
        case .allowed where !call.isOver: ("Allowed, running", "checkmark", false)
        case .unclear: ("Answered. The log does not say how.", "questionmark.circle", false)
        default: nil
        }
    }

    @ViewBuilder private var details: some View {
        // Nothing of a command is hidden when one looks at it.
        if let command = call.command, command != call.title {
            Text(verbatim: Exact.shown(command)).font(.code).foregroundStyle(Look.ink).textSelection(.enabled)
        }
        ForEach(Array(zip(call.changes, item.diffs).enumerated()), id: \.offset) { _, change in
            if call.changes.count > 1 || !call.title.contains(change.0.path.split(separator: "/").last ?? "") { Text(verbatim: Exact.shown(change.0.path)).font(.fact).foregroundStyle(Look.quiet) }
            DiffView(diff: change.1)
        }
        if !item.blocks.isEmpty { MarkdownView(blocks: item.blocks).font(.footnote).textSelection(.enabled) }
        if call.isCut { Text("The middle is left out here. The computer has all of it.").font(.caption).foregroundStyle(Look.quiet) }
    }
}
