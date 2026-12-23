/// Several questions about the same thing can be under way at once, and the answer to an earlier one can come last.
struct AnswerOrder {
    private var asked = 0
    /// The newest one that has an answer.
    private var answered = 0

    /// The number of a question that goes out now.
    mutating func ask() -> Int {
        asked += 1
        return asked
    }

    /// Whether its answer is newer than all that came.
    mutating func takes(_ question: Int) -> Bool {
        guard question > answered else { return false }
        answered = question
        return true
    }
}
