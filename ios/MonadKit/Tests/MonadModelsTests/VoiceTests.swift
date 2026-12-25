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

/// Each notice of a computer is said once, when it comes, for whoever does not see it.
@MainActor @Suite(.timeLimit(.minutes(1))) struct SpokenNoticeTests {
    /// The second tap can end as the first one did. Whoever hears nothing then does not know whether it counted.
    @Test func theSameNoticeAfterAnotherTapIsSaidAgain() async throws {
        let studio = FakeMachine(name: "Studio")
        let card: JSONValue = ["title": "x", "folder": "/w", "command": "ls", "choices": [["id": "y", "name": "Yes", "kind": "allow_once"], ["id": "n", "name": "No", "kind": "reject_once"]]]
        await studio.ask(card, in: studio.tell("Tidy up"))
        var services = environment([studio])
        services.key = { _ in throw VoidKey.Gone() }
        let app = AppModel(services)
        let key = SoftwareKey()
        try await app.add(studio.device(named: "Duo", key: key), name: studio.name, key: key)
        await app.becomeActive()
        try await eventually("a question") { app.questions.count == 1 }
        let (machine, item) = (app.machines[0], try #require(app.questions.first))
        #expect(app.takeNotices() == nil)
        for _ in 0..<2 {
            let before = app.noticesSoFar
            #expect(await machine.answer(item, yes: true) != nil)
            #expect(app.noticesSoFar != before && app.takeNotices() == "This phone has no key for Studio any more. Pair it again.")
            // It stands there still, and is no news any more.
            #expect(app.notice != nil && app.takeNotices() == nil)
        }
        await app.end()
    }

    /// Of several computers, and of several messages at one, only what is new is said. Two that came together and have the same words are said once.
    @Test func whatWasSaidIsNotSaidAgainWithTheNextOne() async throws {
        let (studio, tower) = (FakeMachine(name: "Studio"), FakeMachine(name: "Tower"))
        let ids = [await studio.tell("Tidy up"), await studio.tell("Tidy up"), await tower.tell("Move the build")]
        let app = try await app(with: studio, tower)
        let (first, second) = (app.machines[0], app.machines[1])
        func words(_ title: String) -> String { FolderWords.notAsked(in: title, isUnsure: false) }
        first.sayNotAsked("m1", in: ids[0], isUnsure: false)
        #expect(app.takeNotices() == words("Tidy up"))
        second.sayNotAsked("m2", in: ids[2], isUnsure: false)
        #expect(app.notice == "\(words("Tidy up"))\n\(words("Move the build"))" && app.takeNotices() == words("Move the build"))
        // Another message with the words of one that still stands there.
        let before = app.noticesSoFar
        first.sayNotAsked("m3", in: ids[1], isUnsure: false)
        first.sayNotAsked("m4", in: ids[1], isUnsure: false)
        #expect(app.noticesSoFar != before && app.takeNotices() == words("Tidy up"))
        #expect(app.takeNotices() == nil)
        // One that is over before it could be said is not said any more.
        second.sayNotAsked("m5", in: ids[2], isUnsure: false)
        app.forgetNotice()
        #expect(app.takeNotices() == nil)
        await app.end()
    }
}
