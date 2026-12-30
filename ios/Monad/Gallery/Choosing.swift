#if DEBUG
import MonadKit
import MonadModels
import SwiftUI

/// Who says yes, where it is chosen: on the sheet of a new session, in a session that is there, and on the page that is read before.
@MainActor
enum ChoosingPicture: String, CaseIterable {
    /// The computer allows this phone both, and the copy is off.
    case free = "127-who-start"
    /// It allows neither, and says what to type there.
    case notAllowed = "128-who-start-not-allowed"
    /// As the sheet opens. The button in each row switches the copy off.
    case copy = "129-who-start-copy"
    case picked = "130-who-start-picked-folder"
    /// The row is marked, and above "Start" stands who decides there.
    case chosen = "131-who-start-chosen"
    /// It was chosen, and then another agent.
    case wentBack = "131-who-start-went-back"
    case autoPage = "132-who-start-page-claude-decides"
    case skipPage = "133-who-start-page-nothing-asks"
    /// The rows of a session that asks.
    case session = "134-who-session"
    case sessionRuns = "135-who-session-runs"
    case sessionNotAllowed = "136-who-session-not-allowed"
    /// With two messages that were not signed for this.
    case sessionPage = "137-who-session-page"
    /// The sheet as the app opens it, with nothing done there yet, and the same where nothing is allowed. For the tests that drive the app.
    case fromTheList = "138-who-from-the-list"
    case fromTheListNotAllowed = "138-who-from-the-list-not-allowed"
    /// The session itself, to go on from there.
    case conversation = "139-who-conversation"

    var shots: [Gallery.Shot] {
        func shot(_ more: String = "", _ size: CGSize = Gallery.folded, _ type: DynamicTypeSize = .large) -> Gallery.Shot {
            Gallery.Shot(rawValue + more, size: size, type: type, stage: { try await stage(isUnfolded: size == Gallery.unfolded) })
        }
        return switch self {
        case .free, .notAllowed, .copy, .picked, .chosen, .wentBack: [shot("", Gallery.tall(1800)), shot("-large", Gallery.tall(4200), .accessibility3)]
        // As much of it as the phone shows at once, and all of it.
        case .autoPage, .skipPage:
            [shot(), shot("-whole", Gallery.tall(1100)), shot("-large", Gallery.folded, .accessibility3), shot("-large-whole", Gallery.tall(4200), .accessibility3), shot("-unfolded", Gallery.unfolded)]
        case .session, .sessionRuns, .sessionNotAllowed: [shot(), shot("-large", Gallery.tall(2000), .accessibility3)]
        case .sessionPage: [shot(), shot("-whole", Gallery.tall(1200)), shot("-unfolded", Gallery.unfolded)]
        case .fromTheList, .fromTheListNotAllowed, .conversation: [shot()]
        }
    }

    private var word: SessionSummary.Permissions { self == .autoPage ? .auto : .skip }
    private var isAllowed: Bool { ![.notAllowed, .sessionNotAllowed, .fromTheListNotAllowed].contains(self) }

    private func stage(isUnfolded: Bool) async throws -> Gallery.Stage {
        let demo = Demo(pace: .milliseconds(1))
        if self == .wentBack { await demo.studio.set(backends: [Offered.claude(), Offered.codex(), Offered.noModel]) }
        await demo.start(only: ["Studio"])
        let phone = demo.talk("starter").deviceId
        if isAllowed { for word in [SessionSummary.Permissions.auto, .skip] { await demo.studio.allow(word, on: phone) } }
        await demo.app.machines[0].refresh()
        switch self {
        case .session, .sessionRuns, .sessionNotAllowed, .sessionPage, .conversation: return try await inASession(demo, isUnfolded)
        case .fromTheList, .fromTheListNotAllowed: return Gallery.Stage(view: AnyView(RootView(app: demo.app, sheet: .new)))
        default: return try await atAStart(demo, isUnfolded)
        }
    }

