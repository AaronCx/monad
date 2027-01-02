#if DEBUG
import MonadKit
import MonadModels
import SwiftUI
import UIKit

/// The screens of the app on the computers of the demo. `-gallery export` draws all of them into pictures, in the sizes of
/// the folded and the unfolded iPhone Duo, and ends. With `-only 2` it draws those whose names begin with "2".
@MainActor
enum Gallery {
    nonisolated static let folded = CGSize(width: 466, height: 678)
    nonisolated static let unfolded = CGSize(width: 951, height: 669)

    /// A screen, and what somebody does once it is there.
    struct Stage {
        var view: AnyView
        var act: @MainActor () async throws -> Void = {}
    }

    struct Shot {
        var name: String
        var size: CGSize
        var type: DynamicTypeSize
        /// Made for each picture, right before it is drawn: whoever wants one of them does not wait for the others.
        var stage: @MainActor () async throws -> Stage

        init(_ name: String, size: CGSize = folded, type: DynamicTypeSize = .large, stage: @escaping @MainActor () async throws -> Stage) {
            (self.name, self.size, self.type, self.stage) = (name, size, type, stage)
        }

        /// Of the demo in which much goes on.
        init(_ name: String, size: CGSize = folded, type: DynamicTypeSize = .large, @ViewBuilder _ view: @escaping @MainActor (Busy) -> some View) {
            self.init(name, size: size, type: type) { Stage(view: AnyView(view(await busy.value))) }
        }
    }

    /// Another step in the place of the right one would be a wrong picture, and nobody would see it.
    struct NotReached: Error { var name: String }
    /// A blank picture is a file like any other. All of them are named, and the rest is there.
    struct NotDrawn: Error { var names: [String] }

    static func tall(_ height: CGFloat) -> CGSize { CGSize(width: folded.width, height: height) }

    struct Busy {
        let demo: Demo
        let upload: ConversationModel
        let edits: Set<Int64>
        let idea: NewSessionModel
        var app: AppModel { demo.app }
    }

    /// One for all of its pictures, because what is asked stays asked.
    private static let busy = Task { await busyDemo() }

    private static func busyDemo() async -> Busy {
        let demo = Demo(pace: .milliseconds(1))
        await demo.start()
        await demo.askMore()
        await demo.askLong()
        let upload = demo.talk("upload")
        await upload.open()
        for _ in 0..<300 where upload.questions.isEmpty || !upload.items.contains(where: { !$0.diffs.isEmpty }) { try? await Task.sleep(for: .milliseconds(10)) }
        let idea = NewSessionModel(demo.app, machine: demo.app.machines.first)
        idea.text = "The map flickers when I zoom out quickly. Find out why, and fix it."
        return Busy(demo: demo, upload: upload, edits: Set(upload.items.filter { !$0.diffs.isEmpty }.map(\.id)), idea: idea)
    }

