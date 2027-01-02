import CoreGraphics
import Foundation
import MonadKit

/// Whether photos can go with the next message, and whether text files can.
public enum PhotoOffer: Equatable, Sendable {
    public enum Why: Equatable, Sendable {
        /// Nothing was heard of the computer yet. One that is away is not too old.
        case notSaid
        /// None is chosen.
        case noModel
        /// The model cannot see.
        case blind
        /// The computer does not know whether it can.
        case notKnown
        /// The computer does not offer the model now, and so says nothing of it. The chat keeps it.
        case notOffered
    }

    /// The computer is too old for them.
    case none
    case open
    case off(Why)

    /// `sees`: what the computer says of the model. Where it does not know it, nobody offers photos.
    init(_ sees: Bool?) { self = sees.map { $0 ? .open : .off(.blind) } ?? .off(.notKnown) }
}

/// Which photo or file of a message is on its way. It is never on disk: after a new start of the app nothing is on its way.
public struct PhotoOnItsWay: Equatable, Sendable {
    /// Nil for that of a new session, which has no name yet.
    public var message: String?
    public var number: Int
    public var count: Int
}

/// Where a message with photos and text files is written: in a conversation, and for a new one. So neither the tiles nor what is said beside them cares
/// which it is.
@MainActor public protocol TakesPhotos: AnyObject {
    var tray: PhotoTray { get }
    /// The words beside them.
    var written: String { get }
    /// What nobody can see of the words that would be sent: without the blanks at either end.
    var unseenWords: Unseen? { get }
    /// Takes it out of the field, with what stands at its ends.
    func removeUnseen()
    /// The letters of this kind that the person saw written out.
    var saidUnseen: String? { get set }
    /// The one that has them, or will have them.
    var computer: MachineModel? { get }
    var photoOffer: PhotoOffer { get }
    /// Photos or files are chosen, and they cannot go.
    var whyNotThese: String? { get }
    /// No photo can be added. Nil also where there is no button for it.
    var whyNoMore: String? { get }
    /// What this phone knows of a text file. Nil of a photo: a message has only hashes and names, and does not say which of the two one is.
    func file(_ sha256: String) -> KnownFile?
    /// A tile that was drawn before, at once. It can be of the other size.
    func readyPhoto(_ sha256: String, longest: Int) -> CGImage?
    /// From this phone or from the computer. `longest`: one of the sizes of `PhotoShelf`. `isFirst`: somebody waits for this very one.
    func photo(_ sha256: String, longest: Int, isFirst: Bool) async throws(PhotoMiss) -> CGImage
    /// The same of a text file.
    func readyText(_ sha256: String) -> FileText?
    func text(_ sha256: String, isFirst: Bool) async throws(PhotoMiss) -> FileText
}

extension TakesPhotos {
    /// Nobody has seen them written out yet. Then the first tap on what sends shows the text, and sends nothing. By these letters and not by the whole
    /// text: whoever writes on behind them is not asked again.
    public var isUnseenUnsaid: Bool { unseenWords.map { $0.letters != saidUnseen } ?? false }
    /// The text was on screen with them written out.
    public func unseenWasSaid() { saidUnseen = unseenWords?.letters }
    /// Of the words that would be sent.
    static func unseen(in text: String) -> Unseen? { Unseen(text.trimmingCharacters(in: .whitespacesAndNewlines)) }

    /// The same for text files. Every model reads them, so only the computer counts.
    public var fileOffer: PhotoOffer {
        guard let info = computer?.info else { return .off(.notSaid) }
        return info.supportsFiles ? .open : .none
    }
    /// How many of these are photos, and how many files.
    func things(_ all: [Attachment]) -> Things {
        let files = all.count { file($0.sha256) != nil }
        return Things(photos: all.count - files, files: files)
    }
    /// For photos and files together, where the computer takes both.
    var whyFull: String? { tray.room == 0 ? PhotoWords.most(fileOffer == .open ? .either : 1) : nil }
    /// Why the button can add nothing at all. Beside a model that cannot see it still adds files.
    public var whyNothingMore: String? { fileOffer == .open ? whyFull : whyNoMore }

    /// What is said of photos and files where one writes: what keeps them from going, and then all the rest. Whoever takes one out because of the first
    /// has to know by then what became of the others.
    public var photoNotice: String? { inOnePiece(whyNotThese, otherNotice) }
    /// The same where what keeps them from going stands by itself: what became of the last choice, and why the button does nothing, for whoever tapped it.
    public var otherNotice: String? {
        // Where the chosen photos cannot go either, it is the same reason. What keeps a file from going is another one.
        let why = whyTheButtonDoesNothing, isSaid = tray.things.photos > 0 && photoOffer != .open && why != whyFull
        return inOnePiece(tray.notice, isSaid || why.map { tray.notice?.contains($0) == true } == true ? nil : why)
    }
    private func inOnePiece(_ said: String?...) -> String? {
        let said = said.compactMap(\.self)
        return said.isEmpty ? nil : said.joined(separator: " ")
    }
    var whyTheButtonDoesNothing: String? { tray.asksWhy ? whyNothingMore ?? whyNoMore : nil }

    /// Nobody asks it for a photo or a file now, and it comes once this is over.
    public var isAway: Bool { computer?.reach.isHopeful != true }
    /// What is said in the place of a photo or of the text of a file.
    public func words(for miss: PhotoMiss, _ what: Things = 1) -> String { PhotoWords.none(miss, isAway: isAway, on: computer?.name ?? "", what) }

    /// What a person should know of a text file. `name`: as the message has it.
    public func notes(on sha256: String, _ name: String) -> [String] { file(sha256)?.note.map { FileWords.lines($0, name) } ?? [] }
    /// The same above its text, and that it is the text of a PDF. Of one of another phone only the name says that.
    public func lines(above sha256: String, _ name: String) -> [String] {
        let isPDF = file(sha256)?.note.map { $0.pages > 0 } ?? false || FileName.isTextOfPDF(name)
        return notes(on: sha256, name) + (isPDF ? [FileWords.ofPDF(isPart: FileName.isPart(name))] : [])
    }

    /// Each is made small, one after the other. Whoever asked can go meanwhile: the computer holds a conversation only while a screen shows it, and
    /// whoever goes back to the list wants to find them.
    public func addPhotos(_ loads: [PhotoTray.Load]) {
        Task {
            await tray.add(loads)
            withExtendedLifetime(self) {}
        }
    }
    /// Files are read in the same row.
    public func addFiles(_ loads: [FileLoad]) {
        Task {
            await tray.add(files: loads)
            withExtendedLifetime(self) {}
        }
    }
}