    private func atAStart(_ demo: Demo, _ isUnfolded: Bool) async throws -> Gallery.Stage {
        let new = NewSessionModel(demo.app)
        new.text = "The map flickers when I zoom out quickly. Find out why, and fix it."
        await new.load()
        if self == .picked {
            new.choose(.folder(PickedFolder(ref: DemoFolders.ref("tools", "loglens"), repository: true)))
        } else { new.inItsOwnCopy = [.copy, .notAllowed].contains(self) }
        if [.chosen, .wentBack].contains(self) {
            new.openPage(for: word)
            // As if all of it was on screen: the picture is of what comes after that.
            var whole = Reading()
            let all = CGRect(x: 0, y: 0, width: 100, height: 100)
            whole.saw(text: all, box: all, in: all, inline: true, fade: 0)
            if let page = new.wordPage { new.saw(whole, ofWord: page.id) }
            try await reach { new.wordPage?.canSign == true }
            new.agreeToWord()
        }
        if self == .wentBack { new.choose(harness: "codex") }
        guard isReached(new) else { throw Gallery.NotReached(name: rawValue) }
        let sheet = NewSessionSheet(new: new) { _ in }
        return Gallery.Stage(view: isUnfolded ? AnyView(Color.clear.sheet(isPresented: .constant(true)) { sheet.tint(Look.act) }) : AnyView(sheet)) {
            guard [.autoPage, .skipPage].contains(self) else { return }
            if isUnfolded { try await Task.sleep(for: .seconds(2)) }
            new.openPage(for: word)
            try await reach { new.wordPage != nil }
        }
    }

    private func isReached(_ new: NewSessionModel) -> Bool {
        let rows = new.freeChoices
        return switch self {
        case .free, .autoPage, .skipPage: rows.count == 2 && rows.allSatisfy { $0.why == nil }
        case .notAllowed: rows.count == 2 && rows.allSatisfy(\.canLookAgain)
        case .copy: rows.count == 2 && rows.allSatisfy(\.canSwitchOffCopy)
        case .picked: rows.isEmpty && new.alwaysAsks != nil
        case .chosen: new.word == .skip && new.canStart
        case .wentBack: new.word == .ask && new.wordNotice != nil
        default: false
        }
    }

    private func inASession(_ demo: Demo, _ isUnfolded: Bool) async throws -> Gallery.Stage {
        let studio = demo.studio
        let session = await studio.tell("Mend the tests that fail", project: "harbor-api", context: 0.12, turns: [("Which tests fail?", [.say("Two of 14: the one for retries, and the one for names.")])])
        // Nobody told the phone of it.
        await demo.app.machines[0].refresh()
        let talk = demo.app.machines[0].conversation(session)
        try await reach { talk.summary != nil }
        if self == .conversation { return Gallery.Stage(view: AnyView(Gallery.pushed { ChatScreen(talk: talk) }), act: { try await reach { talk.link == .live && talk.canChooseWho } }) }
        if self == .sessionPage {
            await studio.setQueueSample(in: session, signatures: true, held: true, rows: [("one", "Mend the first one.", false), ("two", "Then the second one.", false)])
            await studio.hold(queueOf: session, for: .message)
        }
        talk.showsWhoDecides = true
        await talk.readWhoCan()
        if self == .sessionRuns {
            await studio.holdVendor()
            await studio.write("Then mend the second one too.", in: session, by: talk.deviceId)
        }
        let screen = NavigationStack { SessionScreen(talk: talk) {} }
        return Gallery.Stage(view: isUnfolded ? AnyView(Color.clear.sheet(isPresented: .constant(true)) { screen.tint(Look.act) }) : AnyView(screen)) {
            try await reach { talk.freeChoices.count == 2 && talk.freeChoices.allSatisfy { ($0.why == nil) == [.session, .sessionPage].contains(self) } }
            guard self == .sessionPage else { return }
            if isUnfolded { try await Task.sleep(for: .seconds(2)) }
            talk.openPage(for: word)
            try await reach { talk.wordPage != nil }
        }
    }

    private func reach(_ isSo: () async -> Bool) async throws { guard await Demo.comes(isSo) else { throw Gallery.NotReached(name: rawValue) } }
}
#endif