    static var shots: [Shot] {
        let screens = [
            Shot("01-home") { RootView(app: $0.app) },
            Shot("01-home-not-sent") { try await notSent() },
            upload("02-chat-asks", isOpen: true) { busy in pushed { ChatScreen(talk: busy.upload) } },
            Shot("03-chat-answer") { busy in pushed { ChatScreen(talk: busy.demo.talk("map")) } },
            Shot("04-needs-you", size: tall(1100)) { busy in NavigationStack { NeedsYouScreen(app: busy.app) { _ in } } },
            Shot("05-long-command") { busy in pushed { ChatScreen(talk: busy.demo.talk("clean")) } },
            Shot("06-cut-card") { busy in pushed { ChatScreen(talk: busy.demo.talk("notes")) } },
            Shot("07-new-session", size: tall(1560)) { busy in NavigationStack { NewSessionScreen(new: busy.idea) { _ in } } },
            Shot("09-no-computer", stage: {
                let demo = Demo()
                await demo.app.becomeActive()
                return Stage(view: AnyView(RootView(app: demo.app)))
            }),
            upload("13-unfolded-asks", size: unfolded) { RootView(app: $0.app, selection: $0.demo.selection("upload")) },
            Shot("14-unfolded-answer", size: unfolded) { RootView(app: $0.app, selection: $0.demo.selection("map")) },
            upload("15-large-text", type: .accessibility2) { busy in pushed { ChatScreen(talk: busy.upload) } },
            Shot("16-large-text-home", type: .accessibility1) { RootView(app: $0.app) },
            Shot("17-settings") { busy in NavigationStack { SettingsScreen(app: busy.app) {} } },
            Shot("18-session") { busy in NavigationStack { SessionScreen(talk: busy.upload) {} } },
            Shot("19-changes") { busy in NavigationStack { ChangesScreen(changes: ChangesModel(busy.upload)) } },
            parts("83-card-of-parts"),
            // The whole card, however large the letters are.
            parts("83-card-of-parts-large", size: tall(2000), type: .accessibility3),
        ]
        let notices = [
            notice("10-unreachable", isAway: true) { await $0.studio.set(isReachable: false) },
            Shot("72-chat-not-connected") { try await notConnected() },
            Shot("72-chat-loses-the-line") { try await notConnected(isTapped: true) },
            Shot("72-long-chat-loses-the-line") { try await notConnected(isTapped: true, isLong: true) },
            notice("31-notice-login") { await $0.studio.set(login: "somebody@example.com") },
            notice("32-notice-somebody-else") { await $0.studio.set(standIn: .somebodyElse) },
            notice("33-notice-no-monadd") { await $0.studio.set(standIn: .tailscale) },
            notice("34-notice-clocks") { await $0.studio.set(clockOffset: .seconds(120)) },
            notice("35-notice-removed") { await $0.studio.revokeAll() },
            notice("36-notice-key-void", before: { $0.phone.loseApprovalKeys() }),
            notice("37-notice-key-gone") { $0.phone.loseRequestKeys() },
            ways("140-settings-ways"),
            // The command stays on one line.
            ways("140-settings-ways-large", type: .accessibility1),
            ways("141-settings-local-network", isAllowed: false),
            notice("142-unreachable-home", isAway: true, { await $0.studio.set(isReachable: false) }, before: {
                await $0.opensDoors()
                await $0.studio.set(isHomeReachable: false)
            }),
            notice("143-unreachable-local-network", isAway: true, { await $0.studio.set(isReachable: false) }, before: {
                await $0.opensDoors()
                $0.home.set(isAllowed: false)
            }),
            relay("144-settings-relay"),
            withoutTailscale("178-settings-home-only", says: "Only in the same network."),
            withoutTailscale("178-settings-home-only-large", type: .accessibility1, says: "Only in the same network."),
            withoutTailscale("179-settings-home-and-relay", says: "In the same network. On the go, through the relay.") { await $0.set(relay: Demo.relay) },
            withoutTailscale("180-settings-tailscale-later", says: "In the same network. On the go, through Tailscale, which has to be on here and there.") {
                await $0.set(tailnet: "studio.tail0000ab.example.ts.net")
            },
            notice("181-unreachable-home-only", isAway: true, titled: "Studio can be reached only at home", {
                $0.home.set(isHome: false)
                await $0.app.networkChanged()
            }, before: { await $0.opensDoors() }),
            notice("182-unreachable-home-only-silent", isAway: true, titled: "Studio cannot be reached", { await $0.studio.set(isHomeReachable: false) }, before: { await $0.opensDoors() }),
        ]
        let models = [
            model("44-model-sheet"),
            model("44-model-sheet-unfolded", size: unfolded),
            // As much as the phone shows at once, and the whole page.
            model("44-model-sheet-large", type: .accessibility3),
            model("44-model-sheet-large-whole", size: tall(1500), type: .accessibility3, on: .itself),
            providers("44-model-sheet-providers"),
            providers("44-model-sheet-providers-unfolded", size: unfolded),
            providers("44-model-sheet-providers-large", type: .accessibility3),
            providers("44-model-sheet-providers-whole", size: tall(1700), on: .itself),
            providers("44-model-sheet-providers-large-whole", size: tall(2600), type: .accessibility3, on: .itself),
            model("45-model-not-offered") { demo, talk in
                await demo.studio.set(models: [Offered.haiku], of: talk.session)
                // Its row was still there.
                return await !talk.choose(model: "sonnet") && talk.optionsProblem != nil
            },
            // The sheet was closed right after the tap.
            model("45-model-not-taken", on: .conversation, then: notTaken),
            model("45-model-not-taken-large", type: .accessibility3, on: .conversation, then: notTaken),
            model("45-model-under-way", on: .conversation, then: underWay),
            // And opened again.
            model("45-model-under-way-sheet", then: underWay),
        ]
        let messages = [
            refused("46-refused"),
            refused("46-refused-large", type: .accessibility3),
            refused("46-refused-waiting", sheet: .waiting),
            refused("46-refused-waiting-large", type: .accessibility3, sheet: .waiting),
            refused("47-refused-in-fix-mode", mode: .fix),
            changed("48-change-in-a-reply"),
            refused("49-did-not-arrive") { talk in
                await talk.takeBack(talk.outbox.first?.id ?? "")
                return talk.outbox.isEmpty
            },
        ]
        let steps = PairingStep.allCases.flatMap { pictures(of: $0) } + StartStep.allCases.flatMap { pictures(of: $0) } + FolderPicture.allCases.flatMap { pictures(of: $0) }
        let pages = AgreementStep.allCases.map(\.shot) + StartPage.allCases.map(\.shot) + TalkStep.allCases.flatMap(\.shots) + PrintStep.allCases.flatMap(\.shots) + UsagePicture.allCases.flatMap(\.shots)
        let agents = OpencodePicture.allCases.flatMap(\.shots) + OpencodeChat.allCases.flatMap(\.shots) + CardStep.allCases.flatMap(\.shots) + AskingPicture.allCases.flatMap(\.shots)
            + ChoosingPicture.allCases.flatMap(\.shots)
        let photos = PhotoPicture.allCases.flatMap(\.shots) + FilePicture.allCases.flatMap(\.shots), written = WhoPicture.allCases.flatMap(\.shots)
        return [screens, notices, models, messages, steps, pages, agents, photos, written].joined().sorted { $0.name < $1.name }
    }

