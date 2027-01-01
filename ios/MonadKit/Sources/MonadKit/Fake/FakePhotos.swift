#if DEBUG
import CryptoKit
import Foundation

/// The photos that the stand-in for the computer has, and what it makes of a message that names some. The rules are monadd's: `Attachments` in
/// packages/engine/src/attachments.ts and `NewPromptSchema` in packages/protocol/src/app-writing.ts. Not as there: none goes by itself where there
/// are too many, the name of one can be anything, and a text file is refused, because the app sends none yet.
struct FakePhotos: Sendable {
    /// Off is a computer without photos-v1: it has neither route, takes no such message, and says of no model whether it sees photos.
    var isOn = false
    /// An upload takes longer than monadd waits for one.
    var isSlow = false
    private(set) var kept: [String: Data] = [:]
    /// Also of those that are gone: what the log and the queue said of one stays.
    private var sizes: [String: Int] = [:]

    static let isMissing = (409, FakeMachine.refusal("attachment_missing", "A picture or file of this message is not on the computer any more. Send it again."))

    /// monadd looks at both ends of a file, and never into a picture.
    mutating func take(_ data: Data) -> (Int, JSONValue) {
        guard data.starts(with: [0xFF, 0xD8, 0xFF]), data.suffix(2) == Data([0xFF, 0xD9]) else {
            return (415, FakeMachine.refusal("attachment_refused", "monad takes whole JPEG pictures and text files in UTF-8, and this is neither."))
        }
        let sha256 = SHA256.hex(data)
        (kept[sha256], sizes[sha256]) = (data, data.count)
        return (200, ["sha256": .string(sha256), "kind": "image/jpeg", "size": .integer(Int64(data.count))])
    }

    mutating func forget(_ sha256: String) { kept[sha256] = nil }

    /// Nil for a message that monadd refuses: with no photo in its list, more than five, one twice, or neither words nor a photo.
    func read(_ body: JSONValue?) -> NewPrompt? {
        guard let fields = body?.object, let id = fields["id"]?.string, let text = fields["text"]?.string else { return nil }
        guard let list = fields["attachments"] else { return text.isEmpty ? nil : NewPrompt(id: id, text: text) }
        let photos = (list.array ?? []).map { Attachment(sha256: $0["sha256"]?.string ?? "", name: $0["name"]?.string ?? "") }
        guard isOn, (1...5).contains(photos.count), Set(photos.map(\.sha256)).count == photos.count else { return nil }
        // Beside a photo blanks are no words.
        return NewPrompt(id: id, text: text.allSatisfy(\.isWhitespace) ? "" : text, attachments: photos)
    }

    func lacks(_ prompt: NewPrompt) -> Bool { prompt.photos.contains { kept[$0.sha256] == nil } }

    /// A message as the log has it: the photos first, and then the words, if there are any.
    func blocks(_ prompt: NewPrompt) -> JSONValue {
        .array(
            prompt.photos.map { photo in
                [
                    "type": "resource_link", "uri": .string("monad-attachment:\(photo.sha256)"), "name": .string(photo.name), "mimeType": "image/jpeg",
                    "size": .integer(Int64(sizes[photo.sha256] ?? 0)),
                ]
            } + (prompt.text.isEmpty ? [] : [["type": "text", "text": .string(prompt.text)]]))
    }

    /// The photos of a message that waits. Nil without any.
    func row(_ prompt: NewPrompt) -> JSONValue? {
        prompt.attachments.map { photos in
            .array(photos.map { photo in
                ["sha256": .string(photo.sha256), "name": .string(photo.name), "kind": "image/jpeg", "size": .integer(Int64(sizes[photo.sha256] ?? 0))]
            })
        }
    }

    /// An answer without what a computer of before cannot say.
    func said(_ answer: JSONValue) -> JSONValue {
        if isOn { return answer }
        return switch answer {
        case .object(let fields): .object(fields.filter { $0.key != "seesPictures" }.mapValues(said))
        case .array(let all): .array(all.map(said))
        default: answer
        }
    }
}
#endif
