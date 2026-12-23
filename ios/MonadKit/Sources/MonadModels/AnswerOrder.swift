/// Several questions about the same thing can be under way at once, and the answer to an earlier one can come last.
struct AnswerOrder {
    private var asked = 0
    /// The answers to this one and to those before it are of no use any more.
    private var last = 0

    /// The number of a question that goes out now.
    mutating func ask() -> Int {
        asked += 1
        return asked
    }

    func isNewest(_ question: Int) -> Bool { question == asked }

    /// Whether its answer is newer than all that came.
    mutating func takes(_ question: Int) -> Bool {
        guard question > last else { return false }
        last = question
        return true
    }

    /// The thing itself is being changed, and what was asked before says how it was.
    mutating func drop() { last = asked }
}
