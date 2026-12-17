import MonadKit
import SwiftUI

/// A question of an agent. It shows everything that an answer would allow, and one way to say yes.
struct PermissionCard: View {
    var card: QuestionCard
    var session: String
    var machine: String
    var waited: String?
    /// Above this height what is asked scrolls.
    var tallest: CGFloat = 180

    var body: some View {
        VStack(alignment: .leading, spacing: Look.Gap.medium) {
            HStack(alignment: .top, spacing: Look.Gap.medium) {
                StateRing(.waiting, size: 26)
                VStack(alignment: .leading, spacing: 2) {
                    Text(question).font(.headline).foregroundStyle(Look.ink)
                    if let reason = card.reason { Text(reason).font(.subheadline).foregroundStyle(Look.quiet) }
                }
                Spacer(minLength: 0)
                if let waited { Text(waited).font(.fact).foregroundStyle(Look.signal) }
            }
            subject
            HStack(spacing: Look.Gap.hair) {
                Image(systemName: "desktopcomputer")
                Text(verbatim: "\(machine)  \(Exact.shown(card.folder))").lineLimit(1).truncationMode(.head)
            }
            .font(.fact).foregroundStyle(Look.quiet)
            if card.cut == true {
                Label("Too long to show whole, so it cannot be allowed here.", systemImage: "scissors").font(.footnote).foregroundStyle(Look.signal)
            }
            buttons
        }
        .padding(Look.Gap.large)
        .card(edge: Look.signal.opacity(0.55))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("\(session) asks")
    }

    private var question: LocalizedStringKey {
        switch card.kind {
        case .execute: "Run this command?"
        case .edit: "Change this file?"
        case .fetch: "Open this address?"
        default: "Allow this?"
        }
    }

    @ViewBuilder private var subject: some View {
        ScrollView(.vertical) {
            VStack(alignment: .leading, spacing: Look.Gap.small) {
                if let command = card.command {
                    Text(CodeInk.colour(Exact.shown(command), language: "bash")).font(.callout.monospaced())
                        .frame(maxWidth: .infinity, alignment: .leading)
                } else if let changes = card.changes {
                    ForEach(changes, id: \.path) { change in
                        Text(verbatim: Exact.shown(change.path)).font(.fact)
                        DiffView(diff: LineDiff(from: change.old, to: change.new))
                    }
                } else {
                    Text(verbatim: Exact.shown(card.title)).font(.callout.monospaced())
                }
            }
            .foregroundStyle(Look.ink).padding(Look.Gap.medium)
        }
        .scrollBounceBehavior(.basedOnSize)
        .frame(maxHeight: tallest).fixedSize(horizontal: false, vertical: true)
        .background(Look.sunken, in: .rect(cornerRadius: Look.smallCorner, style: .continuous))
    }

    private var buttons: some View {
        HStack(spacing: Look.Gap.small) {
            Menu {
                Button("Deny", systemImage: "xmark") {}
                Button("Deny with a note", systemImage: "text.bubble") {}
            } label: {
                Text("Deny")
            } primaryAction: {
            }
            .buttonStyle(QuietButton(tint: Look.bad))
            if card.allowOnce != nil {
                Button {} label: { Label("Allow once", systemImage: "touchid") }.buttonStyle(MainButton())
            }
        }
    }
}
