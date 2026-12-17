import Foundation
import Testing

@testable import MonadKit

private func plain(_ blocks: [MarkdownBlock]) -> [String] {
    blocks.map { block in
        let mark =
            switch block.mark {
            case .bullet: "* "
            case .number(let number): "\(number). "
            case nil: ""
            }
        let kind =
            switch block.kind {
            case .paragraph: "p"
            case .heading(let level): "h\(level)"
            case .code(let language, let isClosed): "code[\(language ?? "")\(isClosed ? "" : "...")]"
            case .table(let header, let rows): "table \(([header] + rows).map { $0.map { String($0.characters) }.joined(separator: "|") }.joined(separator: "/"))"
            case .rule: "rule"
            }
        return "\(String(repeating: ">", count: block.quoteDepth))\(String(repeating: "-", count: block.listDepth))\(kind): \(mark)\(String(block.text.characters))"
    }
}

@Suite struct MarkdownTests {
    static let text = """
        # Title

        Some *text* with `code` and a [link](https://example.com).
        Second line.

        ```swift
        let x = 1

        # not a heading
        ```
        After.

        1. one
        2. two
           - inner

        3. three

           more of three

        > quoted
        > - item

        | a | b |
        |---|---|
        | 1 |   |
        | 2 | **3** |

        ---

        ~~~
        open
        """

    static let blocks = [
        "h1: Title", "p: Some text with code and a link. Second line.", "code[swift]: let x = 1\n\n# not a heading", "p: After.",
        "-p: 1. one", "-p: 2. two", "--p: * inner", "-p: 3. three", "-p: more of three", ">p: quoted", ">-p: * item",
        "table a|b/1|/2|3: ", "rule: ", "code[...]: open",
    ]

    @Test func readsTheBlocks() {
        #expect(plain(MarkdownDocument(Self.text).blocks) == Self.blocks)
    }

    @Test func aMessageThatGrowsEndsTheSameAndItsFinishedBlocksStay() {
        for step in [1, 3, 17] {
            var document = MarkdownDocument()
            var settled: [MarkdownBlock] = []
            var end = Self.text.startIndex
            while end < Self.text.endIndex {
                end = Self.text.index(end, offsetBy: step, limitedBy: Self.text.endIndex) ?? Self.text.endIndex
                document.update(to: String(Self.text[..<end]))
                let blocks = document.blocks
                #expect(blocks.map(\.id) == Array(blocks.indices))
                // What was followed by another part does not change any more.
                #expect(Array(blocks.prefix(settled.count)) == settled)
                if let last = blocks.lastIndex(where: { if case .code(_, true) = $0.kind { true } else { false } }), last + 1 > settled.count, last + 1 < blocks.count {
                    settled = Array(blocks[...last])
                }
            }
            #expect(document.blocks == MarkdownDocument(Self.text).blocks, "step \(step)")
        }
    }

    @Test func windowsLineEndsAreLineEnds() {
        #expect(plain(MarkdownDocument(Self.text.replacing("\n", with: "\r\n")).blocks) == Self.blocks)
    }

    @Test func anotherTextStartsAnew() {
        var document = MarkdownDocument("one\n\ntwo\n\nthree")
        document.update(to: "four")
        #expect(plain(document.blocks) == ["p: four"])
        document.update(to: "")
        #expect(document.blocks.isEmpty)
    }

