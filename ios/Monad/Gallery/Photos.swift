#if DEBUG
import MonadKit
import MonadModels
import SwiftUI

/// Photos where one writes, on their way, and in a conversation. What was photographed is drawn by `DemoPhotos`.
@MainActor
enum PhotoPicture: String, CaseIterable {
    /// All five above the keyboard, with as much text as the field shows.
    case chosen = "150-photos-chosen"
    /// Two are there and the next one is not, while the agent works.
    case loading = "151-photos-loading"
    /// The last one did not come.
    case notLoaded = "151-photos-not-loaded"
    /// They were chosen for another model.
    case blind = "152-photos-model"
    /// The second one of five, and another message waits behind them.
    case sending = "153-photos-on-the-way"
    /// The same in a chat where each message needs a finger.
    case signed = "153-photos-on-the-way-signed"
    /// The line broke at two of them, and the other message lost its photo before it was sent.
    case notSent = "154-photos-not-sent"
    /// One, three, five, and one without words.
    case chat = "155-photos-in-the-chat"
    /// They had to go for others, they are on their way, and the computer is away.
    case gone = "156-photos-missing"
    case coming = "156-photos-missing-loading"
    case away = "156-photos-missing-away"
    /// A chosen one, which can be taken out there.
    case large = "157-photo-large"
    case largeLoading = "157-photo-large-loading"
    case largeMissed = "157-photo-large-missed"
    case largeGone = "157-photo-large-gone"
    /// The list of what waits: words with two of them, and photos alone.
    case waiting = "158-photos-waiting"
    case new = "159-photos-new-session"
    case newBlind = "159-photos-new-session-model"
    /// The start waits for them.
    case starting = "160-photos-start"
    /// Who gets the chat is read before they go. Nothing may move there when they do.
    case page = "160-photos-start-page"
    case pageSending = "160-photos-start-page-sending"

    var shots: [Gallery.Shot] {
        func shot(_ end: String, _ size: CGSize = Gallery.folded, _ type: DynamicTypeSize = .large) -> Gallery.Shot {
            Gallery.Shot(rawValue + end, size: size, type: type, stage: stage)
        }
        let folded = shot(""), large = shot("-large", Gallery.folded, .accessibility3)
        return switch self {
        case .chosen: [large, folded, shot("-unfolded", Gallery.unfolded)]
        // All of it, and then as much as is on screen at once.
        case .chat: [shot("", Gallery.tall(1400)), large, shot("-unfolded", Gallery.unfolded)]
        case .waiting: [shot("", Gallery.tall(960))]
        case .signed, .notSent, .new, .newBlind, .starting: [folded, large]
        // All of it has to be on screen before a yes.
        case .page, .pageSending: [folded, shot("-large", Gallery.tall(1700), .accessibility3)]
        default: [folded]
        }
    }

    private static let (seeing, unseeing) = ("native:studio/qwen3.8-27b", "native:studio/gpt-oss-20b"), company = "native:anthropic/claude-sonnet-5-5"
    /// On this computer one model sees photos and another one does not.
    private static let providers = [
        FakeMachine.Provider("studio", ["qwen3.8-27b", "gpt-oss-20b"], address: "here", isHere: true, sees: ["qwen3.8-27b": true, "gpt-oss-20b": false]),
        FakeMachine.Provider("anthropic", ["claude-opus-5-5", "claude-sonnet-5-5"], hasKey: true, sees: ["claude-opus-5-5": true, "claude-sonnet-5-5": true]),
    ]

    private func stage() async throws -> Gallery.Stage {
        let demo = Demo(pace: .milliseconds(1), patience: self == .away ? .milliseconds(50) : nil)
        // As before text files. There the button is for photos alone, and is pale where none can go.
        if self == .blind { demo.takesFiles = false }
        await demo.studio.set(backends: [Offered.claude(), Offered.codex()])
        await demo.studio.set(providers: Self.providers)
        return switch self {
        case .new, .newBlind, .starting, .page, .pageSending: try await sheet(on: demo)
        default: try await chat(on: demo)
        }
    }

