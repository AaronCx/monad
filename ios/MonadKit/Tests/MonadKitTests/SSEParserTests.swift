import Foundation
import Testing

@testable import MonadKit

@Suite struct SSEParserTests {
    static let stream = """
        \u{FEFF}: a comment first

        id: 7
        event: event
        data: {"text":"Gr\u{FC}\u{DF}e \u{1F469}\u{200D}\u{1F4BB}"}

        data: one
        data:two
        data:  three
        data

        event: ping

        retry: 5000
        id
        data

        data: not finished
        """

    static let expected = [
        ServerSentEvent(id: "7", name: "event", data: "{\"text\":\"Gr\u{FC}\u{DF}e \u{1F469}\u{200D}\u{1F4BB}\"}"),
        ServerSentEvent(id: "7", data: "one\ntwo\n three\n"),
        ServerSentEvent(id: "", data: ""),
    ]

    @Test(arguments: ["\n", "\r\n", "\r"]) func readsEveryLineEndWhereverItIsCut(lineEnd: String) throws {
        let bytes = Array(Self.stream.replacing("\n", with: lineEnd).utf8)
        var whole = SSEParser()
        #expect(try whole.feed(bytes) == Self.expected)
        for cut in 0...bytes.count {
            var parser = SSEParser()
            #expect(try parser.feed(bytes[..<cut]) + parser.feed(bytes[cut...]) == Self.expected, "cut at \(cut)")
        }
        var slow = SSEParser()
        #expect(try bytes.flatMap { try slow.feed([$0]) } == Self.expected)
    }

    @Test func anEventWithoutDataIsNone() throws {
        var parser = SSEParser()
        #expect(try parser.feed(Array("event: ping\n\n: 15 s\n\n\n\n".utf8)) == [])
        #expect(try parser.feed(Array("data: x\n\n".utf8)) == [ServerSentEvent(data: "x")])
    }

    @Test func anIdWithANullIsIgnored() throws {
        var parser = SSEParser()
        #expect(try parser.feed(Array("id: 1\ndata: a\n\nid: 2\u{0}\ndata: b\n\n".utf8)).map(\.id) == ["1", "1"])
    }

    @Test func anEventThatNeverEndsIsRefused() {
        var line = SSEParser(limit: 1000)
        #expect(throws: SSEParser.Failure.tooLong) { try line.feed(Array(repeating: UInt8(ascii: "x"), count: 1001)) }
        var lines = SSEParser(limit: 1000)
        #expect(throws: SSEParser.Failure.tooLong) {
            for _ in 0..<200 { _ = try lines.feed(Array("data: 123456\n".utf8)) }
        }
    }
}
