import Foundation

/// What a person should know of a text file that is not simply the file as it was.
public struct FileNote: Codable, Hashable, Sendable {
    /// Its encoding was not UTF-8, and nothing in it says which one it was.
    public var isGuessed = false
    /// So many letters could not be read, and a sign stands for each.
    public var broken = 0
    /// Of a PDF, of those that were read. 0 where it is none.
    public var pages = 0, emptyPages = 0

    public init() {}
}

/// What this phone knows of a text file beside its hash and its name. Whoever has one for a hash has a text file, and whoever has none a photo.
public struct KnownFile: Codable, Hashable, Sendable {
    /// In bytes, for the words and all text files of one message, as monadd has it.
    private static let room = 262_144

    /// In bytes. Nil where a computer did not say it, or said what cannot be.
    public let size: Int?
    /// Nil where there is nothing to say.
    public let note: FileNote?

    /// The one place that takes a size from outside. Sizes are put together, and in Swift a sum that is too large for a number ends the app: this one is
    /// kept on the phone, so it would end it each time that the conversation is opened.
    public init(size: Int64?, note: FileNote? = nil) {
        self.size = size.flatMap { (1...Int64(Self.room)).contains($0) ? Int($0) : nil }
        self.note = note
    }
}
