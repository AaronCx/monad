import Foundation
import MonadKit

extension MachineInfo.Provider {
    /// Whether who gets a new chat stands on a page of its own, and only a tap under that starts it. Of any other the sheet says it under the
    /// chosen model. The one place that decides this.
    var needsPage: Bool { paid || !here }
}

/// Who gets a new chat, in the computer's words, and whether the person has read that. It starts only under this.
public struct StartPage: Identifiable, Equatable, Sendable {
    /// Another one each time that all of it has to be read again. Whatever measures the text on the screen begins anew with it.
    public private(set) var id = UUID()
    /// The model as the computer had it when the page opened. Nothing that comes later changes it under the eyes of the person.
    public let entry: MachineInfo.Backend
    /// Above the sentence: why it has not started yet.
    public private(set) var note: String?
    /// All of the sentence was on screen, and so it was for a moment. Without the moment the finger may have been on its way to something else.
    public internal(set) var canSign = false
    private(set) var reading = Reading()

    /// All of the sentence was on screen since something covered it or moved its lines.
    public var isRead: Bool { reading.isComplete }

    init(_ entry: MachineInfo.Backend, note: String? = nil) { (self.entry, self.note) = (entry, note) }

    mutating func saw(_ reading: Reading) { (self.reading, canSign) = (reading, false) }

    /// It did not start, and the page is read again: the question of Face ID or Touch ID can have been over it.
    mutating func stays(_ note: String) { (id, reading, canSign, self.note) = (UUID(), Reading(), false, note) }
}
