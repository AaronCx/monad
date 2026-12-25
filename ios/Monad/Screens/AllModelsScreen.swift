import MonadKit
import MonadModels
import SwiftUI

/// All models of the chosen harness, where the sheet of a new session has no room for them. A tap on one goes back there with it. Which page is
/// open and what is looked for on it are in the model, so both stay when the phone is folded.
struct AllModelsScreen: View {
    @Bindable var new: NewSessionModel
    @State private var isScrolling = false
    @State private var isHeard = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Look.Gap.wide) {
                // They can end with a command, to be typed at the computer.
                ForEach(new.hints, id: \.self) { QuietLine(text: $0).textSelection(.enabled) }
                ModelList(
                    computer: Exact.shown(new.machine?.name ?? ""), groups: new.groupsOnPage, marked: new.model?.id,
                    choose: { new.take($0) },
                    lookAgain: { Task { await new.lookAgain() } },
                    heard: { isInside in
                        isHeard = isInside
                        touched()
                    }
                ) {
                    // The computer has none of them any more. The sheet below this page announces it.
                    if new.modelGroups.isEmpty, let notice = new.modelNotice ?? new.pickedNotice { ProblemLine(text: notice) }
                    if let nothing = new.noHit { QuietLine(text: nothing) }
                }
                .gesture(FingerDown(act: touched))
            }
            .frame(maxWidth: Look.readingWidth, alignment: .leading).padding(Look.Gap.large).frame(maxWidth: .infinity).isSearched()
        }
        .begins(at: new.model?.id, hasRows: !new.modelGroups.isEmpty, search: new.modelSearch).choosesOnlyByTaps()
        .scrollDismissesKeyboard(.immediately)
        .onScrollPhaseChange { _, phase in isScrolling = phase == .interacting || phase == .decelerating }
        .onChange(of: isScrolling) { new.scrolled(stays: stays) }
        // Nobody says any more that VoiceOver has left the rows.
        .onDisappear { new.touched() }
        .refreshable { await new.lookAgain() }
        .background { Look.page.ignoresSafeArea() }
        .bottomBar(isShown: new.machine?.absence != nil) { if let absence = new.machine?.absence { QuietLine(text: absence) } }
        .onChange(of: new.hitsNotice) { announce(new.hitsNotice) }
        // Once more inside the search, as on the page of a folder.
        .titleAtTheLeft()
        // Always there, as in front of any long list. The return key only hides the keyboard: whoever looks for a model has not chosen it yet.
        .searchable(text: $new.modelSearch, placement: .navigationBarDrawer(displayMode: .always), prompt: ModelWords.search)
        // iOS would make other words of "qwen" and "glm".
        .autocorrectionDisabled()
        .navigationTitle(harness).navigationBarTitleDisplayMode(.inline)
    }

    /// No row may move under a finger or under VoiceOver.
    private func touched() { new.touched(stays: stays) }
    private var stays: Bool { isScrolling || isHeard }

    private var harness: String { new.shown.harnesses.first { $0.id == new.harness && !$0.name.isEmpty }.map { Exact.shown($0.name) } ?? ModelWords.model }
}
