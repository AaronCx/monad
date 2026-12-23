import MonadKit
import MonadModels
import SwiftUI

/// Where the model and the effort of a conversation are chosen, from the next message on. It stays open after a tap, so that one sees what
/// came of it.
struct ModelScreen: View {
    var talk: ConversationModel
    /// The last tap here.
    @State private var tapped: ModelPart?
    @State private var height: CGFloat = 0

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
        .background { Look.page.ignoresSafeArea() }
        // Below, where they move no row and are in sight wherever the tap was.
        .bottomBar(isShown: problem != nil || !notices.isEmpty) {
            VStack(spacing: Look.Gap.small) {
                if let problem { ProblemLine(text: problem) }
                ForEach(notices, id: \.self) { QuietLine(text: $0) }
            }
            .scrolls(above: max(60, height * 0.4))
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
        .onChange(of: [talk.optionsProblem, talk.optionsNotice]) { _, said in
            for words in said.compactMap(\.self) { AccessibilityNotification.Announcement(words).post() }
        }
        .navigationTitle(talk.harness.map(Exact.shown) ?? ModelWords.model)
        .navigationBarTitleDisplayMode(.inline)
        .closeButton()
        .task { await talk.optionsOpened() }
        .onDisappear { talk.forgetOptionsProblem() }
    }

    private var list: some View {
        ModelList(
            groups: talk.modelGroups, marked: talk.markedModel, busy: talk.isChoosing ? tapped : nil,
            // Of a change from before the sheet was closed nobody knows here which row it is.
            canChoose: talk.canChoose && !(talk.isChoosing && tapped == nil),
            efforts: talk.showsEfforts
                ? EffortChoice(values: talk.efforts, marked: talk.markedEffort, canBeDefault: talk.canChooseDefault, note: talk.effortsNote) { effort in
                    tapped = .effort(effort)
                    Task { await talk.choose(effort: effort) }
                } : nil,
            choose: { item in
                tapped = .model(item.id)
                Task { await talk.choose(model: item.choice?.id) }
            }
        ) {
            if talk.isWorking { QuietLine(text: ModelWords.fromTheNextOn) }
        }
    }

    /// That there is no list stands in its place.
    private var problem: String? { talk.modelGroups.isEmpty ? nil : talk.optionsProblem }
    /// What else came of the last tap, and why nothing can be chosen.
    private var notices: [String] {
        [talk.optionsNotice, talk.summary?.writable == false ? ChatScreen.isOnlyRead : talk.machine.absence].compactMap(\.self)
    }
}
