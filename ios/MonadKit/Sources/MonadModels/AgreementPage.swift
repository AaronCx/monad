import Foundation
import MonadKit
import Observation

extension MachineInfo.Provider {
    /// Whether who gets a new chat stands on a page of its own, and only a tap under that starts it. Of any other the sheet says it right above
    /// its button. The one place that decides this. In a chat that is there already the page comes when the computer asks for it.
    ///
    /// `isCompared`: the computer takes what was shown and starts nothing where that is not so any more. An older one starts with whatever its
    /// settings say by then, and only the page looks at them once more before anything is signed.
    func needsPage(isCompared: Bool) -> Bool { paid || !here || !isCompared }
}

extension String {
    /// Whether two ids are the same for the computer, which goes by their bytes. Swift takes two spellings of an accent for the same.
    func isSameId(_ other: String?) -> Bool { other.map { utf8.elementsEqual($0.utf8) } ?? false }
}

extension [MachineInfo.Backend] {
    func entry(_ id: String) -> MachineInfo.Backend? { first { $0.id.isSameId(id) } }
}

/// Who gets a whole chat or the first message of a new one, and whether the person has read that. It is the same for both: a tap counts only under
/// this.
public struct AgreementPage: Identifiable, Equatable, Sendable {
    /// Another one each time that all of it has to be read again. Whatever measures the text on the screen begins anew with it.
    public private(set) var id = UUID()
    /// The model as the computer had it when the page opened. Nothing that comes later changes it under the eyes of the person: the computer
    /// compares what is signed with what holds by then. Nil where nobody gets anything: then the page is a text of this app.
    public let entry: MachineInfo.Backend?
    /// The same, where the model says who gets the message and not the entry.
    let model: ModelItem?
    /// Who gets the message of a new session. Nil in a chat that is there, and where nobody gets anything.
    let who: WhoGetsIt?
    /// Which model, or what is chosen.
    public let title: String
    /// Who gets the chat, in whole. Nothing of the app stands beside it. A text of the app can have more than one paragraph.
    public let paragraphs: [String]
    /// Above the sentence: what became of the last tap, or why there has to be another one.
    public private(set) var note: String?
    /// The tap is under way, and there is no way back until its answer is there.
    public internal(set) var isBusy = false
    /// All of the sentence was on screen, and so it was for a moment. Without the moment the finger may have been on its way to something else.
    public fileprivate(set) var canSign = false
    /// What of the sentence was on screen.
    private(set) var reading = Reading()

    /// All of the sentence was on screen since something covered it or moved its lines.
    public var isRead: Bool { reading.isComplete }
    public var sentence: String { paragraphs.joined(separator: "\n\n") }

    init(_ entry: MachineInfo.Backend, note: String? = nil) {
        (self.entry, model, who, title, paragraphs, self.note) = (entry, nil, nil, Exact.shown(entry.name), [Exact.shown(entry.provider?.ask ?? "")], note)
    }

    /// Before a new session. `model`: the chosen one as the computer has it now.
    init(_ who: WhoGetsIt, _ model: ModelItem, of entry: MachineInfo.Backend, note: String? = nil) {
        (self.entry, self.model, self.who, self.note) = (entry, model.decides(on: entry) ? model : nil, who, note)
        (title, paragraphs) = (Exact.shown(entry.provider == nil ? model.name : entry.name), [who.sentence, who.more].compactMap(\.self))
    }

    /// A text of the app's own, about nobody who gets anything.
    init(title: String, paragraphs: [String], note: String? = nil) {
        (entry, model, who, self.title, self.paragraphs, self.note) = (nil, nil, nil, title, paragraphs, note)
    }

    fileprivate mutating func saw(_ reading: Reading) { (self.reading, canSign) = (reading, false) }

    mutating func readAnew() { (id, reading, canSign) = (UUID(), Reading(), false) }

    /// The tap did not count, and the page stays. The question of Face ID or Touch ID lay over it.
    mutating func stays(_ note: String) {
        readAnew()
        (self.note, isBusy) = (note, false)
    }
}

/// The page while it is open, and the one place that says when it was read.
@Observable @MainActor final class OpenPage {
    var page: AgreementPage?
    /// The moment that a sentence stays on screen before a tap under it counts.
    @ObservationIgnored private var settling: Task<Void, Never>?
    @ObservationIgnored private let pause: @Sendable (Duration) async -> Void

    init(pause: @escaping @Sendable (Duration) async -> Void) { self.pause = pause }

    /// `id`: that of the page for which it was measured.
    func saw(_ reading: Reading, of id: AgreementPage.ID) {
        guard let now = page, now.id == id, now.reading != reading else { return }
        settling?.cancel()
        page?.saw(reading)
        guard reading.isComplete else { return }
        settling = Task { [weak self, pause] in
            await pause(.seconds(1))
            if !Task.isCancelled, self?.page?.id == id { self?.page?.canSign = true }
        }
    }
}

/// A yes under the page of a chat that is there. Its answer can get lost, and then the chat itself tells whether it counted.
struct AskedYes: Equatable {
    let backend: String
    /// What the chat was on when the page opened, and the newest event of its log that was known then.
    let before: String?
    let since: Int64

    /// Whether the chat went to this model since. When it was on it before, that says nothing.
    func isDone(on backend: String?) -> Bool { self.backend.isSameId(backend) && !self.backend.isSameId(before) }

    /// Whether an event of the log is this yes. An earlier one of this phone to the same model is none.
    func isDone(by change: OptionsChanged?, at seq: Int64, mine: String) -> Bool {
        guard let change, seq > since else { return false }
        return change.agreed != nil && change.deviceId == mine && backend.isSameId(change.backend)
    }
}
