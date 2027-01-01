import MonadKit
import MonadModels
import SwiftUI

/// Who gets a whole chat, in the computer's words, and the yes to that. It is the same for a chat that is there and for one that begins: whoever
/// shows it says what the yes is called and what it does. What it means that a session does not ask is read here too.
///
/// The model keeps the page, so a screen that is made anew, as after folding the phone, shows the same one. No finger can pull it away: it ends
/// with "Not now" or with an answer. It is the next page in the stack of the sheet where the model was chosen.
struct AgreementScreen<Above: View>: View {
    /// Nil once the model has none any more. The last one stays in sight while the screen goes away, with nothing on it to tap.
    var page: AgreementPage?
    /// The name of the computer.
    var machine: String
    /// The words of the button that says yes.
    var yes: String
    /// Whether the yes asks for a finger. One that only chooses something does not.
    var isSigned = true
    /// Whether nothing else keeps a yes from counting now. A start needs its computer.
    var canSayYes = true
    /// Where `above` has no room for all of it, what stands last there is in sight.
    var isEndFirst = false
    /// Stands in the place of the yes, where this phone cannot give one.
    var whyNoYes: String?
    /// For a yes that has to bring photos to the computer first. `words`: which one is on its way, and nil before the first and after the last one. `widest`:
    /// the longest of those words. The button has the room for it from the beginning, so that nothing moves once the page was read.
    var progress: (words: String?, widest: String, stop: () -> Void)?
    /// The same for a yes before which the computer is asked who gets the message, more than once if need be. Nothing stops that: it is over by itself. The name
    /// of a computer can be long, so the button shows two lines of it at most, and the page keeps its room.
    var asking: (words: String?, widest: String)?
    /// What of the page is on screen, each time that this changes.
    var saw: (Reading, AgreementPage.ID) -> Void
    var notNow: () -> Void
    var agree: () -> Void
    /// Stands above the buttons.
    @ViewBuilder var above: Above
    @State private var last: AgreementPage?

    var body: some View {
        ZStack {
            // Another page begins unread and at its top, also where it says the same.
            if let shown = page ?? last { OnePage(page: shown, screen: self).id(shown.id) }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background { Look.page.ignoresSafeArea() }
        .onChange(of: page, initial: true) { if let page { last = page } }
        .interactiveDismissDisabled()
        .navigationBarBackButtonHidden()
        .toolbarVisibility(.hidden, for: .navigationBar)
    }
}

private struct OnePage<Above: View>: View {
    let page: AgreementPage
    let screen: AgreementScreen<Above>
    @State private var seen = Seen()
    @State private var position = ScrollPosition()
    @State private var height: CGFloat = 0
    @AccessibilityFocusState private var focus: Heard?

    enum Heard { case title, note }

    /// The yes is under way, or the page is over.
    private var isOff: Bool { page.isBusy || screen.page == nil }

    var body: some View {
        VStack(spacing: 0) {
            text
                // Not around the buttons: what is behind them is not seen.
                .measuresVisibleArea()
            foot
                .frame(maxWidth: Look.readingWidth).padding(.horizontal, Look.Gap.large).padding(.vertical, Look.Gap.small).frame(maxWidth: .infinity)
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
        .accessibilityElement(children: .contain)
        .accessibilityAction(.escape) { if !isOff { screen.notNow() } }
        .task {
            // While the page is on its way, VoiceOver still looks for a place of its own.
            try? await Task.sleep(for: .milliseconds(500))
            if !Task.isCancelled { focus = page.note == nil ? .title : .note }
        }
    }

    /// Which model, what became of the last tap, and the sentence. All of it has to be on screen before a yes.
    private var text: some View {
        ScrollView(.vertical) {
            VStack(alignment: .leading, spacing: Look.Gap.large) {
                Text(verbatim: page.title).font(.title2.weight(.semibold)).accessibilityAddTraits(.isHeader).accessibilityFocused($focus, equals: .title)
                if let note = page.note { ProblemLine(text: note).accessibilityFocused($focus, equals: .note) }
                // Each paragraph is an element of its own for VoiceOver, so that nobody has to hear all of it in one go.
                VStack(alignment: .leading, spacing: Look.Gap.medium) {
                    ForEach(Array(page.paragraphs.enumerated()), id: \.offset) { Text(verbatim: $0.element) }
                }
                .padding(Look.Gap.large).frame(maxWidth: .infinity, alignment: .leading).card()
            }
            .foregroundStyle(Look.ink).fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: Look.readingWidth).padding(Look.Gap.large).padding(.top, Look.Gap.small).frame(maxWidth: .infinity)
            .isToBeRead()
        }
        .scrollPosition($position)
        .scrollBounceBehavior(.basedOnSize)
        .saysWhatIsSeen { frame in
            seen.look(frame, inline: true, fade: Look.fade)
            screen.saw(seen.reading, page.id)
        }
        .overlay(alignment: .bottom) { if seen.sight?.goesOn == true { Fade() } }
    }