    /// Of the conversation that several pictures share, with its edits open or closed.
    private static func upload(
        _ name: String, size: CGSize = folded, type: DynamicTypeSize = .large, isOpen: Bool = false, @ViewBuilder _ view: @escaping @MainActor (Busy) -> some View
    ) -> Shot {
        Shot(name, size: size, type: type, stage: {
            let busy = await busy.value
            return Stage(view: AnyView(view(busy)), act: { busy.upload.opened = isOpen ? busy.edits : [] })
        })
    }

    private static func pictures(of step: StartStep) -> [Shot] {
        func shot(_ end: String, _ size: CGSize, _ type: DynamicTypeSize = .large) -> Shot { Shot(step.rawValue + end, size: size, type: type) { try await step.stage() } }
        return switch step {
        case .unfolded: [shot("", unfolded)]
        // As much as the phone shows at once, and the whole page.
        case .large: [shot("", folded, .accessibility3), shot("-whole", tall(3600), .accessibility3)]
        case .providers, .localModel: [shot("", tall(2000))]
        case .codex, .codexOff, .choose: [shot("", tall(1480)), shot("-folded", folded), shot("-large", tall(3600), .accessibility3)]
        default: [shot("", tall(1480))]
        }
    }

    private static func pictures(of picture: FolderPicture) -> [Shot] {
        func shot(_ end: String, _ size: CGSize, _ type: DynamicTypeSize = .large) -> Shot { Shot(picture.rawValue + end, size: size, type: type) { try await picture.stage() } }
        return switch picture {
        // As much as the phone shows at once, and the whole page.
        case .star, .picked, .marked, .codex: [shot("", tall(1600)), shot("-folded", folded)]
        // The longest that can stand under a folder.
        case .more: [shot("", tall(1300)), shot("-large", folded, .accessibility3), shot("-large-whole", tall(2600), .accessibility3)]
        case .looking, .noLists, .nothing: [shot("", tall(1600))]
        case .unfolded: [shot("", unfolded)]
        case .large: [shot("", folded, .accessibility3)]
        case .first, .strange, .deepest: [shot("", folded), shot("-large", folded, .accessibility3)]
        case .wasNone, .level, .noAnswer, .notAgain, .noHit, .gone, .noArea: [shot("", folded)]
        }
    }

