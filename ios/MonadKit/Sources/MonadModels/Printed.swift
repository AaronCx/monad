import MonadKit

/// What a command printed, and what the app says of it.
public enum Printed {
    public static let title = "Output"
    public static let above = "Show the lines above"
    public static let onlyTheEnd = "Show only the end"
    public static let isCut = "The middle is left out here. The computer has more of it."

    /// Its lines, as `Exact.shown` writes them. A lone carriage return ends one too: a terminal draws the next over it, and here nothing is hidden.
    static func lines(_ output: String, fromTheLeft: Bool = true) -> [String] {
        var text = String.UnicodeScalarView(), before: Unicode.Scalar?
        // By scalars, because for Swift "\r\n" is one character.
        for scalar in output.unicodeScalars {
            if scalar == "\r" { text.append("\n") } else if scalar != "\n" || before != "\r" { text.append(scalar) }
            before = scalar
        }
        let lines = Exact.lines(Exact.shown(String(text), fromTheLeft: fromTheLeft))
        return lines.last?.isEmpty == true ? lines.dropLast() : lines
    }

    /// Under it, where it may not be all. Nil where the end of the command brought it.
    public static func note(on call: ToolCall) -> String? {
        guard call.isPieces == true else { return nil }
        if call.isOver { return "This may not be all that it printed." }
        // One that failed in its sandbox asks again under the same id. Nothing runs until somebody answers.
        return "This is what came so far." + (call.restIsLater == true && !call.isAsking ? " The rest comes when the command has ended." : "")
    }
}
