/// Finds the few things in code that are worth a colour. It knows no grammar: comments, strings, numbers, and the words of a
/// language. One pass, whatever the text.
public enum CodeColor {
    public enum Kind: Hashable, Sendable { case comment, string, number, keyword, type }

    public struct Span: Hashable, Sendable {
        public var range: Range<String.Index>
        public var kind: Kind
    }

    /// Longer code stays without colours.
    static let limit = 200_000

    /// Nothing for a language that is not known.
    public static func spans(in code: String, language: String?) -> [Span] {
        guard let rules = language.flatMap({ Rules.named[$0] }), code.utf8.count <= limit else { return [] }
        var spans: [Span] = []
        var at = code.startIndex
        while at < code.endIndex {
            let rest = code[at...]
            let character = code[at]
            if let mark = rules.lineComments.first(where: { rest.hasPrefix($0) }), isCommentStart(mark, in: code, at: at) {
                let end = rest.firstIndex(where: \.isNewline) ?? code.endIndex
                spans.append(Span(range: at..<end, kind: .comment))
                at = end
            } else if let (opening, closing) = rules.blockComment, rest.hasPrefix(opening) {
                let end = code[code.index(at, offsetBy: opening.count)...].firstRange(of: closing)?.upperBound ?? code.endIndex
                spans.append(Span(range: at..<end, kind: .comment))
                at = end
            } else if rules.quotes.contains(character) {
                let end = stringEnd(in: code, from: at, quote: character, rules: rules)
                spans.append(Span(range: at..<end, kind: .string))
                at = end
            } else if character.isLetter || character == "_" || character == "@" || character == "$" {
                let end = rest.dropFirst().firstIndex { !($0.isLetter || $0.isNumber || $0 == "_") } ?? code.endIndex
                let word = code[at..<end]
                if rules.keywords.contains(String(word)) {
                    spans.append(Span(range: at..<end, kind: .keyword))
                } else if rules.hasTypes, character.isUppercase, word.contains(where: \.isLowercase) {
                    spans.append(Span(range: at..<end, kind: .type))
                }
                at = end
            } else if character.isASCII, character.isNumber {
                let end = rest.firstIndex { !($0.isASCII && ($0.isLetter || $0.isNumber || $0 == "." || $0 == "_")) } ?? code.endIndex
                spans.append(Span(range: at..<end, kind: .number))
                at = end
            } else {
                at = code.index(after: at)
            }
        }
        return spans
    }

    /// In a shell `#` starts a comment only after white space: `$#` and `a#b` are something else.
    private static func isCommentStart(_ mark: String, in code: String, at index: String.Index) -> Bool {
        mark != "#" || index == code.startIndex || code[code.index(before: index)].isWhitespace
    }

    private static func stringEnd(in code: String, from start: String.Index, quote: Character, rules: Rules) -> String.Index {
        let triple = String(repeating: quote, count: 3)
        if rules.hasTripleQuotes, code[start...].hasPrefix(triple) {
            return code[code.index(start, offsetBy: 3)...].firstRange(of: triple)?.upperBound ?? code.endIndex
        }
        var at = code.index(after: start)
        while at < code.endIndex {
            let character = code[at]
            if character == "\\" {
                at = code.index(after: at)
                if at < code.endIndex { at = code.index(after: at) }
                continue
            }
            if character == quote { return code.index(after: at) }
            // A quote that does not close is an apostrophe, or the line is not finished yet.
            if character.isNewline, quote != "`" { return at }
            at = code.index(after: at)
        }
        return code.endIndex
    }

    private struct Rules {
        var lineComments: [String] = ["//"]
        var blockComment: (String, String)? = ("/*", "*/")
        var quotes: Set<Character> = ["\"", "'"]
        var hasTripleQuotes = false
        var hasTypes = true
        var keywords: Set<String>

        static let named: [String: Rules] = {
            func words(_ text: String) -> Set<String> { Set(text.split(separator: " ").map(String.init)) }
            let swift = Rules(
                quotes: ["\""], hasTripleQuotes: true,
                keywords: words(
                    "actor any as async await break case catch class continue default defer do else enum extension false fileprivate final for func guard if import in init inout internal is let mutating nil nonisolated private protocol public rethrows return self Self some static struct super switch throw throws true try typealias var where while"
                ))
            let script = Rules(
                quotes: ["\"", "'", "`"],
                keywords: words(
                    "abstract any as async await boolean break case catch class const continue declare default delete do else enum export extends false finally for from function get if implements import in instanceof interface keyof let new null number of private protected public readonly return satisfies set static string super switch this throw true try type typeof undefined unknown var void while yield"
                ))
            let python = Rules(
                lineComments: ["#"], blockComment: nil, hasTripleQuotes: true,
                keywords: words(
                    "False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda match nonlocal not or pass raise return self try while with yield"
                ))
            let shell = Rules(
                lineComments: ["#"], blockComment: nil, hasTypes: false,
                keywords: words(
                    "break case cd continue do done echo elif else esac eval exec exit export false fi for function if in local read return set shift source sudo then trap true unset until while"
                ))
            let c = Rules(
                keywords: words(
                    "auto bool break case catch char class const constexpr continue default delete do double else enum extern false final float for func goto go if import inline int interface long map namespace new nil nullptr null override package private protected public range register return select short signed sizeof static string struct super switch template this throw throws true try type typedef union unsigned using var virtual void volatile while chan defer"
                ))
            let rust = Rules(
                quotes: ["\""],
                keywords: words(
                    "as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while"
                ))
            let json = Rules(lineComments: [], blockComment: nil, quotes: ["\""], hasTypes: false, keywords: ["true", "false", "null"])
            let yaml = Rules(lineComments: ["#"], blockComment: nil, hasTypes: false, keywords: ["true", "false", "null", "yes", "no"])
            let sql = Rules(
                lineComments: ["--"], hasTypes: false,
                keywords: words(
                    "add all alter and as asc begin between by case commit create delete desc distinct drop else end exists from group having in index inner insert into is join key left like limit not null on or order outer primary references rollback select set table then union unique update values when where ADD ALL ALTER AND AS ASC BEGIN BETWEEN BY CASE COMMIT CREATE DELETE DESC DISTINCT DROP ELSE END EXISTS FROM GROUP HAVING IN INDEX INNER INSERT INTO IS JOIN KEY LEFT LIKE LIMIT NOT NULL ON OR ORDER OUTER PRIMARY REFERENCES ROLLBACK SELECT SET TABLE THEN UNION UNIQUE UPDATE VALUES WHEN WHERE"
                ))
            return [
                "swift": swift, "ts": script, "tsx": script, "typescript": script, "js": script, "jsx": script, "javascript": script,
                "py": python, "python": python, "sh": shell, "bash": shell, "zsh": shell, "shell": shell, "console": shell,
                "c": c, "h": c, "cpp": c, "c++": c, "java": c, "kotlin": c, "cs": c, "csharp": c, "go": c, "rust": rust, "rs": rust,
                "json": json, "jsonc": json, "yaml": yaml, "yml": yaml, "toml": yaml, "sql": sql,
            ]
        }()
    }
}