    private static func pictures(of step: PairingStep) -> [Shot] {
        func shot(_ end: String, _ size: CGSize, _ type: DynamicTypeSize = .large) -> Shot {
            Shot(step.rawValue + end, size: size, type: type, stage: {
                let demo = try await step.demo()
                return Stage(view: AnyView(PairingPicture(demo: demo)), act: { try await step.reach(in: demo) })
            })
        }
        let both = [shot("", folded), shot("-unfolded", unfolded)]
        // As much as the phone shows at once, and the whole page.
        return [.digits, .ended, .late, .atHomeNoAnswer, .atHomeUnchecked].contains(step) ? both + [shot("-large", folded, .accessibility5), shot("-large-whole", tall(2600), .accessibility5)] : both
    }

    /// The list of a phone with one computer, from which nothing comes any more. `titled`: what is said of one without Tailscale. `before`: what is so
    /// before the app starts.
    private static func notice(
        _ name: String, isAway: Bool = false, titled title: String? = nil, _ change: @escaping @MainActor (Demo) async -> Void = { _ in },
        before: @escaping @MainActor (Demo) async -> Void = { _ in }
    ) -> Shot {
        Shot(name, stage: {
            let demo = Demo(pace: .milliseconds(1), patience: .milliseconds(50), withoutTailscale: title == nil ? [] : ["Studio"])
            await before(demo)
            await demo.start(only: ["Studio"])
            await change(demo)
            await demo.studio.hangUp()
            let isSaid = await Demo.comes {
                // Of one with a door at home it is said by what became of that.
                guard let machine = demo.app.machines.first, !machine.way.hasHome || machine.way.isSilent || machine.way.isRefused || machine.way.isAwayFromHome,
                    title == nil || title == machine.trouble?.title
                else { return false }
                // That the line broke is said first, as if nobody answered.
                return if case .off(_, let why) = machine.reach { why.isOutOfReach == isAway } else { machine.trouble != nil }
            }
            guard isSaid else { throw NotReached(name: name) }
            return Stage(view: AnyView(RootView(app: demo.app)))
        })
    }

    /// The computers of somebody whose phone reaches one of them without Tailscale, unless iOS keeps the app out of that network.
    private static func ways(_ name: String, type: DynamicTypeSize = .large, isAllowed: Bool = true) -> Shot {
        Shot(name, type: type, stage: {
            let demo = Demo(pace: .milliseconds(1), patience: .milliseconds(50))
            await demo.opensDoors()
            demo.home.set(isAllowed: isAllowed)
            await demo.start()
            let isSaid = await Demo.comes {
                guard let studio = demo.app.machines.first, let attic = demo.app.machines.last else { return false }
                return studio.reach == .online && studio.canAllowWay != isAllowed && studio.wayLine?.hasPrefix("In the same network") == isAllowed && attic.trouble != nil
            }
            guard isSaid else { throw NotReached(name: name) }
            return Stage(view: AnyView(NavigationStack { SettingsScreen(app: demo.app) {} }))
        })
    }

