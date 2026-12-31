import Foundation

/// What the app says of the text files of a message.
public enum FileWords {
    /// Rounded up, so that nobody finds more than was said. A KB is 1,024 bytes, because the computer says 256 KB for 262,144.
    public static func size(_ bytes: Int) -> String {
        if bytes < 1024 { return bytes == 1 ? "1 byte" : "\(bytes) bytes" }
        let kilobytes = (Double(bytes) / 1024).rounded(.up)
        if kilobytes < 1024 { return "\(Int(kilobytes)) KB" }
        func tenths(_ unit: Double) -> Double { (Double(bytes) / unit * 10).rounded(.up) }
        let (megabytes, gigabytes) = (tenths(1024 * 1024), tenths(1024 * 1024 * 1024)), (all, unit) = megabytes < 10_240 ? (Int(megabytes), "MB") : (Int(gigabytes), "GB")
        return all % 10 == 0 ? "\(all / 10) \(unit)" : "\(all / 10).\(all % 10) \(unit)"
    }

    /// In a conversation, as the words there are called. `name`: as it is shown.
    public static func yours(_ name: String, _ size: Int?) -> String { "You: file \([name, size.map(self.size)].compactMap(\.self).joined(separator: ", "))" }

    /// Below those of a message that can be seen, where it has more than any app of monad sends.
    public static func notShown(_ count: Int) -> String { "\(count) more \(count == 1 ? "file is" : "files are") not shown here." }

    // MARK: Of one that waits

    public static func waits(_ name: String) -> String { "Text file \(name)" }
    /// Behind the names that the computer said.
    public static func andMore(_ count: Int) -> String { "and \(count) more \(count == 1 ? "file" : "files")" }
}
