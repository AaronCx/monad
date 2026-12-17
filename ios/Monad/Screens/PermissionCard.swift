import MonadKit
import MonadModels
import SwiftUI

/// A question of an agent. It shows everything that an answer would allow, and one way to say yes. Nothing on it is
/// coloured but the sign that it waits and what one can do.
struct PermissionCard: View {
    var item: QuestionItem
    /// How long it waits, in a list of them.
    var waited: String?
    /// Above this height what is asked scrolls.
    var tallest: CGFloat = 180
    /// Says yes or no, and gives what went wrong.
    var answer: (_ yes: Bool, _ note: String?) async -> String?
    @State private var isRead = false
    @State private var isBusy = false
    @State private var problem: String?
    @State private var isNoting = false
    @State private var note = ""
    @State private var position = ScrollPosition()
    @Environment(\.dynamicTypeSize) private var type

    private var machine: String { item.machine }

    var body: some View {
        VStack(alignment: .leading, spacing: Look.Gap.medium) {
            if let card = item.card {
                head(question(card), card.reason)
                subject(card)
                place(card)
                if !card.isWhole { notWhole(card) }
                if let problem { ProblemLine(text: problem) }
                ButtonPair {
                    if card.reject != nil { deny }
                    if card.allowOnce != nil { allow }
                }
                .disabled(isBusy)
                if card.reject == nil, card.allowOnce == nil { Text("It can be answered on \(machine).").font(.footnote).foregroundStyle(Look.quiet) }
            } else {
                head("A question for you", nil)
                Text("This version of the app cannot read it. Answer it on \(machine).").font(.footnote).foregroundStyle(Look.ink)
            }
        }
        .padding(Look.Gap.large)
        .card(edge: Look.waitsText.opacity(0.5))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("\(item.session) asks")
        .alert("Deny, and say why", isPresented: $isNoting) {
            TextField("What should it do instead?", text: $note)
            Button("Deny", role: .destructive) { say(false, note.isEmpty ? nil : note) }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("The session gets your words as the next message.")
        }
    }

    private func say(_ yes: Bool, _ note: String? = nil) {
        isBusy = true
        Task {
            problem = await answer(yes, note)
            isBusy = false
        }
    }

    private func head(_ title: LocalizedStringKey, _ reason: String?) -> some View {
        HStack(alignment: .top, spacing: Look.Gap.medium) {
            StateRing(.waiting, size: type.isAccessibilitySize ? 20 : 26)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.headline).foregroundStyle(Look.ink)
                if let reason { Text(verbatim: Exact.shown(reason)).font(.subheadline).foregroundStyle(Look.quiet) }
            }
            .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            if isBusy { ProgressView() } else if let waited { Text(waited).font(.fact).foregroundStyle(Look.waitsText) }
        }
    }

    private func question(_ card: QuestionCard) -> LocalizedStringKey {
        switch card.kind {
        case .execute: "Run this command?"
        case .edit: "Change this file?"
        case .fetch: "Open this address?"
        default: "Allow this?"
        }
    }

    private func subject(_ card: QuestionCard) -> some View {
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
    private func place(_ card: QuestionCard) -> some View {
        let computer = Label(machine, systemImage: "desktopcomputer")
        let folder = Text(verbatim: Exact.shown(card.folder))
        return ViewThatFits(in: .horizontal) {
            HStack(spacing: Look.Gap.medium) { computer; folder }
            VStack(alignment: .leading, spacing: 2) { computer; folder.fixedSize(horizontal: false, vertical: true) }
        }
        .font(.fact).foregroundStyle(Look.quiet)
    }

    private func notWhole(_ card: QuestionCard) -> some View {
        Label {
            VStack(alignment: .leading, spacing: 2) {
                Text(card.hasMore ? "This version of the app cannot show all of it. It can be allowed on \(machine)." : "Too long to show whole. It can be allowed on \(machine).")
                if let missing = card.missing { Text("Not shown: \(Exact.shown(missing))").foregroundStyle(Look.quiet) }
            }
        } icon: {
            Image(systemName: "scissors")
        }
        .font(.footnote).foregroundStyle(Look.ink)
    }

    private var deny: some View {
        Menu {
            Button("Deny", systemImage: "xmark") { say(false) }
            Button("Deny with a note", systemImage: "text.bubble") { isNoting = true }
        } label: {
            Text("Deny")
        } primaryAction: {
            say(false)
        }
        .buttonStyle(QuietButton(tint: Look.failed))
    }

    @ViewBuilder private var allow: some View {
        // Nobody allows what they have not had on screen.
        if isRead {
            Button { say(true) } label: { Label("Allow once", systemImage: "touchid") }.buttonStyle(MainButton())
        } else {
            Button { withAnimation { position.scrollTo(edge: .bottom) } } label: { Label("Read to the end", systemImage: "arrow.down") }
                .buttonStyle(QuietButton(tint: Look.act))
        }
    }
}
