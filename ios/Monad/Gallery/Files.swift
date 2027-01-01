#if DEBUG
import MonadKit
import MonadModels
import SwiftUI

/// Text files where one writes, on their way, in a conversation and large. What is in them is written by `DemoFiles`.
@MainActor
enum FilePicture: String, CaseIterable {
    /// Two photos and three files above the keyboard. The last name is as long and as wide as one can be.
    case chosen = "161-files-chosen"
    /// One is there and the next one is not.
    case loading = "161-files-loading"
    /// One is too long, and its card waits behind the question.
    case asks = "161-files-asks"
    /// An archive, and a PDF with a password.
    case notTaken = "162-files-not-taken"
    /// Pages that are pictures, letters that were guessed, and one that nobody can read.
    case said = "162-files-said"
    case room = "162-files-room"
    case tooMuch = "162-files-too-much"
    case scan = "162-files-scan"
    /// It is only in iCloud, and large.
    case far = "162-files-far"
    /// The first one of two, and another message waits behind them.
    case sending = "163-files-on-the-way"
    /// Five in a chat where each message needs a finger.
    case signed = "163-files-on-the-way-signed"
    /// The line broke at two of them, and the other message lost its file before it was sent.
    case notSent = "164-files-not-sent"
    /// One alone, two with words, one beside a photo and with a name in Hebrew, and two of another app: a long name, and a kind that nobody knows here.
    case chat = "165-files-in-the-chat"
    /// A chosen one, which can be taken out or made shorter there.
    case open = "166-file-open"
    case part = "166-file-open-part"
    case pdf = "166-file-open-pdf"
    case hebrew = "166-file-open-hebrew"
    case oneLine = "166-file-open-one-line"
    /// They are on their way, they had to go for others, and the computer is away.
    case openLoading = "166-file-open-loading"
    case openGone = "166-file-open-gone"
    case openAway = "166-file-open-away"
    /// The list of what waits: words with a photo and two of them, and one alone.
    case waiting = "167-files-waiting"
    case new = "168-files-new-session"
    /// They were chosen for a computer that takes them.
    case tooOld = "168-files-new-session-too-old"
    /// The model had no room for one.
    case lost = "169-files-lost"

    var shots: [Gallery.Shot] {
        func shot(_ end: String, _ size: CGSize = Gallery.folded, _ type: DynamicTypeSize = .large) -> Gallery.Shot {
            Gallery.Shot(rawValue + end, size: size, type: type, stage: stage)
        }
        let folded = shot(""), large = shot("-large", Gallery.folded, .accessibility3), unfolded = shot("-unfolded", Gallery.unfolded)
        return switch self {
        case .chosen, .open: [folded, large, unfolded]
        // All of it, and then as much as is on screen at once.
        case .chat: [shot("", Gallery.tall(1300)), large, unfolded]
        case .signed: [folded, large, shot("-whole", Gallery.tall(1200)), shot("-large-whole", Gallery.tall(2000), .accessibility3)]
        case .waiting: [shot("", Gallery.tall(960))]
        case .new: [folded, shot("-large", Gallery.tall(1700), .accessibility3)]
        case .asks, .said, .tooMuch, .lost: [folded, large]
        default: [folded]
        }
    }

    /// The model of this computer sees photos, and has room for so many bytes of a message with files.
    private static let (local, modelRoom) = ("native:studio/qwen3.8-27b", 96 << 10)

    private func stage() async throws -> Gallery.Stage {
        let demo = Demo(pace: .milliseconds(1), patience: self == .openAway ? .milliseconds(50) : nil)
        await demo.studio.set(providers: [FakeMachine.Provider("studio", ["qwen3.8-27b"], address: "here", isHere: true, sees: ["qwen3.8-27b": true])])
        await demo.studio.set(takesPhotos: true)
        await demo.studio.set(takesFiles: true)
        return self == .new || self == .tooOld ? try await sheet(on: demo) : try await chat(on: demo)
    }

    // MARK: In a conversation

    private var past: [(words: String, photos: [DemoPhotos], files: [DemoFiles], answer: String)] {
        switch self {
        case .chat:
            [
                ("", [], [.log], "One file too many: the same one was sent twice, and the server kept both."),
                ("Does the report say why?", [], [.report, .json], "Yes, on its first page. A second try has no key, so nobody knows it."),
                ("And what did we agree on?", [.whiteboard], [.hebrew], "Three tries with one key. The new map is for Monday."),
            ]
        default: [("What broke the build?", [], [self == .pdf ? .report : .log], "One file too many: the same one was sent twice, and the server kept both.")]
        }
    }

