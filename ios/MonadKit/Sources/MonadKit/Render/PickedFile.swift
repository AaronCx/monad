import Foundation
import Synchronization
import UniformTypeIdentifiers

/// One that somebody picked, where it lies. Nothing of it is read before it is asked for, and no copy of it is made on this phone.
public struct PickedFile: Sendable {
    /// For what stands in the field before anything is read.
    public let name: String
    private let url: URL
    /// What iOS says of it. Tests have their own.
    var facts: @Sendable (URL) throws -> Facts = Facts.init
    /// Before each page of a PDF that is read.
    var turns: @Sendable (_ page: Int) -> Void = { _ in }

    public init(_ url: URL) { (self.url, name) = (url, FileName.clean(url.lastPathComponent)) }

    /// `mayWait`: somebody said that a large one may come from where it is.
    public func text(mayWait: Bool) async throws(FileMiss) -> ReadFile {
        let reading = FileReading(), about = try await reading.lent(url, .immediatelyAvailableMetadataOnly, facts)
        try about.allows(mayWait: mayWait)
        let bytes = try await reading.lent(url) { file in try Self.bytes(of: file, isPDF: about.isPDF) }
        return try await reading.away { [name, turns] isWanted throws(FileMiss) in
            switch bytes {
            case .text(let ends): try ends.read(named: name)
            case .pdf(let data):
                try PDFText.read(data, named: name) { page in
                    turns(page)
                    return isWanted()
                }
            }
        }
    }

    /// `page`: of a PDF, from 0. Nil where the file itself is the picture.
    public func photo(page: Int?) async throws(FileMiss) -> Photo {
        let reading = FileReading()
        guard let page else {
            return try await reading.lent(url) { file in do { return try Photo(file: file) } catch { throw FileMiss.noText } }
        }
        let bytes = try await reading.lent(url) { file in try Self.pdf(file) }
        return try await reading.away { [turns] _ throws(FileMiss) in
            turns(page)
            guard let photo = PDFText.photo(of: bytes, page: page) else { throw .noText }
            return photo
        }
    }

    // MARK: While iOS lends it

    /// All that is taken out of a file. What can take long is made of it after the file was given back: iOS ends an app that keeps one for long while it
    /// is not in front, and a new session with its words would go with it.
    private enum Bytes: Sendable { case text(FileEnds), pdf(Data) }

    private static func bytes(of file: URL, isPDF: Bool) throws -> Bytes {
        let handle = try FileHandle(forReadingFrom: file)
        defer { try? handle.close() }
        let begins = try handle.read(5, from: 0)
        return isPDF || begins == Data("%PDF-".utf8) ? .pdf(try pdf(file)) : .text(try FileEnds(handle))
    }

    private static func pdf(_ file: URL) throws -> Data {
        // Of one that is called something else nobody has looked at that before.
        if let size = try file.resourceValues(forKeys: [.fileSizeKey]).fileSize, size > PDFText.most { throw FileMiss.tooLarge }
        return try Data(contentsOf: file)
    }
}

// MARK: Before anything is read

extension PickedFile {
    /// What iOS says of a file before any of it is loaded.
    struct Facts: Sendable {
        /// And no folder.
        var isFile = true
        var size: Int?
        var type: UTType?
        /// True also where nothing says it.
        var isHere = true

        var isPDF: Bool { type?.conforms(to: .pdf) == true }

        /// Whoever looks at that after a file was lent has waited until all of it was here.
        func allows(mayWait: Bool) throws(FileMiss) {
            if !isFile { throw .noText }
            if let size {
                if size == 0 { throw .empty }
                // Only where it is large: what is behind a name with this ending can be a text, and its bytes say so.
                if !isHere, size > FileEnds.window, isOneOf(.audiovisualContent, .archive, .diskImage) { throw .noText }
                if isPDF, size > PDFText.most { throw .tooLarge }
                if !isHere, size > 20 << 20, !mayWait { throw .asks(.far(bytes: size), FileNote()) }
            }
            // An SVG is both, and an agent can read it.
            if isOneOf(.image), !isOneOf(.text) { throw .isPicture }
        }

        private func isOneOf(_ types: UTType...) -> Bool { types.contains { type?.conforms(to: $0) == true } }
    }
}

extension PickedFile.Facts {
    /// Nobody asks for a date: Apple wants a reason for that.
    init(_ file: URL) throws {
        let said = try file.promisedItemResourceValues(forKeys: [.isRegularFileKey, .fileSizeKey, .contentTypeKey, .ubiquitousItemDownloadingStatusKey])
        self.init(isFile: said.isRegularFile != false, size: said.fileSize, type: said.contentType, isHere: said.ubiquitousItemDownloadingStatus != .notDownloaded)
    }
}

// MARK: One read

/// Once through a file, on a thread of its own. One that has no end keeps that, and holds nobody else: a broken page of a PDF, or a server that says nothing
/// any more.
private final class FileReading: Sendable {
    private let queue = OperationQueue()
    private let isWanted = Mutex(true)

    init() {
        // Alone it takes its threads from where all others do, and there can be none for a while. It keeps this one, whatever the compiler says of that.
        let own = DispatchQueue(label: "file", qos: .userInitiated)
        queue.underlyingQueue = own
    }

    /// All that touches a file goes through here. Nothing holds a thread while the file is on its way. Whoever gives the read up need not wait for it.
    func lent<Value: Sendable>(
        _ file: URL, _ options: NSFileCoordinator.ReadingOptions = [], _ use: @escaping @Sendable (URL) throws -> Value
    ) async throws(FileMiss) -> Value {
        // False is no mistake: the app has its own files without that. Whoever does not give one back can soon open none any more.
        let isLent = file.startAccessingSecurityScopedResource()
        defer { if isLent { file.stopAccessingSecurityScopedResource() } }
        // To cancel is allowed from any thread.
        nonisolated(unsafe) let coordinator = NSFileCoordinator()
        let intent = NSFileAccessIntent.readingIntent(with: file, options: options)
        let said = await withTaskCancellationHandler {
            await withCheckedContinuation { (answer: CheckedContinuation<Result<Value, FileMiss>, Never>) in
                coordinator.coordinate(with: [intent], queue: queue) { problem in
                    answer.resume(returning: Result { () throws(FileMiss) in
                        if problem != nil { throw .notRead }
                        do { return try use(intent.url) } catch { throw error as? FileMiss ?? .notRead }
                    })
                }
            }
        } onCancel: {
            // It counts also for what is asked for after it.
            coordinator.cancel()
        }
        return try said.get()
    }

    /// Work without the file. It asks whether anybody still wants it.
    func away<Value: Sendable>(_ work: @escaping @Sendable (_ isWanted: () -> Bool) throws(FileMiss) -> Value) async throws(FileMiss) -> Value {
        let said = await withTaskCancellationHandler {
            await withCheckedContinuation { answer in
                queue.addOperation { [self] in
                    answer.resume(returning: Result { () throws(FileMiss) in try work { isWanted.withLock(\.self) } })
                }
            }
        } onCancel: {
            isWanted.withLock { $0 = false }
        }
        return try said.get()
    }
}
