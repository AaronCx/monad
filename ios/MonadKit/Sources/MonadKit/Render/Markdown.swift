import Foundation

/// One block of a message, ready to be laid out.
public struct MarkdownBlock: Hashable, Sendable, Identifiable {
    public enum Kind: Hashable, Sendable {
        case paragraph
        case heading(level: Int)
        /// `isClosed` is false while the rest is still being written.
        case code(language: String?, isClosed: Bool)
        /// A row ends with its last cell that has something in it, so it can be shorter than the header, and longer.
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
/// only the last part, which the next word can still change, is parsed each time. A part is a paragraph with what belongs to
/// it, an item of a list, or a block of code, and never longer than `longest`.
///
/// The text is always cut at the same places, so a message that grew is the same as one that came at once.
public struct MarkdownDocument: Sendable {
    /// Bytes. No one writes a paragraph like this, and a hostile one costs no more than this with every word.
    static let longest = 8000
    /// How much further a line has to go on before it is cut.
    private static let longestRest = 200

    private var source = ""
    private var finished: [MarkdownBlock] = []
    /// The number of the last finished item of a list that can go on.
    private var number: ListNumber?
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
        if !text.utf8.starts(with: source.utf8) { (finished, openAt, number) = ([], 0, nil) }
        source = text
        let start = text.utf8.index(text.startIndex, offsetBy: openAt)
        let parts = Self.parts(of: text[start...])
        for part in parts.dropLast() {
            finished += Self.blocks(of: part, from: finished.count, after: &number)
            openAt += part.length
        }
        var last = number
        open = parts.last.map { Self.blocks(of: $0, from: finished.count, after: &last) } ?? []
    }

    // MARK: Parts

    private enum Part {
        case prose(Substring)
        case code(language: String?, text: String, isClosed: Bool, isInList: Bool, length: Int)

        var length: Int {
            switch self {
            case .prose(let text): text.utf8.count
            case .code(_, _, _, _, let length): length
            }
        }
    }