    @Test func boldCodeAndLinksAreMarked() throws {
        let text = try #require(MarkdownDocument("a **b** `c` [d](https://example.com/x)").blocks.first?.text)
        func run(_ word: String) throws -> AttributedString.Runs.Run { text[try #require(text.range(of: word))].runs.first! }
        #expect(try run("b").inlinePresentationIntent == .stronglyEmphasized)
        #expect(try run("c").inlinePresentationIntent == .code)
        #expect(try run("d").link == URL(string: "https://example.com/x"))
    }

    @Test(arguments: ["```", "``` a`b\nx", "    ```\nx", "`", "```\r\nx\r\n```\r\ny", "\n\n\n", "- \n- ", "|", "<b>x</b>", "\u{0}", "[a]: b", "1)", "\u{301}```\nx"])
    func nothingIsLostInOddTexts(text: String) {
        let shown = plain(MarkdownDocument(text).blocks).joined()
        #expect(text.contains("x") == shown.contains("x"))
    }

    @Test func aLongMessageStaysFast() {
        var document = MarkdownDocument()
        var text = ""
        let started = ContinuousClock.now
        for index in 0..<2000 {
            text += index % 40 == 39 ? "end.\n\n```js\nconst a = \(index)\n```\n\n" : "word **bold** "
            document.update(to: text)
        }
        #expect(document.blocks.count == 100)
        // With every word parsing all of it, this took minutes.
        #expect(ContinuousClock.now - started < .seconds(20))
    }
}

@Suite struct LineDiffTests {
    private func shown(_ diff: LineDiff) -> [[String]] {
        diff.hunks.map { $0.lines.map { line in ["same": " ", "removed": "-", "added": "+"]["\(line.kind)"]! + line.text } }
    }

    @Test func aChangeWithThreeLinesAround() {
        let old = (1...20).map { "line \($0)" }.joined(separator: "\n") + "\n"
        let new = old.replacing("line 10\n", with: "line ten\nand more\n")
        let diff = LineDiff(from: old, to: new)
        #expect(shown(diff) == [[" line 7", " line 8", " line 9", "-line 10", "+line ten", "+and more", " line 11", " line 12", " line 13"]])
        #expect((diff.added, diff.removed) == (2, 1))
        #expect(diff.hunks[0].lines.map(\.old) == [7, 8, 9, 10, nil, nil, 11, 12, 13])
        #expect(diff.hunks[0].lines.map(\.new) == [7, 8, 9, nil, 10, 11, 12, 13, 14])
    }

    @Test func changesFarApartAreTwoHunksAndNearOnesOne() {
        let old = (1...40).map(String.init).joined(separator: "\n")
        func changed(_ lines: Int...) -> String {
            (1...40).map { lines.contains($0) ? "x\($0)" : "\($0)" }.joined(separator: "\n")
        }
        #expect(LineDiff(from: old, to: changed(5, 30)).hunks.count == 2)
        #expect(LineDiff(from: old, to: changed(5, 12)).hunks.count == 1)
        #expect(LineDiff(from: old, to: changed(5, 13)).hunks.count == 2)
        #expect(Set(LineDiff(from: old, to: changed(5, 30)).hunks.map(\.id)).count == 2)
    }

    @Test func newGoneAndEqualFiles() {
        #expect(shown(LineDiff(from: nil, to: "a\nb\n")) == [["+a", "+b"]])
        #expect(shown(LineDiff(from: "a", to: "")) == [["-a"]])
        #expect(LineDiff(from: "a\nb", to: "a\nb").hunks.isEmpty)
        #expect(LineDiff(from: "", to: "").hunks.isEmpty)
        #expect(LineDiff(from: "a\r\nb\r\n", to: "a\nb\n").hunks.isEmpty)
    }

    /// Both files can be read back from what it found.
    @Test(arguments: 1...30) func losesNothing(seed: UInt64) {
        var dice = Dice(state: seed)
        let old = (0..<Int.random(in: 0...40, using: &dice)).map { _ in "\(Int.random(in: 0...6, using: &dice))" }
        var new = old
        for _ in 0..<Int.random(in: 0...8, using: &dice) {
            let at = Int.random(in: 0...new.count, using: &dice)
            if Bool.random(using: &dice), at < new.count { new.remove(at: at) } else { new.insert("n\(Int.random(in: 0...3, using: &dice))", at: at) }
        }
        let lines = LineDiff(from: old.joined(separator: "\n"), to: new.joined(separator: "\n"), context: 1000).hunks.flatMap(\.lines)
        if old != new {
            #expect(lines.filter { $0.kind != .added }.map(\.text) == old)
            #expect(lines.filter { $0.kind != .removed }.map(\.text) == new)
        }
    }

    @Test func twoHugeFilesThatDifferAreNotCompared() {
        let old = (0..<30_000).map { "a\($0)" }.joined(separator: "\n")
        let new = (0..<30_000).map { "b\($0)" }.joined(separator: "\n")
        let started = ContinuousClock.now
        let diff = LineDiff(from: old, to: new)
        #expect((diff.added, diff.removed) == (30_000, 30_000))
        #expect(ContinuousClock.now - started < .seconds(5))
    }
}

@Suite struct CodeColorTests {
    private func found(_ code: String, _ language: String) -> [String] {
        CodeColor.spans(in: code, language: language).map { "\($0.kind) \(code[$0.range])" }
    }

    @Test func swift() {
        #expect(
            found("let url = URL(\"a\\\"b\") // no \"string\"\nif x1 == 0x1F { /* a\nb */ Thing.go() }", "swift") == [
                "keyword let", "string \"a\\\"b\"", "comment // no \"string\"", "keyword if", "number 0x1F", "comment /* a\nb */", "type Thing",
            ])
        #expect(found("\"\"\"\na \"b\"\n\"\"\" + 1", "swift") == ["string \"\"\"\na \"b\"\n\"\"\"", "number 1"])
    }

    @Test func shell() {
        #expect(found("for f in *.txt; do echo \"$f\" $# a#b; done # all", "bash") == [
            "keyword for", "keyword in", "keyword do", "keyword echo", "string \"$f\"", "keyword done", "comment # all",
        ])
        #expect(found("echo it's fine\necho 2", "sh") == ["keyword echo", "string 's fine", "keyword echo", "number 2"])
    }

    @Test func python() {
        #expect(found("def f(x):\n  '''doc'''\n  return None  # x", "python") == ["keyword def", "string '''doc'''", "keyword return", "keyword None", "comment # x"])
    }

    @Test func unknownLanguagesHaveNoColoursAndUnfinishedCodeHas() {
        #expect(found("let x = 1", "brainfuck").isEmpty)
        #expect(CodeColor.spans(in: "x", language: nil).isEmpty)
        #expect(found("/* open", "js") == ["comment /* open"])
        #expect(found("\"open", "js") == ["string \"open"])
        #expect(found("\"\\", "js") == ["string \"\\"])
        #expect(found("`a\nb", "js") == ["string `a\nb"])
    }

    @Test(arguments: ["\"", "/*", "a", "#", "'''", "\\\"", "1", "@"]) func anyTextTakesOnePass(piece: String) {
        let code = String(repeating: piece, count: 40_000)
        let started = ContinuousClock.now
        for language in ["swift", "python", "bash", "js"] { _ = CodeColor.spans(in: code, language: language) }
        #expect(ContinuousClock.now - started < .seconds(10))
    }
}

@Suite struct ExactTests {
    @Test func showsWhatShowsNothing() {
        #expect(Exact.shown("rm -r build\n\techo \u{FC} \u{6771} \u{1F600}") == "rm -r build\n\techo \u{FC} \u{6771} \u{1F600}")
        #expect(Exact.shown("ls \u{202E}txt.exe\u{202C}") == "ls \\u{202E}txt.exe\\u{202C}")
        #expect(Exact.shown("a\rb\u{1B}[2K\u{0}\u{7F}") == "a\\u{D}b\\u{1B}[2K\\u{0}\\u{7F}")
        #expect(Exact.shown("a\u{200B}b\u{A0}c\u{3000}d\u{FEFF}\u{AD}\u{2028}") == "a\\u{200B}b\\u{A0}c\\u{3000}d\\u{FEFF}\\u{AD}\\u{2028}")
        #expect(Exact.shown("\u{3164}\u{E0041}\u{E000}\u{FE0F}") == "\\u{3164}\\u{E0041}\\u{E000}\\u{FE0F}")
        #expect(Exact.shown("a\r\nb") == "a\\u{D}\nb")
    }
}
