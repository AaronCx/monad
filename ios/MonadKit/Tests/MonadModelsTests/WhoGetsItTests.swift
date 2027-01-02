import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// The one sentence that says who gets what is sent, and what the question of Face ID has of it.
@Suite struct WhoGetsItTests {
    private typealias Backend = MachineInfo.Backend
    private typealias Provider = MachineInfo.Provider
    private static let receiver = MachineInfo.Receiver(name: "Example", ask: "Example gets this message.")
    private static let here = Provider(id: "studio", name: "studio", here: true, paid: false, ask: "The server studio gets this whole chat.", mark: "1")
    private static let model = {
        var model = ModelItem(ModelChoice(id: "x/sol", name: "Sol (Example)", description: "Example gets this whole chat."), on: "claude-acp")
        model.saysWhoGetsIt = true
        return model
    }()
    private static let usually = "Claude Code sends this message and all that the session reads to the company that it is set up with, usually Anthropic."

    private static func who(_ entry: Backend, _ model: ModelItem = model) -> WhoGetsIt { WhoGetsIt(entry, model, on: "Studio") }
    private static func whom(_ who: WhoGetsIt) -> String? { who.whom.map { "\($0.how) \($0.name)" } }

    /// Everything in it counts before what comes after it, and all of it is of one answer.
    @Test func theOrder() {
        var entry = Backend(
            id: "claude-acp", name: "Claude", state: .ready, harness: .init(id: "claude-code", name: "Claude Code"), version: "2.1", receiver: Self.receiver, provider: Self.here)
        var model = Self.model
        func isSo(_ sentence: String, _ source: WhoGetsIt.Source, _ whom: String?, more: String? = nil, sourceLocation: SourceLocation = #_sourceLocation) {
            let who = Self.who(entry, model)
            #expect(who.sentence == sentence && who.source == source && Self.whom(who) == whom && who.more == more, "\(who)", sourceLocation: sourceLocation)
        }
        isSo("Example gets this message.", .receiver, "with Example", more: Self.here.ask)
        entry.receiver?.name = nil
        isSo("Example gets this message.", .receiver, "maybe not with Anthropic", more: Self.here.ask)
        // Only of Claude Code it is known whose it would be.
        entry.id = "native:studio/sol"
        isSo("Example gets this message.", .receiver, "with Sol (Example)", more: Self.here.ask)
        entry.provider?.here = false
        isSo("Example gets this message.", .receiver, "with studio, on another computer", more: Self.here.ask)
        entry.provider = nil
        isSo("Example gets this message.", .receiver, nil)

        (entry.receiver, entry.provider) = (nil, Self.here)
        isSo(Self.here.ask, .provider, "with Sol (Example)")
        entry.provider?.paid = true
        isSo(Self.here.ask, .provider, "with studio, on Studio, paid by use")
        entry.provider?.here = false
        entry.provider?.name = "Anthropic"
        isSo(Self.here.ask, .provider, "with Anthropic, paid by use")
        entry.provider = nil
        isSo("Example gets this whole chat.", .model, "with Sol (Example)")
        // Else the words below its name are about what it can do.
        model.saysWhoGetsIt = false
        isSo("Studio does not say who gets this message.", .notSaid, nil)
        entry.id = "codex-acp"
        isSo("OpenAI gets this message and all that the session reads.", .openAI, "with OpenAI")
        entry.id = "claude-acp"
        isSo(Self.usually, .usually, "usually with Anthropic")
        entry.version = nil
        isSo("Studio does not say who gets this message.", .notSaid, nil)
        (entry.id, entry.version, model.saysWhoGetsIt, model.note) = ("opencode-acp", "1", true, nil)
        isSo("Studio does not say who gets this message.", .notSaid, nil)
    }

