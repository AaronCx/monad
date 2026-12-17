import Foundation

/// One block of a message, ready to be laid out.
public struct MarkdownBlock: Hashable, Sendable, Identifiable {
    public enum Kind: Hashable, Sendable {
        case paragraph
        case heading(level: Int)
        /// `isClosed` is false while the rest is still being written.
        case code(language: String?, isClosed: Bool)
        case table(header: [AttributedString], rows: [[AttributedString]])
        case rule
    }

    /// The mark in front of a list item. Only its first block has one.
    public enum Mark: Hashable, Sendable {
        case bullet
        case number(Int)
    }

    /// Its place in the message, which does not change while the message grows.
    public var id: Int
    public var kind: Kind
    /// With bold, italics, code and links as Foundation marks them. For code, the code.
    public var text: AttributedString
    /// How many lists it is in.
    public var listDepth = 0
    public var mark: Mark?
    public var quoteDepth = 0
}

/// A message that grows. What is finished is parsed once and never again, so the hundredth word costs what the first did;
/// only the last part, which the next word can still change, is parsed each time.
public struct MarkdownDocument: Sendable {
    private var source = ""
    private var finished: [MarkdownBlock] = []
    /// Where the part starts that is not finished, in UTF-8 bytes.
    private var openAt = 0
    private var open: [MarkdownBlock] = []

    public init(_ text: String = "") {
        update(to: text)
    }

    public var blocks: [MarkdownBlock] { finished + open }

    /// Takes the whole text as it is now. When it continues the last one, only the new part is worked on.
    public mutating func update(to text: String) {
        // A carriage return and a line feed are one character in Swift, and no line end to what is below.
        let text = text.utf8.contains(0x0D) ? text.replacing("\r\n", with: "\n") : text
        if text == source { return }
        if !text.utf8.starts(with: source.utf8) { (finished, openAt) = ([], 0) }
        source = text
        let start = text.utf8.index(text.startIndex, offsetBy: openAt)
        let parts = Self.parts(of: text[start...])
        for part in parts.dropLast() {
            finished += Self.blocks(of: part, from: finished.count)
            openAt += part.length
        }
        open = parts.last.map { Self.blocks(of: $0, from: finished.count) } ?? []
    }

    // MARK: Parts

    private enum Part {
        case prose(Substring)
        case code(language: String?, text: String, isClosed: Bool, length: Int)

        var length: Int {
            switch self {
            case .prose(let text): text.utf8.count
            case .code(_, _, _, let length): length
            }
        }
    }

    /// Cuts a text where no later word can change what is before: at fences of code, and at blank lines outside of lists.
    private static func parts(of text: Substring) -> [Part] {
        var parts: [Part] = []
        var proseStart = text.startIndex
        var lineStart = text.startIndex
        var afterBlank = false
        func endProse(at end: String.Index) {
            if proseStart < end { parts.append(.prose(text[proseStart..<end])) }
            proseStart = end
        }
        while lineStart < text.endIndex {
            let lineEnd = text[lineStart...].firstIndex(of: "\n") ?? text.endIndex
            let next = lineEnd < text.endIndex ? text.index(after: lineEnd) : lineEnd
            let line = text[lineStart..<lineEnd]
            if let fence = Fence(line), lineEnd < text.endIndex {
                endProse(at: lineStart)
                let (code, end, isClosed) = fence.body(in: text, from: next)
                parts.append(.code(language: fence.language, text: code, isClosed: isClosed, length: text[lineStart..<end].utf8.count))
                (proseStart, lineStart, afterBlank) = (end, end, false)
                continue
            }
            if line.allSatisfy(\.isWhitespace) {
                afterBlank = true
            } else {
                // Something new at the margin, and no further item of the same list.
                if afterBlank, let first = line.first, !first.isWhitespace, !startsItem(line) || !startsItem(text[proseStart...]) {
                    endProse(at: lineStart)
                }
                afterBlank = false
            }
            lineStart = next
        }
        endProse(at: text.endIndex)
        return parts
    }

    private struct Fence {
        let indent: Int
        let mark: Character
        let count: Int
        let language: String?

        init?(_ line: Substring) {
            let content = line.drop { $0 == " " }
            indent = line.count - content.count
            guard indent <= 3, let mark = content.first, mark == "`" || mark == "~" else { return nil }
            count = content.prefix { $0 == mark }.count
            let info = content.dropFirst(count).trimmingCharacters(in: .whitespaces)
            guard count >= 3, mark == "~" || !info.contains("`") else { return nil }
            self.mark = mark
            language = info.split(whereSeparator: \.isWhitespace).first.map { $0.lowercased() }
        }

        /// The lines up to the fence that closes it, or up to the end.
        func body(in text: Substring, from start: String.Index) -> (code: String, end: String.Index, isClosed: Bool) {
            var code = ""
            var at = start
            while at < text.endIndex {
                let lineEnd = text[at...].firstIndex(of: "\n") ?? text.endIndex
                let next = lineEnd < text.endIndex ? text.index(after: lineEnd) : lineEnd
                let content = text[at..<lineEnd].drop { $0 == " " }
                let closing = content.prefix { $0 == mark }.count
                if closing >= count, content.dropFirst(closing).allSatisfy(\.isWhitespace) {
                    return (code.hasSuffix("\n") ? String(code.dropLast()) : code, next, true)
                }
                var line = text[at..<next]
                for _ in 0..<indent where line.first == " " { line = line.dropFirst() }
                code += line
                at = next
            }
            return (code, text.endIndex, false)
        }
    }

