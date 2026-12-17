import MonadKit
import MonadModels
import SwiftUI

extension EnvironmentValues {
    /// The part of the screen between the bars and above the keyboard, in global coordinates. Null until it is measured, and
    /// then nothing counts as seen.
    @Entry var visibleArea = CGRect.null
}

private struct MeasuredArea: ViewModifier {
    @State private var area = CGRect.null
    var changed: (CGRect) -> Void

    func body(content: Content) -> some View {
        content
            .environment(\.visibleArea, area)
            .background {
                Color.clear.onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: {
                    area = $0
                    changed($0)
                }
            }
    }
}

extension View {
    /// For a screen that shows questions: goes around everything on it, also its bar below.
    func measuresVisibleArea(_ changed: @escaping (CGRect) -> Void = { _ in }) -> some View { modifier(MeasuredArea(changed: changed)) }
}

/// What an agent wrote, in a place where the app speaks: in quotes, so that nobody takes one for the other.
struct Said: View {
    var text: String
    var body: some View { Text(verbatim: "\u{201C}\(Exact.shown(text))\u{201D}") }
}

/// A question of an agent. It shows everything that an answer would allow, and one way to say yes, which works when all of it
/// was on screen. Nothing on it is coloured but the sign that it waits and what one can do.
///
/// Whoever shows it gives it the id of its question, so that another card, also of the same question, begins unread.
struct PermissionCard: View {
    var item: QuestionItem
    /// How long it waits, in a list of them.
    var waited: String?
    /// Above this height what is asked scrolls.
    var tallest: CGFloat = 180
    /// Brings the card to the top, where it is in something that scrolls.
    var show: () -> Void = {}
    /// Says yes or no, and gives what went wrong.
    var answer: (_ yes: Bool, _ note: String?) async -> String?
    @State private var reading = Reading()
    /// Nothing that appears can be tapped at once: the finger may have been on its way to something else.
    @State private var isSettled = false
    @State private var isReady = false
    @State private var isBusy = false
    @State private var problem: String?
    @State private var isNoting = false
    @State private var note = ""
    @State private var position = ScrollPosition()
    @State private var text = CGRect.null
    @State private var box = CGRect.null
    @Environment(\.visibleArea) private var area
    @Environment(\.dynamicTypeSize) private var type

    private static let pause: Duration = .seconds(1)
    private static let fade: CGFloat = 28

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
                .disabled(isBusy || !isSettled)
                if card.reject == nil, card.allowOnce == nil { Text("It can be answered on \(machine).").font(.footnote).foregroundStyle(Look.quiet) }
            } else {
                head("A question for you", nil)
                Text("This version of the app cannot read it. Answer it on \(machine).").font(.footnote).foregroundStyle(Look.ink)
            }
        }
        .padding(Look.Gap.large)
        .card(edge: Look.waitsText.opacity(0.5))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("A question of \(item.session)")
        .task {
            try? await Task.sleep(for: Self.pause)
            isSettled = true
        }
        .task(id: reading.isComplete) {
            isReady = false
            guard reading.isComplete else { return }
            try? await Task.sleep(for: Self.pause)
            if !Task.isCancelled { isReady = true }
        }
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
                if let reason, !reason.isEmpty { Said(text: reason).font(.subheadline).foregroundStyle(Look.quiet) }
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

    // MARK: What it is about

    private func subject(_ card: QuestionCard) -> some View {
        ScrollView(.vertical) {
            VStack(alignment: .leading, spacing: Look.Gap.small) {
                if let command = card.command { Text(verbatim: Exact.shown(command)).font(.callout.monospaced()) }
                if card.command == nil || card.command != card.title && !(card.changes ?? []).isEmpty {
                    Text(verbatim: Exact.shown(card.title)).font(card.changes == nil ? .callout.monospaced() : .fact)
                }
                // By place and not by path: one file can be changed in several places.
                ForEach(Array((card.changes ?? []).enumerated()), id: \.offset) { _, change in
                    Text(verbatim: Exact.shown(change.path)).font(.fact.weight(.semibold))
                    DiffView(diff: LineDiff(change), wraps: true)
                }
                // Where else it reaches.
                ForEach(Array((card.paths ?? []).filter { path in !(card.changes ?? []).contains { $0.path == path } }.enumerated()), id: \.offset) { _, path in
                    Text(verbatim: Exact.shown(path)).font(.fact).foregroundStyle(Look.quiet)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .foregroundStyle(Look.ink).padding(Look.Gap.medium)
            .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { text = $0 }
        }
        .scrollPosition($position)
        .scrollBounceBehavior(.basedOnSize)
        .frame(maxHeight: min(tallest, max(90, area.isNull ? tallest : area.height * 0.5))).fixedSize(horizontal: false, vertical: true)
        .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { box = $0 }
        // All three of one moment: the new place of one with the old one of another would be a view that never was.
        .onChange(of: [text, box, area], initial: true) { look() }
        .background { Look.sunken }
        .overlay(alignment: .bottom) {
            if goesOn { LinearGradient(colors: [Look.sunken.opacity(0), Look.sunken], startPoint: .top, endPoint: .bottom).frame(height: Self.fade).allowsHitTesting(false) }
        }
        .clipShape(.rect(cornerRadius: Look.smallCorner, style: .continuous))
    }

    /// There is more of it below.
    private var goesOn: Bool { !text.isNull && !box.isNull && text.maxY > box.maxY + 2 }

    /// What of the text is between the edges of its box and on the screen now.
    private func look() {
        guard !text.isNull, !box.isNull, !area.isNull else { return }
        let window = box.intersection(area)
        guard !window.isNull, window.height > 0 else { return }
        reading.saw(from: window.minY - text.minY, to: window.maxY - text.minY - (goesOn ? Self.fade : 0), of: text.height)
    }

    /// One page further, with a line of the last one, so that nothing is jumped over.
    private func readOn() {
        guard goesOn else { return show() }
        let page = max(40, box.intersection(area).height - Self.fade - 20)
        withAnimation(.easeOut(duration: 0.25)) { position.scrollTo(y: min(box.minY - text.minY + page, text.height - box.height)) }
    }

    /// Which computer, and where on it. Never cut: it is a part of what is allowed.
    private func place(_ card: QuestionCard) -> some View {
        let computer = Label(machine, systemImage: "desktopcomputer")
        let folder = Text(verbatim: Exact.shown(card.folder) + (card.tool.map { "  (\(Exact.shown($0)))" } ?? ""))
        return ViewThatFits(in: .horizontal) {
            HStack(spacing: Look.Gap.medium) { computer; folder }
            VStack(alignment: .leading, spacing: 2) { computer; folder.fixedSize(horizontal: false, vertical: true) }
        }
        .font(.fact).foregroundStyle(Look.quiet)
    }

    private func notWhole(_ card: QuestionCard) -> some View {
        Label {
            VStack(alignment: .leading, spacing: 2) {
                Text(
                    card.hasMore ? "This version of the app cannot show all of it. It can be allowed on \(machine)."
                        : card.cut == true || card.missing != nil ? "Too long to show whole. It can be allowed on \(machine)." : "It does not say what it is about. It can be allowed on \(machine).")
                if let missing = card.missing { Text("Not shown: \(Exact.shown(missing))").foregroundStyle(Look.quiet) }
            }
        } icon: {
            Image(systemName: "scissors")
        }
        .font(.footnote).foregroundStyle(Look.ink)
    }

    // MARK: Answers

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
        if reading.isComplete {
            Button { say(true) } label: { Label("Allow once", systemImage: "touchid") }.buttonStyle(MainButton()).disabled(!isReady)
        } else {
            Button(action: readOn) { Label("Read on", systemImage: "arrow.down") }.buttonStyle(QuietButton(tint: Look.act))
        }
    }
}

