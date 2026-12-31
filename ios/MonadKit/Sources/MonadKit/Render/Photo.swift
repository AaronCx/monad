import CryptoKit
import Foundation

/// A photo as it goes out: a JPEG that is made once. Its hash is its name on the computer.
public struct Photo: Hashable, Sendable {
    /// In bytes, as monadd has it.
    public static let most = 1_500_000

    public let jpeg: Data
    public let sha256: String

    public init(jpeg: Data) { (self.jpeg, sha256) = (jpeg, SHA256.hex(jpeg)) }
}
