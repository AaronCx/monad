import Foundation
import MonadKit
import Testing

@testable import MonadModels

/// Text files that another phone sent. The conversation has their names and sizes, and this phone nothing more of them yet.
@MainActor @Suite(.timeLimit(.minutes(1))) struct SentFileTests {
    private static func link(_ number: UInt8, _ kind: String, _ size: Int64) -> JSONValue {
        [
            "type": "resource_link", "uri": .string("monad-attachment:\(Photo.tiny(number).sha256)"), "name": .string("File \(number)"), "mimeType": .string(kind),
            "size": .integer(size),
        ]
    }

    /// A message has only hashes and names. Which of them are files is known from the rows.
    @Test func aRowSaysWhichAreFiles() async throws {
        let stage = try await PhotoStage(), talk = stage.talk
        #expect(talk.file(Photo.tiny(1).sha256) == nil)
        await stage.host.add(.prompt, ["prompt": [Self.link(1, "text/plain", 79), Self.link(2, "image/jpeg", 6), Self.link(3, "text/plain", 0)]], to: stage.session)
        try await eventually("the message is there") { talk.items.last?.row.pictures?.count == 3 }
        #expect(talk.file(Photo.tiny(1).sha256) == KnownFile(size: 79) && talk.file(Photo.tiny(2).sha256) == nil)
        // It is a file, whatever its size is.
        #expect(talk.file(Photo.tiny(3).sha256) == KnownFile(size: nil))
        await stage.end()
    }
}
