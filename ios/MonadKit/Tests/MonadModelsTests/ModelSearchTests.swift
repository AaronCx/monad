import Observation
import Synchronization
import Testing

@testable import MonadKit
@testable import MonadModels

/// How often a change was said.
private final class Times: Sendable {
    private let times = Mutex(0)
    var count: Int { times.withLock(\.self) }
    func up() { times.withLock { $0 += 1 } }
}

/// To find one of 200 models by what a person knows of its name.
@MainActor @Suite(.timeLimit(.minutes(1))) struct ModelSearchTests {
    private static func model(_ id: String, _ name: String, _ sentence: String) -> JSONValue { Entry.model(id, name, description: .string(sentence)) }
    private static let copilot = "GitHub gets this whole chat and passes it on to whoever runs the model. It counts toward your Copilot plan."
    private static let models = [
        Entry.opus, model("anthropic/claude-haiku-5", "Claude Haiku 5 (Anthropic)", Entry.byUse), Entry.gpt(), model("github-copilot/claude-opus-5.6", "Claude Opus 5.6 (GitHub Copilot)", copilot),
        model("acme/dessert", "Cr\u{E8}me Br\u{FB}l\u{E9}e", "Acme gets this whole chat."),
    ]
    nonisolated private static let opus = "Claude Opus 5.6 (Anthropic)", copilots = "Claude Opus 5.6 (GitHub Copilot)", haiku = "Claude Haiku 5 (Anthropic)"
    nonisolated private static let sol = "GPT-6.2 Sol (ChatGPT)", cream = "Cr\u{E8}me Br\u{FB}l\u{E9}e"

    /// Each word has to be in the name or in the id, wherever that is.
    @Test(arguments: [
        ("opus copilot", [copilots]), ("copilot opus", [copilots]), ("OPUS", [opus, copilots]), (" opus\t 5.6 ", [opus, copilots]), ("sol", [sol]),
        // Accents that nobody types, or types in another way, and the wide letters of another keyboard.
        ("creme", [cream]), ("BRULE\u{301}E", [cream]), ("\u{FF4F}\u{FF50}\u{FF55}\u{FF53} copilot", [copilots]),
        // Only the id has these.
        ("opus-5-6", [opus]), ("github-copilot/claude", [copilots]), ("dessert", [cream]), ("claude openai", []), ("opus sol", []), ("opuss", []),
        // What says who gets the chat stands above all of them.
        ("whole chat", []), ("plan", []), ("", [opus, haiku, sol, copilots, cream]), (" \n", [opus, haiku, sol, copilots, cream]),
    ] as [(String, [String])])
    func whatIsFound(search: String, names: [String]) throws {
        let groups = try ModelOffer(machineInfo([Entry.opencode("ready", Self.models)])).harnesses[0].groups, found = groups.found(by: search)
        #expect(found.flatMap(\.items).map(\.name) == names)
        // No title stands over nothing.
        #expect(found.allSatisfy { !$0.items.isEmpty } && found.allSatisfy { one in groups.contains { $0.id == one.id && $0.title == one.title } })
    }

    /// Whoever looks for one that is off hears why it is not there. It does not stand among those that were not looked for.
    @Test func whatIsOffIsFoundToo() throws {
        let providers = [FakeMachine.Provider("pc", ["qwen"], address: "one"), FakeMachine.Provider("lab", ["llama"], address: "two", isRunning: false)]
        let groups = try ModelOffer(machineInfo(FakeMachine.Provider.list(providers, on: "Studio"), capabilities: ["harness-v1", "providers-v1"])).harnesses[0].groups
        let llama = groups.found(by: "llama")
        #expect(llama.map(\.title) == ["lab, on another computer"] && llama[0].items.isEmpty && llama[0].off.map(\.name) == ["llama"])
        #expect(groups.found(by: "qwen").map(\.title) == ["pc, on another computer"] && groups.found(by: "qwen")[0].off.isEmpty)
        #expect(groups.found(by: "").map(\.off.count) == [0, 1])
    }

    /// The row stands there and says why it is off, so nothing may say that there is none.
    @Test func whatIsOffCountsAsAHit() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(providers: [.init("pc", ["qwen"], address: "one"), .init("lab", ["llama"], address: "two", isRunning: false)])
        let app = try await app(with: studio), new = NewSessionModel(app)
        await new.load()
        new.choose(harness: "monad")
        new.modelSearch = "llama"
        #expect(new.groupsOnPage.map(\.items.count) == [0] && new.groupsOnPage.map(\.off.count) == [1] && new.hitsNotice == "1 model" && new.noHit == nil)
        await app.end()
    }

    /// A single hit is no choice, and what the computer says of the list holds for all of it.
    @Test func aSearchChoosesNothing() async throws {
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: [Entry.claude(), Entry.opencode("ready", Self.models, hint: "There are more.")])
        let app = try await app(with: studio)
        let new = NewSessionModel(app)
        await new.load()
        new.choose(harness: "opencode")
        #expect(new.groupsOnPage == new.modelGroups && new.noHit == nil && new.hitsNotice == nil)
        new.modelSearch = "haiku"
        #expect(new.groupsOnPage.flatMap(\.items).map(\.name) == [Self.haiku] && new.model == nil && new.isModelMissing && !new.canStart)
        #expect(new.hitsNotice == "1 model" && new.noHit == nil && new.modelGroups.flatMap(\.items).count == 5 && new.hints == ["There are more."])
        new.modelSearch = "claude"
        #expect(new.hitsNotice == "3 models")
        // Also where it leaves nothing out.
        new.modelSearch = "e"
        #expect(new.hitsNotice == "5 models")
        new.modelSearch = "haiku whole chat"
        #expect(new.groupsOnPage.isEmpty && new.noHit == "No model with these words." && new.hitsNotice == new.noHit && new.hints == ["There are more."])
        new.modelSearch = "  "
        #expect(new.groupsOnPage == new.modelGroups && new.hitsNotice == nil)
        // Nothing is there in which one could look.
        await studio.set(backends: [Entry.claude(), Entry.opencodeIsOff])
        await new.lookAgain()
        new.modelSearch = "haiku"
        #expect(new.groupsOnPage.isEmpty && new.noHit == nil && new.hitsNotice == nil)
        await app.end()
    }

    /// The page asks for them dozens of times whenever it is drawn, also while a finger moves it and the keyboard goes. Made anew each time, they took
    /// more than half of the time in which the app stood still then.
    @Test func theModelsOfOneAnswerAreMadeOnce() async throws {
        /// Where the list lies in memory. One that was made anew lies elsewhere while the first is held.
        func place(_ items: [ModelItem]) -> UnsafeRawPointer? { items.withUnsafeBytes { $0.baseAddress } }
        let studio = FakeMachine(name: "Studio")
        await studio.set(backends: [Entry.claude(), Entry.opencode("ready", Self.models)])
        let app = try await app(with: studio), new = NewSessionModel(app)
        await new.load()
        let first = new.shown, items = first.harnesses[1].groups[0].items
        #expect(!items.isEmpty && place(new.shown.harnesses[1].groups[0].items) == place(items))
        // The next answer and another name of the computer are seen all the same, also by whoever only looked at the list that was made already.
        let heard = Times()
        withObservationTracking { _ = new.shown } onChange: { heard.up() }
        await studio.set(providers: [.init("pc", ["qwen"], address: "one", isHere: true)])
        await new.lookAgain()
        #expect(heard.count == 1 && new.shown != first)
        #expect(new.shown.harnesses.flatMap(\.groups).compactMap(\.title).last == "On Studio")
        _ = new.shown
        withObservationTracking { _ = new.shown } onChange: { heard.up() }
        app.machines[0].isNamesake = true
        #expect(heard.count == 2)
        #expect(new.shown.harnesses.flatMap(\.groups).compactMap(\.title).last == "On \(app.machines[0].name)" && app.machines[0].name != "Studio")
        await app.end()
    }
}
