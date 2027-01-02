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
    /// What to say at a message that the agent never got.
    var lost: String?
    /// What the app says of it, where it is no message and no step.
    var note: RowNote?
    /// Where the photos and files of a message come from.
    var photos: any TakesPhotos
    @Binding var isOpen: Bool
    /// All that a command printed, and not only its end.
    @Binding var showsAll: Bool

    var body: some View {
        switch item.row.content {
        case .prompt(let text, _): SaidWithPhotos(text: item.unseen?.shown ?? text, attachments: item.row.attachments, photos: photos, lost: lost)
        case .quoted: note("quote.opening", Look.quiet)
        case .agent: MarkdownView(blocks: item.blocks).foregroundStyle(Look.ink).textSelection(.enabled)
        case .thought: thought
        case .tool(let call): ToolStep(item: item, call: call, continuesUp: continuesUp, continuesDown: continuesDown, isOpen: $isOpen, showsAll: $showsAll)
        case .plan(let entries): plan(entries)
        case .stopped: note("stop.circle", Look.quiet)
        case .failure where note?.isNoFault == true: note("info.circle", Look.quiet, at: .leading)
        case .failure, .refused: note("exclamationmark.triangle", Look.failed, at: .leading)
        case .options: note("slider.horizontal.3", Look.quiet)
        case .permissions(let change): note(change.to == .ask ? "hand.raised" : "bolt", Look.quiet, at: .leading)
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

    /// The words of the app, and what the agent or the computer says under them, in quotes and beside a line, so that all of it is seen as such.
    /// `place`: where the words stand without any of those. What went wrong can take several lines, and begins where they do.
    @ViewBuilder private func note(_ symbol: String, _ tint: Color, at place: Alignment = .center) -> some View {
        if let note {
            let label = label(note, symbol, tint)
            if let said = note.said {
                VStack(alignment: .leading, spacing: Look.Gap.small) {
                    label
                    Said(text: said).font(.footnote).foregroundStyle(Look.quiet).textSelection(.enabled).padding(.leading, Look.Gap.medium)
                        .overlay(alignment: .leading) { Capsule().fill(Look.line).frame(width: 3) }
                }
                .frame(maxWidth: .infinity, alignment: .leading).accessibilityElement(children: .combine)
            } else {
                label.frame(maxWidth: .infinity, alignment: place)
            }
        }
    }

    /// Who had the chat then is not who says what stands below. So the name is at the other end, or above the words, and says what it is.
    @ViewBuilder private func label(_ note: RowNote, _ symbol: String, _ tint: Color) -> some View {
        let words = Label(note.words, systemImage: symbol).font(.footnote).foregroundStyle(tint)
        if let name = note.provider {
            let provider = Text(verbatim: "Provider: \(name)").font(.caption).foregroundStyle(Look.quiet)
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: Look.Gap.medium) { words; Spacer(minLength: 0); provider }
                VStack(alignment: .leading, spacing: Look.Gap.hair) { provider; words }
            }
        } else {
            words
        }
    }
}

/// What the person said. Pale when the agent never got it. Whoever shows it says so under it, with what can be done.
struct PromptBubble: View {
    var text: String
    var lost: String?

