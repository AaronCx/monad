import MonadKit
import MonadModels
import SwiftUI

extension EnvironmentValues {
    /// The part of the screen between the bars and above the keyboard, in global coordinates. Null until it is measured, and
    /// then nothing counts as seen.
    @Entry var visibleArea = CGRect.null
    /// A sheet or the cover of the lock is above this.
    @Entry var isUnderSomething = false
}

extension CGRect {
    /// To whole points: a half one more or less is no news, and one that comes and goes would never end.
    fileprivate var rounded: CGRect { CGRect(x: minX.rounded(), y: minY.rounded(), width: width.rounded(), height: height.rounded()) }
}

private struct MeasuredArea: ViewModifier {
    @State private var area = CGRect.null
    @Environment(\.isUnderSomething) private var isUnder
    @Environment(\.scenePhase) private var phase
    var isCovered: Bool
    var changed: (CGRect) -> Void

    func body(content: Content) -> some View {
        content
            .environment(\.visibleArea, isCovered || isUnder || phase != .active ? .null : area)
            .background {
                Color.clear.onGeometryChange(for: CGRect.self) { $0.frame(in: .global).rounded } action: {
                    area = $0
                    changed($0)
                }
            }
    }
}

extension View {
    /// For a screen that shows questions: goes around everything on it, also its bar below.
    /// `isCovered` while this screen has a sheet above it.
    func measuresVisibleArea(isCovered: Bool = false, _ changed: @escaping (CGRect) -> Void = { _ in }) -> some View {
        modifier(MeasuredArea(isCovered: isCovered, changed: changed))
    }

    /// Asks for the words that go with a no. Not on the card: the keyboard for them can take its place.
    func asksForNote(_ item: Binding<QuestionItem?>, deny: @escaping (QuestionItem, String?) -> Void) -> some View { modifier(NoteAlert(item: item, deny: deny)) }
}

private struct NoteAlert: ViewModifier {
    @Binding var item: QuestionItem?
    var deny: (QuestionItem, String?) -> Void
    @State private var note = ""

    func body(content: Content) -> some View {
        content.alert("Deny, and say why", isPresented: Binding(get: { item != nil }, set: { if !$0 { item = nil } }), presenting: item) { item in
            TextField("What should it do instead?", text: $note)
            Button("Deny", role: .destructive) {
                deny(item, note.isEmpty ? nil : note)
                note = ""
            }
            Button("Cancel", role: .cancel) { note = "" }
        } message: { _ in
            Text("The session gets your words as the next message.")
        }
    }
}

/// What an agent wrote, in a place where the app speaks: in quotes, so that nobody takes one for the other.
struct Said: View {
    var text: String
    /// A word of the app before it, for those who hear it.
    var heard = ""
    var body: some View {
        let words = Exact.quoted(Exact.shown(text))
        Text(verbatim: words).accessibilityLabel(Text(verbatim: heard + words))
    }
}

/// A question of an agent. It shows everything that an answer would allow, and one way to say yes, which works when all of it
/// was on screen. Nothing on it is coloured but the sign that it waits and what one can do.
///
/// Whoever shows it gives it the id of its question, so that another card, also of the same question, begins unread.
struct PermissionCard: View {
    var item: QuestionItem
    /// How long it waits, in a list of them.
    var waited: String?
    /// Above this height what is asked scrolls. Nil where the whole card does: two things that scroll, one in the other, can
    /// leave the button and the text with no place where both are seen.
    var tallest: CGFloat? = 180
    /// All questions that are shown, this one included. When one of them goes, the others move to where it was.
    var among: [QuestionItem.ID]
    /// Brings the card to the top, where it is in something that scrolls.
    var show: () -> Void = {}
    /// Asks for the words that go with a no.
    var note: () -> Void
    /// Says yes or no. What goes wrong is said outside, because the card can be gone by then.
    var answer: (_ yes: Bool) async -> Void
    @State private var reading = Reading()
    /// Nothing that appears or moves can be tapped at once: the finger may have been on its way to something else.
    @State private var settledAmong: [QuestionItem.ID]?
    @State private var ready: Sight?
    @State private var isBusy = false
    @State private var position = ScrollPosition()
    @State private var sight: Sight?
    @Environment(\.visibleArea) private var area
    @Environment(\.dynamicTypeSize) private var type

    private static let pause: Duration = {
        #if DEBUG
        // A test looks every second or so, and can only see a pause that is longer. It is never shorter.
        return .seconds(max(1, UserDefaults.standard.integer(forKey: "pause")))
        #else
        return .seconds(1)
        #endif
    }()
    private static let fade: CGFloat = 28