    /// The same on the go, for somebody without Tailscale and with a relay.
    private static func relay(_ name: String) -> Shot {
        Shot(name, stage: {
            let demo = Demo(pace: .milliseconds(1), patience: .milliseconds(50))
            await demo.opensDoors()
            await demo.studio.set(relay: Demo.relay)
            await demo.start()
            guard await Demo.comes({ demo.app.machines.first?.way.hasRelay == true && demo.app.machines.last?.trouble != nil }) else { throw NotReached(name: name) }
            demo.home.set(isHome: false)
            await demo.studio.set(isReachable: false)
            await demo.app.networkChanged()
            guard await Demo.comes({ demo.app.machines.first?.wayLine == "Through the relay" }) else { throw NotReached(name: name) }
            return Stage(view: AnyView(NavigationStack { SettingsScreen(app: demo.app) {} }))
        })
    }

    /// For somebody whose Studio is not in Tailscale. `then`: what it gets after the phone was paired with it.
    private static func withoutTailscale(
        _ name: String, type: DynamicTypeSize = .large, says line: String, then: @escaping @MainActor (FakeMachine) async -> Void = { _ in }
    ) -> Shot {
        Shot(name, type: type, stage: {
            let demo = Demo(pace: .milliseconds(1), patience: .milliseconds(50), withoutTailscale: ["Studio"])
            await demo.opensDoors()
            await demo.start()
            guard await Demo.comes({ demo.app.machines.first?.wayCommand == "monad device expose" }) else { throw NotReached(name: name) }
            await then(demo.studio)
            await demo.app.machines.first?.lookForWay()
            guard await Demo.comes({ demo.app.machines.first?.wayLine?.hasPrefix(line) == true && demo.app.machines.last?.trouble != nil }) else { throw NotReached(name: name) }
            return Stage(view: AnyView(NavigationStack { SettingsScreen(app: demo.app) {} }))
        })
    }

    /// A conversation with a way up to its first line, and no computer.
    /// `isTapped`: the line is there until a tap on "Cut the line", and again after the next one. `isLong`: the phone has only the newer half of it.
    private static func notConnected(isTapped: Bool = false, isLong: Bool = false) async throws -> Stage {
        let demo = Demo(pace: .milliseconds(1), patience: .milliseconds(50))
        await demo.start(only: ["Studio"])
        if isLong { await demo.studio.cutPages(to: 90) }
        let short = [("Count to forty.", [FakeMachine.Step.say((1...40).map { "\($0)." }.joined(separator: "\n\n"))])]
        let long = (1...60).map { ("Question \($0)", [FakeMachine.Step.say("Answer \($0).")]) }
        let session = await demo.studio.tell("Count to forty", context: isTapped ? 0.3 : nil, turns: isLong ? long : short)
        guard let talk = demo.app.machines.first?.conversation(session) else { throw NotReached(name: "72") }
        await talk.open()
        _ = await Demo.comes { talk.items.count == (isLong ? 60 : 2) && talk.link == .live }
        var isThere = true
        func cut() async {
            isThere.toggle()
            await demo.studio.set(isReachable: isThere)
            if !isThere { await demo.studio.hangUp() }
        }
        if isTapped {
            return Stage(view: AnyView(pushed { ChatScreen(talk: talk) }.overlay(alignment: .bottom) { ForTests(name: "Cut the line", tapped: cut) }))
        }
        await cut()
        guard await Demo.comes({ if case .lost = talk.link { !talk.isWorthSaying } else { false } }) else { throw NotReached(name: "72") }
        return Stage(view: AnyView(pushed { ChatScreen(talk: talk) }))
    }

    /// The list, after a message did not get through and somebody went back to it.
    private static func notSent() async throws -> Stage {
        let demo = Demo(pace: .milliseconds(1))
        await demo.start(only: ["Studio"])
        let talk = demo.talk("map")
        await talk.open()
        guard await Demo.comes({ talk.canSend }) else { throw NotReached(name: "01") }
        await demo.studio.refuse("POST /sessions/*/prompt", 409, "queue_full")
        talk.draft = "And how large is it on disk?"
        await talk.send()
        await talk.close()
        return Stage(view: AnyView(RootView(app: demo.app)))
    }

