import MonadKit

/// Who says yes in the new session. "Ask me" stands there in every new sheet. The others are read on a page before one of them is chosen, the start alone
/// is signed for it, and nothing remembers it.
extension NewSessionModel {
    /// What the person agreed to on the page, and for what. It counts for nothing else.
    struct AgreedWord: Equatable {
        let word: SessionSummary.Permissions
        /// All that stood on the page.
        let read: [String]
        let place: Place.ID
        let harness: String?
    }

    /// Never another one than "Ask me" for a place, a harness or a text that was not there at the yes, also in the moment before that is dropped for good.
    public var word: SessionSummary.Permissions { agreedWord.map(holds) == true ? agreedWord?.word ?? .ask : .ask }

    private func holds(_ agreed: AgreedWord) -> Bool {
        guard agreed.place == place?.id, agreed.harness == harness, let now = whatItMeans(agreed.word) else { return false }
        // With less than what was read it is still what they agreed to.
        return now.allSatisfy(agreed.read.contains)
    }

    /// Below "Ask me" and the fix, in the computer's order, by its newest answer. None where no registered folder is chosen.
    public var freeChoices: [FreeChoice] {
        guard place?.project != nil, let info = machine?.info, info.supportsModes else { return [] }
        return FreeChoice.all(agent?.permissions, own: isFix ? .fix : inItsOwnCopy ? .copy : nil, refused: refusedWords)
    }

    /// Beside the button that starts, where the rows are not in sight. Nil where they have nothing else to choose, and where the line of the place says who
    /// says yes.
    public var asksLine: String? { word == .ask && !isFix && !freeChoices.isEmpty ? AskingWords.itAsks : nil }

    /// In the place of the rows, for whoever looks for them where a session always asks.
    public var alwaysAsks: String? {
        guard let place, place.project == nil, machine?.info?.supportsModes == true, FreeChoice.isSomewhere(agent?.permissions) else { return nil }
        return AskingWords.onlyWhereRegistered
    }

    /// The person had chosen it, and it did not go with something since. It stands until they choose there again or start.
    public var wordNotice: String? {
        lostWord.map { word in
            if isFix { return AskingWords.doesNotGoWithFix(word) }
            // Of a computer whose folders are not there yet nobody knows it.
            return place == nil || freeChoices.contains { $0.id == word && $0.why == nil } ? AskingWords.readAgain(word) : AskingWords.doesNotGo(word)
        }
    }

    /// At any time, with one tap.
    public func askMe() {
        forget(.word)
        (agreedWord, lostWord) = (nil, nil)
        isFix = false
    }

    /// For good, or it would be there again once somebody has taken the change back.
    func dropWord() {
        guard let agreedWord, !holds(agreedWord) else { return }
        (self.agreedWord, lostWord) = (nil, agreedWord.word)
    }

    /// The person can have allowed it at the computer just now, and no news say that. Gives what is to be said aloud of it.
    @discardableResult
    public func lookAgainWhoCan(_ word: SessionSummary.Permissions) async -> String? {
        guard !isBusy, let machine, lastLook == nil || lastLook?.words != nil else { return nil }
        let before = freeChoices.first { $0.id == word }?.why
        forget(.word)
        lastLook = LastLook(row: word, why: before)
        let isAnswered = await machine.readOffer()
        guard self.machine === machine else { return nil }
        if isAnswered { refusedWords = [:] }
        let words = isAnswered ? FreeChoice.shown(at: word, before: before, in: freeChoices) : FolderWords.noAnswer(machine.name)
        lastLook?.words = words
        return words
    }

    // MARK: The page before it

    /// What it means, while it is open. It covers the sheet, as the page of who gets the chat does, and neither takes the place of the other.
    public internal(set) var wordPage: AgreementPage? {
        get { wordOpen.page }
        set {
            let isEnd = wordOpen.page != nil && newValue == nil
            wordOpen.page = newValue
            if isEnd { uncovered() }
        }
    }

    /// Opens it. Nothing is chosen by that.
    public func openPage(for word: SessionSummary.Permissions) {
        guard !isBusy, !isCovered else { return }
        // The app's own first model is the person's by now, and what waited for the end of their choosing comes before the page and not under it.
        touched()
        choosingEnded()
        guard let paragraphs = whatItMeans(word) else { return }
        forget(.word)
        (wordOnPage, lostWord) = (word, nil)
        wordPage = AgreementPage(title: AskingWords.name(word), paragraphs: paragraphs)
    }

    /// What of the page is on screen, as with that of who gets the chat.
    public func saw(_ reading: Reading, ofWord page: AgreementPage.ID) { wordOpen.saw(reading, of: page) }

    /// Back to the sheet, where everything is as it was.
    public func leaveWordPage() { wordPage = nil }

    /// The yes under the page. It signs nothing: the finger comes with the start. What the page says is made once more for it, and what is new there is read.
    public func agreeToWord() {
        guard let page = wordPage, let word = wordOnPage, page.canSign, let place else { return }
        guard let now = whatItMeans(word) else { return wordPage = nil }
        guard now == page.paragraphs else {
            wordPage = AgreementPage(title: page.title, paragraphs: now, note: AskingWords.changedMeanwhile)
            return
        }
        agreedWord = AgreedWord(word: word, read: now, place: place.id, harness: harness)
        wordPage = nil
    }

    /// The text of the page as it is now. Nil where it cannot be chosen: its row says why.
    private func whatItMeans(_ word: SessionSummary.Permissions) -> [String]? {
        guard let choice = freeChoices.first(where: { $0.id == word }), choice.why == nil, let place, let named = name(place) else { return nil }
        // Of what Claude Code can start itself, nothing is asked about before that is over.
        let hasWorkflows = agent?.id == "claude-acp" && hasEffort(ModelWords.ultracode)
        return AskingWords.page(word, in: named.whichOne, of: named.area, on: named.machine, .start, hasWorkflows: hasWorkflows, says: choice.says)
    }
}