    /// Letter for letter, with nothing of the app beside it. Only what nobody would see in it is written out.
    @Test func whatTheComputerSaysIsShownAsItIs() throws {
        struct Examples: Decodable { struct One: Decodable { var answer: MachineInfo }; var examples: [One] }
        let file = URL(filePath: #filePath).deletingLastPathComponent().appending(path: "../MonadKitTests/Fixtures/machine-examples.json")
        let entries = try JSONDecoder().decode(Examples.self, from: Data(contentsOf: file)).examples.flatMap { $0.answer.backends ?? [] }
        var (said, openAI) = (0, [String]())
        for entry in entries {
            let who = Self.who(entry)
            guard let sentence = entry.receiver?.ask ?? entry.provider?.ask else { continue }
            said += 1
            // Where it says both, what it says of the server is the longer one.
            #expect(who.sentence.utf8.elementsEqual(sentence.utf8) && who.more == (entry.receiver == nil ? nil : entry.provider?.ask), "\(entry.id)")
            if entry.id == "codex-acp" { openAI.append(who.sentence) }
        }
        #expect(said > 40 && !openAI.isEmpty)
        // The app says the same of an older computer, so nobody sees whose words they are.
        for sentence in openAI { #expect(sentence.utf8.elementsEqual(WhoGetsIt.openAI.utf8)) }

        let odd = Backend(id: "claude-acp", name: "Claude", state: .ready, receiver: .init(ask: "Ex\u{202E}ample gets it."), provider: .init(id: "a", name: "a", here: true, paid: false, ask: "a\u{202E}b", mark: "1"))
        #expect(Self.who(odd).sentence == #"Ex\u{202E}ample gets it."# && Self.who(odd).more == #"a\u{202E}b"#)
    }

    /// Of any other agent "Claude Code sends ..." would be wrong, and a program in its place can talk to anybody.
    @Test func theFallbackIsForClaudeCodeAlone() {
        let harness = MachineInfo.Harness(id: "h", name: "H")
        func source(_ id: String, _ state: Backend.State = .ready, harness: MachineInfo.Harness? = nil, version: String? = nil) -> WhoGetsIt.Source {
            Self.who(Backend(id: id, name: id, state: state, harness: harness, version: version), ModelItem(ModelChoice(id: "x/sol", name: "Sol"), on: id)).source
        }
        for id in ["native:x", "opencode-acp", "someone-acp"] { #expect(source(id, harness: harness, version: "1") == .notSaid && source(id) == .notSaid, "\(id)") }
        #expect(source("claude-acp", harness: harness) == .notSaid)
        // An older computer names neither, and that says nothing of the program.
        #expect(source("claude-acp") == .usually && source("claude-acp", harness: harness, version: "1") == .usually)
        #expect(source("claude-acp", .unknown, harness: harness) == .usually)
        // The sentence without a name is kept from the look before.
        let kept = Self.who(Backend(id: "claude-acp", name: "Claude", state: .unknown, harness: harness, receiver: .init(ask: "Whoever answers there gets it.")))
        #expect(kept.sentence == "Whoever answers there gets it." && Self.whom(kept) == "maybe not with Anthropic")
    }

    /// Swift takes two spellings of one accent for the same.
    @Test func twoSpellingsAreTwoSentences() {
        func who(_ sentence: String) -> WhoGetsIt { Self.who(Backend(id: "claude-acp", name: "Claude", state: .ready, receiver: .init(ask: sentence))) }
        #expect(who("Caf\u{E9} gets it.") == who("Caf\u{E9} gets it.") && who("Caf\u{E9} gets it.") != who("Cafe\u{301} gets it."))
    }

    /// The fallback and the computer's sentence of Anthropic, and no other two: also not where another one has that name.
    @Test func twoOfOneCompany() {
        func who(_ receiver: MachineInfo.Receiver?, id: String = "claude-acp", _ provider: Provider? = nil, model: String = "Sol") -> WhoGetsIt {
            Self.who(Backend(id: id, name: id, state: .ready, receiver: receiver, provider: provider), ModelItem(ModelChoice(id: "x/sol", name: model), on: id))
        }
        let (usually, anthropic) = (who(nil), who(.init(name: "Anthropic", ask: "Anthropic gets it.")))
        #expect(usually.isSameCompany(as: anthropic) && anthropic.isSameCompany(as: usually))
        // Somebody can call a model on their own computer so.
        let called = who(nil, id: "native:studio/sol", Self.here, model: "Anthropic")
        #expect(Self.whom(called) == "with Anthropic")
        for other in [who(.init(ask: "Whoever answers there gets it.")), who(.init(name: "OpenAI", ask: "OpenAI gets it.")), who(nil, id: "codex-acp"), who(nil, id: "x-acp"), called] {
            #expect(!usually.isSameCompany(as: other) && !other.isSameCompany(as: usually) && !anthropic.isSameCompany(as: other), "\(other)")
        }
        #expect(!usually.isSameCompany(as: usually))
    }

    // MARK: The words

    @Test func theSentences() {
        #expect(WhoGetsIt.usually == Self.usually && WhoGetsIt.openAI == "OpenAI gets this message and all that the session reads.")
        #expect(WhoGetsIt.notSaid("Studio") == "Studio does not say who gets this message.")
        #expect(WhoGetsIt.saysNow("Studio") == "Studio says now who gets this message. Read it before you start.")
        for words in [WhoGetsIt.usually, WhoGetsIt.openAI, WhoGetsIt.notSaid("Studio"), WhoGetsIt.saysNow("Studio")] { #expect(!words.contains("\u{2013}") && !words.contains("\u{2014}") && words.hasSuffix(".")) }
    }
}
