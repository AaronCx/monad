import MonadKit
import SwiftUI

/// A question of an agent. It shows everything that an answer would allow, and one way to say yes. Nothing on it is
/// coloured but the sign that it waits and what one can do.
struct PermissionCard: View {
    var card: QuestionCard
    var session: String
    var machine: String
    var waited: String?
    /// Above this height what is asked scrolls.
    var tallest: CGFloat = 180
    @State private var isRead = false
    @State private var position = ScrollPosition()
    @Environment(\.dynamicTypeSize) private var type

    var body: some View {
        VStack(alignment: .leading, spacing: Look.Gap.medium) {
            HStack(alignment: .top, spacing: Look.Gap.medium) {
                StateRing(.waiting, size: type.isAccessibilitySize ? 20 : 26)
                VStack(alignment: .leading, spacing: 2) {
                    Text(question).font(.headline).foregroundStyle(Look.ink)
                    if let reason = card.reason { Text(verbatim: Exact.shown(reason)).font(.subheadline).foregroundStyle(Look.quiet) }
                }
                .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
                if let waited { Text(waited).font(.fact).foregroundStyle(Look.waitsText) }
            }
            subject
            place
            if !card.isWhole { notWhole }
            ViewThatFits(in: .horizontal) {
                HStack(spacing: Look.Gap.small) { deny; allow }
                VStack(spacing: Look.Gap.small) { allow; deny }
            }
        }
        .padding(Look.Gap.large)
        .card(edge: Look.waitsText.opacity(0.5))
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

    private var subject: some View {
        ScrollView(.vertical) {
            VStack(alignment: .leading, spacing: Look.Gap.small) {
                if let command = card.command {
                    Text(verbatim: Exact.shown(command)).font(.callout.monospaced()).frame(maxWidth: .infinity, alignment: .leading)
                } else if card.changes == nil {
                    Text(verbatim: Exact.shown(card.title)).font(.callout.monospaced()).frame(maxWidth: .infinity, alignment: .leading)
                }
                ForEach(card.changes ?? [], id: \.path) { change in
                    Text(verbatim: Exact.shown(change.path)).font(.fact.weight(.semibold))
                    DiffView(diff: LineDiff(change), wraps: true)
                }
                // Where else it reaches.
                ForEach((card.paths ?? []).filter { path in !(card.changes ?? []).contains { $0.path == path } }, id: \.self) {
                    Text(verbatim: Exact.shown($0)).font(.fact).foregroundStyle(Look.quiet)
                }
            }
            .foregroundStyle(Look.ink).padding(Look.Gap.medium)
        }
        .scrollPosition($position)
        .scrollBounceBehavior(.basedOnSize)
        .onScrollGeometryChange(for: Bool.self) { $0.contentOffset.y + $0.containerSize.height >= $0.contentSize.height - 8 } action: { _, isAtEnd in
            if isAtEnd { isRead = true }
        }
        .frame(maxHeight: tallest).fixedSize(horizontal: false, vertical: true)
        .background { Look.sunken }
        .overlay(alignment: .bottom) {
            if !isRead {
                LinearGradient(colors: [Look.sunken.opacity(0), Look.sunken], startPoint: .top, endPoint: .bottom).frame(height: 36).allowsHitTesting(false)
            }
        }
        .clipShape(.rect(cornerRadius: Look.smallCorner, style: .continuous))
    }

    /// Which computer, and where on it. Never cut: it is a part of what is allowed.
    private var place: some View {
        let computer = Label(machine, systemImage: "desktopcomputer")
        let folder = Text(verbatim: Exact.shown(card.folder))
        return ViewThatFits(in: .horizontal) {
            HStack(spacing: Look.Gap.medium) { computer; folder }
            VStack(alignment: .leading, spacing: 2) { computer; folder.fixedSize(horizontal: false, vertical: true) }
        }
        .font(.fact).foregroundStyle(Look.quiet)
    }

    private var notWhole: some View {
        Label {
            Text(card.hasMore ? "This version of the app cannot show all of it. It can be allowed on \(machine)." : "Too long to show whole. It can be allowed on \(machine).")
            if let missing = card.missing { Text(verbatim: Exact.shown(missing)) }
        } icon: {
            Image(systemName: "scissors")
        }
        .font(.footnote).foregroundStyle(Look.ink)
    }

    private var deny: some View {
        Menu {
            Button("Deny", systemImage: "xmark") {}
            Button("Deny with a note", systemImage: "text.bubble") {}
        } label: {
            Text("Deny")
        } primaryAction: {
        }
        .buttonStyle(QuietButton(tint: Look.failed))
    }

    @ViewBuilder private var allow: some View {
        if card.allowOnce != nil {
            // Nobody allows what they have not had on screen.
            if isRead {
                Button {} label: { Label("Allow once", systemImage: "touchid").lineLimit(1) }.buttonStyle(MainButton())
            } else {
                Button { withAnimation { position.scrollTo(edge: .bottom) } } label: { Label("Read to the end", systemImage: "arrow.down").lineLimit(1) }
                    .buttonStyle(QuietButton(tint: Look.act))
            }
        }
    }
}
