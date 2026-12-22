import Foundation

/// What the head of an answer promises (decision record 0014, "What the phone makes of an answer"). It proves nothing. The carrier
/// looks at it before it takes a body, so that nobody who has shown nothing yet fills the phone's memory, and whoever checks the
/// proof looks at it again.
enum AnswerHead: Hashable, Sendable, KeptFromLogs {
    /// All three headers are there, each once and of its form.
    case answer(door: String, number: String, proof: String)
    /// None of them is there, and the request asked for a stream. Its first event has to be its proof.
    case stream
    /// Not of a computer that this phone knows. Its status is all that can be told of it.
    case no

    init(_ response: HTTPURLResponse, toStream: Bool, largest: Int = ProofLimit.sealedAnswer) {
        self = .no
        // URLSession unpacks a compressed body by itself and leaves this header.
        guard response.value(forHTTPHeaderField: "Content-Encoding") == nil else { return }
        // A header that came twice reads as one with a comma, which none of the forms has.
        let values = [ProofHeader.door, .answerNumber, .proof].map { response.value(forHTTPHeaderField: $0.rawValue) }
        if toStream, response.statusCode == 200, values.allSatisfy({ $0 == nil }) {
            self = .stream
        } else if (200...299).contains(response.statusCode) || (400...599).contains(response.statusCode),
            let door = values[0], let number = values[1], let proof = values[2],
            ProofForm.isBytes(door, 16), ProofForm.isBytes(number, 16), ProofForm.isBytes(proof, 64),
            response.expectedContentLength <= Int64(largest)
        {
            self = .answer(door: door, number: number, proof: proof)
        }
    }
}
