#if DEBUG
import CryptoKit
import Foundation

/// The photos and text files that the stand-in for the computer has, and what it makes of a message that names some. The rules are monadd's:
/// `Attachments` in packages/engine/src/attachments.ts and `NewPromptSchema` in packages/protocol/src/app-writing.ts. Not as there: none goes by
/// itself where there are too many, and the name of one can be anything.
struct FakePhotos: Sendable {
    /// Off is a computer without photos-v1: it has neither route, takes no such message, and says of no model whether it sees photos.
    var isOn = false
    /// Off is a computer without files-v1, to which a text is no picture. It says nothing where `isOn` is off.
    var takesFiles = false
    /// In bytes, for the words and the text files of a message to a loop. Nil is room for all.
    var roomInALoop: Int?
    /// An upload takes longer than monadd waits for one.
    var isSlow = false
    private(set) var kept: [String: Data] = [:]
    /// Also of those that are gone: what the log and the queue said of one stays.
    private var sizes: [String: Int] = [:], kinds: [String: String] = [:]

    var capabilities: [String] { isOn ? ["photos-v1"] + (takesFiles ? ["files-v1"] : []) : [] }

    private static let isMissing = (409, FakeMachine.refusal("attachment_missing", "A picture or file of this message is not on the computer any more. Send it again."))

    private static let isTooLarge = (
        413,
        FakeMachine.refusal("message_too_large", "The words and the text files of a message can have 256 KB together, and this is more. Send a part of it.")
    )
    private static let room = 262_144

    /// monadd looks at both ends of a file, and never into a picture.
    mutating func take(_ data: Data) -> (Int, JSONValue) {
        let isPhoto = data.starts(with: [0xFF, 0xD8, 0xFF]) && data.suffix(2) == Data([0xFF, 0xD9])
        guard isPhoto || takesFiles && Self.isText(data) else {
            let taken = takesFiles ? "takes whole JPEG pictures and text files in UTF-8, and this is neither." : "takes only whole JPEG pictures."
            return (415, FakeMachine.refusal("attachment_refused", "monad \(taken)"))
        }
        if !isPhoto, data.count > Self.room { return Self.isTooLarge }
        let sha256 = SHA256.hex(data), kind = isPhoto ? "image/jpeg" : "text/plain"
        (kept[sha256], sizes[sha256], kinds[sha256]) = (data, data.count, kind)
        return (200, ["sha256": .string(sha256), "kind": .string(kind), "size": .integer(Int64(data.count))])
    }

    /// In UTF-8, with something behind the mark that a file can begin with, and without a zero byte. In its own words, because a mistake in those of the
    /// app would else be right here too.
    private static func isText(_ data: Data) -> Bool {
        let letters = data.starts(with: [0xEF, 0xBB, 0xBF]) ? data.dropFirst(3) : data
        return !letters.isEmpty && !letters.contains(0) && String(data: letters, encoding: .utf8) != nil
    }

    mutating func forget(_ sha256: String) { kept[sha256] = nil }

    /// Nil for a message that monadd refuses: with nothing in its list, more than five, one twice, or neither words nor anything else.
    func read(_ body: JSONValue?) -> NewPrompt? {
        guard let fields = body?.object, let id = fields["id"]?.string, let text = fields["text"]?.string else { return nil }
        guard let list = fields["attachments"] else { return text.isEmpty ? nil : NewPrompt(id: id, text: text) }
        let photos = (list.array ?? []).map { Attachment(sha256: $0["sha256"]?.string ?? "", name: $0["name"]?.string ?? "") }
        guard isOn, (1...5).contains(photos.count), Set(photos.map(\.sha256)).count == photos.count else { return nil }
        // Beside a photo or a file blanks are no words.
        return NewPrompt(id: id, text: text.allSatisfy(\.isWhitespace) ? "" : text, attachments: photos)
    }

    /// Why monadd does not take a message that names some: one is gone, or it is too long with them. Nil where it takes it.
    func refusal(of prompt: NewPrompt) -> (Int, JSONValue)? {
        if prompt.photos.contains(where: { kept[$0.sha256] == nil }) { return Self.isMissing }
        return takesFiles && prompt.attachments != nil && length(of: prompt) > Self.room ? Self.isTooLarge : nil
    }

    /// Of the words and the text files. A photo is no text.
    private func length(of prompt: NewPrompt) -> Int {
        prompt.photos.filter { kinds[$0.sha256] == "text/plain" }.reduce(prompt.text.utf8.count) { $0 + (sizes[$1.sha256] ?? 0) }
    }

    /// What a loop says instead of an answer where a message with a text file has no room. The model never gets it. Nil where it has room.
    func hasNoRoom(for prompt: NewPrompt) -> String? {
        let length = length(of: prompt)
        guard let roomInALoop, length > roomInALoop, length > prompt.text.utf8.count else { return nil }
        // About four bytes are a token. Rounded so that the one number is never the other.
        func shown(_ tokens: Int) -> String { tokens.formatted(.number.locale(Locale(identifier: "en_US"))) }
        return "This message was not sent. With it the chat needs about \(shown((length + 3) / 4)) tokens, and there is room for \(shown(roomInALoop / 4)) beside an answer. Send it again with a part of its files, or choose a model with more room"
    }

    /// A message as the log has it: the photos and files first, and then the words, if there are any.
    func blocks(_ prompt: NewPrompt) -> JSONValue {
        .array(
            prompt.photos.map { photo in
                [
                    "type": "resource_link", "uri": .string("monad-attachment:\(photo.sha256)"), "name": .string(photo.name), "mimeType": kind(of: photo),
                    "size": .integer(Int64(sizes[photo.sha256] ?? 0)),
                ]
            } + (prompt.text.isEmpty ? [] : [["type": "text", "text": .string(prompt.text)]]))
    }

    private func kind(of one: Attachment) -> JSONValue { .string(kinds[one.sha256] ?? "image/jpeg") }

    /// The photos and files of a message that waits. Nil without any.
    func row(_ prompt: NewPrompt) -> JSONValue? {
        prompt.attachments.map { photos in
            .array(photos.map { photo in
                ["sha256": .string(photo.sha256), "name": .string(photo.name), "kind": kind(of: photo), "size": .integer(Int64(sizes[photo.sha256] ?? 0))]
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
