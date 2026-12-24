import Foundation
import MonadKit

/// Who gets a whole chat, in the computer's words, and whether the person has read that. A yes counts only under this.
public struct AgreementPage: Identifiable, Equatable, Sendable {
    /// Another one each time that all of it has to be read again. Whatever measures the text on the screen begins anew with it.
    public private(set) var id = UUID()
    /// The model as the computer had it when the page opened. Nothing that comes later changes it under the eyes of the person: the computer
    /// compares what is signed with what holds by then.
    public let entry: MachineInfo.Backend
    /// Above the sentence: what became of the last yes.
    public private(set) var note: String?
    /// A yes is under way, and there is no way back until its answer is there.
    public internal(set) var isBusy = false
    /// All of the sentence was on screen, and so it was for a moment. Without the moment the finger may have been on its way to something else.
    public internal(set) var canSign = false
    /// What of the sentence was on screen.
    private(set) var reading = Reading()
    /// What the chat was on when the page opened, and the newest event of its log that was known then.
    let before: String?
    let since: Int64

    public var title: String { Exact.shown(entry.name) }
    /// Who gets the chat, in whole. Nothing of the app stands beside it.
    public var sentence: String { Exact.shown(entry.provider?.ask ?? "") }
    /// All of the sentence was on screen since something covered it or moved its lines.
    public var isRead: Bool { reading.isComplete }

    init(_ entry: MachineInfo.Backend, note: String? = nil, before: String?, since: Int64) {
        (self.entry, self.note, self.before, self.since) = (entry, note, before, since)
    }

    mutating func saw(_ reading: Reading) { (self.reading, canSign) = (reading, false) }

    mutating func readAnew() { (id, reading, canSign) = (UUID(), Reading(), false) }

    /// The yes did not count, and the page stays. The question of Face ID or Touch ID lay over it.
    mutating func stays(_ note: String) {
        readAnew()
        (self.note, isBusy) = (note, false)
    }

    /// Whether the chat went to this model since. When it was on it before, that says nothing.
    func isDone(on backend: String?) -> Bool { backend == entry.id && before != entry.id }

    /// Whether an event of the log is the agreement of this phone. An earlier one to the same model is none.
    func isDone(by change: OptionsChanged?, at seq: Int64, mine: String) -> Bool {
        guard let change, seq > since else { return false }
        return change.agreed != nil && change.deviceId == mine && change.backend == entry.id
    }
}
