import Foundation
import MonadKit
import Observation

/// Owned by one presentation of an ordinary session's queue. No queue text enters the transcript or outbox.
@MainActor @Observable
public final class WaitingMessagesModel {
    public enum State: Equatable {
        case unavailable, loading, failed
        case ready(WaitingQueue)
    }

    public struct Read: Equatable, Sendable {
        fileprivate let presentation: UUID
        fileprivate let pairing: UUID
        fileprivate let connection: UUID
        fileprivate let revision: UUID
        fileprivate let feed: Int
        fileprivate let signatures: Bool
    }

    private let talk: ConversationModel
    private var presentation: UUID?
    private var result: (key: Read, state: State)?
    /// The one of the computer when the page was shown, or when what failed was read again.
    private var feed = 0

    public init(_ talk: ConversationModel) { self.talk = talk }

    public var read: Read? {
        let machine = talk.machine
        guard let presentation, talk.canReadQueue, machine.reach.isOnline,
            let connection = machine.queueConnection, let info = machine.info else { return nil }
        let signatures = info.capabilities.contains("queue-signatures-v1")
        guard signatures || info.capabilities.contains("prompt-v1") else { return nil }
        // What failed is read again with the next feed: it can have gone out on a line that led nowhere any more. What is there stays, also after a move.
        let feed = result?.state == .failed ? machine.feeds : feed
        return Read(presentation: presentation, pairing: machine.accessGeneration, connection: connection,
                    revision: talk.queueRevision, feed: feed, signatures: signatures)
    }

    public var state: State {
        guard let read else { return .unavailable }
        guard let result, result.key == read else { return .loading }
        return result.state
    }

    public func show() {
        result = nil
        feed = talk.machine.feeds
        presentation = UUID()
    }

    public func hide() {
        presentation = nil
        result = nil
    }

    /// A late response from a previous pairing, connection, presentation or queue must never be displayed.
    public func load(_ key: Read?) async {
        guard !Task.isCancelled, key == read else { return }
        if let key { feed = key.feed }
        result = nil
        guard let key else { return }
        let client = talk.machine.client.whilePaired { [weak self] in
            !Task.isCancelled && self?.read == key
        }
        let queue = try? await client.queue(in: talk.session, signatures: key.signatures)
        guard !Task.isCancelled, read == key else { return }
        result = (key, queue.map(State.ready) ?? .failed)
    }
}
