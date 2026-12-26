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
    /// The field of the search is in use.
    @State private var isSearching = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Look.Gap.wide) {
                // They can end with a command, to be typed at the computer.
                ForEach(hints, id: \.self) { QuietLine(text: $0).textSelection(.enabled) }
                ModelList(
                    computer: Exact.shown(machine?.name ?? ""), groups: offer.groupsOnPage, marked: offer.markedModel, canChoose: canChoose,
                    choose: { model in
                        // First, or iOS brings the field and the keyboard back on a sheet that gets lower with it, where they lie over its Close.
                        isSearching = false
                        choose(model)
                    },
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
        .refreshable { await offer.lookAgain() }
        .background { Look.page.ignoresSafeArea() }
        .bottomBar(isShown: machine?.absence != nil) { if let absence = machine?.absence { QuietLine(text: absence) } }
        .onChange(of: offer.hitsNotice) { announce(offer.hitsNotice) }
        // Once more inside the search, as on the page of a folder.
        .titleAtTheLeft()
        // Always there, as in front of any long list. The return key only hides the keyboard: whoever looks for a model has not chosen it yet.
        .searchable(text: $offer.modelSearch, isPresented: $isSearching, placement: .navigationBarDrawer(displayMode: .always), prompt: ModelWords.search)
        // iOS would make other words of "qwen" and "glm".
        .autocorrectionDisabled()
        .navigationTitle(harness.map(Exact.shown) ?? ModelWords.model).navigationBarTitleDisplayMode(.inline)
    }

    /// No row may move under a finger or under VoiceOver.
    private func touched() { offer.touched(stays: stays) }
    private var stays: Bool { isScrolling || isHeard }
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