    // MARK: Below

    private var foot: some View {
        VStack(spacing: Look.Gap.small) {
            VStack(spacing: Look.Gap.small) {
                screen.above
                if let why = screen.whyNoYes { ProblemLine(text: why) }
            }
            // The buttons have to stay on the screen, and a part of the text above them.
            .scrolls(above: max(60, height * 0.3), isEndFirst: screen.isEndFirst)
            ButtonPair {
                no
                if screen.whyNoYes == nil { yes }
            }
        }
    }

    /// While photos are on their way it ends that, in the same place.
    private var no: some View {
        let isStop = page.isBusy && screen.progress != nil, isOff = isStop ? screen.progress?.words == nil : isOff
        return Button { if isStop { screen.progress?.stop() } else { screen.notNow() } } label: {
            ZStack {
                Text(verbatim: ModelWords.notNow).opacity(isStop ? 0 : 1)
                if screen.progress != nil { Text("Stop").opacity(isStop ? 1 : 0) }
            }
        }
        .buttonStyle(QuietButton(tint: isOff ? Look.quiet : Look.ink)).disabled(isOff)
        .accessibilityLabel(isStop ? Text("Stop") : Text(verbatim: ModelWords.notNow))
    }

    private var yes: some View {
        // While the finger is asked for, that question lies over the text, and it is no moment to read on.
        let isYes = page.isRead || page.isBusy
        // Nobody agrees to what they have not had on screen. Both are of one size, so that nothing moves once it was.
        return Button { if page.isRead { screen.agree() } else { readOn() } } label: {
            ZStack {
                Group { if screen.isSigned { Label(screen.yes, systemImage: "touchid") } else { Text(verbatim: screen.yes) } }.opacity(isYes && !page.isBusy ? 1 : 0)
                Label(ModelWords.readOn, systemImage: "arrow.down").opacity(isYes ? 0 : 1)
                if let widest = screen.progress?.widest { Text(verbatim: widest).monospacedDigit().opacity(0) }
                if let widest = screen.asking?.widest { Text(verbatim: widest).lineLimit(2).opacity(0) }
                // The button is pale meanwhile.
                if page.isBusy {
                    if let words = screen.progress?.words {
                        Text(verbatim: words).monospacedDigit().foregroundStyle(Look.ink)
                    } else if let words = screen.asking?.words {
                        Text(verbatim: words).foregroundStyle(Look.ink).lineLimit(2)
                    } else {
                        ProgressView().tint(Look.ink)
                    }
                }
            }
        }
        .buttonStyle(MainButton(isQuiet: !isYes)).disabled(isOff || page.isRead && !(page.canSign && screen.canSayYes))
        .accessibilityLabel(Text(verbatim: isYes ? screen.yes : ModelWords.readOn))
        .accessibilityValue(Text(verbatim: page.isBusy ? screen.progress?.words ?? screen.asking?.words ?? "In progress" : isYes ? whom : ""))
        .id(isYes)
    }

    /// The model and who has it, in the words that the question for the finger has too. Of what is chosen the button says all.
    private var whom: String {
        guard let entry = page.entry else { return "" }
        return [page.title, entry.provider.map { Exact.shown($0.inWords(on: screen.machine)) }].compactMap(\.self).joined(separator: ", ")
    }

    private func readOn() {
        guard let target = seen.next else { return }
        withAnimation(.easeOut(duration: 0.25)) { position.scrollTo(y: target) }
    }
}