    private static func notTaken(_ demo: Demo, _ talk: ConversationModel) async -> Bool {
        await demo.studio.refuse("PUT /sessions/*/options", 400, "model_unavailable")
        return await !talk.choose(model: "sonnet") && talk.choiceProblem != nil
    }

    private static func underWay(_ demo: Demo, _ talk: ConversationModel) async -> Bool {
        await demo.studio.hold("/options")
        Task { await talk.choose(model: "sonnet") }
        return await Demo.comes { talk.isChoosing }
    }

    private enum Place { case sheet, itself, conversation }

    /// Where the model of a conversation is chosen, while the agent answers. `on`: a sheet over the conversation, the screen without that, or the
    /// conversation alone. `then`: what is done there when the model of now is not offered any more, and whether it came to that.
    private static func model(
        _ name: String, size: CGSize = folded, type: DynamicTypeSize = .large, on place: Place = .sheet,
        then: (@MainActor (Demo, ConversationModel) async -> Bool)? = nil
    ) -> Shot {
        Shot(name, size: size, type: type, stage: {
            let demo = Demo(pace: .milliseconds(1))
            await demo.studio.set(backends: [Offered.claude(), Offered.noModel])
            let session = await demo.studio.tell(
                "Compare the two parsers", project: "atlas", context: 0.22, turns: [("Which parser is faster?", [.say("The second one, on each of the small files.")])])
            await demo.start(only: ["Studio"])
            if then == nil { await demo.studio.set(state: .running, of: session) } else { await demo.studio.set(models: [Offered.sonnet, Offered.haiku], of: session) }
            let talk = demo.app.machines[0].conversation(session)
            let view = place == .itself ? AnyView(NavigationStack { ModelScreen(talk: talk) }) : AnyView(pushed { ChatScreen(talk: talk, sheet: place == .sheet ? .model : nil) })
            return Stage(view: view, act: {
                try await reach(name) { !talk.modelGroups.isEmpty && talk.isWorking == (then == nil) }
                if let then { try await reach(name) { await then(demo, talk) } }
            })
        })
    }

    /// The same for a chat on monad's own loop, on a computer with several providers. The marked model is far down in the list, and one server is off.
    private static func providers(_ name: String, size: CGSize = folded, type: DynamicTypeSize = .large, on place: Place = .sheet) -> Shot {
        Shot(name, size: size, type: type, stage: {
            let demo = Demo(pace: .milliseconds(1))
            await demo.studio.set(providers: Offered.providers)
            let session = await demo.studio.tell(
                "Compare the two parsers", project: "atlas", backend: "native:pc/qwen3.8-coder-30b", model: nil, context: 0.22,
                turns: [("Which parser is faster?", [.say("The second one, on each of the small files.")])])
            await demo.start(only: ["Studio"])
            let talk = demo.app.machines[0].conversation(session)
            let view = place == .itself ? AnyView(NavigationStack { ModelScreen(talk: talk) }) : AnyView(pushed { ChatScreen(talk: talk, sheet: .model) })
            return Stage(view: view, act: { try await reach(name) { talk.modelGroups.count == Offered.providers.count && talk.markedModel != nil } })
        })
    }

    /// A message that is sent here and does not reach the agent, because its vendor does not have the model any more. `then`: what comes of
    /// it, and whether it did.
    private static func refused(
        _ name: String, type: DynamicTypeSize = .large, mode: SessionSummary.Mode = .interactive, sheet: ChatScreen.Sheet? = nil,
        then: @escaping @MainActor (ConversationModel) async -> Bool = { _ in true }
    ) -> Shot {
        Shot(name, type: type, stage: {
            let demo = Demo(pace: .milliseconds(1))
            let session = await demo.studio.tell(
                "Import a year of readings", project: "harbor-api", mode: mode, context: 0.31,
                turns: [("Which rows does the import skip?", [.say("Those without a date, 14 of them. The log of the import names each one.")])])
            await demo.start(only: ["Studio"])
            let talk = demo.app.machines[0].conversation(session)
            return Stage(view: AnyView(pushed { ChatScreen(talk: talk, sheet: sheet) }), act: {
                try await reach(name) { talk.link == .live && talk.canSend }
                await demo.studio.set(refusedModels: ["opus"])
                talk.draft = "Give them the date of the file."
                await talk.send()
                try await reach(name) { talk.waitsFor != nil && talk.outbox.first?.state == .queued }
                try await reach(name) { await then(talk) }
            })
        })
    }

