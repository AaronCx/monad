#if DEBUG
import MonadKit
import MonadModels
import SwiftUI

/// A new session with opencode, whose models say who gets the chat: the sheet, the page with all of them, and the one that is read before a start.
@MainActor
enum OpencodePicture: String, CaseIterable {
    /// The plan of the person lacks the chosen one, which only the start found out. The list is without it since.
    case refused = "86-opencode-refused"
    /// After a tap on it. None of its models is marked.
    case picked = "90-opencode-picked"
    /// The person took one, and its sentence stands above the place.
    case chosen = "91-opencode-chosen"
    /// A long refusal stands above it, and the letters are large.
    case chosenNext = "92-opencode-chosen-next"
    /// Where the sentence has no room on the sheet.
    case page = "93-opencode-page"
    case models = "94-opencode-models"
    case search = "95-opencode-models-search"
    case noHit = "96-opencode-models-none"
    /// After a tap on it, and nobody is signed in there.
    case off = "97-opencode-off"
    /// It went off while the person looks at its models, and none is taken yet.
    case offModels = "97-opencode-off-models"
    /// The same on the sheet, after a tap on Codex, which is off too.
    case offBoth = "97-opencode-off-both"
    /// The computer says another sentence of the chosen one since.
    case changed = "98-opencode-changed"
    case changedPage = "99-opencode-changed-page"

    var shots: [Gallery.Shot] {
        func shot(_ end: String, _ size: CGSize, _ type: DynamicTypeSize = .large) -> Gallery.Shot {
            Gallery.Shot(rawValue + end, size: size, type: type) { try await stage(isUnfolded: size.width > Gallery.folded.width) }
        }
        let large = shot("-large", Gallery.folded, .accessibility3), each = [shot("", Gallery.folded), shot("-unfolded", Gallery.unfolded), large]
        return switch self {
        // Open there is more room.
        case .chosenNext: [shot("", Gallery.folded, .xxxLarge), large]
        case .models: each + [shot("-unfolded-turned", CGSize(width: Gallery.unfolded.height, height: Gallery.unfolded.width))]
        default: each
        }
    }

    /// The longest that monadd says of a start with opencode.
    private static let refusal =
        "This folder holds monad's own files or lies among them, and opencode reads in its folder without a question and could change there what makes it ask. So monad does not start opencode here. Pick another folder."

    private func stage(isUnfolded: Bool) async throws -> Gallery.Stage {
        let demo = Demo(pace: .milliseconds(1)), studio = demo.studio
        let codex = self == .offBoth ? Offered.codexIsOff : Offered.codex()
        func offer(_ opencode: JSONValue) async { await studio.set(backends: [Offered.claude(), codex, opencode, Offered.noModel]) }
        let off = Offered.opencode("not_signed_in", models: [], hint: "opencode is not signed in. On the computer run: monad harness login opencode (it shows with whom you can)")
        await offer(self == .off ? off : Offered.opencode())
        await demo.start(only: ["Studio"])
        let new = NewSessionModel(demo.app)
        new.text = "The map flickers when I zoom out quickly. Find out why, and fix it."
        await new.load()
        new.choose(harness: "opencode")
        switch self {
        case .picked, .off: break
        case .offModels, .offBoth:
            if self == .offModels { new.trail = [.models] } else { new.choose(harness: "codex") }
            await offer(off)
            await demo.app.machines.first?.refresh()
        case .models, .search, .noHit:
            new.trail = [.models]
            new.modelSearch = self == .search ? "opus copilot" : self == .noHit ? "opus sol" : ""
        case .chosen, .chosenNext, .page, .changed, .changedPage: new.model = new.models.first { $0.name == "Qwen4 Max (OpenRouter)" }
        case .refused: new.model = new.models.first { $0.name == "Claude Opus 5.6 (GitHub Copilot)" }
        }
        if self == .refused, let line = new.modelLine {
            read(line, on: new)
            await studio.set(refusedModels: ["github-copilot/claude-opus-5.6"])
            _ = await new.start()
            await demo.app.machines.first?.refresh()
        }
        if self == .chosenNext, let line = new.modelLine {
            read(line, on: new)
            await studio.set(startFails: Self.refusal)
            _ = await new.start()
        }
        if [.changed, .changedPage].contains(self) {
            await offer(Offered.opencode(models: Offered.manyOfOpencode(qwenIsFree: true)))
            await demo.app.machines.first?.refresh()
        }
        guard isReached(new) else { throw Gallery.NotReached(name: rawValue) }
        let sheet = Writing(isWriting: [.chosen, .chosenNext].contains(self)) { NewSessionSheet(new: new) { _ in } }
        // Open it is a sheet, which is less wide than the phone.
        return Gallery.Stage(view: isUnfolded ? AnyView(Color.clear.sheet(isPresented: .constant(true)) { sheet.tint(Look.act) }) : AnyView(sheet)) {
            // Nothing says when a sheet is all the way up.
            if isUnfolded { try await Task.sleep(for: .seconds(2)) }
            guard [.page, .changedPage].contains(self), let line = new.modelLine else { return }
            new.saw(Reading(), ofLine: line)
            new.next()
            guard new.page != nil else { throw Gallery.NotReached(name: rawValue) }
            // With large letters a part of it is out of sight.
            try await Task.sleep(for: .seconds(2))
        }
    }

    /// No screen is there yet, so nothing else says that all of it was seen.
    private func read(_ line: String, on new: NewSessionModel) {
        var whole = Reading()
        whole.saw(from: 0, to: 1, of: 1)
        new.saw(whole, ofLine: line)
    }

    private func isReached(_ new: NewSessionModel) -> Bool {
        switch self {
        case .refused: new.problem?.hasPrefix("GitHub Copilot does not offer your account") == true && new.modelNotice == nil && !new.canStart
        case .picked, .models: new.isModelMissing && new.allModels != nil && new.hints.count == 1 && !new.canStart
        case .search: new.groupsOnPage.count == 1 && new.isModelMissing
        case .noHit: new.noHit != nil
        case .off: new.explained.map(\.id) == ["opencode"] && new.harness == "claude-code"
        case .offModels: new.pickedNotice != nil && new.modelGroups.isEmpty
        case .offBoth: new.explained.map(\.id) == ["codex", "opencode"] && new.harness == "opencode"
        case .chosen, .page: new.canStart && new.changeNotice == nil && new.problem == nil
        case .chosenNext: new.canStart && new.problem == Self.refusal
        case .changed, .changedPage: new.canStart && new.changeNotice != nil
        }
    }
}

/// The keyboard is up. A picture is drawn in a window that has none, so there a plain block takes its room.
private struct Writing<Content: View>: View {
    var isWriting: Bool
    @ViewBuilder var content: Content
    @Environment(\.isPicture) private var isPicture

    var body: some View {
        VStack(spacing: 0) {
            content
            if isWriting, isPicture { Look.sunken.frame(height: 300).ignoresSafeArea(edges: .bottom) }
        }
    }
}

/// Something that happens when a test wants it. The app has no such button, so no picture has it.
struct ForTests: View {
    var name: String
    var tapped: () async -> Void
    @Environment(\.isPicture) private var isPicture

    var body: some View {
        if !isPicture { Button(name) { Task { await tapped() } }.padding(Look.Gap.hair) }
    }
}

extension EnvironmentValues {
    /// It is drawn by `-gallery export`.
    @Entry var isPicture = false
}
#endif