    private var machine: String { item.machine }
    private var isSettled: Bool { settledAmong == among }
    private var isRead: Bool { reading.isComplete && !area.isNull && sight?.area == area && sight?.type == type }
    private var isReady: Bool { isRead && sight == ready }

    var body: some View {
        #if DEBUG
        let _ = Drawn.count("PermissionCard") { Self._logChanges() }
        #endif
        VStack(alignment: .leading, spacing: Look.Gap.medium) {
            if let card = item.card {
                head(card.heading)
                subject(card)
                if !card.isWhole { notWhole(card) }
                ButtonPair {
                    if card.reject != nil { deny }
                    if card.allowOnce != nil { allow }
                }
                .disabled(isBusy || !isSettled || area.isNull)
                if card.reject == nil, card.allowOnce == nil { Text("It can be answered on \(machine).").font(.footnote).foregroundStyle(Look.quiet) }
            } else {
                head("A question for you")
                Text("This version of the app cannot read it. Answer it on \(machine).").font(.footnote).foregroundStyle(Look.ink)
            }
        }
        .padding(Look.Gap.large)
        .card(edge: Look.waitsText.opacity(0.5))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("A question of \(item.session)")
        .task(id: among) {
            try? await Task.sleep(for: Self.pause)
            if !Task.isCancelled { settledAmong = among }
        }
        // Where the strip took its place it comes back with what it knew, and has to wait again.
        .onDisappear { settledAmong = nil }
        .task(id: isRead ? sight : nil) {
            ready = nil
            guard isRead, let sight else { return }
            try? await Task.sleep(for: Self.pause)
            if !Task.isCancelled { ready = sight }
        }
    }

    private func say(_ yes: Bool) {
        guard isSettled, !isBusy, !area.isNull, !yes || (isRead && isReady) else { return }
        isBusy = true
        Task {
            await answer(yes)
            isBusy = false
        }
    }

    private func head(_ title: String) -> some View {
        HStack(alignment: .top, spacing: Look.Gap.medium) {
            StateRing(.waiting, size: type.isAccessibilitySize ? 20 : 26)
            Text(title).font(.headline).foregroundStyle(Look.ink).fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            if isBusy { ProgressView() } else if let waited { Text(waited).font(.fact).foregroundStyle(Look.waitsText) }
        }
    }

    // MARK: What it is about

    private func subject(_ card: QuestionCard) -> some View {
        ScrollView(.vertical) {
            CardSubject(item: item, card: card).equatable()
                .anchorPreference(key: SubjectBounds.self, value: .bounds) { $0 }
        }
        .scrollPosition($position)
        .scrollBounceBehavior(.basedOnSize)
        .scrollDisabled(tallest == nil)
        .frame(maxHeight: tallest.map { min($0, max(90, area.isNull ? $0 : area.height * 0.5)) }).fixedSize(horizontal: false, vertical: true)
        // Resolve both frames together. Two independent callbacks can combine a new box with an old line break.
        .overlayPreferenceValue(SubjectBounds.self) { anchor in
            GeometryReader { proxy in
                let box = proxy.frame(in: .global)
                let text = anchor.map { proxy[$0].offsetBy(dx: box.minX, dy: box.minY) } ?? .null
                let frame = Sight(text: text.isNull ? .null : text.rounded, box: box.rounded, area: area, type: type)
                Color.clear.onChange(of: frame, initial: true) { _, frame in look(frame) }
            }
            .allowsHitTesting(false)
        }
        .background { Look.sunken }
        .overlay(alignment: .bottom) {
            if sight?.goesOn == true { LinearGradient(colors: [Look.sunken.opacity(0), Look.sunken], startPoint: .top, endPoint: .bottom).frame(height: Self.fade).allowsHitTesting(false) }
        }
        .clipShape(.rect(cornerRadius: Look.smallCorner, style: .continuous))
    }

    private struct SubjectBounds: PreferenceKey {
        static var defaultValue: Anchor<CGRect>? { nil }
        static func reduce(value: inout Anchor<CGRect>?, nextValue: () -> Anchor<CGRect>?) { value = nextValue() ?? value }
    }

    private struct Sight: Equatable {
        let text, box, area: CGRect
        let type: DynamicTypeSize
        var goesOn: Bool { !text.isNull && text.maxY > box.maxY + 2 }
    }

    /// What of the text is between the edges of its box and on the screen now.
    private func look(_ frame: Sight) {
        guard sight != frame else { return }
        var now = sight?.type == frame.type ? reading : Reading()
        now.saw(text: frame.text, box: frame.box, in: frame.area, inline: tallest != nil, fade: frame.goesOn ? Self.fade : 0)
        sight = frame
        ready = nil
        if now != reading { reading = now }
    }