    /// Another model is chosen here while the agent answers.
    private static func changed(_ name: String) -> Shot {
        Shot(name, stage: {
            let demo = Demo(pace: .milliseconds(1))
            let session = await demo.studio.tell("Compare the two parsers", project: "atlas", context: 0.22, turns: [("Which parser is faster?", [.say("The second one, on each of the small files.")])])
            await demo.start(only: ["Studio"])
            await demo.studio.add(.prompt, ["prompt": [["type": "text", "text": "And on the large file?"]]], to: session)
            await demo.studio.set(state: .running, of: session)
            func say(_ words: String) async {
                await demo.studio.add(.update, ["update": ["sessionUpdate": "agent_message_chunk", "messageId": "reply", "content": ["type": "text", "text": .string(words)]]], to: session)
            }
            await say("The first one needs 2.1 seconds for it")
            let talk = demo.app.machines[0].conversation(session)
            return Stage(view: AnyView(pushed { ChatScreen(talk: talk) }), act: {
                try await reach(name) { talk.link == .live && talk.canChoose }
                try await reach(name) { await talk.choose(model: "sonnet") }
                try await reach(name) { talk.items.contains { if case .options = $0.row.content { true } else { false } } }
                await say(" and the second one 0.8, because it reads a page at a time. The numbers of rows are the same. What they do with an empty line")
            })
        })
    }

    private static func reach(_ name: String, _ isSo: () async -> Bool) async throws {
        guard await Demo.comes(isSo) else { throw NotReached(name: name) }
    }

    /// A question about two places of one file, alone in the list of what waits.
    private static func parts(_ name: String, size: CGSize = folded, type: DynamicTypeSize = .large) -> Shot {
        Shot(name, size: size, type: type, stage: {
            let demo = Demo(pace: .milliseconds(1))
            await demo.start()
            await demo.askInParts()
            @MainActor func items() -> [QuestionItem] { demo.app.questions.filter { $0.card?.endsWithNo == true } }
            guard await Demo.comes({ !items().isEmpty }) else { throw NotReached(name: name) }
            return Stage(view: AnyView(QuestionList(items: items(), now: demo.app.environment.now()) { _, _, _ in }))
        })
    }

    /// With a way back, as it is when one comes from the list.
    static func pushed(@ViewBuilder _ view: @escaping () -> some View) -> some View { Pushed(view: view) }

