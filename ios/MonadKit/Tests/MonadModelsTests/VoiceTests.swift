import Foundation
import Testing

@testable import MonadKit
@testable import MonadModels

/// What VoiceOver is given to say by itself, and when.
@MainActor @Suite struct VoiceTests {
    private final class Heard { var said: [String] = [] }
    private let heard = Heard()
    private let voice: Voice

    init() { voice = Voice { [heard] words, _ in heard.said.append(words) } }

    @Test func itIsSaidAtOnce() {
        voice.say { "One" }
        voice.say { nil }
        voice.say { "One" }
        #expect(heard.said == ["One", "One"])
        voice.isCovered = false
        #expect(heard.said.count == 2)
    }

    /// The lock and the cover hide what the app shows, and the title of a session is a part of that. By the time that they are gone some of it can
    /// be over, and some have other words.
    @Test func whatComesUnderTheLockIsSaidAfterIt() {
        var (notice, absence) = ("Tidy up: this did not count." as String?, "Connecting to Studio" as String?)
        voice.isCovered = true
        voice.say { notice }
        voice.say { absence }
        voice.say { notice }
        #expect(heard.said.isEmpty)
        (notice, absence) = ("Move the build: this did not count.", nil)
        // Of the cover and the lock one can follow the other.
        voice.isCovered = true
        #expect(heard.said.isEmpty)
        voice.isCovered = false
        // In one piece, or one part would cut the other off, and what came twice is said once.
        #expect(heard.said == ["Move the build: this did not count."])
        voice.isCovered = true
        voice.say { "One" }
        voice.say { "Two" }
        voice.isCovered = false
        #expect(heard.said.last == "One\nTwo" && heard.said.count == 2)
        voice.isCovered = true
        voice.isCovered = false
        #expect(heard.said.count == 2)
    }
}
