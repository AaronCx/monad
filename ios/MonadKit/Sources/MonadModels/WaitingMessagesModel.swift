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
        fileprivate let signatures: Bool
    }

    private let talk: ConversationModel
    private var presentation: UUID?
    private var result: (key: Read, state: State)?

    public init(_ talk: ConversationModel) { self.talk = talk }

    public var read: Read? {
        let machine = talk.machine
        guard let presentation, talk.canReadQueue, machine.reach.isOnline,
            let connection = machine.queueConnection, let info = machine.info else { return nil }
        let signatures = info.capabilities.contains("queue-signatures-v1")
        guard signatures || info.capabilities.contains("prompt-v1") else { return nil }
        return Read(presentation: presentation, pairing: machine.accessGeneration, connection: connection,
                    revision: talk.queueRevision, signatures: signatures)
    }

    public var state: State {
        guard let read else { return .unavailable }
        guard let result, result.key == read else { return .loading }
        return result.state
    }

    public func show() {
        result = nil
        presentation = UUID()
    }

    public func hide() {
        presentation = nil
        result = nil
    }

    /// A late response from a previous pairing, connection, presentation or queue must never be displayed.
    public func load(_ key: Read?) async {
        guard !Task.isCancelled, key == read else { return }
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
