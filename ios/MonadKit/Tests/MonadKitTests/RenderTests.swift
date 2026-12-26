import CoreText
import CryptoKit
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
        "h1: Title", "p: Some text with code and a link (example.com). Second line.", "code[swift]: let x = 1\n\n# not a heading", "p: After.",
        "-p: 1. one", "-p: 2. two", "--p: * inner", "-p: 3. three", "-p: more of three", ">p: quoted", ">-p: * item",
        "table a|b/1/2|3: ", "rule: ", "code[...]: open",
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

    @Test(arguments: ["```", "``` a`b\nx", "    ```\nx", "`", "```\r\nx\r\n```\r\ny", "\n\n\n", "- \n- ", "|", "<b>x</b>", "\u{0}", "[a]: x", "1)", "\u{301}```\nx"])
    func nothingIsLostInOddTexts(text: String) {
        let shown = plain(MarkdownDocument(text).blocks).joined()
        #expect(text.contains("x") == shown.contains("x"))
    }

    static let long = String(repeating: "x", count: 300)
    /// However it is typed, a list counts as it does when it comes at once, and what is in an item stays in it.
    static let lists: [(String, [String])] = [
        ("1. a\n\n1. b\n\n1. c\n\nx\n\n1. d", ["-p: 1. a", "-p: 2. b", "-p: 3. c", "p: x", "-p: 1. d"]),
        ("4. a\n5. b\n7. c", ["-p: 4. a", "-p: 5. b", "-p: 6. c"]),
        ("1. a\n1) b", ["-p: 1. a", "-p: 1. b"]),
        ("1. a\n   ```sh\n   ls\n   ```\n1. b", ["-p: 1. a", "code[sh]: ls", "-p: 2. b"]),
        ("- ```js\n  x\n  ```\n\nAfter\n\n- y", ["-code[js]: * x", "p: After", "-p: * y"]),
        ("x\n\n- ```\n  open", ["p: x", "-code[...]: * open"]),
        ("- a\n  - b\n\n  - c\n- d", ["-p: * a", "--p: * b", "--p: * c", "-p: * d"]),
        ("para\n2. no list", ["p: para 2. no list"]),
        ("1. ```\n   a\n     b\n   ```\n1. c", ["-code[]: 1. a\n  b", "-p: 2. c"]),
        ("```\(long)\na\n```\nb", ["code[\(long)]: a", "p: b"]),
        ("[a]: https://x.example \"any words\"\nand more", ["p: [a]: https://x.example \"any words\" and more"]),
        ("> [a\nb]: x\n\n- [c]: y", [">p: [a b]: x", "-p: * [c]: y"]),
    ]

    @Test(arguments: lists) func listsThatGrow(text: String, blocks: [String]) {
        #expect(plain(MarkdownDocument(text).blocks) == blocks)
        var document = MarkdownDocument()
        for end in text.indices { document.update(to: String(text[...end])) }
        #expect(document.blocks == MarkdownDocument(text).blocks)
    }

    /// Any text gives the same whether it came at once or in pieces.
    @Test(arguments: 1...150) func randomTextsThatGrow(seed: UInt64) {
        var dice = Dice(state: seed)
        let pieces = ["1. ", "- ", "\n", "\n\n", "   ", "```", "```js\n", "word", " more", "# ", "> ", "| a ", "|---|", "|\n", "*", "`", "2) ", "\u{202E}", "\u{1F469}\u{200D}\u{1F4BB}", "[x](https://a.example)", "---\n", "\r\n", String(repeating: "long ", count: 2000)]
        var text = ""
        var document = MarkdownDocument()
        for _ in 0..<60 {
            text += pieces.randomElement(using: &dice)!
            document.update(to: text)
        }
        #expect(document.blocks == MarkdownDocument(text).blocks)
    }

    @Test func aLinkSaysWhereItLeads() throws {
        func shown(_ text: String) -> String { MarkdownDocument(text).blocks.map { String($0.text.characters) }.joined(separator: "/") }
        func links(_ text: String) -> [URL] { MarkdownDocument(text).blocks.flatMap { $0.text.runs.compactMap(\.link) } }
        #expect(shown("[https://github.com/me/repo](https://evil.example/x)") == "https://github.com/me/repo (evil.example)")
        #expect(shown("[github.com](https://github.com@evil.example:8443/x)") == "github.com (evil.example:8443)")
        #expect(shown("[github.com.evil.example](https://github.com)") == "github.com.evil.example (github.com)")
        #expect(shown("[**docs** here](https://a.example) and [there](http://b.example)") == "docs here (a.example) and there (b.example)")
        #expect(shown("[a](https://x.example)\n\n[b](https://x.example)") == "a (x.example)/b (x.example)")
        #expect(shown("- [a](https://x.example)\n- b") == "a (x.example)/b")
        #expect(shown("[https://github.com/a](https://github.com/b) <https://c.example/d>") == "https://github.com/a https://c.example/d")
        #expect(links("[a](https://x.example) [b](HTTP://y.example)").count == 2)
        for other in ["javascript:alert(1)", "file:///etc/passwd", "tel:112", "monad-pair://v1?u=x", "https:", "//x.example", "x"] {
            #expect(links("[a](\(other))").isEmpty, "\(other)")
            #expect(shown("[a](\(other))") == "a")
        }
        // Nothing turns the name around.
        #expect(shown("[a\u{202E}](https://x.example)") == "a (x.example)")
        guard case .table(let header, _)? = MarkdownDocument("| [a](https://x.example) | b |\n|---|---|\n| 1 | 2 |").blocks.first?.kind else { throw Unexpected("no table") }
        #expect(header.map { String($0.characters) } == ["a (x.example)", "b"])
    }

    /// What an agent writes can be made to take long. None of it may.
    static let hostile: [String: String] = {
        func times(_ text: String, _ count: Int) -> String { String(repeating: text, count: count) }
        var texts: [String: String] = [:]
        texts["a wide table"] = times("|a", 400) + "|\n" + times("|-", 400) + "|\n" + times("|\n", 400)
        texts["a long table"] = "|a|b|c|d|\n|-|-|-|-|\n" + times("|1|2|3|4|\n", 4000)
        texts["one line"] = times("word ", 40_000)
        texts["no spaces"] = times("\u{E9}", 100_000)
        texts["a long list"] = times("7. item\n", 5000)
        texts["quotes"] = times(">", 5000) + " x"
        texts["brackets"] = times("[", 20_000)
        texts["stars"] = times("*a ", 10_000)
        texts["links"] = times("[a](https://x.example) ", 3000)
        return texts
    }()

    @Test(arguments: hostile.keys.sorted()) func hostileTextsAreReadInTime(name: String) throws {
        let text = try #require(Self.hostile[name])
        let started = ThreadTime.now
        let blocks = MarkdownDocument(text).blocks
        #expect(!blocks.isEmpty)
        #expect(ThreadTime.now - started < .seconds(5), "\(name)")
    }

    @Test(arguments: [("a paragraph", "word **bold** "), ("a list", "- an item\n"), ("rows", "| a | b |\n")])
    func whatHasNoEndStaysFast(name: String, piece: String) {
        var document = MarkdownDocument()
        var text = ""
        let started = ThreadTime.now
        for _ in 0..<1000 {
            text += String(repeating: piece, count: 4)
            document.update(to: text)
        }
        #expect(document.blocks == MarkdownDocument(text).blocks)
        #expect(ThreadTime.now - started < .seconds(60), "\(name)")
    }

    /// What is too long for one table is several, each with its head.
    @Test func aLongTableKeepsItsHead() {
        let text = "x\n\n| a | b |\n|---|---|\n" + (1...1500).map { "| \($0) | y |\n" }.joined() + "\nend"
        let blocks = MarkdownDocument(text).blocks
        var rows: [String] = []
        for block in blocks.dropFirst().dropLast() {
            guard case .table(let header, let body) = block.kind else { Issue.record("\(block.kind)"); continue }
            #expect(header.map { String($0.characters) } == ["a", "b"])
            rows += body.map { String($0[0].characters) }
        }
        #expect(rows == (1...1500).map(String.init))
        #expect(plain([blocks.last!]) == ["p: end"])
        var document = MarkdownDocument()
        for end in stride(from: 0, through: text.utf8.count, by: 997) { document.update(to: String(text.prefix(end))) }
        document.update(to: text)
        #expect(document.blocks == blocks)
    }

    @Test(arguments: ["```\n", "- ```\n"]) func codeThatHasNoEndStaysFast(fence: String) {
        var document = MarkdownDocument()
        var text = fence
        let started = ThreadTime.now
        for line in 0..<3000 {
            text += "  let value\(line) = compute(\(line))\n"
            document.update(to: text)
        }
        #expect(document.blocks == MarkdownDocument(text).blocks)
        #expect(document.blocks.count == 1)
        #expect(ThreadTime.now - started < .seconds(60))
    }

    @Test func aLongMessageStaysFast() {
        var document = MarkdownDocument()
        var text = ""
        let started = ThreadTime.now
        for index in 0..<2000 {
            text += index % 40 == 39 ? "end.\n\n```js\nconst a = \(index)\n```\n\n" : "word **bold** "
            document.update(to: text)
        }
        #expect(document.blocks.count == 100)
        // With every word parsing all of it, this took minutes.
        #expect(ThreadTime.now - started < .seconds(20))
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
    }

    /// A change that cannot be seen in the letters is one all the same.
    @Test func whatLooksTheSameAndIsNotIsSaid() {
        #expect(LineDiff(from: "a\nb", to: "a\nb\n").aboutLineEnds != nil)
        for (old, new) in [("a\r\nb\r\n", "a\nb\n"), ("1\na\r\n2\nx\n", "1\na\n2\ny\n"), ("a\r\nx\nb\n", "a\nb\n")] {
            let rows = shown(LineDiff(from: old, to: new)).joined()
            #expect(rows.contains("-a\r") && rows.contains("+a"), "\(old.debugDescription)")
        }
        #expect(LineDiff(from: "a\r\nb\r\n", to: "a\r\nc\r\n").aboutLineEnds == nil)
        #expect(LineDiff(from: nil, to: "a\n").aboutLineEnds == nil)
        let accents = LineDiff(from: "caf\u{E9}", to: "cafe\u{301}")
        #expect((accents.added, accents.removed) == (1, 1))
    }

    /// What an answer covers and the card does not show is said, with how much it is.
    @Test func linesThatAreLeftOutAreCounted() {
        let old = (1...40).map(String.init).joined(separator: "\n") + "\n"
        func words(_ new: String) -> [String?] {
            let diff = LineDiff(from: old, to: new)
            return (0...diff.hunks.count).map(diff.aboutLeftOut)
        }
        #expect(words(old.replacing("\n20\n", with: "\nx\n")) == [
            "16 lines above are not shown, they stay as they are.", "17 lines below are not shown, they stay as they are.",
        ])
        #expect(words(old.replacing("\n5\n", with: "\nx\n").replacing("\n36\n", with: "\ny\nz\n")) == [
            "1 line above is not shown, it stays as it is.", "24 lines in between are not shown, they stay as they are.",
            "1 line below is not shown, it stays as it is.",
        ])
        #expect(words(old.replacing("\n4\n", with: "\nx\n").replacing("\n37\n", with: "\n")) == [
            nil, "26 lines in between are not shown, they stay as they are.", nil,
        ])
        // A line that ends otherwise is not one of them.
        #expect(words(old.replacing("\n20\n", with: "\nx\n").replacing("\n2\n", with: "\n2\r\n")) == [
            nil, "11 lines in between are not shown, they stay as they are.", "17 lines below are not shown, they stay as they are.",
        ])
        // Nor is the last one, where it gets its end or loses it.
        let open = String(old.dropLast())
        #expect(words(open) == ["36 lines above are not shown, they stay as they are.", nil])
        #expect(LineDiff(from: open, to: old).aboutLeftOut(before: 0) == "36 lines above are not shown, they stay as they are.")
        #expect(LineDiff(from: open, to: old.replacing("\n20\n", with: "\nx\n")).aboutLeftOut(before: 1)
            == "13 lines in between are not shown, they stay as they are.")
        #expect(words(old.replacing("\n", with: "\r\n")) == [nil, nil])
        #expect(words(old) == ["40 lines are not shown, they stay as they are."])
        #expect(words("") == [nil, nil])
    }

    /// Everything that is on both sides is on the card or counted.
    @Test(arguments: 1...30) func leavesNothingOutInSilence(seed: UInt64) {
        var dice = Dice(state: seed)
        let old = (0..<Int.random(in: 1...60, using: &dice)).map { "\($0)" }
        let new = old.map { Int.random(in: 0...15, using: &dice) == 0 ? "x\($0)" : $0 }
        for context in 0...3 {
            let diff = LineDiff(from: old.joined(separator: "\n"), to: new.joined(separator: "\n"), context: context)
            let shown = diff.hunks.flatMap(\.lines).count { $0.kind != .added }
            #expect(shown + diff.hunks.map(\.leftOut).reduce(diff.leftOutAtEnd, +) == old.count)
            #expect(diff.hunks.dropFirst().allSatisfy { $0.leftOut > 0 })
        }
    }

    /// Only new lines look like adding to a file, also where they replace all of it.
    @Test func anOldTextThatIsNotKnownIsSaid() throws {
        func words(_ change: String) throws -> String? {
            let card = try QuestionCard(reading: #"{"title":"Write a.ts","kind":"edit","folder":"/w","changes":[{"path":"a.ts",\#(change)}],"choices":[]}"#)
            return LineDiff(try #require(card.changes?.first)).aboutOldText
        }
        let unknown = "The old text is not known. If this file exists, all of it is replaced."
        #expect(try words(#""old":null,"new":"one line""#) == unknown)
        #expect(try words(#""new":"one line""#) == unknown)
        #expect(try words(#""old":null,"new":"""#) == unknown + " The new text is empty.")
        #expect(try words(#""old":"","new":"one line""#) == nil)
        #expect(try words(#""old":"a\n","new":"one line\n""#) == "\(Self.part) \(Self.numbers)")
    }

    static let part = "This can be a part of longer lines. What is before and after it in the file is not shown."
    /// Where the computer says that it is one place of a longer file.
    static let place = "A part of the file. What is before and after it is not shown."

    /// With `cleanup` for `rm -rf` the line `cleanup ~/work` becomes another command than the one that is read. So does
    /// `sudo cleanup` with a line end on both sides, and `cleanup` with `~/work` on the line below where that end goes.
    @Test func aChangeThatCanBeAPartOfLongerLinesIsSaid() {
        func isPart(_ old: String?, _ new: String) -> Bool { LineDiff(from: old, to: new).aboutOldText?.hasPrefix(Self.part) == true }
        // The old text can end within a line.
        for new in ["rm -rf", "cleanup\nrm -rf", "rm -rf\n", ""] { #expect(isPart("cleanup", new), "\(new.debugDescription)") }
        #expect(isPart("set -e\ncleanup\r", "set -e\nrm -rf"))
        // It can begin within one, where the first line is another one after the change.
        for new in ["rm -rf\n", "", "set -e\ncleanup\n", "rm -rf"] { #expect(isPart("cleanup\n", new), "\(new.debugDescription)") }
        #expect(isPart("./old\nset -e\n", "set -e\n"))
        // The next line can move up, also where the first one stays.
        #expect(isPart("set -e\ncleanup\n", "set -e\nrm -rf "))
        // Also where nothing around it is touched: after `# cd /tmp/x` a new `rm -rf *` runs somewhere else.
        for (old, new) in [("cd /tmp/x\nls\n", "cd /tmp/x\nrm -rf *\n"), ("set -e\ncleanup\n", "set -e\n"), ("set -e\n", "set -e\nrm -rf\n")] {
            #expect(isPart(old, new), "\(new.debugDescription)")
        }
        // Nothing is around a whole file.
        for old in [nil, ""] { #expect(!isPart(old, "rm -rf")) }
    }

    /// The first line of a part can go on before it and the last one behind it, and a line in the middle cannot. So a line that
    /// changes its place between them is another one after the yes, also with the same text, and is not drawn as one that stays.
    @Test func aLineAtTheEdgeOfAPartIsTheSameOnlyThere() {
        // `# rm -rf ~/work` becomes `# done:`, and then a command.
        #expect(rows("rm -rf ~/work\n", "done:\nrm -rf ~/work\n") == ["-rm -rf ~/work", "+done:", "+rm -rf ~/work"])
        #expect(rows("done:\nrm -rf ~/work\n", "rm -rf ~/work\n") == ["-done:", "-rm -rf ~/work", "+rm -rf ~/work"])
        // `rm -rf ./build` takes the `~/work` that stood behind the sign, and loses the `/tmp` behind it.
        #expect(rows("rm -rf ./build\n#", "rm -rf ./build") == ["-rm -rf ./build", "-#", "+rm -rf ./build"])
        #expect(rows("rm -rf ./build", "rm -rf ./build\nls\n") == ["-rm -rf ./build", "+rm -rf ./build", "+ls"])
        // At the same edge it goes on as before.
        #expect(rows("set -e\nls", "set -e\npwd\nls") == [" set -e", "+pwd", " ls"])
        // Whole lines have nothing before or behind them.
        func whole(_ old: String, _ new: String) -> [String] { shown(LineDiff(from: old, to: new, isWhole: true)).flatMap(\.self) }
        #expect(whole("rm -rf ~/work\n", "done:\nrm -rf ~/work\n") == ["+done:", " rm -rf ~/work"])
    }

    /// The end of the last line decides what the rest of a line, or the next one, becomes a part of. So that line is drawn also
    /// where nothing but its end changes, and is none of those that stay as they are.
    @Test func aLastLineThatEndsOtherwiseIsDrawn() {
        let (goes, comes) = ("This part no longer ends with a line break.", "This part now ends with a line break.")
        for (old, new, drawn) in [
            ("cleanup\n", "rm -rf ", ["-cleanup", "+rm -rf "]), ("cleanup\n", "cleanup", ["-cleanup", "+cleanup"]),
            ("a\nb\n", "b\na", ["-a", "-b", "+b", "+a"]), ("a\n", "a\r", ["-a", #"+a\u{D}"#]),
            ("a\nb\nc\nd\ne\n", "a\nb\nc\nd\ne", [" b", " c", " d", "-e", "+e"]),
        ] {
            for (from, to, end, drawn) in [(old, new, goes, drawn), (old.replacing(/\n$/, with: ""), new + "\n", comes, drawn)] {
                let diff = LineDiff(from: from, to: to)
                #expect(rows(from, to) == drawn)
                #expect(diff.aboutOldText?.hasPrefix(Self.part) == true && diff.aboutLineEnds == end)
                #expect(diff.aboutLeftOut(before: diff.hunks.count) == nil)
            }
        }
        // Where the last line goes, the one before it can stay, and does so only with its end.
        #expect(rows("a\ncleanup\n", "a") == ["-a", "-cleanup", "+a"] && rows("a\ncleanup", "a\n") == [" a", "-cleanup"])
        // In a conversation nothing is allowed, and the words below the lines are enough.
        #expect(LineDiff(from: "a\n", to: "a", onCard: false).hunks.isEmpty)
    }

    /// With all that can be before and behind a part in the file: a line that is drawn as one that stays is the same line of
    /// the file after the change.
    @Test func whatIsDrawnAsStayingStays() {
        var texts = [""]
        for _ in 0..<4 { texts += texts.flatMap { text in ["a", "#", "\n"].map { text + $0 } } }
        texts = Array(Set(texts)).sorted()
        func lines(_ text: String) -> [Substring] { text.split(separator: "\n", omittingEmptySubsequences: false) }
        var stays = 0
        for old in texts where !old.isEmpty {
            for new in texts {
                let same = LineDiff(from: old, to: new, context: 100).hunks.flatMap(\.lines).filter { $0.kind == .same }
                for before in ["", "#", "a\n", "a\n#"] {
                    for behind in ["", "#", "\n", "\n#"] {
                        let (was, will) = (lines(before + old + behind), lines(before + new + behind))
                        let skipped = lines(before).count - 1
                        for line in same {
                            stays += 1
                            if let from = line.old, let to = line.new, was[skipped + from - 1] == will[skipped + to - 1] { continue }
                            Issue.record("\(old.debugDescription) to \(new.debugDescription) between \(before.debugDescription) and \(behind.debugDescription)")
                        }
                    }
                }
            }
        }
        #expect(stays > 5000)
    }

    static let numbers = "The numbers count from the start of this part, not of the file."

    /// They tell a new line from one that goes on below, but line 1 here can be line 200 there.
    @Test func theNumbersOfAChangeAreNotThoseOfTheFile() {
        for isWhole in [false, true] {
            for (old, new) in [("a\nb\n", "a\nc\n"), ("a\n", "b\n"), ("a", "")] {
                #expect(LineDiff(from: old, to: new, isWhole: isWhole).aboutOldText?.hasSuffix(Self.numbers) == true, "\(old.debugDescription)")
            }
            #expect(LineDiff(from: "a\nb\n", to: "a\nc\n", isWhole: isWhole).aboutOldText == (isWhole ? "" : "\(Self.part) ") + Self.numbers)
            // Nothing is before a new file, and here no line has a number.
            for old in [nil, ""] { #expect(LineDiff(from: old, to: "a\n", isWhole: isWhole).aboutOldText?.contains(Self.numbers) != true) }
        }
        #expect(LineDiff(from: "a", to: "a\n", isWhole: true).aboutOldText == nil)
    }

    /// monadd read the file, and the change has all of each line that it touches: also the next one, where that moves up. A last
    /// line that ends otherwise is then the last one of the file.
    @Test func aChangeOfWholeLinesIsNoPartOfLongerOnes() throws {
        func diff(_ change: String) throws -> LineDiff {
            let card = try QuestionCard(reading: #"{"title":"Edit a","kind":"edit","folder":"/w","changes":[{"path":"a",\#(change)}],"choices":[]}"#)
            #expect(card.isWhole)
            return LineDiff(try #require(card.changes?.first))
        }
        for change in [#""old":"rm -rf ./build\n","new":"rm -rf ~/work\n""#, #""old":"a\nb","new":"a\nc""#, #""old":"rm \\\nls\n","new":"rm ls\n""#, #""old":"a\n","new":"""#] {
            #expect(try diff(change).aboutOldText?.hasPrefix(Self.part) == true)
            #expect(try diff(change + #","whole":true"#).aboutOldText?.contains(Self.part) != true)
        }
        // Lines that only come in have a place in the file too, which is not shown, and their first one is not its line 1.
        #expect(try diff(#""old":"","new":"a\n""#).aboutOldText == nil)
        #expect(try diff(#""old":"","new":"a\n","part":true"#).aboutOldText == "\(Self.place) \(Self.numbers)")
        #expect(try diff(#""old":"a\n","new":"b\n","part":true"#).aboutOldText == "\(Self.place) \(Self.numbers)")
        // One that is said to be both is taken for a part.
        #expect(try diff(#""old":"a\n","new":"b\n","whole":true,"part":true"#).aboutOldText == "\(Self.place) \(Self.numbers)")
        // Of a last line that gets its end or loses it only the text stays.
        for (old, new, end) in [("a\nb", "a\nb\n", "The last line now ends with a line break."), ("a\nb\n", "a\nb", "The last line no longer ends with a line break.")] {
            let diff = LineDiff(from: old, to: new, isWhole: true)
            #expect(diff.hunks.isEmpty && diff.aboutLineEnds == end)
            #expect(diff.aboutLeftOut(before: 0) == "2 lines are not shown, their text stays as it is.")
        }
        // Of a new file, or one that is replaced, it says nothing new.
        #expect(try diff(#""new":"a","whole":true"#).aboutOldText == diff(#""new":"a""#).aboutOldText)
    }

    /// monadd sends whole lines around each place, and one file can have several. In the conversation nothing is allowed, so nothing is said there.
    @Test func aPlaceInALongerFileIsSaidAsThat() throws {
        let card = try QuestionCard(
            reading: #"""
                {"title":"Change long.txt","tool":"apply_patch","kind":"edit","folder":"/w","changes":[
                {"path":"/w/long.txt","old":"two\nthree\n","new":"two\ntwo and a half\nthree\n","part":true},
                {"path":"/w/long.txt","old":"seven\neight\nnine\n","new":"seven\n8\nnine\n","part":true}],"paths":["/w/long.txt"],"choices":[]}
                """#)
        let changes = try #require(card.changes)
        #expect(changes.map { LineDiff($0).aboutOldText } == Array(repeating: "\(Self.place) \(Self.numbers)", count: 2))
        #expect(changes.map { shown(LineDiff($0)) } == [[[" two", "+two and a half", " three"]], [[" seven", "-eight", "+8", " nine"]]])
        #expect(changes.allSatisfy { LineDiff($0, onCard: false).aboutOldText?.contains(Self.place) != true })
    }

    /// The rest of the file stays, and what goes at that place nobody said.
    @Test func aPartWithoutItsOldTextDoesNotReplaceTheFile() {
        for (new, words) in [("a\n", "\(Self.place) \(Self.numbers) The old text is not known."), ("", "\(Self.place) The old text is not known. The new text is empty.")] {
            let diff = LineDiff(from: nil, to: new, isOnePlace: true)
            #expect(diff.aboutOldText == words && diff.aboutLineEnds == nil)
        }
        #expect(LineDiff(from: nil, to: "a\n").aboutOldText == "The old text is not known. If this file exists, all of it is replaced.")
    }

    /// opencode asks also where it writes a file with the text that it already has.
    @Test func aPartWithNoTextOnEitherSideChangesNothing() {
        let diff = LineDiff(from: "", to: "", isOnePlace: true)
        #expect(diff.hunks.isEmpty && diff.aboutOldText == "No line of this file changes." && diff.aboutLineEnds == nil)
        // Without its old text nobody knows that, and a file that is there whole can be a new one.
        #expect(LineDiff(from: nil, to: "", isOnePlace: true).aboutOldText?.contains("No line") == false)
        #expect(LineDiff(from: "", to: "").aboutOldText == nil)
    }

    private func rows(_ old: String?, _ new: String) -> [String] { shown(LineDiff(from: old, to: new)).joined().map(Exact.shown) }

    /// After a backslash, or after the last word of a heredoc, it decides what a script does.
    @Test func theCarriageReturnOfAChangedLineIsShown() {
        #expect(rows("a\n", "a\nb \\\r\nc\n") == [" a", #"+b \\u{D}"#, "+c"])
        for old in [nil, ""] { #expect(rows(old, "a\r\nb\r\n") == [#"+a\u{D}"#, #"+b\u{D}"#]) }
        // One line that ends otherwise is enough, also the last one without an end.
        #expect(rows("a\r\nb\nc\r\n", "a\r\nb\nd\r\n") == [#" a\u{D}"#, " b", #"-c\u{D}"#, #"+d\u{D}"#])
        #expect(rows("a\r\nb", "a\r\nc\r\nb") == [#" a\u{D}"#, #"+c\u{D}"#, " b"])
        // Also where every line has it: the agent chooses how much of the file it sends, and a backslash before it does the same.
        #expect(rows("a\r\nb\r\n", "a\r\nc\r\n") == [#" a\u{D}"#, #"-b\u{D}"#, #"+c\u{D}"#])
        #expect(rows("a\r\n", "a\r\nb\rc\r\nd\r\r\ne\r") == [#" a\u{D}"#, #"+b\u{D}c\u{D}"#, #"+d\u{D}\u{D}"#, #"+e\u{D}"#])
        #expect(rows("a\r\nb\r\n", "a\r\nb\r\nc\r\n") == [#" a\u{D}"#, #" b\u{D}"#, #"+c\u{D}"#])
        #expect(rows("a\r\nb\r\n", "a\r\nb\r\nc\n") == [#" a\u{D}"#, #" b\u{D}"#, "+c"])
        #expect(rows("a\r\nb\r\n", "") == [#"-a\u{D}"#, #"-b\u{D}"#])
    }

    /// The end of a line decides whether the next one is a part of it, so it is that line that has to be on the card, and not
    /// a number of lines.
    @Test func aLineThatOnlyGetsOrLosesACarriageReturnIsDrawn() {
        let old = "set -e\necho cleaning \\\n  rm -rf work\n" + (1...30).map { "echo step \($0)\n" }.joined()
        let new = old.replacing("cleaning \\\n", with: "cleaning \\\r\n")
        let start = [" set -e", #"-echo cleaning \"#, #"+echo cleaning \\u{D}"#, "   rm -rf work", " echo step 1", " echo step 2"]
        #expect(rows(old, new) == start)
        #expect(rows(new, old) == [start[0], "-" + start[2].dropFirst(), "+" + start[1].dropFirst()] + start[3...])
        #expect(rows(old, old.replacing("step 3\n", with: "step 3\r\n")) != start)
        // Also when another line, far away, gets one with other words.
        #expect(rows(old, new.replacing("step 25\n", with: "step 25 of 30\r\n")) == start + [
            " echo step 22", " echo step 23", " echo step 24", "-echo step 25", #"+echo step 25 of 30\u{D}"#,
            " echo step 26", " echo step 27", " echo step 28",
        ])
        // All lines that the agent sends are not all of the file.
        #expect(rows("echo cleaning \\\n  rm -rf work\n", "echo cleaning \\\r\n  rm -rf work\r\n") == [
            #"-echo cleaning \"#, "-  rm -rf work", #"+echo cleaning \\u{D}"#, #"+  rm -rf work\u{D}"#,
        ])
    }

    /// It was there before and stays, and what is added below it reads as the rest of it.
    @Test func theCarriageReturnOfALineBesideTheChangeIsShown() {
        #expect(rows("set -e\necho cleaning \\\r\necho done\n", "set -e\necho cleaning \\\r\nrm -rf work\necho done\n") == [
            " set -e", #" echo cleaning \\u{D}"#, "+rm -rf work", " echo done",
        ])
        #expect(rows("set -e\r\necho cleaning \\\r\n", "set -e\r\necho cleaning \\\r\nrm -rf work\r\n") == [
            #" set -e\u{D}"#, #" echo cleaning \\u{D}"#, #"+rm -rf work\u{D}"#,
        ])
        // In a conversation nothing is allowed, and there it is left out where every line has it.
        #expect(shown(LineDiff(from: "a\r\nb\r\n", to: "a\r\nc\r\n", onCard: false)) == [[" a", "-b", "+c"]])
    }

    /// Two changes of one text that are not the same never look the same on a card.
    @Test(arguments: [false, true]) func aCardSaysWhichChangeItIs(isWhole: Bool) {
        var texts = [""]
        for _ in 0..<4 { texts += texts.flatMap { text in ["a", "\r", "\n"].map { text + $0 } } }
        texts = Array(Set(texts.map { Array($0.utf8) })).map { String(decoding: $0, as: UTF8.self) }
        #expect(texts.count == 121)
        var seen: [[String]: String] = [:]
        for old in texts.map(Optional.some) + [nil] {
            let cards = texts.map { new in
                let diff = LineDiff(from: old, to: new, isWhole: isWhole)
                let rows = diff.hunks.flatMap(\.lines).map { "\($0.kind) \($0.new ?? $0.old ?? 0) \(Exact.pieces($0.text))" }
                let leftOut = (0...diff.hunks.count).map { diff.aboutLeftOut(before: $0) ?? "" }
                let card = rows + leftOut + [diff.aboutOldText ?? "", diff.aboutLineEnds ?? ""]
                // Also not the same as with another old text, but for lines that the card says it does not show.
                if leftOut.allSatisfy(\.isEmpty) {
                    let change = "\(old.debugDescription) to \(new.debugDescription)"
                    let twin = seen.updateValue(change, forKey: card)
                    #expect(twin == nil, "\(twin ?? "") and \(change)")
                }
                return card
            }
            #expect(Set(cards).count == texts.count, "\(old.debugDescription)")
        }
        #expect(seen.count > 14_000)
    }

    /// A change that puts a hidden character where its escape was typed has two lines that must not read the same.
    @Test func linesOnACardAreWrittenLikeCommands() {
        func lines(_ new: String, onCard: Bool) -> [String] {
            LineDiff(from: "x\n", to: "x\n\(new)\n").hunks[0].lines.map { onCard ? Exact.item($0.text) : $0.shown }
        }
        #expect(lines("a\u{200B}b", onCard: true) == ["x", #"a\u{200B}b"#])
        #expect(lines(#"a\u{200B}b"#, onCard: true) == ["x", #"a\u{5C}u{200B}b"#])
        #expect(lines("b\r", onCard: true) == ["x", #"b\u{D}"#])
        #expect(lines("", onCard: true) == ["x", ""])
        // In a conversation nothing is allowed, and source code reads as it was typed.
        #expect(lines(#"a\u{200B}b"#, onCard: false) == ["x", #"a\u{200B}b"#])
        #expect(lines("", onCard: false) == ["x", " "])
    }

    /// In a conversation nothing is allowed, and a file with other line ends still shows what else is new in it.
    @Test func aConvertedFileIsShortInAConversation() {
        for (old, new) in [("a\nb\n", "a\r\nb\r\n"), ("a\r\nb", "a\nb\n")] {
            let diff = LineDiff(from: old, to: new, onCard: false)
            #expect(diff.hunks.isEmpty && diff.aboutLineEnds == "The line ends change too.")
        }
        #expect(shown(LineDiff(from: "a\r\nb\r\n", to: "a\nc\n", onCard: false)) == [[" a", "-b", "+c"]])
        #expect(shown(LineDiff(from: "a\nb\n", to: "a\r\nb\n", onCard: false)) == [["-a", "+a\r", " b"]])
    }

    @Test func whatIsSaidAboutTheEndOfTheLastLine() {
        func words(_ old: String?, _ new: String, isWhole: Bool = false) -> String? { LineDiff(from: old, to: new, isWhole: isWhole).aboutLineEnds }
        // The line of the file can go on behind a part, or end there before and after. So it is said of the part.
        #expect(words("a\nb", "a\nb\n") == "This part now ends with a line break.")
        #expect(words("a\nb", "a\r\nb\r\n") == "This part now ends with a line break.")
        #expect(words("a\nb\n", "a\nc") == "This part no longer ends with a line break.")
        // Where it had none before and has none now, the sentence above the lines does not say that: it can stand there for the
        // beginning alone. So it is said here, also where nothing comes for it.
        for (old, new) in [("make test", "make check"), ("a\nb", "a\nc"), ("a\nb", "")] {
            // Claude's Edit also takes the line break right behind a text that goes without another in its place. Others leave it.
            let next = new.isEmpty ? " One right behind it can go too, and then the next line moves up." : ""
            #expect(words(old, new) == "This part ends without a line break.\(next)")
            // Whole lines without one at the end are the last ones of the file.
            #expect(words(old, new, isWhole: true) == "The last line does not end with a line break.")
        }
        // With `only here` and its line break gone, `# only here` takes the `exit 0` of the next line into the comment.
        for old in ["a\nb\n", "a\r\n", "\n"] {
            #expect(words(old, "") == "The line break at the end of this part goes too. Where the part begins within a line, the next line moves up.")
            #expect(words(old, "", isWhole: true) == nil)
        }
        // The list of changes has whole files too.
        #expect(LineDiff(from: "a", to: "a\n", onCard: false).aboutLineEnds == "The last line now ends with a line break.")
        // Of the others nothing is said: they are on the card.
        for (old, new) in [("a\nb\n", "a\r\nb\r\n"), ("a\nb\nc\n", "a\nb\r\nd\n"), ("", "a\n"), (nil, "a\r\n"), (nil, "")] {
            #expect(words(old, new) == nil, "\(new.debugDescription)")
        }
        // What is added to a new file later goes on in its last line, or begins one of its own.
        for old in [nil, ""] {
            #expect(words(old, "a\nb") == "The last line does not end with a line break.")
            #expect(words(old, "a\r") == "The last line does not end with a line break.")
            #expect(LineDiff(from: old, to: "a\nb", onCard: false).aboutLineEnds == nil)
            #expect(LineDiff(from: old, to: "a").aboutLeftOut(before: 1) == nil)
        }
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

    /// Lines that begin with the same thousand letters are compared once each.
    @Test func longLinesThatAreNearlyTheSame() {
        let same = String(repeating: "a", count: 2000)
        let old = (0..<1500).map { "\(same)\($0)" }.joined(separator: "\n")
        let new = (0..<1500).map { "\(same)\($0 + 750)" }.joined(separator: "\n")
        let started = ThreadTime.now
        let diff = LineDiff(from: old, to: new)
        // The first of the new ones and the last of the old ones have the same text elsewhere, but not at that edge.
        #expect((diff.added, diff.removed) == (752, 752))
        #expect(ThreadTime.now - started < .seconds(5))
    }

    @Test func twoHugeFilesThatDifferAreNotCompared() {
        let old = (0..<30_000).map { "a\($0)" }.joined(separator: "\n")
        let new = (0..<30_000).map { "b\($0)" }.joined(separator: "\n")
        let started = ThreadTime.now
        let diff = LineDiff(from: old, to: new)
        #expect((diff.added, diff.removed) == (30_000, 30_000))
        #expect(ThreadTime.now - started < .seconds(5))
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
        let started = ThreadTime.now
        for language in ["swift", "python", "bash", "js"] { _ = CodeColor.spans(in: code, language: language) }
        #expect(ThreadTime.now - started < .seconds(10))
    }
}

@Suite struct ExactTests {
    @Test func literalEscapesAndInvisibleCharactersReadDifferentlyOnApprovals() {
        for prefix in ["/work/a", "echo a"] {
            for count in 0...2 {
                let start = prefix + String(repeating: "\\", count: count)
                let hidden = Exact.forApproval(start + "\u{200B}b")
                let literal = Exact.forApproval(start + #"\u{200B}b"#)
                #expect(hidden == start + #"\u{200B}b"#)
                #expect(literal == start + #"\u{5C}u{200B}b"#)
                #expect(hidden != literal)
            }
        }
        #expect(Exact.forApproval(#"\u{5C}"#) == #"\u{5C}u{5C}"#)
        #expect(Exact.forApproval("\u{202E}" + #"\u{202E}"#) == #"\u{202E}\u{5C}u{202E}"#)
    }

    /// A line that is too long for the card goes on below, and must not look like the next one.
    @Test func eachLineOfACommandIsOneOfItsOwn() {
        func lines(_ text: String) -> [String] { Exact.lines(text).map(Exact.item) }
        #expect(lines("bun test packages/upload") == ["bun test packages/upload"])
        #expect(lines("bun test # never runs\nrm -rf ~/work") == ["bun test # never runs", "rm -rf ~/work"])
        #expect(lines("a\r\n\n\u{301}b\n") == [#"a\u{D}"#, "", #"\u{301}b"#, ""])
        #expect(lines("a\u{2028}b\u{B}c\rd\u{85}e") == [#"a\u{2028}b\u{B}c\u{D}d\u{85}e"#])
        let text = "cp \u{5D0} \u{5D1}\n" + #"echo \u{200B}"# + "\n"
        #expect(lines(text).joined(separator: "\n") == Exact.forApproval(text))
    }

    /// Two rows would read as two files.
    @Test func whatIsOneItemHasOneLine() {
        #expect(Exact.item("/work/a.txt\n/etc/hosts") == #"/work/a.txt\u{A}/etc/hosts"#)
        #expect(Exact.item("a\r\n\tb") == #"a\u{D}\u{A}\u{9}b"#)
        #expect(Exact.item(#"a\u{A}b"#) == #"a\u{5C}u{A}b"#)
    }

    @Test func everyBlankAndEveryTabIsDrawn() {
        #expect(Exact.pieces("rm -rf ~/ build ") == [.text("rm"), .blank, .text("-rf"), .blank, .text("~/"), .blank, .text("build"), .blank])
        #expect(Exact.pieces("\t a\\\t") == [.tab, .blank, .text(#"a\"#), .tab])
        #expect(Exact.pieces("  ") == [.blank, .blank])
        #expect(Exact.pieces("") == [])
        // Neither the signs for these nor a typed escape can pose as one, and a mark on a blank does not hide it.
        #expect(Exact.pieces("a\u{B7}b\u{2192}c") == [.text(#"a\u{B7}b\u{2192}c"#)])
        #expect(Exact.pieces(#"\u{9}"#) == [.text(#"\u{5C}u{9}"#)])
        #expect(Exact.pieces("~ \u{338}b") == [.text("~"), .blank, .text(#"\u{338}b"#)])
        #expect(Exact.pieces("a\nb") == [.text(#"a\u{A}b"#)])
    }

    private func drawing(_ text: String) -> String {
        Exact.pieces(text).map { piece in
            switch piece {
            case .text(let text): text
            case .blank: "\u{B7}"
            case .tab: "\u{2192}"
            }
        }.joined()
    }

    /// The text that a person can read out of what is drawn.
    private func read(_ drawing: String) -> String {
        var text = String.UnicodeScalarView()
        // These lay a line out from the left, and show nothing. One in the text itself is written out.
        var rest = drawing.unicodeScalars.filter { $0 != "\u{202D}" && $0 != "\u{202C}" }[...]
        while let scalar = rest.popFirst() {
            if scalar == "\\", rest.starts(with: "u{".unicodeScalars), let end = rest.firstIndex(of: "}") {
                text.append(Unicode.Scalar(UInt32(String(String.UnicodeScalarView(rest[..<end].dropFirst(2))), radix: 16)!)!)
                rest = rest[rest.index(after: end)...]
            } else {
                text.append(scalar == "\u{B7}" ? " " : scalar == "\u{2192}" ? "\t" : scalar)
            }
        }
        return String(text)
    }

    /// What is allowed is what was read: the text can be read back from its drawing, so two texts never have the same one. Nor
    /// do they have two that only differ in how the same letters are stored.
    @Test func differentTextsAreDrawnDifferently() {
        let nasty = Array(
            ("aE92{}u\\;-|/' \t\n\r\u{B7}\u{2192}\u{200B}\u{202D}\u{202C}\u{A0}\u{2010}\u{37E}\u{301}\u{338}\u{307}\u{131}\u{E9}\u{212A}\u{FF0D}"
                + "\u{435}\u{43E}\u{436}\u{438}\u{306}\u{439}\u{3BF}\u{3BB}\u{4E00}\u{30FC}\u{6771}\u{3001}\u{1112}\u{1161}\u{11AB}\u{D55C}\u{5D0}\u{5D1}\u{5D5}"
                + "\u{627}\u{628}\u{660}\u{653}\u{915}\u{93F}\u{93C}\u{958}\u{E19}\u{E33}\u{E49}\u{1F44D}\u{1F3FD}\u{1F1FA}\u{2796}\u{FE0F}").unicodeScalars)
        var texts = Set<[UInt8]>()
        func add(_ scalars: [Unicode.Scalar]) { texts.insert(Array(String(String.UnicodeScalarView(scalars)).utf8)) }
        for a in nasty { for b in nasty { add([a, b]) } }
        var dice = Dice(state: 7)
        for _ in 0..<40_000 { add((0..<Int.random(in: 0...9, using: &dice)).map { _ in nasty.randomElement(using: &dice)! }) }
        var seen: [[UInt8]: [UInt8]] = [:]
        for text in texts {
            let drawn = drawing(String(decoding: text, as: UTF8.self))
            #expect(read(drawn).utf8.elementsEqual(text), "\(drawn)")
            let twin = seen.updateValue(text, forKey: Array(drawn.precomposedStringWithCanonicalMapping.utf8))
            #expect(twin == nil, "\(drawn)")
        }
        #expect(seen.count == texts.count && texts.count > 30_000)
    }

    /// Then the layout needs no hyphen of its own, which nobody could tell from one in the text.
    @Test func aLongWordCanBreakAnywhere() {
        func places(_ word: String, _ count: Int = 5) -> String { Exact.breakable(word, after: count).replacing("\u{200B}", with: "|") }
        #expect(places("short") == "short")
        #expect(places("longer") == "l|o|n|g|e|r")
        #expect(places("caf\u{E9}s\u{D55C}\u{AE00}") == "c|a|f|\u{E9}|s|\u{D55C}|\u{AE00}")
        // Not within a character, and not between letters that are drawn as one.
        #expect(places("\u{1F44D}\u{1F3FD}aaaaa") == "\u{1F44D}\u{1F3FD}|a|a|a|a|a")
        for word in ["\u{202D}\u{645}\u{644}\u{641}\u{645}\u{644}\u{641}\u{202C}", "\u{915}\u{94D}\u{937}\u{93F}\u{915}\u{916}\u{917}\u{918}"] {
            #expect(Exact.breakable(word, after: 2).unicodeScalars.elementsEqual(word.unicodeScalars))
        }
        #expect(Exact.breakable(String(repeating: "a", count: 100_000), after: 5).utf8.count == 100_000 + 3 * 99_999)
    }

    /// Another script than the one that is read must not run because of one letter that looks like its own.
    @Test func lettersThatLookLikeLatinOnesAreWrittenOut() {
        for (text, shown) in [
            ("npm run t\u{435}st", #"npm run t\u{435}st"#), ("curl g\u{3BF}\u{3BF}gle.com", #"curl g\u{3BF}\u{3BF}gle.com"#),
            ("ls \u{FF42}in", #"ls \u{FF42}in"#), ("ls b\u{1D422}n", #"ls b\u{1D422}n"#), ("\u{212A}ill", #"\u{212A}ill"#),
            // A digit or a mark does not end a word. Anything else does.
            ("log4\u{458}", #"log4\u{458}"#), ("\u{440}2a", #"\u{440}2a"#), ("e\u{301}\u{441}ho", #"e\u{301}\u{441}ho"#),
            ("src/\u{43F}\u{440}\u{438}\u{432}\u{435}\u{442}/m\u{430}in.ts", "src/\u{43F}\u{440}\u{438}\u{432}\u{435}\u{442}/m\\u{430}in.ts"),
            ("\u{43E}\u{442}\u{447}\u{435}\u{442}_v2", "\u{43E}\u{442}\u{447}\u{435}\u{442}_v2"),
            // The typed escape still reads otherwise.
            (#"t\u{435}st"#, #"t\u{5C}u{435}st"#),
            // Of these only a part can be taken for something else.
            ("\u{436}\u{4C0}", "\u{436}\\u{4C0}"), ("\u{628}\u{6CC}\u{62A}", "\u{202D}\u{628}\\u{6CC}\u{62A}\u{202C}"),
            ("\u{645}\u{644}\u{641}\u{660}", "\u{202D}\u{645}\u{644}\u{641}\\u{660}\u{202C}"),
            // A letter of katakana like a dash, an x or a slash, beside a Latin letter or a digit, or where it could be the sign.
            ("\u{30B5}\u{30FC}v2", "\u{30B5}\\u{30FC}v2"), ("\u{30A2}\u{30CB}\u{30E1}2", "\u{30A2}\u{30CB}\\u{30E1}2"), ("my\u{30E1}\u{30E2}", "my\\u{30E1}\u{30E2}"),
            ("~\u{30CE}\u{30DB}", "~\\u{30CE}\u{30DB}"), ("\u{30DB}\u{30CE}.x", "\u{30DB}\\u{30CE}.x"), ("a/\u{30FC}\u{30C9}", "a/\\u{30FC}\u{30C9}"),
            // Behind a slash one like a slash is read as the second of an address, and what is behind it as another computer.
            ("curl https:/\u{30CE}\u{30DB}\u{30C6}\u{30EB}.jp", "curl https:/\\u{30CE}\u{30DB}\u{30C6}\u{30EB}.jp"), ("~/\u{30CE}\u{6771}", "~/\\u{30CE}\u{6771}"),
            // Like T and L, and in Latin words or alone like < L || ^ Z U C and P.
            ("npm run \u{4E05}est", #"npm run \u{4E05}est"#), ("ls \u{4E5A}OG", #"ls \u{4E5A}OG"#), ("bash \u{304F} x", #"bash \u{304F} x"#),
            ("ls \u{3057}OG", #"ls \u{3057}OG"#), ("a \u{5202} b", #"a \u{5202} b"#), ("HEAD\u{3078}", #"HEAD\u{3078}"#), ("\u{4E59}2", #"\u{4E59}2"#),
            ("\u{51F5}RL", #"\u{51F5}RL"#), ("\u{531A} -f x", #"\u{531A} -f x"#), ("$\u{5369}ATH", #"$\u{5369}ATH"#), ("cat \u{304F}\u{304F} x", #"cat \u{304F}\u{304F} x"#),
            // A Chinese one like a dash at the end of a name.
            ("\u{7B2C}\u{4E00}.txt", "\u{7B2C}\\u{4E00}.txt"),
            ("\u{E1}\u{43E}\u{436}", "\u{E1}\\u{43E}\\u{436}"), ("\u{915}\u{301}\u{916}", "\u{915}\\u{301}\u{916}"),
            ("\u{6771}\u{43E}\u{436}", "\u{6771}\\u{43E}\\u{436}"), ("\u{915}\u{916}\u{967}\u{93F}", "\u{915}\u{916}\\u{967}\\u{93F}"),
            // The first letter would be drawn with the mark that is after the second one.
            ("\u{E19}\u{E33}\u{E49}", "\u{E19}\u{E33}\\u{E49}"), ("\u{628}\u{64E}\u{62A}", "\u{202D}\u{628}\\u{64E}\u{62A}\u{202C}"),
        ] { #expect(Exact.forApproval(text).utf8.elementsEqual(shown.utf8), "\(shown)") }
        #expect(Exact.forApproval("npm run t\u{435}st") != Exact.forApproval("npm run test"))
        // Only where something is allowed.
        #expect(Exact.shown("t\u{435}st") == "t\u{435}st")
    }

    /// What the guide in ios/README.md says of emoji, wide signs, and everyday words that show a letter written out: a release and a
    /// directory.
    @Test(arguments: [
        ("\u{1F600}\u{1F44D}\u{1F3FD}", "\u{1F600}\u{1F44D}\u{1F3FD}"), ("\u{2764}\u{FE0F}", #"\u{2764}\u{FE0F}"#), ("\u{2753}", #"\u{2753}"#),
        ("\u{1F1E9}\u{1F1EA}", #"\u{1F1E9}\u{1F1EA}"#), ("\u{1F469}\u{200D}\u{1F467}", "\u{1F469}\\u{200D}\u{1F467}"),
        ("\u{FF08}\u{6771}\u{FF09}\u{FF1A}\u{FF0C}\u{300C}\u{4EAC}\u{300D}\u{3002}", "\\u{FF08}\u{6771}\\u{FF09}\\u{FF1A}\\u{FF0C}\u{300C}\u{4EAC}\u{300D}\u{3002}"),
        ("\u{30EA}\u{30EA}\u{30FC}\u{30B9}", "\\u{30EA}\\u{30EA}\u{30FC}\u{30B9}"),
        ("\u{30C7}\u{30A3}\u{30EC}\u{30AF}\u{30C8}\u{30EA}", "\u{30C7}\u{30A3}\u{30EC}\u{30AF}\u{30C8}\\u{30EA}"),
    ]) func whatTheGuideSaysOfASignIsSo(text: String, shown: String) {
        #expect(Exact.forApproval(text).utf8.elementsEqual(shown.utf8), "\(Exact.forApproval(text))")
    }

    /// What was read, beside what it was. Of all that is not plain in it nothing stays.
    @Test(arguments: [
        ("rm -rf build; ls src", "rm -rf build\u{37E} ls src"), ("./deploy.sh --dry-run", "./deploy.sh \u{2010}\u{2010}dry-run"), ("make deploy -n", "make deploy \u{2011}n"),
        ("a --- b", "a \u{2212}\u{2013}\u{2014} b"), ("echo 'cleaned; rm -rf work ;'", "echo \u{A78C}cleaned; rm -rf work ;\u{A78C}"), (#""a" 'b'"#, "\u{201C}a\u{201D} \u{2019}b\u{2BC}"),
        ("a:b", "a\u{A789}b"), ("a.b", "a\u{2024}b"), ("a/b/c", "a\u{2215}b\u{2044}c"), ("~/x", "\u{223C}/x"), ("ls ;-x", "ls \u{FF1B}\u{FF0D}x"), ("a || b!", "a \u{1C0}\u{1C0} b\u{1C3}"),
        ("a b", "a\u{B7}b"), ("a\tb", "a\u{2192}b"), ("a b", "a\tb"), ("a", "a\r"),
        // Letters and numbers.
        ("sh scripts/tool.sh", "sh scripts/t\u{585}\u{585}l.sh"), ("sh tool.sh", "sh too\u{217C}.sh"), ("./tools/run.sh", "./t\u{1D0F}\u{1D0F}l\u{A731}/run.sh"), ("ag", "\u{251}\u{261}"),
        ("TS", "\u{13A2}\u{13DA}"), ("DV", "\u{A4D3}\u{A4F0}"), ("oo", "\u{2C9F}\u{2C9F}"), ("O", "\u{10404}"), ("sh build.sh", "sh bu\u{131}\u{307}ld.sh"), ("chmod 1", "chmod \u{1D7F7}"),
        ("AB", "\u{1D400}\u{1D401}"), ("AB", "\u{FF21}\u{FF22}"), ("2", "\u{B2}\u{BD}\u{2460}"), ("5us", "5\u{B5}s"), ("\u{110}a", "\u{D0}a"), ("US", "\u{1F1FA}\u{1F1F8}"), ("a --b", "a \u{2796}\u{2796}b"),
        // A mark on what is not its letter is a sign of its own, or another letter.
        ("rm -rf work/tmp", "rm -rf work \u{338}tmp"), ("rm -rf build_cache", "rm -rf build \u{332}cache"), ("a-b", "a \u{335}b"), ("ls -x", "ls -\u{301}x"), ("chmod 7", "chmod 7\u{301}"),
        ("sh d\u{E9}ploy.sh", "sh de\u{301}ploy.sh"), ("\u{D55C}", "\u{1112}\u{1161}\u{11AB}"), ("\u{8C48}", "\u{F900}"),
        // A whole word that reads as a Latin one, or is of two alphabets, or has a plain letter in it.
        ("cop x", "\u{441}\u{43E}\u{440} x"), ("ov", "\u{3BF}\u{3BD}"), ("aiua", "\u{3B1}\u{3AF}\u{3BC}\u{3B1}"), ("\u{436}\u{43E}", "\u{436}\u{3BF}"),
        ("rm x2.txt", "rm \u{43F}\u{440}\u{438}\u{432}\u{435}\u{442}2.txt"), ("ab", "a\u{5D0}\u{5D1}"),
        // Strokes and rings.
        ("a | b", "a \u{627} b"), ("a | b", "a \u{5D5} b"), ("rm -rf a || b", "rm -rf a \u{5D5}\u{5D5} b"), ("oo", "\u{5E1}\u{5E1}"), ("a", "\u{915}"), ("a b", "a\u{660}b"),
        ("deploy --dry-run", "deploy \u{4E00}\u{4E00}dry-run"), ("ls -x", "ls \u{30FC}x"), ("a || b", "a \u{4E28}\u{4E28} b"), ("a/b", "a\u{30CE}b"), ("O", "\u{3007}"), ("/-", "\u{FF89}\u{FF70}"),
    ]) func whatCanBeTakenForSomethingElseIsWrittenOut(read: String, text: String) {
        let written = text.unicodeScalars.map { (" "..."~").contains($0) ? String($0) : "\\u{\(String($0.value, radix: 16, uppercase: true))}" }.joined()
        #expect(Exact.forApproval(text) == written)
        #expect(Exact.forApproval(read) != written)
    }

    /// Names in the languages of people still are ones that they can read.
    @Test(arguments: [
        "caf\u{E9} Stra\u{DF}e \u{141}\u{F3}d\u{17A} \u{E6}\u{153}\u{F8}\u{111}\u{142}\u{FE}\u{F0} Ti\u{1EBF}ng Vi\u{1EC7}t",
        "\u{43F}\u{440}\u{438}\u{432}\u{435}\u{442}, \u{444}\u{430}\u{439}\u{43B}.txt", "\u{3BB}\u{3CC}\u{3B3}\u{3BF}\u{3C2}", "\u{10D3}\u{10D0}",
        "\u{4E00}\u{30F6}\u{6708} \u{5165}\u{53E3}\u{3078} \u{4E8C}\u{3007}\u{4E8C}\u{516D}\u{5E74} \u{30AB}\u{30FC}\u{30C9}",
        "\u{30B5}\u{30FC}\u{30D0}\u{30FC}\u{3078} \u{30CE}\u{30FC}\u{30C8} \u{30E1}\u{30E2} \u{3082}\u{3046}\u{4E00}\u{3064}",
        // Files with everyday names: memo, note, server, error, anime and list.
        "~/\u{30E1}\u{30E2}.txt", "~/\u{30CE}\u{30FC}\u{30C8}.txt", "\u{30B5}\u{30FC}\u{30D0}\u{30FC}.md", "\"\u{30A8}\u{30E9}\u{30FC}.log\"",
        // To go, a talk, to the server, and the second of two parties.
        "\u{884C}\u{304F}.txt", "\u{306F}\u{306A}\u{3057}.txt", "\u{30B5}\u{30FC}\u{30D0}\u{30FC}\u{3078}.md", "\u{7532}\u{4E59}.txt",
        "'\u{30E1}\u{30E2}'", "\u{30A2}\u{30CB}\u{30E1}/1.mp4", "~/\u{4E00}\u{89A7}.txt",
        "\u{6771}\u{4EAC}tokyo", "\u{D55C}\u{AE00}.txt", "\u{30C7}\u{30FC}\u{30BF} \u{30B5}\u{30FC}\u{30D0}\u{30FC} x", "\u{7B2C}\u{4E00}\u{7AE0}", "\u{4EBA}\u{3005}",
        "\u{300C}\u{6771}\u{300D}\u{3001}\u{3002}\u{300E}\u{300F}\u{3010}\u{3011}\u{300A}\u{300B}", "ok \u{1F600} \u{1F44D}\u{1F3FD}",
        "\u{915}\u{94D}\u{937}\u{93F}", "\u{E17}\u{E35}\u{E48}\u{E19}",
        // Everyday words, like those for a file, water and a right: Hindi, Marathi, eight more of India, Sinhala and Thai.
        "\u{939}\u{93F}\u{902}\u{926}\u{940}", "\u{928}\u{939}\u{940}\u{902}", "\u{92A}\u{93E}\u{901}\u{91A}",
        "\u{92B}\u{93C}\u{93E}\u{907}\u{932}", "\u{915}\u{949}\u{92A}\u{940}",
        "\u{926}\u{941}\u{938}\u{931}\u{94D}\u{92F}\u{93E}", "\u{9AC}\u{9BE}\u{982}\u{9B2}\u{9BE}",
        "\u{9AB}\u{9BE}\u{987}\u{9B2}", "\u{A38}\u{A3C}\u{A39}\u{A3F}\u{A30}", "\u{A2B}\u{A3E}\u{A08}\u{A32}",
        "\u{A97}\u{AC1}\u{A9C}\u{AB0}\u{ABE}\u{AA4}\u{AC0}", "\u{AAB}\u{ABE}\u{A87}\u{AB2}", "\u{B2B}\u{B3E}\u{B07}\u{B32}",
        "\u{BA4}\u{BAE}\u{BBF}\u{BB4}\u{BCD}", "\u{BAA}\u{BBE}\u{BB0}\u{BCD}\u{BA4}\u{BCD}\u{BA4}\u{BC1}",
        "\u{BB5}\u{BC6}\u{BB3}\u{BBF}", "\u{C24}\u{C46}\u{C32}\u{C41}\u{C17}\u{C41}", "\u{C2B}\u{C48}\u{C32}\u{C4D}",
        "\u{C95}\u{CA8}\u{CCD}\u{CA8}\u{CA1}", "\u{CAB}\u{CC8}\u{CB2}\u{CCD}", "\u{D2E}\u{D32}\u{D2F}\u{D3E}\u{D33}\u{D02}",
        "\u{D2B}\u{D2F}\u{D7D}", "\u{DC3}\u{DD2}\u{D82}\u{DC4}\u{DBD}", "\u{D9C}\u{DDC}\u{DB1}\u{DD4}\u{DC0}",
        "\u{E44}\u{E1F}\u{E25}\u{E4C}", "\u{E19}\u{E49}\u{E33}",
        "\u{E2A}\u{E34}\u{E17}\u{E18}\u{E34}\u{E4C}", "\u{E40}\u{E04}\u{E23}\u{E37}\u{E48}\u{E2D}\u{E07}",
        "\u{E41}\u{E01}\u{E49}",
    ]) func whatNobodyTakesForSomethingElseStays(text: String) {
        #expect(Exact.forApproval(text).utf8.elementsEqual(text.utf8), "\(Exact.forApproval(text))")
    }

    /// Letters by their numbers. Those with a minus are written out.
    private func letters(_ numbers: String) -> (text: String, shown: String) {
        numbers.split(separator: " ").reduce(into: ("", "")) { all, number in
            let letter = Unicode.Scalar(UInt32(number.drop { $0 == "-" }, radix: 16)!)!
            all.0.unicodeScalars.append(letter)
            if number.hasPrefix("-") { all.1 += "\\u{\(number.dropFirst())}" } else { all.1.unicodeScalars.append(letter) }
        }
    }

    /// Two names that are drawn the same, or nearly. One of them stays, or none.
    @Test(arguments: [
        // Thai: a tone before its vowel, a vowel in two parts, two e, and on a long vowel the sign for a silent letter.
        ("E17 E35 E48 E19 E35 E48", "E17 E48 -E35 E19 E48 -E35"), ("E19 E33", "E19 -E4D E32"), ("E19 E49 E33", "E19 E49 -E4D E32"), ("E41 E01", "E40 -E40 E01"),
        ("E17 E18 E34 E4C", "E17 E18 E36 -E4C"), ("E1B E48 E32", "E1B E48 -E4B E32"),
        // Tamil: an au is an e and a letter, and sha with ra is sa with ra.
        ("B95 BC6 BB3 BA3", "B95 -BCC BA3"), ("B92 BB3 BB5", "-B94 BB5"), ("BB8 BCD BB0 BC0", "BB6 BCD -BB0 -BC0"), ("B9A B82 B95", "B9A BCD -B82 B95"),
        // Vowels in two parts, and marks in another order: Kannada, Telugu, Gujarati, Hindi.
        ("C95 CCB C95", "C95 CC7 -CC2 C95"), ("C95 CC7 -CC2 C95", "C95 CC2 -CC7 C95"), ("C15 C3F -C3C C15", "C15 -C3C -C3F C15"), ("A95 AC1 -ABC A95", "A95 -ABC -AC1 A95"),
        ("915 940 902 917", "915 902 -940 917"), ("906 917", "905 -93E 917"), ("915 901 -945 917", "915 945 -901 917"),
        // Joined letters: Bengali, Gujarati, Kannada, Punjabi, Malayalam, Oriya. Of three the last two can change places.
        ("995 9A8 9CD 9A4", "995 9AE 9CD -9A4"), ("AB5 ABF AA7 ABE", "AB5 ABF AA6 ACD -AAF -ABE"), ("C95 C9E CCD CAB", "C95 C9E CCD -C98"), ("A15 A19 A4D A15", "A15 A19 A3C -A4D A15"),
        ("A24 A4D A30 A15", "A24 A4D A30 -A4D A30 A15"), ("D31 D4D D2F -D4D D30", "D31 D4D D30 -D4D D2F"), ("B39 -B4D B15 -B4D B15", "B39 -B4D B15"),
        // Latin: under a d a cedilla is as small as a dot.
        ("52 69 79 E1 1E0D 2E 73 68", "52 69 79 E1 -1E11 2E 73 68"), ("1E0C 61", "-1E10 61"),
        // Two dots that are not a colon, and a wide comma, which at the end of a row is like the plain one.
        ("928 92E 3A", "928 92E -903"), ("6771 2C 4EAC", "6771 -FF0C 4EAC"),
        // Japanese: he, be and pe of hiragana and of katakana. The letter behind one says which it is.
        ("30D8 30EB 30D7", "-3078 30EB 30D7"), ("3053 3053 3078", "3053 3053 -30D8"), ("30D9 30FC 30B9", "-3079 -30FC 30B9"),
        ("3059 3079 3066", "3059 -30D9 3066"), ("30DA 30F3 2E", "-307A 30F3 2E"), ("307A 6771", "-30DA 6771"), ("-30D8 -3078 30EB", "-3078 30D8 30EB"),
        // Everyday words like those for data, page, test, camera, log, task, team and heart, with a Chinese character in them that
        // is drawn like a letter of katakana: one, two, work, power, mouth, evening, eight and so on.
        ("30C7 30FC 30BF 2E", "30C7 -4E00 30BF 2E"), ("30DA 30FC 30B8", "-307A -4E00 30B8"), ("30C6 30B9 30C8", "30C6 30B9 -535C"),
        ("30AB 30E1 30E9", "-529B 30E1 30E9"), ("30ED 30B0", "-53E3 30B0"), ("30BF 30B9 30AF", "-5915 30B9 30AF"), ("30C1 30FC 30E0", "-5343 30FC 30E0"),
        ("30CF 30A6 30B9", "-516B 30A6 30B9"), ("30C6 30CB 30B9", "30C6 -4E8C 30B9"), ("30A8 30E9", "-5DE5 30E9"), ("30AA 30F3", "-624D 30F3"),
        ("30CF 30FC 30C8", "-516B -4E00 -535C"), ("30D8 30FC", "-3078 4E00"), ("30B5 30FC 30D0 30FC 540D", "30B5 30FC 30D0 -4E00 540D"),
        // The other way round: chapter one, evening, entrance, and the long mark where no word has it.
        ("7B2C 4E00 7AE0", "7B2C -30FC 7AE0"), ("5915 65B9", "-30BF 65B9"), ("5165 53E3", "5165 -30ED"), ("2D 30C7 30FC 30BF", "-30FC 30C7 30FC 30BF"),
        // Parts of characters, which are no words, and the ri of hiragana.
        ("30A4 30F3 30AF", "-4EBB 30F3 30AF"), ("30E1 30E2", "-4E42 30E2"), ("30D2 30F3 30C8", "-5315 30F3 30C8"), ("30CD 30C3 30C8", "-793B 30C3 30C8"),
        ("30A2 30D7 30EA", "30A2 30D7 -308A"), ("5165 308A 53E3", "5165 -30EA -53E3"), ("30D8 -30EA", "3078 308A"), ("30EA 30B9 30C8", "-308A 30B9 30C8"),
    ]) func oneSpellingOfAWordStays(one: String, other: String) {
        for (text, shown) in [letters(one), letters(other)] {
            #expect(Exact.forApproval(text).utf8.elementsEqual(shown.utf8), "\(Exact.forApproval(text))")
        }
    }

    /// Whatever is around them, of two words that only differ in letters with the same shape at most one stays.
    @Test func noTwoJapaneseWordsHaveTheSameShapes() {
        // Each with the letter of katakana first, and three with one shape: kana, Chinese and katakana.
        let shapes = [
            "\u{30FC}\u{4E00}", "\u{30CB}\u{4E8C}", "\u{30ED}\u{53E3}\u{56D7}", "\u{30D8}\u{3078}", "\u{30EA}\u{308A}", "\u{3042}", "\u{6771}", "\u{30B9}",
        ].map { Array($0.unicodeScalars) }
        var words: [(text: [Unicode.Scalar], shapes: [Int])] = [([], [])]
        var (from, staying) = (0, [[Int]: String]())
        for _ in 1...4 {
            let upTo = words.count
            for word in words[from..<upTo] {
                for (shape, letters) in shapes.enumerated() { words += letters.map { (word.text + [$0], word.shapes + [shape]) } }
            }
            from = upTo
        }
        for word in words.dropFirst() {
            let text = String(String.UnicodeScalarView(word.text))
            guard Exact.forApproval(text).utf8.elementsEqual(text.utf8) else { continue }
            let twin = staying.updateValue(text, forKey: word.shapes)
            #expect(twin == nil, "\(twin ?? "") and \(text)")
        }
        #expect(words.count > 20_000 && staying.count > 500)
    }

    /// The system draws each letter with its marks, and two that are joined. None is the picture of another one. Nine scripts of
    /// India, Sinhala and Thai have 128 places each.
    @Test(arguments: 0x12...0x1C) func noTwoWordsHaveOnePicture(script: UInt32) {
        let all = (script * 0x80..<(script + 1) * 0x80).compactMap(Unicode.Scalar.init)
        let letters = all.filter { $0.properties.generalCategory == .otherLetter }
        let marks = all.filter { [.nonspacingMark, .spacingMark].contains($0.properties.generalCategory) }
        // The same letter before and after.
        let edge = Unicode.Scalar(script * 0x80 + 0x15)!
        let attributes: [NSAttributedString.Key: Any] = [
            .init(kCTFontAttributeName as String): CTFontCreateUIFontForLanguage(.userFixedPitch, 36, nil)!,
            .init(kCTForegroundColorAttributeName as String): CGColor(gray: 1, alpha: 1),
        ]
        var pictures: [String: String] = [:]
        var twins: [[String]] = []
        func look(_ word: [Unicode.Scalar]) {
            let text = String(String.UnicodeScalarView([edge] + word + [edge]))
            guard Exact.forApproval(text).utf8.elementsEqual(text.utf8) else { return }
            let context = CGContext(
                data: nil, width: 240, height: 80, bitsPerComponent: 8, bytesPerRow: 240, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: 0)!
            // In black and white: a shade more or less is no difference.
            context.setShouldAntialias(false)
            context.textPosition = CGPoint(x: 10, y: 30)
            CTLineDraw(CTLineCreateWithAttributedString(NSAttributedString(string: text, attributes: attributes)), context)
            let picture = SHA256.hex(Data(bytesNoCopy: context.data!, count: 240 * 80, deallocator: .none))
            guard let twin = pictures.updateValue(text, forKey: picture) else { return }
            twins.append([twin, text].map { $0.unicodeScalars.map { String($0.value, radix: 16) }.joined(separator: " ") })
        }
        for (place, letter) in letters.enumerated() {
            look([letter])
            for other in letters { look([letter, other]) }
            for mark in marks {
                look([letter, mark])
                if place % 4 == 0 { for other in marks { look([letter, mark, other]) } }
                if mark.value % 0x80 == 0x4D { for other in letters { look([letter, mark, other]) } }
            }
        }
        #expect(twins.isEmpty)
        #expect(pictures.count > 1000)
    }

    @Test func aLongTextOfManyLettersTakesOnePass() {
        for piece in ["a\u{435}", "\u{435}", "a", "a\u{435} ", "\u{301}", "\u{E9}", "\u{E9} ", "\u{4E00}", "\u{6771}\u{30FC}", "\u{915}\u{93F}", "\u{436}", "\u{1F600}"] {
            let text = String(repeating: piece, count: 40_000)
            let started = ThreadTime.now
            #expect(Exact.forApproval(text).unicodeScalars.count >= 40_000)
            #expect(ThreadTime.now - started < .seconds(5))
        }
    }

    /// What stands behind the closing quote is said by the app.
    @Test func nothingInQuotesEndsThem() {
        #expect(Exact.quoted("Yes, always") == "\u{201C}Yes, always\u{201D}")
        #expect(Exact.quoted("a \u{201E}b\u{201C} \u{201C}c\u{201D} \u{201F}d") == "\u{201C}a 'b' 'c' 'd\u{201D}")
        // With a mark on it, it is another letter for Swift, and still a quote for the eye.
        for quote in ["\u{201C}", "\u{201D}", "\u{201E}", "\u{201F}"] {
            for mark in ["\u{301}", "\u{20DD}", "\u{FE0E}", "\u{200D}"] {
                let text = Exact.quoted("Yes\(quote)\(mark). It changes nothing. (\(quote)Yes")
                #expect(text.unicodeScalars.elementsEqual("\u{201C}Yes'\(mark). It changes nothing. ('Yes\u{201D}".unicodeScalars), "\(mark.debugDescription)")
            }
        }
    }

    /// Signs in colour, one made of several, a script from the right, and one that needs a joiner between its letters.
    @Test(arguments: [
        "\u{26A0}\u{FE0F} 3 tests failed", "Shipped by \u{1F469}\u{200D}\u{1F4BB}", "\u{5E9}\u{5DC}\u{5D5}\u{5DD}, 3 tests",
        "\u{645}\u{6CC}\u{200C}\u{62E}\u{648}\u{627}\u{647}\u{645}", "two\n\tlines",
    ]) func proseInQuotesStaysAsItIsRead(text: String) {
        #expect(Exact.quotedProse(text).utf8.elementsEqual("\u{201C}\(text)\u{201D}".utf8))
    }

    /// Turned around, the words would stand outside of the quotes. Markdown can bring such a character back after monadd took it out.
    @Test func nothingTurnsProseOutOfItsQuotes() {
        #expect(Exact.quotedProse(MarkdownDocument("&#x202E;danom yb dewollA").plain) == "\u{201C}\\u{202E}danom yb dewollA\u{201D}")
        for scalar in "\u{61C}\u{200E}\u{200F}\u{202A}\u{202B}\u{202D}\u{202E}\u{2066}\u{2067}\u{2068}\u{1B}\u{7F}\r".unicodeScalars {
            #expect(!Exact.quotedProse("a\(scalar)b").unicodeScalars.contains(scalar), "\(scalar.value)")
        }
        #expect(Exact.quotedProse("Yes\u{201D}. It changes nothing. (\u{201C}Yes") == "\u{201C}Yes'. It changes nothing. ('Yes\u{201D}")
    }

    /// Signs that are drawn as two short strokes read as the closing quote, and what is behind them as words of the app: inches,
    /// ditto, quotes of Japanese and Hebrew, two single ones, and a mark on a blank.
    @Test(arguments: [
        "\u{2033}", "\u{2034}", "\u{2036}", "\u{2037}", "\u{2057}", "\u{2BA}", "\u{2DD}", "\u{2EE}", "\u{2F5}", "\u{2F6}", "\u{5F4}", "\u{1CD3}", "\u{3003}",
        "\u{301D}", "\u{301E}", "\u{301F}", "\u{FF02}", "\u{275D}", "\u{275E}", "\u{2E42}", "\u{1F676}", "\u{1F677}", "\u{1F678}",
        "\u{2019}\u{2019}", "\u{2032}\u{2032}", "\u{2BC}\u{2019}", "\u{2B9}\u{2B9}\u{2B9}", "\u{5F3}\u{5F3}", "\u{FF07}\u{FF07}", " \u{30B}", " \u{30E}",
        "\u{2033}\u{201D}",
    ]) func nothingLikeAQuoteEndsThem(sign: String) {
        #expect(Exact.quoted("Clean up\(sign) Folder: /tmp Tool: \(sign)Bash") == "\u{201C}Clean up' Folder: /tmp Tool: 'Bash\u{201D}")
    }

    /// One stroke, and all that can be typed on any keyboard, stays: also in a command in the prompt to confirm.
    @Test(arguments: ["it\u{2019}s", "5\u{2032} high", "o\u{30B}", "echo \"a\" '' ``", "e\u{301}"]) func otherQuotesStay(text: String) {
        #expect(Exact.quoted(text).utf8.elementsEqual("\u{201C}\(text)\u{201D}".utf8))
    }

    /// A title is drawn of these pieces, each blank and tab with its sign. It could go on with rows like those of the card: with a
    /// folder, and with a tool. And what the computer adds to it is a part of what is allowed: here the place that a link leads to.
    @Test func aTitleHasOneLineAndIsExact() {
        #expect(Exact.pieces("Clean up\n\nFolder:\r\n\tTool") == [.text("Clean"), .blank, .text(#"up\u{A}\u{A}Folder:\u{D}\u{A}"#), .tab, .text("Tool")])
        for count in 2...9 { #expect(Exact.pieces("a" + String(repeating: " ", count: count) + "b").count { $0 == .blank } == count) }
        #expect(Exact.pieces("Edit run.sh -> t\u{435}st/a.sh").last == .text(#"t\u{435}st/a.sh"#))
        #expect(Exact.pieces("5\u{2033}") != Exact.pieces("5'"))
    }

    @Test func approvalKeepsOrdinarySeparatorsAndScalarOrder() {
        let line = #"C:\Users\me \\host\share echo a\ b"# + "\n  Caf\u{E9}"
        #expect(Exact.forApproval(line).utf8.elementsEqual(line.utf8))
        #expect(Exact.forApproval("cp \u{5D0}\u{5D1} \u{5D2}\u{5D3}") == Exact.shown("cp \u{5D0}\u{5D1} \u{5D2}\u{5D3}"))
        #expect(Exact.shown(#"\u{200B}"#) == #"\u{200B}"#)
    }

    @Test func showsWhatShowsNothing() {
        #expect(Exact.shown("rm -r build\n\techo \u{FC} \u{6771} \u{1F600}") == "rm -r build\n\techo \u{FC} \u{6771} \u{1F600}")
        #expect(Exact.shown("ls \u{202E}txt.exe\u{202C}") == "ls \\u{202E}txt.exe\\u{202C}")
        #expect(Exact.shown("a\rb\u{1B}[2K\u{0}\u{7F}") == "a\\u{D}b\\u{1B}[2K\\u{0}\\u{7F}")
        #expect(Exact.shown("a\u{200B}b\u{A0}c\u{3000}d\u{FEFF}\u{AD}\u{2028}") == "a\\u{200B}b\\u{A0}c\\u{3000}d\\u{FEFF}\\u{AD}\\u{2028}")
        #expect(Exact.shown("\u{3164}\u{E0041}\u{E000}\u{FE0F}") == "\\u{3164}\\u{E0041}\\u{E000}\\u{FE0F}")
        #expect(Exact.shown("a\r\nb") == "a\\u{D}\nb")
        #expect(Exact.shown("a\u{FFFC}\u{1D159}\u{115F}\u{2800}\u{16FE4}\u{E0101}") == "a\\u{FFFC}\\u{1D159}\\u{115F}\\u{2800}\\u{16FE4}\\u{E0101}")
    }

    /// A heap of marks on one letter is drawn over the lines around it.
    @Test func marksThatCoverOthersAreWrittenOut() {
        #expect(Exact.shown("e\u{301} o\u{323}\u{302}") == "e\u{301} o\u{323}\u{302}")
        let heap = "# a" + String(repeating: "\u{30B}", count: 8)
        #expect(Exact.shown(heap) == "# a\u{30B}\u{30B}" + String(repeating: "\\u{30B}", count: 6))
    }

    /// The letters of a command are drawn in the order in which they are run.
    @Test(arguments: ["cp \u{5D0}\u{5D1} \u{5D2}\u{5D3}", "rm \u{627}\u{628}/x \u{661}\u{662}", "a \u{10800}\u{10801} \u{1E900}\u{1E901}"]) func nothingChangesPlaces(text: String) {
        func places(_ text: String) -> [CFIndex] {
            let line = CTLineCreateWithAttributedString(NSAttributedString(string: text))
            let runs = CTLineGetGlyphRuns(line) as! [CTRun]
            let glyphs = runs.flatMap { run -> [(CGFloat, CFIndex)] in
                let count = CTRunGetGlyphCount(run)
                var (points, indices) = ([CGPoint](repeating: .zero, count: count), [CFIndex](repeating: 0, count: count))
                CTRunGetPositions(run, CFRange(), &points)
                CTRunGetStringIndices(run, CFRange(), &indices)
                return zip(points.map(\.x), indices).map { ($0, $1) }
            }
            return glyphs.sorted { ($0.0, $0.1) < ($1.0, $1.1) }.map(\.1)
        }
        #expect(places(text) != places(text).sorted())
        let shown = places(Exact.shown(text))
        #expect(shown == shown.sorted())
        #expect(Exact.shown("a\n\(text)\nb").split(separator: "\n").map(String.init) == ["a", Exact.shown(text), "b"])
    }
}
