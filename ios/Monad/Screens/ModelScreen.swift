import MonadKit
import MonadModels
import SwiftUI

/// Where the model and the effort of a conversation are chosen, from the next message on. It stays open after a tap, so that one sees what
/// came of it: a tap on the page with all models comes back here for that. Where the model of another provider would get the chat, `ChatScreen` shows
/// the page that says so on top of this one.
struct ModelScreen: View {
    @Bindable var talk: ConversationModel
    /// The last tap here.
    @State private var tapped: ModelPart?
    @State private var height: CGFloat = 0
    /// When something in the list came to stand elsewhere.
    @State private var movedAt: ContinuousClock.Instant?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Look.Gap.wide) {
                if !talk.modelGroups.isEmpty {
                    list
                } else if talk.isAskingOptions {
                    AskingForModels(computer: Exact.shown(talk.machine.name))
                } else if talk.canChoose, let problem = talk.optionsProblem {
                    Titled(ModelWords.model) {
                        ProblemLine(text: problem)
                        Button("Again") { Task { await talk.loadOptions() } }.buttonStyle(QuietButton())
                    }
                }
            }
            .frame(maxWidth: Look.readingWidth, alignment: .leading).padding(Look.Gap.large).frame(maxWidth: .infinity)
        }
        .begins(at: talk.markedModel, hasRows: !talk.modelGroups.isEmpty).choosesOnlyByTaps()
        // The finger that pulls is heard as it comes down, and not again while it moves the page: what it pulled for is seen at once.
        .readsAnewWhenPulled { await talk.lookAgain() }
        .background { Look.page.ignoresSafeArea() }
        // Below, where they move no row and are in sight wherever the tap was.
        .bottomBar(isShown: isChangingUnseen || problem != nil || !notices.isEmpty) {
            VStack(spacing: Look.Gap.small) {
                if isChangingUnseen { UnderWayLine(text: ModelWords.changing) }
                if let problem { ProblemLine(text: problem) }
                ForEach(notices, id: \.self) { QuietLine(text: $0) }
            }
            .scrolls(above: max(60, height * 0.4))
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
        .onChange(of: places) { movedAt = .now }
        .onChange(of: talk.optionsProblem) { announce(talk.optionsProblem) }
        .navigationTitle(talk.harness.map(Exact.shown) ?? ModelWords.model)
        .navigationBarTitleDisplayMode(.inline)
        .closeButton()
        .navigationDestination(isPresented: $talk.showsAllModels) {
            AllModelsScreen(
                offer: talk, harness: talk.harness, machine: talk.machine, nothing: talk.optionsProblem, canChoose: talk.canChoose && !talk.isChanging,
                choose: { item in
                    tap(nil) {
                        talk.showsAllModels = false
                        return await choose(item)
                    }
                }
            )
            // It ends with a choice or with the way back, as one looks for something there.
            .interactiveDismissDisabled()
        }
        .task { await talk.optionsOpened() }
    }

    private var list: some View {
        ModelList(
            computer: Exact.shown(talk.machine.name), groups: talk.groupsOnSheet, marked: talk.markedModel, busy: talk.isChoosing ? tapped : nil,
            canChoose: talk.canChoose && !isChangingUnseen,
            efforts: talk.showsEfforts
                ? EffortChoice(values: talk.efforts, marked: talk.markedEffort, canBeDefault: talk.canChooseDefault, note: talk.effortsNote, means: talk.effortNote) { effort in
                    tap(.effort(effort)) { await talk.choose(effort: effort) ? [talk.effortNote, talk.optionsNotice] : [] }
                } : nil,
            // The sheet only moves the mark.
            choose: { item in tap(.model(item.id)) { await choose(item) } },
            lookAgain: { Task { await talk.lookAgain() } },
            heard: { talk.touched(stays: $0) }
        ) {
            if let note = talk.modelsNote { QuietLine(text: note) }
            if let note = talk.turnNote { QuietLine(text: note) }
            if let all = talk.allModels { ChoiceRow(name: all, symbol: "list.bullet", opens: true) { talk.showsAllModels = true }.card() }
        }
        .gesture(FingerDown { talk.touched() })
    }

    private func choose(_ item: ModelItem) async -> [String?] { await talk.choose(item) == .done ? [talk.spokenChoice, talk.optionsNotice] : [] }

    /// `part`: what waits for the answer here. Nil for a row of the page with all models, which is gone by then. `choose` gives what VoiceOver says of
    /// it, in one piece, or one part would cut the other off. A problem is heard by itself.
    private func tap(_ part: ModelPart?, _ choose: @escaping () async -> [String?]) {
        // The finger was on its way before that, and comes down on something else than it was meant for. Here that would be sent.
        if let movedAt, .now - movedAt < .seconds(0.5) { return }
        tapped = part
        Task {
            let said = await choose().compactMap(\.self)
            if !said.isEmpty { announce(said.joined(separator: ". ")) }
        }
    }

    /// Everything that can make something else in the list move. The foot takes room from what is scrolled to its end.
    private struct Places: Equatable {
        var groups: [ModelGroup]
        var efforts: [String]
        var notes: [String?]
        var foot: [String?]
        var isChanging: Bool
    }
    private var places: Places {
        Places(
            groups: talk.groupsOnSheet + talk.groupsOnPage, efforts: talk.efforts, notes: [talk.modelsNote, talk.turnNote, talk.effortsNote, talk.effortNote], foot: [problem] + notices, isChanging: isChangingUnseen)
    }

    /// A change from before the sheet was closed is under way, and nobody knows here which row that was.
    private var isChangingUnseen: Bool { talk.isChanging && tapped == nil }
    /// That there is no list stands in its place.
    private var problem: String? { talk.modelGroups.isEmpty ? nil : talk.optionsProblem }
    /// What else came of the last tap, and why nothing can be chosen.
    private var notices: [String] {
        [talk.optionsNotice, talk.summary?.writable == false ? ChatScreen.isOnlyRead : talk.machine.absence].compactMap(\.self)
    }
}
