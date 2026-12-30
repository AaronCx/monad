import MonadKit
import MonadModels
import SwiftUI

/// Who says yes in a session that asks: "Ask me", and what can be chosen in its place. It opens from the row of the session's sheet and from nowhere else.
/// The model keeps that it is open, and the page above it, so both are there again after folding the phone.
struct AskingScreen: View {
    var talk: ConversationModel

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Look.Gap.large) {
                if let notice = talk.wordNotice { ProblemLine(text: notice).accessibilityIdentifier("who.notice") }
                if talk.isWordInDoubt { askMe }
                VStack(spacing: 0) {
                    // Mostly it is so already. Where nobody knows it for sure, as after a choice that got no answer, a tap makes sure.
                    WhoRow(name: AskingWords.askMe, detail: AskingWords.howAskingIs, isOn: talk.surelyAsks) { if !talk.surelyAsks { talk.askAgain() } }
                        .accessibilityIdentifier("who.ask")
                    FreeChoiceRows(choices: talk.freeChoices, look: talk.lastLook, choose: { talk.openPage(for: $0) }, lookAgain: lookAgain)
                }
                .card()
                if talk.freeChoices.isEmpty {
                    if talk.isAskingOptions {
                        UnderWayLine(text: ModelWords.asking(Exact.shown(talk.machine.name)))
                    } else if let problem = talk.optionsProblem {
                        ProblemLine(text: problem)
                        Button(AskingWords.lookAgain) { lookAgain() }.buttonStyle(OnlyByTap(style: QuietButton()))
                    }
                }
            }
            .buttonStyle(ChoiceButton())
            .frame(maxWidth: Look.readingWidth, alignment: .leading).padding(Look.Gap.large).frame(maxWidth: .infinity)
        }
        .choosesOnlyByTaps()
        .background { Look.page.ignoresSafeArea() }
        .navigationTitle("Permissions").navigationBarTitleDisplayMode(.inline)
        // It ends with a choice or with the way back.
        .interactiveDismissDisabled()
        .onChange(of: talk.wordNotice) { announce(talk.wordNotice) }
        .navigationDestination(isPresented: .constant(talk.wordPage != nil)) {
            AgreementScreen(
                page: talk.wordPage, machine: talk.machine.name, yes: talk.wordOnPage.map(AskingWords.yes) ?? "", whyNoYes: talk.whyNoWord,
                saw: { talk.saw($0, of: $1) }, notNow: { talk.leaveWordPage() }, agree: { Task { await talk.agreeToWord() } }) {}
        }
        .task { await talk.readWhoCan() }
    }

    /// The answer can take a row or its reason away, and that is heard only where somebody says it.
    private func lookAgain(at word: SessionSummary.Permissions? = nil) {
        Task {
            let words = await talk.lookAgainWhoCan(word)
            announce(words)
        }
    }

    private var askMe: some View {
        Button { talk.askAgain() } label: {
            if talk.isAskingAgain { ProgressView().tint(Look.ink) } else { Text(verbatim: AskingWords.askMe) }
        }
        .buttonStyle(OnlyByTap(style: MainButton())).disabled(talk.isAskingAgain)
        .accessibilityLabel(Text(verbatim: AskingWords.askMe)).accessibilityValue(talk.isAskingAgain ? "In progress" : "").accessibilityHint("Needs no fingerprint.")
        .accessibilityIdentifier("who.askagain")
    }
}