    // MARK: In a conversation

    private var past: [(words: String, photos: [DemoPhotos], answer: String)] {
        switch self {
        case .chat:
            [
                ("What does the board say about uploads?", [.whiteboard], "Three tries, and all of them with one key. Nobody has written down who empties the queue."),
                ("And do these agree with it?", [.failure, .note, .chart], "The run does not: the same file sent twice still makes two."),
                ("", [.page], "Four of these are off: rows 2, 5, 8 and 11."),
                ("Put all of it into one list.", DemoPhotos.allCases, "One list, with the open question at its end."),
            ]
        case .gone, .coming, .away: [("What do these have in common?", [.whiteboard, .failure, .note], "All three are about uploads."), ("And this one?", [.chart], "Two of them took too long.")]
        default: [("What does the board say about uploads?", [.whiteboard], "Three tries, and all of them with one key.")]
        }
    }

    private func chat(on demo: Demo) async throws -> Gallery.Stage {
        let studio = demo.studio, past = past, pictures = try past.map { try $0.photos.map { try $0.photo() } }
        let session = await studio.tell(
            "Read the whiteboard", project: "harbor-api", backend: self == .blind ? Self.seeing : nil, model: self == .blind ? nil : "opus", context: 0.22,
            turns: past.map { ($0.words, [.say($0.answer)]) }, pictures: pictures)
        if self == .signed { await studio.set(signsMessages: true, of: session) }
        await demo.start(only: ["Studio"])
        let talk = demo.app.machines[0].conversation(session), first = pictures[0][0].sha256
        switch self {
        case .gone, .largeGone: for photo in Set(pictures.joined()) { await studio.forget(photo: photo.sha256) }
        case .coming, .largeLoading: await studio.hold("/attachments/read")
        // Such a line is tried once more by itself.
        case .largeMissed: for _ in 0..<2 { await studio.loseAnswer(to: "POST /attachments/read") }
        default: break
        }
        switch self {
        case .away:
            await talk.open()
            try await reach { talk.link == .live && !talk.items.isEmpty }
            await studio.set(isReachable: false)
            await studio.hangUp()
            try await reach { talk.isAway }
        case .large:
            talk.addPhotos([DemoPhotos.whiteboard, .failure, .note].map { photo in { try photo.photo() } })
            try await reach { talk.tray.items.count == 3 && talk.tray.making == 0 }
            return Gallery.Stage(view: AnyView(NavigationStack { PhotoScreen(photos: talk, shown: .chosen(talk.tray.items[0].id)) }))
        case .largeLoading, .largeMissed, .largeGone: return Gallery.Stage(view: AnyView(NavigationStack { PhotoScreen(photos: talk, shown: .sent(Attachment(sha256: first, name: "Photo 1.jpg"), number: 1, count: 1)) }))
        case .waiting:
            await talk.open()
            try await act(talk, studio)
            return Gallery.Stage(view: AnyView(NavigationStack { WaitingMessagesScreen(talk: talk) {} }))
        default: break
        }
        let view = Writing(isWriting: self == .chosen) { Gallery.pushed { ChatScreen(talk: talk) } }
        return Gallery.Stage(view: AnyView(view)) { try await act(talk, studio) }
    }

