/// What VoiceOver says by itself. While the lock or the cover of the app is up nothing is said: it would read out what both are there to hide. When
/// they are gone it says what holds by then.
@MainActor public final class Voice {
    private let speak: (_ words: String, _ isUrgent: Bool) -> Void
    private var waiting: [(words: () -> String?, isUrgent: Bool)] = []
    public var isCovered = false {
        didSet { if !isCovered { sayWhatWaited() } }
    }

    public init(_ speak: @escaping (_ words: String, _ isUrgent: Bool) -> Void) { self.speak = speak }

    /// `words` are asked for when they can be said, and nil says nothing.
    public func say(isUrgent: Bool = true, _ words: @escaping () -> String?) {
        waiting.append((words, isUrgent))
        if !isCovered { sayWhatWaited() }
    }

    /// In one piece, or one part would cut the other off.
    private func sayWhatWaited() {
        let all = waiting
        waiting = []
        var said: [String] = []
        for words in all.compactMap({ $0.words() }) where !said.contains(words) { said.append(words) }
        if !said.isEmpty { speak(said.joined(separator: "\n"), all.contains(where: \.isUrgent)) }
    }
}
