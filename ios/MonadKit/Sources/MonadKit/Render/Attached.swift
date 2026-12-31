import Foundation

/// What goes to the computer before the message that names it: a photo, or a text file. The bytes are made once, and all that the app shows and says of
/// it comes from them. Their hash is its name there.
public protocol Attached: Sendable {
    var bytes: Data { get }
    var sha256: String { get }
}
