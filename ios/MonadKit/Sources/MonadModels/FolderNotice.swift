import MonadKit

extension ConversationModel {
    /// The sheet said that the folder is a repository, and it was none any more when the session began. The first message was in by then. Above
    /// the composer until the next one: whoever writes that knows.
    public var folderNotice: String? {
        guard machine.openedUnasked.contains(session), outbox.isEmpty, items.count(where: \.row.isPrompt) < 2 else { return nil }
        return FolderWords.noRepository
    }
}