/// A question that has no room where it is asked. It opens by itself on a screen of its own.
struct QuestionStrip: View {
    var count: Int
    var open: () -> Void

    var body: some View {
        Button(action: open) {
            HStack(spacing: Look.Gap.medium) {
                StateRing(.waiting, size: 22)
                Text(count == 1 ? "A question waits for you" : "\(count) questions wait for you").font(.subheadline.weight(.semibold)).lineLimit(1)
                Spacer(minLength: 0)
                Image(systemName: "chevron.up").font(.footnote.bold())
            }
            .foregroundStyle(Look.waitsText).padding(Look.Gap.medium)
            .background(Look.waitsWash, in: .rect(cornerRadius: Look.corner, style: .continuous))
        }
        .buttonStyle(.plain)
    }
}

/// Questions one under the other, where there is room for each.
struct QuestionList: View {
    var items: [QuestionItem]
    var now: Date
    /// Opens the session of a question, where that is not the one that is open.
    var open: ((QuestionItem) -> Void)?
    var notice: String?
    var answer: (_ item: QuestionItem, _ yes: Bool, _ note: String?) async -> String?
    @State private var position = ScrollPosition(idType: String.self)

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: Look.Gap.wide) {
                if let notice { ProblemLine(text: notice) }
                if items.isEmpty { Text("Nothing waits for you.").font(.subheadline).foregroundStyle(Look.quiet).frame(maxWidth: .infinity).padding(.vertical, 80) }
                ForEach(items) { item in
                    VStack(alignment: .leading, spacing: Look.Gap.small) {
                        HStack {
                            Text(item.session).font(.subheadline.weight(.semibold)).foregroundStyle(Look.ink)
                            Spacer()
                            if let open { Button("Open") { open(item) }.font(.subheadline).foregroundStyle(Look.act) }
                        }
                        .padding(.horizontal, Look.Gap.hair)
                        PermissionCard(
                            item: item, waited: Ago.text(item.question.askedAt, now: now), tallest: 240,
                            show: { withAnimation { position.scrollTo(id: item.id, anchor: .top) } }
                        ) { yes, note in await answer(item, yes, note) }
                    }
                }
            }
            .scrollTargetLayout()
            .frame(maxWidth: Look.readingWidth).padding(Look.Gap.large).frame(maxWidth: .infinity)
        }
        .scrollPosition($position)
        .background { Look.page.ignoresSafeArea() }
        .measuresVisibleArea()
    }
}