    private static func startsItem(_ line: Substring) -> Bool {
        let digits = line.prefix { $0.isASCII && $0.isNumber }
        let rest = line.dropFirst(digits.count)
        guard let mark = rest.first, rest.dropFirst().first == " " else { return false }
        return digits.isEmpty ? "-*+".contains(mark) : digits.count <= 9 && ".)".contains(mark)
    }

    // MARK: Blocks

    private static func blocks(of part: Part, from id: Int) -> [MarkdownBlock] {
        switch part {
        case .code(let language, let text, let isClosed, _):
            return [MarkdownBlock(id: id, kind: .code(language: language, isClosed: isClosed), text: AttributedString(text))]
        case .prose(let text):
            var blocks = parse(String(text))
            for index in blocks.indices { blocks[index].id = id + index }
            return blocks
        }
    }

    private static func parse(_ text: String) -> [MarkdownBlock] {
        if text.allSatisfy(\.isWhitespace) { return [] }
        let options = AttributedString.MarkdownParsingOptions(
            allowsExtendedAttributes: false, interpretedSyntax: .full, failurePolicy: .returnPartiallyParsedIfPossible)
        guard let parsed = try? AttributedString(markdown: text, options: options) else {
            return [MarkdownBlock(id: 0, kind: .paragraph, text: AttributedString(text))]
        }
        var reader = IntentReader()
        for (intent, range) in parsed.runs[\.presentationIntent] { reader.take(intent, AttributedString(parsed[range])) }
        return reader.blocks
    }
}

/// Foundation says of each stretch of text which blocks it is in, innermost first. This puts the blocks together again.
private struct IntentReader {
    private(set) var blocks: [MarkdownBlock] = []
    private var lastLeaf: Int?
    private var lastItem: Int?
    private var table: (identity: Int, header: [AttributedString], rows: [Int: [Int: AttributedString]])?

    mutating func take(_ intent: PresentationIntent?, _ text: AttributedString) {
        var text = text
        text.presentationIntent = nil
        let parts = intent?.components ?? []
        if let place = tablePlace(parts) {
            takeCell(place, text)
            return
        }
        table = nil
        let leaf = parts.first?.identity
        if let leaf, leaf == lastLeaf, !blocks.isEmpty {
            blocks[blocks.count - 1].text += text
            return
        }
        lastLeaf = leaf
        var block = MarkdownBlock(id: 0, kind: .paragraph, text: text)
        var item: (identity: Int, ordinal: Int)?
        var isOrdered: Bool?
        for part in parts {
            switch part.kind {
            case .header(let level): block.kind = .heading(level: level)
            case .codeBlock(let language): block.kind = .code(language: language?.lowercased(), isClosed: true)
            case .thematicBreak: (block.kind, block.text) = (.rule, AttributedString())
            case .blockQuote: block.quoteDepth += 1
            case .orderedList:
                block.listDepth += 1
                isOrdered = isOrdered ?? true
            case .unorderedList:
                block.listDepth += 1
                isOrdered = isOrdered ?? false
            case .listItem(let ordinal): item = item ?? (part.identity, ordinal)
            default: break
            }
        }
        if let item, item.identity != lastItem {
            block.mark = isOrdered == true ? .number(item.ordinal) : .bullet
            lastItem = item.identity
        }
        blocks.append(block)
    }

    private func tablePlace(_ parts: [PresentationIntent.IntentType]) -> (table: Int, row: Int?, column: Int)? {
        var (identity, row, column): (Int?, Int?, Int?) = (nil, nil, nil)
        for part in parts {
            switch part.kind {
            case .table: identity = part.identity
            case .tableRow(let index): row = index
            case .tableCell(let index): column = index
            default: break
            }
        }
        guard let identity, let column else { return nil }
        return (identity, row, column)
    }

    private mutating func takeCell(_ place: (table: Int, row: Int?, column: Int), _ text: AttributedString) {
        if table?.identity != place.table {
            table = (place.table, [], [:])
            lastLeaf = nil
            blocks.append(MarkdownBlock(id: 0, kind: .table(header: [], rows: []), text: AttributedString()))
        }
        guard var now = table else { return }
        if let row = place.row {
            now.rows[row, default: [:]][place.column, default: AttributedString()] += text
        } else {
            while now.header.count <= place.column { now.header.append(AttributedString()) }
            now.header[place.column] += text
        }
        table = now
        let width = max(now.header.count, (now.rows.values.flatMap(\.keys).max() ?? -1) + 1)
        // Foundation leaves empty cells out.
        let rows = now.rows.sorted { $0.key < $1.key }.map { _, cells in (0..<width).map { cells[$0] ?? AttributedString() } }
        let header = now.header + Array(repeating: AttributedString(), count: width - now.header.count)
        blocks[blocks.count - 1].kind = .table(header: header, rows: rows)
    }
}
