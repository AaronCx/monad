import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// Servers that the computer finds by itself. One that names no model is nothing to choose, whatever is said of it.
@MainActor @Suite(.timeLimit(.minutes(1))) struct FoundServerTests {
    /// The answers that monadd is tested with, by how their names begin.
    enum Answer: String, CaseIterable {
        case withModels = "models of an Ollama that the file gives no address"
        case onTwoComputers = "models that Ollama on the computer and on another one have"
        case ofOthers = "models of LM Studio, of llama.cpp"
        case off = "servers that are off"
        case empty = "an Ollama that has no model yet"
        case asked = "an Ollama that was asked a moment ago"

        /// The copy that MonadKitTests has, so that there is only one.
        func info(_ capabilities: [String]? = nil) throws -> MachineInfo {
            struct Examples: Decodable { struct One: Decodable { var name: String; var answer: MachineInfo }; var examples: [One] }
            let file = URL(filePath: #filePath).deletingLastPathComponent().appending(path: "../MonadKitTests/Fixtures/machine-examples.json")
            var info = try #require(JSONDecoder().decode(Examples.self, from: Data(contentsOf: file)).examples.first { $0.name.hasPrefix(rawValue) }).answer
            guard let capabilities else { return info }
            // As the stand-in has it for an older computer.
            info.capabilities = capabilities
            info.backends = info.backends?.map { one in
                var one = one
                one.provider = nil
                if capabilities.isEmpty { (one.harness, one.hint, one.version) = (nil, nil, nil) }
                return one
            }
            return info
        }

        var rows: [String] {
            let little = "Holds little text. Good for short tasks.", talks = "Only talks. It cannot read files or run commands."
            return switch self {
            case .withModels: ["On Build box | qwen3:8b, llama3.2:3b: \(little)"]
            case .onTwoComputers:
                [
                    "On Build box | qwen3:8b, llama3.2:1b: \(little), gemma3:4b: \(talks), (ollama: monad leaves out 1 model of ollama: 1 runs at another company.)",
                    "pc, on another computer | qwen3:8b",
                ]
            case .ofOthers:
                [
                    "lm-studio, on Build box | qwen3-0.6b, smollm2-135m-instruct: \(talks) \(little)",
                    "llama-cpp, on Build box | Qwen3-0.6B-Q4_K_M.gguf: \(little)",
                    "vllm, on Build box | ibm-granite/granite-4.0-350m",
                    "llama-cpp-2, on Build box | (llama-cpp-2: llama-cpp-2 still loads its model. Open the list again in a moment.)",
                ]
            case .off:
                [
                    "mini, on another computer | qwen3:8b, (gone: mini does not have this model. On the computer run: monad harness)",
                    "On Build box | (qwen3:8b: The server ollama on the computer does not answer. Start it there.)",
                    "pc, on another computer | (pc: pc does not answer. It may be off or asleep.)",
                ]
            case .empty: ["On Build box | (ollama: \(hint))"]
            case .asked: ["On Build box | (ollama: \(hint))"]
            }
        }
        var hint: String {
            self == .empty ? "ollama has no model that monad can work with. On the computer run: ollama pull qwen3:8b"
                : "ollama has not said yet what 2 of its models can do. Open the list again in a moment."
        }
    }

    /// One line for each title, and in brackets what cannot be chosen.
    private static func lines(_ groups: [ModelGroup]) -> [String] {
        groups.map { group in
            let rows = group.items.map { one in
                let words = [one.name, one.note].compactMap(\.self).joined(separator: ": ")
                return one.isReady ? words : "(\(words))"
            }
            return "\(group.title ?? "-") | \((rows + group.off.map { "(\($0.name): \($0.hint ?? "-"))" }).joined(separator: ", "))"
        }
    }

    private static func offer(_ backend: String, _ info: MachineInfo, own: [MachineInfo.Backend] = []) -> SessionOffer {
        let model = LoopModel(backend)?.model ?? "opus"
        return SessionOffer(SessionOptions(models: [ModelChoice(id: model, name: model)], model: model, backend: backend, own: own), on: backend, info: info)
    }

    // MARK: At a start

    @Test(arguments: Answer.allCases) func theSheetOfAStart(answer: Answer) throws {
        let info = try answer.info(), offer = ModelOffer(info)
        #expect(offer.harnesses.map(\.name) == ["Claude Code", "monad"] && offer.showsHarnesses && !offer.noneWorks)
        let loop = offer.harnesses[1], hasModels = ![.empty, .asked].contains(answer)
        #expect(loop.state == (hasModels ? .ready : .off) && Self.lines(loop.groups) == (hasModels ? answer.rows : []))
        if !hasModels { #expect(loop.off.map(\.id) == ["native:ollama"] && loop.off.map(\.hint) == [answer.hint]) }
        // Claude Code names no model either, and has its own.
        #expect(offer.harnesses[0].items.map(\.note) == [ModelWords.ownModel])
        // The list of all says of a server only that it is there.
        let servers = ModelItem.all(in: info).filter { $0.choice == nil && $0.isNative }
        #expect(servers.allSatisfy { !$0.isReady && !$0.isUnchecked && $0.note == nil })
        #expect(servers.map(\.backend) == [.withModels: [], .ofOthers: ["native:llama-cpp-2"], .off: ["native:pc"]][answer] ?? ["native:ollama"])
    }

    /// On a computer that does not say who gets a chat, or does not name a harness at all, as little.
    @Test(arguments: Answer.allCases, [["harness-v1", "options-v1"], []]) func theSheetOfAStartOnAnOlderComputer(answer: Answer, capabilities: [String]) throws {
        let offer = try ModelOffer(answer.info(capabilities)), items = offer.harnesses.flatMap(\.items)
        #expect(items.allSatisfy { $0.choice != nil || $0.backend == "claude-acp" } && items.first?.backend == "claude-acp")
        #expect(offer.off("native:ollama") != nil || [.withModels, .ofOthers, .off].contains(answer))
        #expect(offer.showsHarnesses == !capabilities.isEmpty && !offer.noneWorks)
    }

    /// The first choice is Claude Code's. Where that is off, a server that was asked a moment ago is none, and the sheet says what is wrong.
    @Test(arguments: Answer.allCases) func whatANewSessionChoosesByItself(answer: Answer) async throws {
        let (studio, info) = (FakeMachine(name: "Build box", address: "build-box"), try answer.info())
        let list = try JSONDecoder().decode([JSONValue].self, from: JSONEncoder().encode(info.backends))
        await studio.set(backends: list)
        let app = try await app(with: studio), new = NewSessionModel(app)
        new.text = "Try this"
        await new.load()
        #expect(new.model?.backend == "claude-acp" && new.canStart)
        await studio.set(backends: [Entry.claude("not_signed_in", nil, hint: "Sign in.")] + list.dropFirst())
        await app.machines[0].refresh()
        let next = NewSessionModel(app)
        next.text = "Try this"
        await next.load()
        if [.empty, .asked].contains(answer) {
            #expect(next.model == nil && next.harness == nil && next.shown.noneWorks && next.shown.showsHarnesses && !next.canStart && next.modelNotice == nil)
            // A tap on it says why.
            next.choose(harness: "monad")
            #expect(next.model == nil && next.explained.map(\.id) == ["monad"] && next.shown.off("native:ollama")?.hint == answer.hint)
        } else {
            #expect(next.model?.name == (answer == .ofOthers ? "qwen3-0.6b" : "qwen3:8b") && next.harness == "monad" && next.canStart && !next.isUnchecked)
        }
        await app.end()
    }

    // MARK: In a chat

    /// The chat is on a model of a company that is in no list, so its row is beside what is there.
    @Test(arguments: Answer.allCases) func theSheetOfAChat(answer: Answer) throws {
        let offer = try Self.offer("native:anthropic/claude-x", answer.info())
        #expect(Self.lines(offer.groups) == answer.rows + ["anthropic | (claude-x: \(ModelWords.notOffered))"])
    }

    /// A chat keeps the row of the model that it is on, also when the server says nothing of its models. Then only the chat has it.
    @Test(arguments: [Answer.empty, .asked]) func theModelOfAChatWhoseServerNamesNone(answer: Answer) throws {
        let info = try answer.info(), backend = "native:ollama/llama3.2:3b"
        var own = try #require(Answer.withModels.info().backends?.first { $0.id == backend })
        own.state = .unknown
        own.models = [ModelChoice(id: "llama3.2:3b", name: "llama3.2:3b")]
        let offer = Self.offer(backend, info, own: [own]), row = try #require(offer.groups.first?.items.first)
        #expect(Self.lines(offer.groups) == ["On Build box | llama3.2:3b: \(ModelWords.onlyHere), (ollama: \(answer.hint))"])
        #expect(row.isReady && row.isOwn && !row.isUnchecked && offer.markedModel == row.id)
        // From a computer that does not say even that, it stands there and cannot be chosen.
        #expect(Self.lines(Self.offer(backend, info).groups) == ["On Build box | (llama3.2:3b: \(ModelWords.notOffered)), (ollama: \(answer.hint))"])
    }

    /// A chat on Claude Code is told of the other harness only where that has a model.
    @Test(arguments: Answer.allCases) func aChatOnClaudeCode(answer: Answer) throws {
        let note = try Self.offer("claude-acp", answer.info()).modelsNote
        #expect((note == nil) == [.empty, .asked].contains(answer))
    }

    /// Without providers-v1 a chat has only what its options say, and nothing of the list.
    @Test(arguments: Answer.allCases) func theSheetOfAChatOnAnOlderComputer(answer: Answer) throws {
        let offer = try Self.offer("native:ollama/qwen3:8b", answer.info(["harness-v1", "options-v1"]))
        #expect(Self.lines(offer.groups) == ["- | qwen3:8b"])
    }
}