    private func act(_ talk: ConversationModel, _ studio: FakeMachine) async throws {
        func choose(_ photos: [DemoPhotos], _ words: String = "") async throws {
            talk.draft = words
            talk.addPhotos(photos.map { photo in { try photo.photo() } })
            try await reach { talk.tray.items.count == photos.count && talk.tray.making == 0 && talk.canSendThis }
        }
        /// Nobody waits here until it is sent.
        func send(_ words: String, _ photos: [DemoPhotos] = []) async throws {
            try await choose(photos, words)
            Task { await talk.send() }
            try await reach { talk.isFieldEmpty }
        }
        if [.chat, .gone, .coming, .away].contains(self) { return }
        try await reach { talk.link == .live && !talk.items.isEmpty && talk.canSend && talk.canChoose }
        switch self {
        case .chosen:
            try await choose(DemoPhotos.allCases, "The board is what we agreed on, and the run is from this morning. The note has what is left for Monday. What does the chart have to do with it?")
        case .loading, .notLoaded:
            await studio.set(state: .running, of: talk.session)
            try await choose([.whiteboard, .failure])
            let isLoading = self == .loading
            talk.addPhotos([{
                if isLoading { try await Task.sleep(for: .seconds(600)) }
                throw CancellationError()
            }])
            try await reach { talk.isWorking && talk.tray.making == (isLoading ? 1 : 0) && (talk.photoNotice == nil) == isLoading }
        case .blind:
            try await choose([.whiteboard, .failure], "Do these agree?")
            guard let other = talk.modelGroups.flatMap(\.items).first(where: { $0.backend == Self.unseeing }) else { throw Gallery.NotReached(name: rawValue) }
            _ = await talk.choose(other)
            try await reach { talk.whyNotThese != nil && talk.wantsAnotherModel && !talk.isChoosing && !talk.canSendThis }
        case .sending, .signed:
            // This one is on the computer since the first message, and the phone finds that out when it shows it.
            guard let board = talk.items.first?.row.pictures?.first?.sha256, (try? await talk.photo(board, longest: PhotoShelf.tile, isFirst: true)) != nil
            else { throw Gallery.NotReached(name: rawValue) }
            await studio.hold("/attachments")
            try await send("What do these have in common?", DemoPhotos.allCases)
            try await reach { talk.outbox.first.flatMap(talk.sendingPhotos)?.hasPrefix("Sending photo 2 of 5. Keep the app open.") == true }
            try await send("And write down what is missing.")
            try await reach { talk.outbox.count == 2 }
        case .notSent:
            for _ in 0..<2 { await studio.loseAnswer(to: "POST /attachments") }
            try await send("", [.failure, .note])
            try await reach { if case .failed = talk.outbox.last?.state { true } else { false } }
            await studio.refuse("POST /sessions/*/prompt", 409, "attachment_missing")
            try await send("Who empties the queue?", [.whiteboard])
            try await reach { if talk.outbox.count == 2, case .failed = talk.outbox.last?.state { true } else { false } }
        case .waiting:
            await studio.holdVendor()
            try await send("Write that down.")
            try await reach { talk.isWorking && talk.outbox.isEmpty }
            try await send("Do these agree with it?", [.failure, .note])
            try await send("", [.chart])
            try await reach { talk.outbox.count == 2 && talk.outbox.allSatisfy { $0.state == .queued } }
        default: break
        }
    }

    // MARK: At a new session

    private func sheet(on demo: Demo) async throws -> Gallery.Stage {
        await demo.start(only: ["Studio"])
        let new = NewSessionModel(demo.app), hasPage = self == .page || self == .pageSending
        new.text = "The run and the board do not agree. Find out which of them is wrong."
        await new.load()
        if self == .newBlind || hasPage {
            let wanted = hasPage ? Self.company : Self.unseeing
            new.choose(harness: "monad")
            new.model = new.models.first { $0.backend == wanted }
        }
        new.addPhotos([DemoPhotos.whiteboard, .failure, .note].map { photo in { try photo.photo() } })
        try await reach { new.tray.items.count == 3 && new.tray.making == 0 }
        guard self == .newBlind ? new.whyNotThese != nil && !new.canStart : new.canStart && new.needsPage == hasPage else { throw Gallery.NotReached(name: rawValue) }
        return Gallery.Stage(view: AnyView(NewSessionSheet(new: new) { _ in })) {
            if hasPage {
                new.next()
                try await reach { new.page?.canSign == true }
            } else if self == .starting {
                try await reach { new.isReady && !new.needsPage }
            }
            if self == .starting || self == .pageSending {
                await demo.studio.hold("/attachments")
                Task { await new.start() }
                try await reach { new.sending != nil }
            }
        }
    }

    private func reach(_ isSo: () async -> Bool) async throws {
        guard await Demo.comes(isSo) else { throw Gallery.NotReached(name: rawValue) }
    }
}
#endif