    /// To the first part that was not seen, with a line of what was: mostly a page further, and after folding the phone also
    /// back up.
    private func readOn() {
        guard let sight, !sight.text.isNull, !sight.box.isNull else { return show() }
        let (text, box) = (sight.text, sight.box)
        let now = box.minY - text.minY
        let target = min(max(0, (reading.firstUnseen ?? 0) - 20), max(0, text.height - box.height))
        // It is in its box, so the box is what is out of sight.
        if abs(target - now) < 2 { return show() }
        withAnimation(.easeOut(duration: 0.25)) { position.scrollTo(y: target) }
    }

    private func notWhole(_ card: QuestionCard) -> some View {
        Label {
            VStack(alignment: .leading, spacing: 2) {
                Text(
                    card.hasMore ? "This version of the app cannot show all of it. It can be allowed on \(machine)."
                        : card.cut == true || card.missing != nil ? "Too long to show whole. It can be allowed on \(machine)."
                        : card.changes?.contains(where: \.changesNothing) == true ? "The old and the new text of a change are the same. It can be allowed on \(machine)."
                        : "It does not say what it is about. It can be allowed on \(machine).")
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
            Button("Deny with a note", systemImage: "text.bubble", action: note)
        } label: {
            Text("Deny")
        } primaryAction: {
            say(false)
        }
        .buttonStyle(QuietButton(tint: Look.failed))
    }

    @ViewBuilder private var allow: some View {
        // Nobody allows what they have not had on screen. Both are of one size, so that the card is the same before and after.
        Button { if isRead { say(true) } else { readOn() } } label: {
            ZStack {
                Label("Allow once", systemImage: "touchid").opacity(isRead ? 1 : 0)
                Label("Read on", systemImage: "arrow.down").opacity(isRead ? 0 : 1)
            }
        }
        .buttonStyle(MainButton(isQuiet: !isRead)).disabled(isRead && !isReady)
        .accessibilityLabel(isRead ? "Allow once" : "Read on")
        .id(isRead)
    }
}

/// All that an answer would allow, and nothing else of the card. What is on screen of it is measured at each step of scrolling, and
/// a long change takes a moment to draw, so it is drawn anew only for another question. The id has the bytes of the card and the
/// name of the computer: for Swift two texts are the same when they look it.
private struct CardSubject: View, Equatable {
    var item: QuestionItem
    var card: QuestionCard

    nonisolated static func == (a: Self, b: Self) -> Bool { a.item.id == b.item.id }

    var body: some View {
        #if DEBUG
        let _ = Drawn.count("CardSubject")
        #endif
        VStack(alignment: .leading, spacing: Look.Gap.small) {
            if let command = card.command { ExactLines(lines: Exact.lines(command)) }
            // The computer adds to it what stands nowhere else: where a link leads, arguments, whose tool it is. Nothing tells
            // that from the words of the agent, so all of it is exact.
            if card.command == nil, card.changes == nil {
                ExactLines(lines: Exact.lines(card.title), heard: "Title: ").marked()
                if let words = card.aboutKind { Text(verbatim: words).font(.footnote).foregroundStyle(Look.quiet) }
            } else if card.command?.utf8.elementsEqual(card.title.utf8) != true {
                ExactText(card.title, before: "\u{201C}", after: "\u{201D}", heard: "Title: ").font(.fact).foregroundStyle(Look.quiet).marked()
            }
            if let reason = card.reason, !reason.isEmpty { Said(text: reason, heard: "The agent says: ").font(.subheadline).foregroundStyle(Look.quiet).marked() }
            // By place and not by path: one file can be changed in several places.
            ForEach(Array((card.changes ?? []).enumerated()), id: \.offset) { _, change in
                ExactText(change.path, before: "File: ").font(.fact.weight(.semibold))
                let diff = LineDiff(change)
                if let words = diff.aboutOldText { Text(words).font(.footnote) }
                DiffView(diff: diff, wraps: true)
            }
            let others = (card.paths ?? []).filter { path in !(card.changes ?? []).contains { $0.path.utf8.elementsEqual(path.utf8) } }
            if !others.isEmpty {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Also reaches:").font(.footnote)
                    ExactLines(lines: others, font: .fact)
                }
                .foregroundStyle(Look.quiet)
            }
            place(card)
            if let name = card.otherNameOfYes {
                ExactText(name, before: "The agent calls this answer \u{201C}", after: "\u{201D}.").font(.fact)
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
        .foregroundStyle(Look.ink).padding(Look.Gap.medium)
    }

    /// Which computer, where on it, and with what. Never cut: it is a part of what is allowed. What the agent sent has a word of
    /// the app before it: a folder can be named like a sentence of this card.
    private func place(_ card: QuestionCard) -> some View {
        // Its name is not from the agent, and a Mac has a curly apostrophe in it.
        let computer = Label(Exact.shown(item.machine), systemImage: "desktopcomputer")
        let folder = ExactText(card.folder, before: "Folder: ")
        return VStack(alignment: .leading, spacing: 2) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: Look.Gap.medium) { computer; folder }
                VStack(alignment: .leading, spacing: 2) { computer; folder.fixedSize(horizontal: false, vertical: true) }
            }
            if let tool = card.tool { ExactText(tool, before: "Tool: \u{201C}", after: "\u{201D}") }
        }
        .font(.fact).foregroundStyle(Look.quiet)
    }
}

