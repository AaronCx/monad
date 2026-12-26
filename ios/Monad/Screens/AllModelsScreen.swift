import MonadKit
import MonadModels
import SwiftUI

/// All models of a harness, where a sheet has no room for them. A tap on one goes back there with it: whoever shows it says what that does. What is
/// looked for is in the model, so it stays when the phone is folded, as the page does.
struct AllModelsScreen<Offer: OffersModels>: View {
    @Bindable var offer: Offer
    /// To be shown as it is.
    var harness: String?
    var machine: MachineModel?
    /// What the computer says of all of them.
    var hints: [String] = []
    /// Stands there once the computer has none of them any more.
    var nothing: String?
    var canChoose = true
    var choose: (ModelItem) -> Void
    @State private var isScrolling = false
    @State private var isHeard = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Look.Gap.wide) {
                // They can end with a command, to be typed at the computer.
                ForEach(hints, id: \.self) { QuietLine(text: $0).textSelection(.enabled) }
                ModelList(
                    computer: Exact.shown(machine?.name ?? ""), groups: offer.groupsOnPage, marked: offer.markedModel, canChoose: canChoose, choose: choose,
                    lookAgain: { Task { await offer.lookAgain() } },
                    heard: { isInside in
                        isHeard = isInside
                        touched()
                    }
                ) {
                    // The sheet below this page announces it.
                    if offer.modelGroups.isEmpty, let nothing { ProblemLine(text: nothing) }
                    if let nothing = offer.noHit { QuietLine(text: nothing) }
                }
                .gesture(FingerDown(act: touched))
            }
            .frame(maxWidth: Look.readingWidth, alignment: .leading).padding(Look.Gap.large).frame(maxWidth: .infinity).isSearched()
        }
        .begins(at: offer.markedModel, hasRows: !offer.modelGroups.isEmpty, search: offer.modelSearch).choosesOnlyByTaps()
        .scrollDismissesKeyboard(.immediately)
        .onScrollPhaseChange { _, phase in isScrolling = phase == .interacting || phase == .decelerating }
        .onChange(of: isScrolling) { offer.scrolled(stays: stays) }
        // Nobody says any more that VoiceOver has left the rows.
        .onDisappear { offer.touched(stays: false) }
        .readsAnewWhenPulled { await offer.lookAgain() }
        .background { Look.page.ignoresSafeArea() }
        .bottomBar(isShown: machine?.absence != nil) { if let absence = machine?.absence { QuietLine(text: absence) } }
        .onChange(of: offer.hitsNotice) { announce(offer.hitsNotice) }
        // Always there, as in front of any long list.
        .safeAreaInset(edge: .top, spacing: 0) { SearchField(text: $offer.modelSearch) }
        // On the folded phone the bar has a corner beside the field, and iOS makes it white under a page that moved.
        .toolbarBackground(Look.page, for: .navigationBar)
        .titleAtTheLeft()
        .navigationTitle(harness.map(Exact.shown) ?? ModelWords.model).navigationBarTitleDisplayMode(.inline)
    }

    /// No row may move under a finger or under VoiceOver.
    private func touched() { offer.touched(stays: stays) }
    private var stays: Bool { isScrolling || isHeard }
}

/// It is a part of the page and goes with it. The one of iOS is a part of the bar: where a tap chose what was found, and the sheet below changed while the
/// page went, that one came back on the sheet with its keyboard, in the place of the button that closes it.
private struct SearchField: View {
    @Binding var text: String
    @FocusState private var isWriting: Bool

    var body: some View {
        HStack(spacing: Look.Gap.small) {
            Image(systemName: "magnifyingglass").foregroundStyle(Look.quiet).accessibilityHidden(true)
            TextField(ModelWords.search, text: $text, prompt: Text(ModelWords.search).foregroundStyle(Look.quiet))
                .foregroundStyle(Look.ink).focused($isWriting)
                // The return key only hides the keyboard: whoever looks for a model has not chosen it yet.
                .submitLabel(.search)
                // iOS would make other words of "qwen" and "glm".
                .autocorrectionDisabled()
                .accessibilityAddTraits(.isSearchField).accessibilityIdentifier("models.search")
            if !text.isEmpty {
                Button("Clear", systemImage: "xmark.circle.fill") { text = "" }.labelStyle(.iconOnly).foregroundStyle(Look.quiet)
            }
        }
        .padding(.horizontal, Look.Gap.large).frame(minHeight: 44)
        .background(Look.sunken, in: .capsule).contentShape(.capsule)
        .onTapGesture { isWriting = true }
        .accessibilityElement(children: .contain).accessibilityIdentifier("models.search.field")
        .frame(maxWidth: Look.readingWidth).padding(.horizontal, Look.Gap.large).padding(.vertical, Look.Gap.small)
        // Up to the edge of the screen, or a row comes in sight again above it.
        .frame(maxWidth: .infinity).background { Look.page.ignoresSafeArea(edges: .top) }
    }
}

/// The page of a new session. The way through its pages is in the model too.
struct AllOfNewSession: View {
    var new: NewSessionModel

    var body: some View {
        AllModelsScreen(
            offer: new, harness: new.shown.harnesses.first { $0.id == new.harness && !$0.name.isEmpty }?.name, machine: new.machine, hints: new.hints,
            nothing: new.modelNotice ?? new.pickedNotice
        ) { new.take($0) }
    }
}
