#if DEBUG
import MonadKit
import MonadModels
import SwiftUI

/// The page that says who gets a whole chat, in a conversation and before a start. Each is reached by what a person does before it, also that
/// all of it was on screen.
@MainActor
enum AgreementStep: String, CaseIterable {
    case folded = "55-agreement"
    /// The yes went out, and its answer is on the way.
    case underWay = "55-agreement-under-way"
    case noKey = "55-agreement-no-key"
    case large = "56-agreement-large"
    /// Between the page and the yes somebody gave the name of the provider another address.
    case changed = "57-agreement-settings-changed"
    /// As after opening the phone: the screen is a new one and finds the page.
    case unfolded = "58-agreement-unfolded"
    case start = "77-start-agreement"
    case startLarge = "77-start-agreement-large"

    /// What monad's own loop has on this computer: a server of its own, one on another computer, and a company.
    private static let studio = FakeMachine.Provider("studio", ["qwen3.8-27b"], address: "here", isHere: true)
    private static let pc = FakeMachine.Provider("pc", ["gpt-oss-120b"], address: "there")
    private static let anthropic = FakeMachine.Provider("anthropic", ["claude-opus-5-5", "claude-sonnet-5-5"], hasKey: true)
    private static let gateway = FakeMachine.Provider("anthropic", ["claude-opus-5-5", "claude-sonnet-5-5"], address: "elsewhere", hasKey: true)
    private static let wanted = "native:anthropic/claude-sonnet-5-5"

    var shot: Gallery.Shot {
        let isLarge = [.large, .startLarge].contains(self)
        return Gallery.Shot(rawValue, size: self == .unfolded ? Gallery.unfolded : Gallery.folded, type: isLarge ? .accessibility3 : .large, stage: stage)
    }

    private func stage() async throws -> Gallery.Stage {
        let demo = Demo(pace: .milliseconds(1))
        await demo.studio.set(providers: [Self.studio, Self.pc, Self.anthropic])
        if self == .noKey { demo.phone.loseApprovalKeys() }
        let session = await demo.studio.tell(
            "Compare the two parsers", project: "atlas", backend: "native:studio/qwen3.8-27b", model: nil, context: 0.22,
            turns: [("Which parser is faster?", [.say("The second one, on each of the small files.")])])
        await demo.start(only: ["Studio"])
        if [.start, .startLarge].contains(self) { return try await start(demo) }
        let talk = demo.app.machines[0].conversation(session)
        return Gallery.Stage(view: AnyView(InAConversation(talk: talk, isNew: self == .unfolded)), act: { try await open(talk, demo.studio) })
    }

    private func open(_ talk: ConversationModel, _ studio: FakeMachine) async throws {
        try await wait { talk.link == .live && talk.canChoose && talk.modelGroups.contains { $0.items.contains { $0.backend == Self.wanted } } }
        guard let item = talk.modelGroups.flatMap(\.items).first(where: { $0.backend == Self.wanted }), await talk.choose(item) == .asks else { throw Gallery.NotReached(name: rawValue) }
        // With large letters a part of it is out of sight, and without a key nobody has to read it.
        if [.large, .noKey].contains(self) { return try await comeUp() }
        try await wait { talk.agreement?.canSign == true }
        switch self {
        case .underWay:
            await studio.hold("/sessions/\(talk.session)/provider")
            Task { await talk.agree() }
            try await wait { await studio.isHolding && talk.agreement?.isBusy == true }
        case .changed:
            await studio.set(providers: [Self.studio, Self.pc, Self.gateway])
            await talk.agree()
            try await wait { talk.agreement?.note != nil }
        default: break
        }
    }

    private func start(_ demo: Demo) async throws -> Gallery.Stage {
        let new = NewSessionModel(demo.app)
        new.text = "The map flickers when I zoom out quickly. Find out why, and fix it."
        await new.load()
        new.model = new.models.first { $0.backend == Self.wanted }
        guard new.canStart, new.needsPage else { throw Gallery.NotReached(name: rawValue) }
        return Gallery.Stage(view: AnyView(BeforeAStart(new: new)), act: {
            new.next()
            if self == .start { try await wait { new.page?.canSign == true } } else { try await comeUp() }
        })
    }

    /// Nothing says when a sheet is all the way up. Where a page is read to its end, that takes longer.
    private func comeUp() async throws { try await Task.sleep(for: .seconds(2)) }

    private func wait(_ isSo: () async -> Bool) async throws {
        guard await Demo.comes(isSo) else { throw Gallery.NotReached(name: rawValue) }
    }
}

/// The page as the second one of the sheet on which the model of a conversation is chosen.
private struct InAConversation: View {
    let talk: ConversationModel
    /// The sheet opens with the page.
    let isNew: Bool

    var body: some View {
        NavigationStack(path: .constant([1])) { Color.clear.navigationTitle("Sessions").navigationDestination(for: Int.self) { _ in ChatScreen(talk: talk) } }
            .sheet(isPresented: .constant(!isNew || talk.agreement != nil)) {
                NavigationStack {
                    // Only the model ends the page. What iOS takes away while the phone is folded is no "Not now".
                    ModelScreen(talk: talk).navigationDestination(isPresented: .constant(talk.agreement != nil)) {
                        AgreementScreen(
                            page: talk.agreement, machine: talk.machine.name, yes: ModelWords.agree, whyNoYes: talk.whyNoYes, saw: { talk.saw($0, of: $1) },
                            notNow: { talk.notNow() }, agree: { Task { await talk.agree() } }) {}
                    }
                }
                .tint(Look.act).presentationDetents(talk.agreement == nil ? [.medium, .large] : [.large])
            }
    }
}

/// The page over the sheet of a new session.
private struct BeforeAStart: View {
    let new: NewSessionModel
    @State private var isAsking = false

    var body: some View {
        NavigationStack { NewSessionScreen(new: new) { _ in } }
            .sheet(isPresented: $isAsking) {
                AgreementScreen(
                    page: new.page, machine: new.machine?.name ?? "", yes: ModelWords.start, canSayYes: new.canStart, saw: { new.saw($0, of: $1) },
                    notNow: { new.notNow() }, agree: { Task { _ = await new.start() } }
                ) {
                    if let line = new.placeLine { QuietLine(text: line) }
                    if let absence = new.machine?.absence { QuietLine(text: absence) }
                }
                .tint(Look.act)
            }
            .comesBack($isAsking, while: new.page != nil)
    }
}
#endif
