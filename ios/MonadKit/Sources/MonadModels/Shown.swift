import Observation

/// What stands where a person chooses. It stays as it was when they began, until that is over, so that no row moves away from under a finger.
@Observable @MainActor final class Shown<Value> {
    /// Nil while nobody chooses, and then the newest is shown.
    private(set) var frozen: Value?
    /// Ends the choosing.
    @ObservationIgnored private var quiet: Task<Void, Never>?
    @ObservationIgnored private let pause: @Sendable (Duration) async -> Void

    init(pause: @escaping @Sendable (Duration) async -> Void) { self.pause = pause }

    /// A touch, a scroll, or VoiceOver on something that can be chosen. It is over 5 s after the last of these. `stays`: it goes on until the next
    /// call, as while VoiceOver is there. `isOver` is called only when it ends by itself.
    func touched(_ newest: @autoclosure () -> Value, stays: Bool = false, isOver: @escaping @MainActor () -> Void = {}) {
        // A scroll says it again and again, and nothing is drawn anew for that.
        if frozen == nil { frozen = newest() }
        quiet?.cancel()
        quiet = stays ? nil : Task { [weak self, pause] in
            await pause(.seconds(5))
            guard !Task.isCancelled, let self else { return }
            end()
            isOver()
        }
    }

    /// For what has to be seen at once all the same. It stands there as long as before.
    func renew(_ change: (inout Value) -> Void) {
        guard var value = frozen else { return }
        change(&value)
        frozen = value
    }

    func end() {
        quiet?.cancel()
        (quiet, frozen) = (nil, nil)
    }
}