    /// Draws each shot in a window of its own, light and dark, and writes PNG files to the app's documents.
    static func export(only start: String) async throws -> Int {
        guard let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first else { return 0 }
        let folder = URL.documentsDirectory.appending(path: "gallery")
        try? FileManager.default.removeItem(at: folder)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        var count = 0, blank: [String] = []
        for shot in shots where shot.name.hasPrefix(start) {
            for style in [UIUserInterfaceStyle.light, .dark] {
                let isWide = shot.size.width > 600
                let stage = try await shot.stage()
                // A window beside the app's own is not told that the app is in front.
                let host = UIHostingController(rootView: stage.view.environment(\.scenePhase, .active).environment(\.isPicture, true))
                let window = UIWindow(windowScene: scene)
                window.frame = CGRect(origin: .zero, size: shot.size)
                window.overrideUserInterfaceStyle = style
                window.traitOverrides.horizontalSizeClass = isWide ? .regular : .compact
                window.traitOverrides.verticalSizeClass = .regular
                // Of the window, or a sheet in it has letters of the usual size.
                window.traitOverrides.preferredContentSizeCategory = UIContentSizeCategory(shot.type)
                window.rootViewController = host
                window.isHidden = false
                window.layoutIfNeeded()
                try await stage.act()
                // What it asks for arrives, what is pushed stands still, and bars, scroll positions and fonts settle.
                try await Task.sleep(for: .milliseconds(2500))
                // iOS draws nothing that has more than 8192 of the screen's own pixels in a row. Half as large it takes a page twice as high.
                let part: CGFloat = shot.size.height * window.traitCollection.displayScale > 8192 ? 0.5 : 1, area = CGRect(x: 0, y: 0, width: shot.size.width * part, height: shot.size.height * part)
                let format = UIGraphicsImageRendererFormat()
                format.scale = 2 / part
                let image = UIGraphicsImageRenderer(size: area.size, format: format).image { _ in
                    if !window.drawHierarchy(in: area, afterScreenUpdates: true) { blank.append(shot.name) }
                }
                guard let png = image.pngData() else { throw CocoaError(.fileWriteUnknown) }
                try png.write(to: folder.appending(path: "\(shot.name)-\(style == .dark ? "dark" : "light").png"))
                window.isHidden = true
                count += 1
                // How far it is, for whoever waits for it.
                try? Data("\(count) \(shot.name)".utf8).write(to: folder.appending(path: "progress"))
            }
        }
        guard blank.isEmpty else { throw NotDrawn(names: blank) }
        return count
    }
}

/// It is pushed onto a list that is on screen, as in the app. What is in the stack from the start is laid out without its bar at first, and a
/// conversation that is loaded then opens above its end.
private struct Pushed<Content: View>: View {
    @ViewBuilder var view: () -> Content
    @State private var path: [Int] = []

    var body: some View {
        NavigationStack(path: .constant(path)) {
            Color.clear.navigationTitle("Sessions").navigationDestination(for: Int.self) { _ in view() }
        }
        .task {
            // Until then nothing is pushed with a movement, and it would be there at once again.
            try? await Task.sleep(for: .milliseconds(300))
            path = [1]
        }
    }
}

/// The screen alone knows only the pairing, and the app has to be there as long.
private struct PairingPicture: View {
    let demo: Demo
    var body: some View { NavigationStack { PairScreen(pairing: demo.app.pairing) } }
}

/// One of them on the phone itself.
private struct ShotScreen: View {
    let shot: Gallery.Shot
    @State private var stage: Gallery.Stage?
    @State private var problem: String?

    var body: some View {
        if let problem {
            Text(problem)
        } else if let stage {
            stage.view.task { await attempt(stage.act) }
                .onAppear { Swings.counts() }.onScrollPhaseChange { Swings.hears($1) }
        } else {
            ProgressView().task { await attempt { stage = try await shot.stage() } }
        }
    }

    private func attempt(_ what: @MainActor () async throws -> Void) async {
        do { try await what() } catch { problem = "\(error)" }
    }
}

/// For looking at the screens by hand: `-gallery 02-chat-asks`, or a list of them.
struct GalleryScreen: View {
    var body: some View {
        let wanted = UserDefaults.standard.string(forKey: "gallery")
        if wanted == "export" {
            ProgressView().task {
                let folder = URL.documentsDirectory.appending(path: "gallery")
                do {
                    let count = try await Gallery.export(only: UserDefaults.standard.string(forKey: "only") ?? "")
                    try Data("\(count)".utf8).write(to: folder.appending(path: "done"))
                } catch {
                    // Some pictures are not all of them, so whoever waits is told.
                    try? Data("\(error)".utf8).write(to: folder.appending(path: "failed"))
                }
                exit(0)
            }
        } else if wanted == "twins" {
            TwinsPage()
        } else if let shot = Gallery.shots.first(where: { $0.name == wanted }) {
            ShotScreen(shot: shot)
        } else {
            NavigationStack {
                List(Gallery.shots, id: \.name) { shot in NavigationLink(shot.name) { ShotScreen(shot: shot) } }.navigationTitle("Gallery")
            }
        }
    }
}
#endif
