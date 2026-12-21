import Foundation
import MonadKit
import Observation

/// What changed since a session began.
@Observable @MainActor
public final class ChangesModel {
    public private(set) var list: ChangeList?
    public private(set) var diffs: [Int: LineDiff] = [:]
    /// Files of which a part is missing here.
    public private(set) var cut: Set<Int> = []
    public private(set) var problem: String?

    private let conversation: ConversationModel

    public init(_ conversation: ConversationModel) {
        self.conversation = conversation
    }

    public func load() async {
        do {
            let found = try await conversation.machine.client.changes(of: conversation.session)
            if found.version != list?.version { (diffs, cut) = ([:], []) }
            (list, problem) = (found, nil)
        } catch { problem = Words.of(error, conversation.machine.name) }
    }

    public func open(_ index: Int) async {
        guard diffs[index] == nil, let list else { return }
        do {
            let contents = try await conversation.machine.client.contents(of: index, in: list, of: conversation.session)
            let path = list.files.indices.contains(index) ? list.files[index].path : ""
            let diff = await Task.detached { LineDiff(FileChange(path: path, old: contents.old, new: contents.new ?? ""), onCard: false) }.value
            diffs[index] = diff
            if contents.cut == true { cut.insert(index) }
        } catch MachineFailure.refused(_, "changes_moved", _) {
            // The list is another one by now.
            await load()
        } catch { problem = Words.of(error, conversation.machine.name) }
    }
}