extension View {
    /// Text that the agent can have written, beside lines of the app: with a bar along all of its rows. No text can draw that or
    /// leave it, so what looks like the end of the quotes, or like a line of the app, is still a part of it.
    fileprivate func marked() -> some View {
        padding(.leading, Look.Gap.medium).overlay(alignment: .leading) { Capsule().fill(Look.quiet).frame(width: 3) }
    }
}

/// A question that has no room where it is asked: a tap opens it on a screen of its own.
struct QuestionStrip: View {
    var count: Int
    var open: () -> Void

    var body: some View {
        Button(action: open) {
            HStack(spacing: Look.Gap.medium) {
                StateRing(.waiting, size: 22)
                Text(count == 1 ? "A question waits for you" : "\(count) questions wait for you").font(.subheadline.weight(.semibold))
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
                Image(systemName: "chevron.up").font(.footnote.bold())
            }
            .foregroundStyle(Look.waitsText).padding(Look.Gap.medium)
            .background(Look.waitsWash, in: .rect(cornerRadius: Look.corner, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("strip")
    }
}

/// Questions one under the other, where there is room for each.
struct QuestionList: View {
    var items: [QuestionItem]
    var now: Date
    /// Opens the session of a question, where that is not the one that is open.
    var open: ((QuestionItem) -> Void)?
    var notice: String?
    /// What it says when there is no question.
    var nothing = "Nothing waits for you."
    /// When nothing is left here to answer or to read.
    var whenDone: () -> Void = {}
    var answer: (_ item: QuestionItem, _ yes: Bool, _ note: String?) async -> Void
    @State private var noting: QuestionItem?
    /// A no with a note is on its way.
    @State private var isDenying = false
    @State private var position = ScrollPosition(idType: QuestionItem.ID.self)

    /// The questions go with the connection, but a note that is typed just then must not go with them: when it is sent, a
    /// notice says what became of it.
    private var isDone: Bool { items.isEmpty && notice == nil && noting == nil && !isDenying }

    var body: some View {
        VStack(spacing: 0) {
            list.measuresVisibleArea(isCovered: noting != nil)
            // An opaque notice must not cover any of the area treated as visible.
            if let notice { ProblemLine(text: notice).padding(Look.Gap.large) }
        }
        .background { Look.page.ignoresSafeArea() }
        .asksForNote($noting) { item, note in
            isDenying = true
            Task {
                await answer(item, false, note)
                isDenying = false
            }
        }
        .onChange(of: isDone) { if isDone { whenDone() } }
    }

    private var list: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: Look.Gap.wide) {
                if isDone {
                    Text(nothing).font(.subheadline).foregroundStyle(Look.quiet).multilineTextAlignment(.center)
                        .frame(maxWidth: .infinity).padding(.vertical, 80)
                }
                ForEach(items) { item in
                    VStack(alignment: .leading, spacing: Look.Gap.small) {
                        HStack {
                            Text(item.session).font(.subheadline.weight(.semibold)).foregroundStyle(Look.ink)
                            Spacer()
                            if let open { Button("Open") { open(item) }.font(.subheadline).foregroundStyle(Look.act) }
                        }
                        .padding(.horizontal, Look.Gap.hair)
                        PermissionCard(
                            item: item, waited: Ago.text(item.question.askedAt, now: now), tallest: nil, among: items.map(\.id),
                            show: { withAnimation { position.scrollTo(id: item.id, anchor: .top) } }, note: { noting = item }
                        ) { yes in await answer(item, yes, nil) }
                    }
                }
            }
            .scrollTargetLayout()
            .frame(maxWidth: Look.readingWidth).padding(Look.Gap.large).frame(maxWidth: .infinity)
        }
        .scrollPosition($position)
    }
}