    private func chat(on demo: Demo) async throws -> Gallery.Stage {
        let studio = demo.studio, past = past, pictures = try past.map { try $0.photos.map { try $0.photo() } }
        var files: [[ReadFile]] = []
        for turn in past {
            var read: [ReadFile] = []
            for file in turn.files { read.append(try await file.read()) }
            files.append(read)
        }
        let isLocal = self == .lost
        let session = await studio.tell(
            "Read the build log", project: "harbor-api", backend: isLocal ? Self.local : nil, model: isLocal ? nil : "opus", context: 0.22,
            turns: past.map { ($0.words, [.say($0.answer)]) }, pictures: pictures, files: files)
        if self == .chat { await addThoseOfAnotherApp(to: session, on: studio, like: files[0][0]) }
        if self == .signed { await studio.set(signsMessages: true, of: session) }
        if isLocal { await studio.set(room: Self.modelRoom) }
        await demo.start(only: ["Studio"])
        let talk = demo.app.machines[0].conversation(session), sent = Attachment(sha256: files[0][0].file.sha256, name: files[0][0].name)
        switch self {
        case .openGone: await studio.forget(photo: sent.sha256)
        case .openLoading: await studio.hold("/attachments/read")
        case .openAway:
            await talk.open()
            try await reach { talk.link == .live && !talk.items.isEmpty }
            await studio.set(isReachable: false)
            await studio.hangUp()
            try await reach { talk.isAway }
        default: break
        }
        switch self {
        case .pdf, .openGone, .openLoading, .openAway: return whole(talk, .file(sent))
        case .open, .part, .hebrew, .oneLine:
            try await choose([self == .hebrew ? .hebrew : self == .oneLine ? .json : .log], on: talk)
            let item = talk.tray.items[0]
            if self == .part {
                guard let sha256 = item.sha256, let text = try? await talk.text(sha256, isFirst: true) else { throw Gallery.NotReached(name: rawValue) }
                talk.keep(.last, of: item.id, text)
                try await reach { talk.tray.items.first?.file?.name == "Last part of build.log" }
            }
            return whole(talk, .chosen(item.id))
        case .waiting:
            await talk.open()
            try await act(talk, studio)
            return Gallery.Stage(view: AnyView(NavigationStack { WaitingMessagesScreen(talk: talk) {} }))
        default: break
        }
        let view = Writing(isWriting: self == .chosen) { Gallery.pushed { ChatScreen(talk: talk) } }
        return Gallery.Stage(view: AnyView(view)) { try await act(talk, studio) }
    }

    private func whole(_ talk: ConversationModel, _ shown: ShownPhoto) -> Gallery.Stage { Gallery.Stage(view: AnyView(NavigationStack { LargeScreen(photos: talk, shown: shown) })) }

    /// A name as long as the computer takes one, and a kind that came after this app.
    private func addThoseOfAnotherApp(to session: String, on studio: FakeMachine, like file: ReadFile) async {
        let uri = JSONValue.string("monad-attachment:\(file.file.sha256)"), size = JSONValue.integer(Int64(file.file.bytes.count))
        let name = "Figures of the harbour for the fourth quarter, as the office sent them on Tuesday, with all corrections and appendix.csv"
        let blocks: JSONValue = [
            ["type": "resource_link", "uri": uri, "name": .string(name), "mimeType": "text/plain", "size": size],
            ["type": "resource_link", "uri": uri, "name": "harbour.glb", "mimeType": "model/gltf-binary", "size": size],
            ["type": "text", "text": "These came from the office."],
        ]
        await studio.add(.prompt, ["prompt": blocks], to: session)
        await studio.add(.turnEnded, ["stopReason": "end_turn"], to: session)
    }

    /// As somebody picks them.
    private func choose(_ files: [DemoFiles], _ photos: [DemoPhotos] = [], on place: any TakesPhotos) async throws {
        let all = place.tray.items.count + files.count + photos.count
        if !photos.isEmpty { place.addPhotos(photos.map { photo in { try photo.photo() } }) }
        place.addFiles(try files.map { try $0.load() })
        try await reach { place.tray.items.count == all && place.tray.making == 0 }
    }

