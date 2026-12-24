import MonadKit

/// What the log of a computer says of its messages. It is read back from the end, page by page.
struct MessageLog {
    /// Of each id the newest one that went out.
    private var numbers: [String: Int64] = [:]
    /// The ends of those that the agent did not get.
    private var ends: [Int64: LogEvent] = [:]
    /// The last message of all.
    private(set) var newest: Int64 = 0

    mutating func take(_ page: EventPage) {
        for event in page.events {
            if let message = event.notSent { ends[message] = event }
            guard event.kind == .prompt else { continue }
            newest = max(newest, event.seq)
            if let id = Self.id(of: event) { numbers[id] = max(numbers[id] ?? 0, event.seq) }
        }
    }

    /// One that was written at the computer can have none.
    static func id(of prompt: LogEvent) -> String? { prompt.payload["_meta"]?["monad.sh/promptId"]?.string }

    func number(of id: String) -> Int64? { numbers[id] }

    /// Where the log says that the agent did not get it.
    func end(of message: Int64) -> LogEvent? { ends[message] }

    /// The last one that went out in the place of this one, from any phone, or in the place of that. This one itself where there is none.
    func last(insteadOf message: Int64) -> Int64 {
        var last = message
        while let next = numbers[LostMessage.id(insteadOf: last)], next > last { last = next }
        return last
    }
}
