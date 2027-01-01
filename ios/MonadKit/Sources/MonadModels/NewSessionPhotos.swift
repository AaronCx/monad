import CoreGraphics
import MonadKit

/// The photos that a session starts with. They go to the computer first, and what a finger is asked for is read again after that.
extension NewSessionModel {
    public var computer: MachineModel? { machine }
    public var written: String { text }

    /// Whether photos can go with the start.
    public var photoOffer: PhotoOffer {
        guard let info = machine?.info else { return .off(.notSaid) }
        guard info.supportsPhotos else { return .none }
        return model == nil ? .off(.noModel) : PhotoOffer(chosen?.choice?.seesPictures ?? entry?.seesPictures)
    }
    private var modelName: String? { (chosen ?? model).map { Exact.shown($0.name) } }

    public var whyNotThese: String? {
        guard !tray.isEmpty, let machine else { return nil }
        return PhotoWords.why(photoOffer, modelName, on: machine.name, canChoose: true, canLeave: machines.count > 1, .chosen) ?? whyTooMuch
    }
    public var whyNoMore: String? {
        guard let machine, photoOffer != .none else { return nil }
        return PhotoWords.why(photoOffer, modelName, on: machine.name, canChoose: true, .adding) ?? (tray.room == 0 ? PhotoWords.most : nil)
    }

    /// A session starts with photos alone.
    public func file(_ sha256: String) -> KnownFile? { nil }
    public func readyPhoto(_ sha256: String, longest: Int) -> CGImage? { machine?.photos.ready(sha256, longest: longest) }

    public func photo(_ sha256: String, longest: Int, isFirst: Bool) async throws(PhotoMiss) -> CGImage {
        guard let machine else { throw .missed }
        return try await machine.photos.image(sha256, longest: longest, isFirst: isFirst) { chosenPhotos[sha256]?.bytes }
    }

    func photosChanged() {
        forget(.command)
        chosenPhotos = chosenPhotos.filter { one in tray.items.contains { $0.sha256 == one.key } }
    }

    // MARK: On their way

    /// The sheet is on screen, and not only on its way.
    public func appeared() { screens += 1 }
    public func disappeared() { screens -= 1 }

    /// Nobody signs them while the sheet is not in sight. The photos can be scrolled away there, or behind the page that says who gets the chat.
    func isInSight(on machine: MachineModel) -> Bool { screens > 0 && machine.isOn && !app.lock.isLocked && !app.lock.isCovered }

    /// On the button that starts, while one is on its way.
    public var sending: String? { onItsWay.map { PhotoWords.sending($0.number, of: $0.count) } }
    /// The same at its longest. The page has the room for it before anybody reads there.
    public var longestSending: String? { tray.isEmpty ? nil : PhotoWords.sending(tray.items.count, of: tray.items.count) }
    /// Among the lines of the sheet, for as long as the start is under way.
    public var keepOpen: String? { hasSentPhotos ? PhotoWords.beforeTheFinger : nil }

    /// Brings those that the computer does not have, one after the other. No session can have begun by that. False where none is to begin.
    func bring(_ photos: [Attachment], to machine: MachineModel) async -> Bool {
        defer { (onItsWay, upload) = (nil, nil) }
        for (index, photo) in photos.enumerated() where !machine.photos.isThere(photo.sha256) {
            guard let photo = chosenPhotos[photo.sha256] else { continue }
            (onItsWay, hasSentPhotos) = (PhotoOnItsWay(number: index + 1, count: photos.count), true)
            let way = Endable<MachineFailure?> {
                do throws(MachineFailure) { try await machine.photos.bring(photo) } catch { return error }
                return nil
            }
            upload = way
            let said = await way.value()
            // It can have arrived in the moment of that tap.
            guard let said, onItsWay != nil else {
                nothingStarted([PhotoWords.stopped, machine.photos.stay(photos, on: machine.name, as: things)].compactMap(\.self).joined(separator: " "))
                return false
            }
            if let failure = said {
                let why = PhotoWords.notThrough(failure, isOn: machine.isOn, machine.words(for: failure))
                nothingStarted(failure == .locked ? PhotoWords.startLocked : PhotoWords.notStarted(why), isFinal: failure.isFinal)
                return false
            }
        }
        return true
    }

    /// Nothing starts then. The photo that is on its way ends by itself, and nobody waits for it.
    public func stopPhotos() {
        onItsWay = nil
        upload?.end()
    }

    /// Of a start that did not work, where it has photos. Nil where nothing is different with them.
    func whyNotWithPhotos(_ failure: MachineFailure, on machine: MachineModel) -> String? {
        switch failure {
        case .refused(_, "attachment_missing", _):
            // At the next tap they go there once more. monadd looks for the message before it looks for them, so no session has it.
            machine.photos.forget(tray.attachments.map(\.sha256))
            return PhotoWords.startMissing(on: machine.name)
        case .locked: return PhotoWords.startLocked
        case .notAsked where !isInSight(on: machine): return PhotoWords.startNotInSight
        // An earlier try can have started one, and what is said of that is the same without photos.
        case .notConfirmed where !mayHaveStarted: return PhotoWords.notConfirmed("nothing was started", on: machine.name)
        default: return nil
        }
    }
}