    private func act(_ talk: ConversationModel, _ studio: FakeMachine) async throws {
        /// Nobody waits here until it is sent.
        func send(_ words: String, _ files: [DemoFiles] = [], _ photos: [DemoPhotos] = []) async throws {
            talk.draft = words
            try await choose(files, photos, on: talk)
            try await reach { talk.canSendThis }
            Task { await talk.send() }
            try await reach { talk.isFieldEmpty }
        }
        func hasFailed(_ count: Int) -> Bool { if talk.outbox.count == count, case .failed = talk.outbox.last?.state { true } else { false } }
        if self == .chat { return }
        try await reach { talk.link == .live && !talk.items.isEmpty && talk.canSend && talk.canChoose }
        switch self {
        case .chosen:
            talk.draft = "The log is from this morning. What does the report say about a file that is there twice?"
            try await choose([.log, .report, .wide], [.whiteboard, .failure], on: talk)
            try await reach { talk.canSendThis }
        case .loading:
            try await choose([.report], on: talk)
            talk.addFiles([
                FileLoad(name: "harbour-2026.log") { _ async throws(FileMiss) in
                    try? await Task.sleep(for: .seconds(600))
                    throw .notRead
                } photo: { _ async throws(FileMiss) in throw .notRead }
            ])
            try await reach { talk.tray.isReading && talk.tray.items.count == 2 }
        case .asks, .scan:
            talk.addFiles(try [DemoFiles.log, self == .scan ? .scan : .long].map { try $0.load() })
            try await reach { talk.question?.choices.count == 2 }
        case .far:
            talk.addFiles([
                FileLoad(name: "server-2026.log") { _ async throws(FileMiss) in throw .asks(.far(bytes: 2_254_857_830), FileNote()) } photo: { _ async throws(FileMiss) in throw .notRead }
            ])
            try await reach { talk.question?.choices == [.load] }
        case .notTaken:
            talk.addFiles(try [DemoFiles.archive, .locked].map { try $0.load() })
            try await reach { talk.tray.isEmpty && talk.photoNotice?.contains("needs a password") == true }
        case .said:
            try await choose([.contract, .old, .log], on: talk)
            try await reach { talk.fileLines.count == 3 }
        case .room:
            try await choose([.log, .json], on: talk)
            try await reach { talk.fileLines.last?.hasPrefix("Room for") == true }
        case .tooMuch:
            talk.draft = "What is in both of them?"
            talk.addFiles([try DemoFiles.long.load()])
            try await reach { talk.question != nil }
            if let question = talk.question { talk.answer(question, question.choices.last) }
            try await reach { talk.tray.making == 0 && talk.question == nil }
            try await choose([.json], on: talk)
            try await reach { talk.whyNotThese != nil && !talk.canSendThis }
        case .sending, .signed:
            await studio.hold("/attachments")
            try await send("What do these have in common?", self == .signed ? [.contract, .report, .hebrew, .json, .wide] : [.report, .json])
            try await reach { talk.outbox.first.flatMap(talk.sendingPhotos)?.hasPrefix("Sending file 1 of ") == true }
            if self == .sending { try await send("And write down what is missing.") }
            try await reach { talk.outbox.count == (self == .sending ? 2 : 1) }
        case .notSent:
            for _ in 0..<2 { await studio.loseAnswer(to: "POST /attachments") }
            try await send("", [.report, .json])
            try await reach { hasFailed(1) }
            await studio.refuse("POST /sessions/*/prompt", 409, "attachment_missing")
            try await send("What is left for Monday?", [.hebrew])
            try await reach { hasFailed(2) }
        case .waiting:
            await studio.holdVendor()
            try await send("Write that down.")
            try await reach { talk.isWorking && talk.outbox.isEmpty }
            try await send("Do these agree with it?", [.report, .json], [.failure])
            try await send("", [.contract])
            try await reach { talk.outbox.count == 2 && talk.outbox.allSatisfy { $0.state == .queued } }
        case .lost:
            try await send("Is one of the files missing in this list?", [.json])
            try await reach { talk.items.contains { talk.didNotArrive($0.id) && talk.lost($0.id) == .chooseFirst } }
        default: break
        }
    }

    // MARK: At a new session

    private func sheet(on demo: Demo) async throws -> Gallery.Stage {
        await demo.start(only: ["Studio"])
        let new = NewSessionModel(demo.app), isOld = self == .tooOld
        new.text = "The build and the report do not agree. Find out which of them is wrong."
        await new.load()
        try await choose([.log, .report], [.failure], on: new)
        if isOld {
            await demo.studio.set(takesFiles: false)
            await demo.app.machines[0].refresh()
        }
        try await reach { isOld ? new.whyNotThese != nil && !new.canStart : new.canStart }
        return Gallery.Stage(view: AnyView(NewSessionSheet(new: new) { _ in }))
    }

    private func reach(_ isSo: () async -> Bool) async throws {
        guard await Demo.comes(isSo) else { throw Gallery.NotReached(name: rawValue) }
    }
}
#endif
