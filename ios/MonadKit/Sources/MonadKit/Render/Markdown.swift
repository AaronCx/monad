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
    /// How much further a line has to go on before it is cut. One that opens a block of code is never longer.
    private static let longestRest = 2000

    private var source = ""
    private var finished: [MarkdownBlock] = []
    /// What the last finished part leaves for the next one.
    private var carried = Carried()

    private struct Carried {
        /// The number of the last item of a list that can go on.
        var number: ListNumber?
        /// The first two lines of a table that was cut because it is long.
        var table: Substring?
    }
    /// Where the part starts that is not finished, in UTF-8 bytes.
    private var openAt = 0
    private var open: [MarkdownBlock] = []

    public init(_ text: String = "") {
        update(to: text)
    }

    public var blocks: [MarkdownBlock] { finished + open }

    /// The words without the marks, in one line: for a list, and for a text that was cut somewhere.
    public var plain: String {
        let words = blocks.map { block in
            if case .table(let header, let rows) = block.kind {
                ([header] + rows).joined().map { String($0.characters) }.joined(separator: " ")
            } else {
                String(block.text.characters)
            }
        }
        // What was cut has marks that nothing closes.
        return words.joined(separator: " ").replacing("**", with: "").replacing("`", with: "").split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }

    /// Takes the whole text as it is now. When it continues the last one, only the new part is worked on.
    public mutating func update(to text: String) {
        // A carriage return and a line feed are one character in Swift, and no line end to what is below.
        let text = text.utf8.contains(0x0D) ? text.replacing("\r\n", with: "\n") : text
        if text == source { return }
        if !text.utf8.starts(with: source.utf8) { (finished, openAt, carried) = ([], 0, Carried()) }
        source = text
        let start = text.utf8.index(text.startIndex, offsetBy: openAt)
        let parts = Self.parts(of: text[start...], after: carried.table)
        for part in parts.dropLast() {
            finished += Self.blocks(of: part, from: finished.count, after: &carried.number, table: carried.table)
            if case .prose(_, let goesOn) = part { carried.table = goesOn } else { carried.table = nil }
            openAt += part.length
        }
        var last = carried.number
        open = parts.last.map { Self.blocks(of: $0, from: finished.count, after: &last, table: carried.table) } ?? []
    }

    // MARK: Parts

    private enum Part {
        /// `table`: the head of the table that goes on in the next part.
        case prose(Substring, table: Substring?)
        /// `item`: the mark of a list that it begins beside, with its number.
        case code(language: String?, text: String, isClosed: Bool, isInList: Bool, item: (number: ListNumber?, width: Int)?, length: Int)

        var length: Int {
            switch self {
            case .prose(let text, _): text.utf8.count
            case .code(_, _, _, _, _, let length): length
            }
        }
    }

    /// Cuts a text where no later word can change what is before: at fences of code, at what comes to the margin after a blank
    /// line, and at the items of a list.
    private static func parts(of text: Substring, after table: Substring?) -> [Part] {
        var parts: [Part] = []
        var proseStart = text.startIndex
        var lineStart = text.startIndex
        var afterBlank = false
        var head = table
        func endProse(at end: String.Index, isCut: Bool = false) {
            if proseStart < end {
                let part = text[proseStart..<end]
                head = isCut ? tableHead(atEndOf: part, after: head) : nil
                parts.append(.prose(part, table: head))
            }
            proseStart = end
        }
        while lineStart < text.endIndex {
            if text.utf8.distance(from: proseStart, to: lineStart) >= longest { endProse(at: lineStart, isCut: true) }
            let lineEnd = text.utf8[lineStart...].firstIndex(of: 0x0A) ?? text.endIndex
            let next = lineEnd < text.endIndex ? text.utf8.index(after: lineEnd) : lineEnd
            let line = text[lineStart..<lineEnd]
            if let fence = Fence(line), lineEnd < text.endIndex {
                endProse(at: lineStart)
                let (code, end, isClosed) = fence.body(in: text, from: next)
                parts.append(
                    .code(
                        language: fence.language, text: code, isClosed: isClosed, isInList: fence.indent > 0, item: nil, length: text[lineStart..<end].utf8.count))
                (proseStart, lineStart, afterBlank, head) = (end, end, false, nil)
                continue
            }
            let item = ListNumber.mark(of: line)
            if let item, var fence = Fence(line.dropFirst(item.width)), lineEnd < text.endIndex {
                // Code that begins beside the mark of an item. What closes it opens nothing.
                endProse(at: lineStart)
                fence.indent += item.width
                let (code, end, isClosed) = fence.body(in: text, from: next)
                parts.append(
                    .code(language: fence.language, text: code, isClosed: isClosed, isInList: true, item: item, length: text[lineStart..<end].utf8.count))
                (proseStart, lineStart, afterBlank, head) = (end, end, false, nil)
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

    /// The first two lines of the table that a part ends in, if it does.
    private static func tableHead(atEndOf part: Substring, after head: Substring?) -> Substring? {
        let lines = part.split(separator: "\n", omittingEmptySubsequences: false).dropLast()
        func isRule(_ line: Substring) -> Bool { line.contains("-") && line.allSatisfy { "|-: ".contains($0) } }
        guard lines.allSatisfy({ $0.utf8.count < longestRest }) else { return nil }
        let rows = lines.reversed().prefix { $0.contains("|") }.reversed()
        for (first, second) in zip(rows, rows.dropFirst()) where !isRule(first) && isRule(second) {
            return part[first.startIndex..<part.utf8.index(after: second.endIndex)]
        }
        return rows.count == lines.count ? head : nil
    }

    private struct Fence {
        /// How many spaces of each line are not of the code.
        var indent: Int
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
            // In bytes: an open block is read again with every word.
            let bytes = text.utf8
            let mark = self.mark.asciiValue ?? 0
            var code: [UInt8] = []
            code.reserveCapacity(bytes.distance(from: start, to: bytes.endIndex))
            var at = start
            while at < bytes.endIndex {
                let lineEnd = bytes[at...].firstIndex(of: 0x0A) ?? bytes.endIndex
                let next = lineEnd < bytes.endIndex ? bytes.index(after: lineEnd) : lineEnd
                let content = bytes[at..<lineEnd].drop { $0 == 0x20 }
                if content.first == mark {
                    let closing = content.prefix { $0 == mark }.count
                    if closing >= count, content.dropFirst(closing).allSatisfy({ $0 == 0x20 || $0 == 0x09 }) {
                        if code.last == 0x0A { code.removeLast() }
                        return (String(decoding: code, as: UTF8.self), next, true)
                    }
                }
                var line = bytes[at..<next]
                for _ in 0..<indent where line.first == 0x20 { line = line.dropFirst() }
                code += line
                at = next
            }
            return (String(decoding: code, as: UTF8.self), bytes.endIndex, false)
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

    private static func blocks(of part: Part, from id: Int, after number: inout ListNumber?, table: Substring?) -> [MarkdownBlock] {
        switch part {
        case .code(let language, let text, let isClosed, let isInList, let item, _):
            var block = MarkdownBlock(id: id, kind: .code(language: language, isClosed: isClosed), text: AttributedString(text))
            if let item {
                number = count(item.number, after: number)
                block.listDepth = 1
                block.mark = number.map { .number($0.value) } ?? .bullet
            } else if !isInList {
                number = nil
            }
            return [block]
        case .prose(let text, _):
            // What comes first in a long table is said again above its next part.
            let goesOn = text.prefix { $0 != "\n" }.contains("|")
            var blocks = parse((goesOn ? table.map(String.init) ?? "" : "") + text)
            for index in blocks.indices { blocks[index].id = id + index }
            // The items of a list count on from its first, whatever is written in front of them.
            let own = count(ListNumber.mark(of: text)?.number, after: number)
            if let own, blocks.first?.listDepth == 1, case .number = blocks.first?.mark { blocks[0].mark = .number(own.value) }
            number = own
            return blocks
        }
    }

    private static func count(_ own: ListNumber?, after last: ListNumber?) -> ListNumber? {
        guard let own, let last, own.delimiter == last.delimiter else { return own }
        return ListNumber(value: last.value + 1, delimiter: own.delimiter)
    }

    /// The target of a link, written by itself, would be taken in and never shown: `[a]: https://example.com "any words"`.
    /// So it is no target but text.
    private static func showingTargets(_ text: String) -> String {
        guard text.utf8.contains(0x5B), text.contains("]:") else { return text }
        let bytes = Array(text.utf8)
        var out: [UInt8] = []
        var isAtStart = true
        for (index, byte) in bytes.enumerated() {
            if byte == 0x0A {
                isAtStart = true
            } else if isAtStart, byte == 0x5B {
                isAtStart = false
                // A label has no more than 999 letters.
                var end = index + 1
                while end < min(bytes.count, index + 4000), bytes[end] != 0x5D { end += bytes[end] == 0x5C ? 2 : 1 }
                if end + 1 < bytes.count, bytes[end] == 0x5D, bytes[end + 1] == 0x3A { out.append(0x5C) }
            } else if isAtStart, !" \t>-*+.)0123456789".utf8.contains(byte) {
                isAtStart = false
            }
            out.append(byte)
        }
        return String(decoding: out, as: UTF8.self)
    }

    private static func parse(_ text: String) -> [MarkdownBlock] {
        if text.allSatisfy(\.isWhitespace) { return [] }
        // These turn around what comes after them, as far as the paragraph goes, and have no other use.
        let text = String(String.UnicodeScalarView(text.unicodeScalars.filter { $0 != "\u{202D}" && $0 != "\u{202E}" }))
        let options = AttributedString.MarkdownParsingOptions(
            allowsExtendedAttributes: false, interpretedSyntax: .full, failurePolicy: .returnPartiallyParsedIfPossible)
        let raw = [MarkdownBlock(id: 0, kind: .paragraph, text: AttributedString(text))]
        guard var parsed = try? AttributedString(markdown: showingTargets(text), options: options) else { return raw }
        Self.nameHosts(in: &parsed)
        var reader = IntentReader()
        for (intent, range) in parsed.runs[\.presentationIntent] { reader.take(intent, AttributedString(parsed[range])) }
        let blocks = reader.finish()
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
