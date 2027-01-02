/// Every number of the rule. The trial on the real iPhone replaces them: until then the half of the memory is a guess, the 60 percent
/// stay below the only phone that is known to have hung, at 64, and the rest was taken from the engine's own needs on a Mac.
enum FitNumbers {
    /// Tokens of the rooms that fit, the largest first. 8,192 is the least that a chat with a few long answers needs.
    static let rooms = [32_768, 16_384, 8_192]
    static let tightRooms = [8_192, 4_096]
    static let smallestRoom = 4_096
    /// What the engine takes while it works, next to the weights and the chat. It holds with `n_outputs_max = 1` alone: with 262,144
    /// words and a step of 512 tokens a small Gemma 4 took 67 MiB that way, and 563 MiB with the setting that the engine has by default.
    static let work: UInt64 = 300_000_000
    /// Percent of the phone's whole memory for everything together.
    static let fits: UInt64 = 50
    static let tight: UInt64 = 60
    /// Percent of what iOS still leaves the app, for everything but the weights. Those are mapped from the file and do not count there.
    static let left: UInt64 = 80
}

/// Whether a model fits the phone, and with how much room for the chat.
public enum PhoneFit: Sendable, Equatable {
    /// It fits, with the largest room that does.
    case fits(FitSums)
    /// It can be tried, and other apps will have to go.
    case tight(FitSums)
    /// Not even with the smallest room, whose numbers these are.
    case no(FitSums)
    /// iOS does not say how much the app may take, as in the simulator. The numbers are those that the whole memory of the phone
    /// allows, or those of the smallest room where it allows none, and nobody should load a model on them alone.
    case unsaid(FitSums)
    /// The model itself was made for chats so short that no room is left to talk in.
    case tooShort(longest: Int)

    /// - Parameters:
    ///   - file: Bytes of the weights, which is the size of the file.
    ///   - ram: `ProcessInfo.physicalMemory`.
    ///   - left: `os_proc_available_memory()`, with 0 where iOS does not say.
    public init(file: UInt64, chat: ChatMemory, ram: UInt64, left: UInt64) {
        guard chat.longest >= FitNumbers.smallestRoom else {
            self = .tooShort(longest: chat.longest)
            return
        }
        func sums(_ room: Int, _ percent: UInt64) -> FitSums {
            FitSums(
                room: room, file: file, chat: chat.bytes(room: room), work: FitNumbers.work, mayNeed: ram.share(percent),
                mayTakeBesideFile: left == 0 ? nil : left.share(FitNumbers.left))
        }
        // A model that is shorter than the smallest room that fits may fit with its own length.
        let rooms = FitNumbers.rooms.filter { $0 <= chat.longest }
        let fits = (rooms.isEmpty ? [chat.longest] : rooms).map { sums($0, FitNumbers.fits) }.first { $0.isAllowed }
        let tight = FitNumbers.tightRooms.filter { $0 <= chat.longest }.map { sums($0, FitNumbers.tight) }.first { $0.isAllowed }
        let smallest = sums(FitNumbers.smallestRoom, FitNumbers.tight)
        if left == 0 {
            self = .unsaid(fits ?? tight ?? smallest)
        } else if let fits {
            self = .fits(fits)
        } else {
            self = tight.map(Self.tight) ?? .no(smallest)
        }
    }
}

/// What a model takes with one room, and what it may take. All in bytes.
public struct FitSums: Sendable, Equatable {
    /// Tokens of the chat that the model keeps in mind.
    public let room: Int
    public let file: UInt64
    public let chat: UInt64
    public let work: UInt64
    /// The most that everything together may take, of the phone's whole memory.
    public let mayNeed: UInt64
    /// The most that everything but the weights may take, of what iOS leaves the app. Nothing where iOS does not say.
    public let mayTakeBesideFile: UInt64?

    public var besideFile: UInt64 { chat.capped(plus: work) }
    public var need: UInt64 { file.capped(plus: besideFile) }

    fileprivate var isAllowed: Bool { need <= mayNeed && (mayTakeBesideFile.map { besideFile <= $0 } ?? true) }
}

extension UInt64 {
    /// So many percent of it, rounded down, and never through a number that is too large.
    fileprivate func share(_ percent: UInt64) -> UInt64 { self / 100 * percent + self % 100 * percent / 100 }
}