    var body: some View {
        let isLost = lost != nil
        let shape = UnevenRoundedRectangle(cornerRadii: .init(topLeading: 18, bottomLeading: 18, bottomTrailing: 4, topTrailing: 18), style: .continuous)
        HStack {
            Spacer(minLength: Look.Gap.wide * 2)
            Text(text).foregroundStyle(isLost ? Look.quiet : Look.ink).textSelection(.enabled)
                .padding(.horizontal, Look.Gap.large).padding(.vertical, Look.Gap.medium)
                .background(isLost ? Look.sunken : Look.actWash, in: shape)
                .overlay { if isLost { shape.strokeBorder(Look.line) } }
        }
        .accessibilityElement(children: .combine).accessibilityLabel("You: \(text)").accessibilityValue(lost ?? "")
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
    @Binding var showsAll: Bool
    @ScaledMetric(relativeTo: .subheadline) private var ring: CGFloat = 14
    /// A command, its changes and what it printed scroll in themselves where they are higher. With a row that grows by many screens at a tap the
    /// conversation loses its place, and nothing of it is drawn then.
    static let highest: CGFloat = 320

    var body: some View {
        HStack(alignment: .top, spacing: Look.Gap.medium) {
            track.accessibilityHidden(true)
            VStack(alignment: .leading, spacing: Look.Gap.small) {
                // One element without its details: hundreds of lines would be read in one go, and nothing in them could be tapped.
                Button { isOpen.toggle() } label: { head }.buttonStyle(.plain)
                    .accessibilityElement(children: .combine)
                    .accessibilityValue(call.spokenState)
                    .accessibilityHint(isOpen ? "Closes the details" : "Shows the details")
                if isOpen { details.padding(.bottom, Look.Gap.small) }
            }
            .padding(.vertical, 6)
        }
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
                name.lineLimit(isOpen && !isTitleLong ? nil : 1).foregroundStyle(Look.ink)
                Spacer(minLength: 0)
                if !item.diffs.isEmpty { Counts(added: item.added, removed: item.removed) }
            }
            if let note = CallNote(call, mine: deviceId) {
                // It can have a whole command in it.
                Label { LongText(parts: AttributedString(note.words).parts(letters: 1000)) } icon: { Image(systemName: note.symbol) }
                    .font(.footnote).foregroundStyle(note.isBad ? Look.failed : Look.quiet)
            }
            if let purpose = call.purpose { Said(text: purpose).font(.footnote).foregroundStyle(Look.quiet).lineLimit(2) }
        }
        .contentShape(.rect)
    }

    /// A page can begin with something that a command printed, and that names none.
    private var name: Text {
        call.title.isEmpty
            ? Text("A step without a name").font(.subheadline)
            : Text(verbatim: Exact.shown(short ?? call.title)).font(call.command == nil ? .subheadline : .subheadline.monospaced())
    }

    /// Most agents call a command by itself, and that can be a whole file. The head has one line of it then, and the details have the rest.
    private var isTitleLong: Bool { call.title.utf8.count > 400 || call.title.count(where: \.isNewline) > 5 }

    /// The three dots are for VoiceOver too, which does not see that a line is cut.
    private var short: String? { isTitleLong && call.title.count > 200 ? call.title.prefix(200) + "\u{2026}" : nil }

    /// What the head does not say, or not to its end.
    private var told: [String] { [isTitleLong ? call.title : nil, call.command == call.title ? nil : call.command].compactMap(\.self) }

    @ViewBuilder private var details: some View {
        // Nothing of a command is hidden when one looks at it.
        ForEach(Array(told.enumerated()), id: \.offset) { _, words in
            let parts = AttributedString(Exact.shown(words)).parts(letters: 1000)
            if parts.count > 1 {
                Button("Copy", systemImage: "doc.on.doc") { UIPasteboard.general.string = words }
                    .labelStyle(.iconOnly).font(.footnote).foregroundStyle(Look.quiet).frame(minWidth: 44, minHeight: 44).contentShape(.rect).buttonStyle(.plain)
                    .frame(maxWidth: .infinity, alignment: .trailing)
            }
            LongText(parts: parts).font(.code).foregroundStyle(Look.ink).textSelection(.enabled).scrolls(above: Self.highest)
        }
        if !item.diffs.isEmpty {
            VStack(alignment: .leading, spacing: Look.Gap.small) {
                ForEach(Array(zip(call.changes, item.diffs).enumerated()), id: \.offset) { _, change in
                    if call.changes.count > 1 || !call.title.contains(change.0.path.split(separator: "/").last ?? "") { Text(verbatim: Exact.shown(change.0.path)).font(.fact).foregroundStyle(Look.quiet) }
                    // A line of it is three texts.
                    DiffView(diff: change.1).accessibilityElement(children: .combine)
                }
            }
            .scrolls(above: Self.highest)
        }
        if !item.printed.isEmpty {
            PrintedBlock(lines: item.printed, output: call.output ?? "", isRunning: !call.isOver, showsAll: $showsAll)
        } else if !item.blocks.isEmpty {
            // The end of what a command printed says how it went. Anything else is read from its beginning.
            MarkdownView(blocks: item.blocks).font(.footnote).textSelection(.enabled).scrolls(above: Self.highest, isEndFirst: call.kind == .execute)
        }
        Group {
            if let note = Printed.note(on: call) { Text(note) }
            if call.isCut { Text(Printed.isCut) }
        }
        .font(.caption).foregroundStyle(Look.quiet)
    }
}