    /// Cuts a text where no later word can change what is before: at fences of code, at what comes to the margin after a blank
    /// line, and at the items of a list.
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
            if text.utf8.distance(from: proseStart, to: lineStart) >= longest { endProse(at: lineStart) }
            let lineEnd = text.utf8[lineStart...].firstIndex(of: 0x0A) ?? text.endIndex
            let next = lineEnd < text.endIndex ? text.utf8.index(after: lineEnd) : lineEnd
            let line = text[lineStart..<lineEnd]
            if let fence = Fence(line), lineEnd < text.endIndex {
                endProse(at: lineStart)
                let (code, end, isClosed) = fence.body(in: text, from: next)
                parts.append(
                    .code(language: fence.language, text: code, isClosed: isClosed, isInList: fence.indent > 0, length: text[lineStart..<end].utf8.count))
                (proseStart, lineStart, afterBlank) = (end, end, false)
                continue
            }
            let item = ListNumber.mark(of: line)
            if let item, let fence = Fence(line.dropFirst(item.width)), lineEnd < text.endIndex {
                // Code that begins beside the mark of an item. What closes it opens nothing.
                if afterBlank || startsItem(text[proseStart...]) { endProse(at: lineStart) }
                (lineStart, afterBlank) = (fence.body(in: text, from: next).end, false)
                continue
            }
            if line.allSatisfy(\.isWhitespace) {
                afterBlank = true
            } else {
                let isAtMargin = line.first.map { !$0.isWhitespace } ?? false
                if isAtMargin, afterBlank || item != nil && startsItem(text[proseStart...]) { endProse(at: lineStart) }
                afterBlank = false
            }
            if let cut = cut(text, from: proseStart, line: lineStart..<lineEnd) {
                endProse(at: cut)
                (lineStart, afterBlank) = (cut, false)
                continue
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
            // A longer line can be cut before its end is known, and then it opens nothing.
            guard line.utf8.count <= MarkdownDocument.longestRest else { return nil }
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

    /// Where a part has to end within a line that is too long: after a space, or else anywhere.
    private static func cut(_ text: Substring, from start: String.Index, line: Range<String.Index>) -> String.Index? {
        let bytes = text.utf8
        guard let least = bytes.index(start, offsetBy: longest, limitedBy: line.upperBound), least > line.lowerBound,
            let most = bytes.index(least, offsetBy: longestRest, limitedBy: line.upperBound)
        else { return nil }
        if let space = bytes[least..<most].firstIndex(of: 0x20) { return bytes.index(after: space) }
        // Not within a letter. There is one that begins here, because the text goes on for longer than any letter has bytes.
        return bytes[least..<most].firstIndex { $0 & 0xC0 != 0x80 }
    }

    /// The number in front of an item, and what is between it and the text.
    private struct ListNumber {
        var value: Int
        var delimiter: Character

        /// How wide the mark of an item is, with its space. Nil when the line is no item at the margin.
        static func mark(of line: Substring) -> (number: ListNumber?, width: Int)? {
            let digits = line.prefix { $0.isASCII && $0.isNumber }
            let rest = line.dropFirst(digits.count)
            guard let mark = rest.first, rest.dropFirst().first == " " else { return nil }
            if digits.isEmpty { return "-*+".contains(mark) ? (nil, 2) : nil }
            guard digits.count <= 9, ".)".contains(mark), let value = Int(digits) else { return nil }
            return (ListNumber(value: value, delimiter: mark), digits.count + 2)
        }
    }

    private static func startsItem(_ text: Substring) -> Bool { ListNumber.mark(of: text) != nil }

    // MARK: Blocks

    private static func blocks(of part: Part, from id: Int, after number: inout ListNumber?) -> [MarkdownBlock] {
        switch part {
        case .code(let language, let text, let isClosed, let isInList, _):
            if !isInList { number = nil }
            return [MarkdownBlock(id: id, kind: .code(language: language, isClosed: isClosed), text: AttributedString(text))]
        case .prose(let text):
            var blocks = parse(String(text))
            for index in blocks.indices { blocks[index].id = id + index }
            // The items of a list count on from its first, whatever is written in front of them.
            var own = ListNumber.mark(of: text)?.number
            if let last = number, own?.delimiter == last.delimiter { own?.value = last.value + 1 }
            if let own, blocks.first?.listDepth == 1, case .number = blocks.first?.mark { blocks[0].mark = .number(own.value) }
            number = own
            return blocks
        }
    }

    private static func parse(_ text: String) -> [MarkdownBlock] {
        if text.allSatisfy(\.isWhitespace) { return [] }
        // These turn around what comes after them, as far as the paragraph goes, and have no other use.
        let text = String(String.UnicodeScalarView(text.unicodeScalars.filter { $0 != "\u{202D}" && $0 != "\u{202E}" }))
        let options = AttributedString.MarkdownParsingOptions(
            allowsExtendedAttributes: false, interpretedSyntax: .full, failurePolicy: .returnPartiallyParsedIfPossible)
        let raw = [MarkdownBlock(id: 0, kind: .paragraph, text: AttributedString(text))]
        guard var parsed = try? AttributedString(markdown: text, options: options) else { return raw }
        Self.nameHosts(in: &parsed)
        var reader = IntentReader()
        for (intent, range) in parsed.runs[\.presentationIntent] { reader.take(intent, AttributedString(parsed[range])) }
        let blocks = reader.finish()
        // A text of nothing but the targets of links shows nothing.
        return blocks.isEmpty ? raw : blocks
    }

    /// A link leads to the web or nowhere, and says where, unless its text does.
    private static func nameHosts(in text: inout AttributedString) {
        for (link, _, range) in text.runs[\.link, \.presentationIntent].reversed() {
            guard let link else { continue }
            guard let scheme = link.scheme?.lowercased(), ["http", "https"].contains(scheme), var host = link.host(percentEncoded: true)?.lowercased(),
                !host.isEmpty
            else {
                text[range].link = nil
                continue
            }
            if let port = link.port { host += ":\(port)" }
            var said = String(text[range].characters).lowercased()
            for prefix in ["https://", "http://"] where said.hasPrefix(prefix) { said.removeFirst(prefix.count) }
            if said == host || ["/", "?", "#"].contains(where: { said.hasPrefix(host + $0) }) { continue }
            var name = AttributedString(" (\(host))")
            name.presentationIntent = text[range].runs.last?.presentationIntent
            text.insert(name, at: range.upperBound)
        }
    }
}

/// Foundation says of each stretch of text which blocks it is in, innermost first. This puts the blocks together again.
private struct IntentReader {
    private var blocks: [MarkdownBlock] = []
    private var lastLeaf: Int?
    private var lastItem: Int?
    private var table: (identity: Int, header: [Int: AttributedString], rows: [Int: [Int: AttributedString]])?

    mutating func take(_ intent: PresentationIntent?, _ text: AttributedString) {
        var text = text
        text.presentationIntent = nil
        let parts = intent?.components ?? []
        if let place = tablePlace(parts) {
            takeCell(place, text)
            return
        }
        endTable()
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
            endTable()
            table = (place.table, [:], [:])
            lastLeaf = nil
        }
        if let row = place.row {
            table?.rows[row, default: [:]][place.column, default: AttributedString()] += text
        } else {
            table?.header[place.column, default: AttributedString()] += text
        }
    }

    /// Puts the table together, once, when all of it is here. Foundation leaves empty cells out, and so do the ends of rows
    /// here: a table of a few letters could have a hundred thousand of them.
    private mutating func endTable() {
        guard let table else { return }
        func whole(_ cells: [Int: AttributedString]) -> [AttributedString] {
            (0..<((cells.keys.max() ?? -1) + 1)).map { cells[$0] ?? AttributedString() }
        }
        let rows = table.rows.sorted { $0.key < $1.key }.map { whole($0.value) }
        blocks.append(MarkdownBlock(id: 0, kind: .table(header: whole(table.header), rows: rows), text: AttributedString()))
        self.table = nil
    }

    mutating func finish() -> [MarkdownBlock] {
        endTable()
        return blocks
    }
}
