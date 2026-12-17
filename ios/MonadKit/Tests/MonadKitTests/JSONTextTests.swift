import Foundation
import Testing

@testable import MonadKit

@Suite struct JSONTextTests {
    private func read(_ text: String) throws -> JSONValue { try JSONText.read(JSONValue.self, from: Data(text.utf8)) }

    @Test(arguments: [
        (#"["\ud83d"]"#, "\u{FFFD}"), (#"["a\ud83db\udc00c"]"#, "a\u{FFFD}b\u{FFFD}c"), (#"["\ud83d\ude00 \ud83d"]"#, "\u{1F600} \u{FFFD}"),
        (#"["\ud83d\ud83d\ude00"]"#, "\u{FFFD}\u{1F600}"), (#"["\\ud83d \ud83d\n\""]"#, "\\ud83d \u{FFFD}\n\""), (#"["\uD83D\u0041"]"#, "\u{FFFD}A"),
    ]) func halfOfAPairIsReplaced(text: String, expected: String) throws {
        #expect(try read(text) == [.string(expected)])
    }

    /// 300 levels ended the app, and from 512 on Foundation reads nothing of it.
    @Test(arguments: [60, 70, 300, 511, 600, 100_000]) func whatIsNestedWithoutEndIsCut(depth: Int) throws {
        for (open, close) in [("[", "]"), (#"{"a":"#, "}")] {
            let value = try read(#"{"before":1,"deep":\#(String(repeating: open, count: depth))0\#(String(repeating: close, count: depth)),"after":"]}"}"#)
            #expect(value["before"] == 1)
            #expect(value["after"] == "]}")
            var (at, levels) = (value["deep"], 0)
            while let next = at?.array?.first ?? at?["a"] { (at, levels) = (next, levels + 1) }
            #expect(at == (depth <= 60 ? 0 : "[...]"))
            #expect(levels <= JSONText.deepest)
            // It goes to the phone's disk and back.
            #expect(try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(value)) == value)
        }
    }

    @Test(arguments: ["", "{", "[1", #"{"a":"#, #"["\ud8"#, #"["\"#, "]]]]", #"["a"#, "{]"]) func whatIsNoJSONStaysNone(text: String) {
        #expect(throws: (any Error).self) { try read(text) }
        _ = JSONText.mended(Data(text.utf8))
    }

    @Test func whatIsWholeIsNotTouched() throws {
        let text = #"{"a":["\ud83d\ude00","\\","\"[{"],"b":{"c":[1.5,null,true]}} "#
        #expect(JSONText.mended(Data(text.utf8)) == Data(text.utf8))
    }
}
