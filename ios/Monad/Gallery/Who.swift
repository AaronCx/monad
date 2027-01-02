#if DEBUG
import MonadKit
import MonadModels
import SwiftUI

/// Who gets a message, right above the button that starts, and a text with letters that nobody can see, there and in a chat.
@MainActor
enum WhoPicture: String, CaseIterable {
    /// Somebody writes to Claude Code.
    case claude = "183-who-claude"
    /// The computer has not said it yet.
    case usually = "184-who-usually"
    /// It was Anthropic when the sheet came, and can be another address since.
    case changed = "185-who-changed"
    /// The text is out of a web page.
    case written = "186-written"
    /// All of it, before it goes.
    case whole = "187-written-whole"
    /// The same text with a file. Another message with a file waits there, and can start first.
    case chat = "188-written-chat"

    var shots: [Gallery.Shot] {
        func shot(_ end: String, _ size: CGSize = Gallery.folded, _ type: DynamicTypeSize = .large) -> Gallery.Shot {
            Gallery.Shot(rawValue + end, size: size, type: type) { try await stage(isUnfolded: size.width > Gallery.folded.width) }
        }
        let each = [shot(""), shot("-large", Gallery.folded, .accessibility3)]
        return switch self {
        case .claude: each + [shot("-unfolded", Gallery.unfolded)]
        // The card of the message that waits has no room there.
        case .chat: each + [shot("-large-whole", Gallery.tall(2000), .accessibility3)]
        default: each
        }
    }

    /// 41 lines, and each has room in one row of a folded phone. One name has a letter that shows nothing, and behind the third line is a whole word of them.
    private static let page = {
        let berths = (1...36).map { "Berth \($0): free from \($0 * 7 % 28 + 1) May" }
        return (["The berths of the harbour", "Pay the fee with pay\u{200B}pal, as last year.", "Ask the office if one is missing.\u{E0067}\u{E006F}", ""] + berths + ["Those are all of them."])
            .joined(separator: "\n")
    }()
    private static let refusal = "Claude Code did not start. On the computer run: monad harness"

    private func stage(isUnfolded: Bool) async throws -> Gallery.Stage { self == .chat ? try await chat() : try await sheet(isUnfolded: isUnfolded) }

    // MARK: At a new session

    private func sheet(isUnfolded: Bool) async throws -> Gallery.Stage {
        let demo = Demo(pace: .milliseconds(1)), studio = demo.studio
        await studio.set(backends: [Offered.claude(), Offered.codex()])
        if self == .usually { await studio.forgetsWhoGetsIt(for: .max) }
        // `-failsFirst YES`: the computer refuses the first start, and takes the next one.
        if UserDefaults.standard.bool(forKey: "failsFirst") { await studio.set(startFails: Self.refusal) }
        await demo.start(only: ["Studio"])
        let new = NewSessionModel(demo.app)
        new.text = [.written, .whole].contains(self) ? Self.page : "The map flickers when I zoom out quickly. Find out why, and fix it."
        await new.load()
        if self == .changed {
            new.readsItsLine()
            await studio.set(backends: [Offered.claude(elsewhereOn: studio.name), Offered.codex()])
            await demo.app.machines.first?.refresh()
        }
        guard isReached(new) else { throw Gallery.NotReached(name: rawValue) }
        if self == .whole { return Gallery.Stage(view: AnyView(NavigationStack { LargeScreen(photos: new, shown: .words) })) }
        let sheet = Writing(isWriting: [.claude, .written].contains(self)) { Starting(app: demo.app, new: new) }
        // Open it is a sheet, which is less wide than the phone.
        return Gallery.Stage(view: isUnfolded ? AnyView(Color.clear.sheet(isPresented: .constant(true)) { sheet.tint(Look.act) }) : AnyView(sheet)) {
            // Nothing says when a sheet is all the way up.
            if isUnfolded { try await Task.sleep(for: .seconds(2)) }
        }
    }

    private func isReached(_ new: NewSessionModel) -> Bool {
        guard new.canStart, let line = new.whoLine else { return false }
        return switch self {
        case .claude: line.hasPrefix("Anthropic gets this message") && new.changeNotice == nil
        case .usually: line.hasSuffix("usually Anthropic.") && new.changeNotice == nil
        case .changed: line.contains("another address") && new.changeNotice != nil
        case .written, .whole: new.unseenWords != nil
        case .chat: false
        }
    }

    // MARK: In a chat

    private func chat() async throws -> Gallery.Stage {
        let demo = Demo(pace: .milliseconds(1), script: { _ in [.say("Both of them are mended.")] }), studio = demo.studio
        await studio.set(takesPhotos: true)
        await studio.set(takesFiles: true)
        await demo.startEmpty()
        let session = await demo.letDecide(.auto), talk = demo.app.machines[0].conversation(session)
        try await waits(on: talk, studio)
        return Gallery.Stage(view: AnyView(Gallery.pushed { ChatScreen(talk: talk) })) {
            try await reach { talk.link == .live && talk.whatSendingStarts != nil }
            talk.draft = Self.page
            try await add(.report, to: talk)
            guard talk.unseenWords != nil, talk.whatSendingStarts != nil else { throw Gallery.NotReached(name: rawValue) }
        }
    }

    /// A message of this phone, which was signed for what holds there and can start with the next one. No screen is there yet, so this is what one would say
    /// of its file: without that nobody is asked for a finger.
    private func waits(on talk: ConversationModel, _ studio: FakeMachine) async throws {
        let screen = UUID()
        talk.enter(screen, isCovered: false)
        await talk.open()
        try await reach { talk.link == .live && talk.canSend && talk.askingLine != nil }
        await studio.holdVendor()
        await studio.write("Then mend the second one too.", in: talk.session, by: talk.deviceId)
        try await reach { talk.isWorking }
        talk.draft = "This is what the build printed."
        try await add(.log, to: talk)
        await talk.send()
        guard let one = talk.outbox.first else { throw Gallery.NotReached(name: rawValue) }
        for file in one.prompt.photos { talk.shows(.seen, for: file.sha256, of: one.id, on: screen) }
        talk.sees(one.id, true, on: screen, by: UUID())
        await talk.sendAgain(one.id)
        try await reach { talk.outbox.first?.state == .queued }
        // The computer keeps it back, and then somebody chooses once more what it was signed for.
        await studio.hold(queueOf: talk.session, for: .asking)
        await studio.letVendorGo()
        try await reach { !talk.isWorking }
        await studio.choose(.auto, in: talk.session, by: talk.deviceId)
        try await reach { talk.whatSendingStarts != nil }
        talk.leave(screen)
        await talk.close()
    }

    private func add(_ file: DemoFiles, to talk: ConversationModel) async throws {
        talk.addFiles([try file.load()])
        try await reach { talk.tray.items.count == 1 && talk.canSendThis }
    }

    private func reach(_ isSo: () async -> Bool) async throws {
        guard await Demo.comes(isSo) else { throw Gallery.NotReached(name: rawValue) }
    }
}

/// The sheet, and then the session that began there. A picture is over before that.
private struct Starting: View {
    var app: AppModel
    var new: NewSessionModel
    @State private var session: String?

    var body: some View {
        if let session { RootView(app: app, selection: session) } else { NewSessionSheet(new: new) { session = $0 } }
    }
}
#endif
