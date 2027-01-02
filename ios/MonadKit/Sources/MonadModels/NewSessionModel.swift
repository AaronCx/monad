import Foundation
import MonadKit
import Observation

/// What a new session will be.
@Observable @MainActor
public final class NewSessionModel: OffersModels, TakesPhotos {
    public var text = "" {
        didSet {
            if text != oldValue { forget(.command) }
            // By its bytes: for Swift two spellings of an accent are one text.
            guard !text.utf8.elementsEqual(oldValue.utf8) else { return }
            unseenWords = Self.unseen(in: text)
            if unseenWords == nil { saidUnseen = nil }
        }
    }
    public private(set) var unseenWords: Unseen?
    public var saidUnseen: String?
    /// The photos and text files beside it. They stay when another computer is chosen.
    public let tray = PhotoTray()
    /// Those themselves. In memory only, as the text is.
    @ObservationIgnored var chosenPhotos: [String: any Attached] = [:]
    /// Which of them is on its way to the computer. A start goes out only after the last one.
    public internal(set) var onItsWay: PhotoOnItsWay?
    /// From the first one that goes there until the start is answered: what is said of that must not go before the finger, or lines would move then.
    var hasSentPhotos = false
    @ObservationIgnored var upload: Endable<MachineFailure?>?
    /// How many screens show it. After folding the new one can be there before the old one goes.
    @ObservationIgnored var screens = 0
    private var selectedMachine: MachineModel?
    public var machine: MachineModel? {
        get { selectedMachine }
        set {
            guard selectedMachine !== newValue else { return }
            selectedMachine = newValue
            // A folder belongs to its computer, and so does what is said of it there.
            lookup?.cancel()
            listOrder.drop()
            (place, doubt, known, held, order, isSilent, trail) = (nil, nil, nil, nil, [], false, [])
            (star, keptStar, knowsStar, pickerLists, heard) = (nil, nil, false, nil, nil)
            let lost = agreedWord?.word
            (page, wordPage, agreedWord, refusedWords, lastLook) = (nil, nil, nil, [:], nil)
            (picked, taken, modelSearch) = (nil, [:], "")
            model = nil
            choosing.end()
            (tapped, isSeen) = (nil, false)
            newRound()
            isFix = false
            inItsOwnCopy = true
            // One that was lost on the computer before says nothing on this one.
            lostWord = lost
            loading = UUID()
            outcome = whatStays
            let change = loading
            Task {
                guard loading == change else { return }
                await load()
            }
        }
    }
    /// Where it starts. Nil until the computer has said what it has or the person has chosen: a chat can be chosen before that. `choose` sets it.
    public internal(set) var place: Place?
    var doubt: Doubt?
    /// Nil until the first answer.
    var known: KnownFolders?
    /// An answer for which it is not the moment.
    @ObservationIgnored var held: ProjectList?
    /// The places of the rows.
    var order: [Place] = []
    /// The last question about the folders had no answer.
    var isSilent = false
    var star: Star?
    /// What the phone has of it.
    @ObservationIgnored var keptStar: Star?
    @ObservationIgnored private var knowsStar = false
    @ObservationIgnored var saving: Task<Void, Never>?
    /// Asks what the lists do not say of the chosen place.
    @ObservationIgnored var lookup: Task<Void, Never>?
    @ObservationIgnored var listOrder = AnswerOrder()
    /// Of the folders, that are under way.
    var reads = 0
    /// `folderNews` of the computer as they were last asked for.
    @ObservationIgnored var heard: Int?
    /// The way through the pages, for the stack of the sheet. A choice ends it.
    public var trail: [NewSessionPage] = [] {
        didSet { if trail.isEmpty, !oldValue.isEmpty { newRound() } }
    }
    /// What the computer had said when the picker was opened.
    var pickerLists: KnownFolders?

    /// The last call of `load` and the last computer. What was asked for before that ends there.
    @ObservationIgnored private var loading = UUID()
    /// Stays as it was chosen, whatever the computer says of it later. The next one is chosen by the person. Only the app's own first choice can
    /// be made anew (`isOpen`).
    public var model: ModelItem? {
        didSet {
            defer { dropWord() }
            isOpen = false
            if let model {
                picked = nil
                if model.saysWhoGetsIt, let harness { taken[harness] = model }
            }
            dropFix()
            // A tap on a row takes the sentence that stands there, also one on the row that is marked. One that is not there yet is taken as it comes.
            firstWho = isLineSeen == true ? newestWho : nil
            guard model?.id != oldValue?.id else { return }
            // It says who gets a message on the other one.
            page = nil
            refusedWords = [:]
            forget(.choice, .agent, .command, .start, .word)
            let before = harness(of: oldValue)
            lastHarness = model.flatMap { shown.harness(of: $0.backend)?.id }
            // It stays only where the new one has it too, and never for another harness.
            guard lastHarness != before || !efforts.contains(effort ?? "") else { return }
            // Nothing was said of it at one without efforts.
            let isLost = (model != nil || picked != nil) && (effort != nil || isEffortLost && efforts(of: oldValue).isEmpty)
            effort = nil
            isEffortLost = isLost
        }
    }
    /// That of the model, by its id, or the one that was tapped. A computer that was updated can name another one by now.
    public var harness: String? { model == nil ? picked : harness(of: model) }
    private func harness(of model: ModelItem?) -> String? { model.flatMap { shown.harness(of: $0.backend)?.id ?? lastHarness } }
    /// The harness that was tapped where the model says who gets the chat, until the person has taken one of its models.
    private var picked: String?
    /// The model that the person took of each such harness. Whoever comes back to it finds it marked, if it still says the same.
    @ObservationIgnored private var taken: [String: ModelItem] = [:]
    /// The one that it was chosen from, for where the computer does not name its backend any more.
    private var lastHarness: String?
    /// Nil is the vendor's own, and then none is sent. A higher one costs more, so only the person takes it.
    public var effort: String? {
        didSet {
            isOpen = false
            if effort == ModelItem.vendorsOwn { effort = nil }
            isEffortLost = false
            if effort != ModelItem.unlessOwn(oldValue) { forget(.choice) }
        }
    }
    /// The last tap was on another model, and that does not have the effort of before, or it was lost on the way there.
    private var isEffortLost = false
    /// The chips say it too, but they can be out of sight below a long list. A model without efforts has no "Default" either.
    public var effortNotice: String? { isEffortLost && showsEfforts ? ModelWords.effortLost : nil }
    /// The app chose from an answer that can be from long ago, and an earlier harness is off there. What comes after that one can be of another
    /// provider, and perhaps a paid one. So the choice is made again from each answer, until the person touches any of it, or the computer has
    /// said how things are now.
    private var isOpen = false
    /// The computer has answered twice since the sheet asked it first, so it has looked meanwhile.
    @ObservationIgnored private var isSeen = false
    /// It changes files by itself, always in a copy. Only for a registered folder, like the next one: elsewhere neither counts.
    public var isFix: Bool {
        get { wantsFix && offersFix }
        set {
            // A tap on what the app went back to is a choice too.
            guard newValue != wantsFix || isFixLost else { return }
            (wantsFix, isFixLost) = (newValue, false)
            forget(.agent, .command, .start)
            dropWord()
        }
    }
    private var wantsFix = false
    /// The person chose a fix, and an agent or a list since then took none.
    private var isFixLost = false
    /// The mark says it too, but it can be out of sight, and the line above "Start" just has nothing of a fix any more.
    public var fixNotice: String? { isFixLost ? ModelWords.fixLost : nil }
    /// Not where the computer says that the agent, or the model, takes none. Where it does not say it, it refuses the start.
    public var offersFix: Bool { agent?.modes?.contains("fix") != false }
    /// For good, or a session would change files by itself after the person has read that it asks.
    private func dropFix() { if wantsFix, !offersFix { (wantsFix, isFixLost) = (false, true) } }
    public var inItsOwnCopy = true {
        didSet {
            guard inItsOwnCopy != oldValue else { return }
            forget(.start)
            dropWord()
        }
    }

    /// Who is to say yes, as long as that holds (`word`).
    var agreedWord: AgreedWord?
    /// It did not go with what was chosen since, or with what the computer said.
    var lostWord: SessionSummary.Permissions?
    /// What the computer said to a start with each of them. It can be about what else was chosen, so it goes with that.
    var refusedWords: [SessionSummary.Permissions: String] = [:]
    public internal(set) var lastLook: LastLook?
    @ObservationIgnored let wordOpen: OpenPage
    /// What `wordPage` is about. It stays when the page is gone, because the screen of it goes a moment later.
    public internal(set) var wordOnPage: SessionSummary.Permissions?

    public private(set) var isBusy = false

    /// What came of the last try to start.
    struct Outcome {
        /// `agent`: only what runs it, or how, does not take this start, and the list of the computer says nothing of it. `command`: the same, or it is
        /// what the text begins with. `start`: the same, or it is for the folder. Only the words of the computer say which. `word`: who says yes.
        enum About { case choice, agent, command, start, place, word }
        var words: String
        /// What it is said of. Nil where another model and another place would change nothing about it.
        var about: About?
        /// The computer refused the model or the effort. Else it can be that who gets the chat has to be read once more.
        var isRefusal = false
        /// Why, in the words of the computer. The list says no more than that it is gone.
        var saysWhy = false
        /// The list had the reason since. What is put right there would else bring this back.
        var isInList = false
    }
    private var outcome: Outcome?
    /// Why the last try did not start a session. Once the list had the reason, only what else there is to say.
    public var problem: String? {
        let isInList = outcome?.isInList == true || outcome?.about == .choice && whyNot != nil
        return (isInList && outcome?.saysWhy != true ? whatStays : outcome)?.words
    }
    /// Whatever is chosen since, a session of an earlier try can be there.
    private var whatStays: Outcome? { unsure.isEmpty ? nil : Outcome(words: Self.earlier) }
    /// Another one is chosen, which nobody refused.
    func forget(_ others: Outcome.About...) { if let about = outcome?.about, others.contains(about) { outcome = whatStays } }

    @ObservationIgnored private let choosing: Shown<ModelOffer>
    @ObservationIgnored private let asking: OpenPage
    /// What stood there when the person began to choose.
    var frozen: ModelOffer? { choosing.frozen }
    /// The harness that was tapped although it cannot be chosen.
    private var tapped: String?
    /// The reads, for as long as `watch` runs. The next round of them begins when this one is cancelled.
    @ObservationIgnored private var round: Task<Void, Never>?
    /// Of the last pull.
    @ObservationIgnored private(set) var secondLook: Task<Void, Never>?
    /// There is a read to do once the person is not choosing and no start is under way.
    @ObservationIgnored private var isDue = false

    let app: AppModel
    /// Only an identical request on the same pairing can reuse an id after a lost reply.
    private var attempt: (computer: ObjectIdentifier, request: NewSession)?
    /// The ids of those that may have started a session, although no answer said so. What is written now can be another one. With who was to say yes
    /// there, where that was not a person: a later try with the same id does not take that back.
    private var unsure: [String: SessionSummary.Permissions] = [:]
    /// An earlier try can have started a session.
    var mayHaveStarted: Bool { !unsure.isEmpty }
    /// The start that is under way went out. Before that nothing can have started.
    @ObservationIgnored private var isSent = false
    private static let earlier = "An earlier try may have started a session. Check the list of sessions."

    public init(_ app: AppModel, machine: MachineModel? = nil) {
        self.app = app
        choosing = Shown(pause: app.environment.pause)
        asking = OpenPage(pause: app.environment.pause)
        wordOpen = OpenPage(pause: app.environment.pause)
        // The sheet awaits the initial load. Only a subsequent computer selection schedules another one.
        selectedMachine = machine ?? app.machines.first { $0.id == app.filter } ?? app.machines.first { $0.reach.isOnline } ?? app.machines.first
        tray.made = { [weak self] in self?.chosenPhotos[$0.sha256] = $0 }
        tray.changed = { [weak self] in self?.photosChanged() }
    }

    public var machines: [MachineModel] { app.machines }

    /// Why nothing can be started on a computer that is there: a finger confirms each start, and the key for that is void.
    public var keyNotice: String? {
        guard let machine, machine.isKeyGone, machine.absence == nil else { return nil }
        return "This phone cannot confirm anything on \(machine.name). Its key for that is gone, as it is after a change of Face ID or Touch ID. "
            + "Pair it again to start a session there."
    }

    // MARK: What it can run on

    /// By the newest answer. What can be started is judged by this one, and never by what stands there from before.
    private var offer: ModelOffer { machine?.offer ?? ModelOffer(nil) }
    /// What stands on the sheet.
    public var shown: ModelOffer { frozen ?? offer }
    /// All of the newest answer in one list, also what cannot be chosen.
    public var models: [ModelItem] { ModelItem.all(in: machine?.info) }
    /// There is no answer yet, and one can come. Why a computer is away is said elsewhere.
    public var isAsking: Bool { machine.map { $0.info == nil && $0.reach.isHopeful } ?? false }

    /// The models of the chosen harness.
    public var modelGroups: [ModelGroup] {
        var groups = shown.harnesses.first { $0.id == harness }?.groups ?? []
        // A harness that named no model when it was chosen can name some by now. What was chosen is none of them, so it stands above them.
        if let model, model.choice == nil, let own = shown.find(model), let index = groups.firstIndex(where: { $0.items.contains { $0.backend == own.backend } }),
            !groups[index].items.contains(where: { $0.id == own.id }) {
            // A title says who gets a chat on what is under it, and which model this one is, nobody knows.
            if groups[index].title == nil { groups[index].items.insert(own, at: 0) } else { groups.insert(ModelGroup(id: own.id, items: [own]), at: 0) }
        }
        return groups
    }

    public var markedModel: String? { model?.id }

    /// What the computer says of these models. It stands with all of them: on their page, and on the sheet where they have none.
    public var hints: [String] { (shown.harnesses.first { $0.id == harness }?.hints ?? []).map(Exact.shown) }
    public var hintsOnSheet: [String] { allModels == nil ? hints : [] }

    public var modelSearch = ""
    /// From the page with all of them back to the sheet, also with the one that was marked already.
    public func take(_ model: ModelItem) { (self.model, trail, modelSearch) = (model, [], "") }

    /// The computer cannot say whether the chosen one works, which is said beside it.
    public var isUnchecked: Bool { model.flatMap(shown.find)?.isUnchecked == true }

    /// Those of the chosen model beside "Default".
    public var efforts: [String] { efforts(of: model) }
    private func efforts(of model: ModelItem?) -> [String] { model.map { shown.find($0) ?? $0 }?.efforts ?? [] }
    /// The chosen model by the newest answer, also while the sheet still shows the one before.
    func hasEffort(_ effort: String) -> Bool { (chosen ?? model)?.efforts.contains(effort) == true }
    /// With one that its model has no more, there has to be a "Default" to tap, or nothing could be started for good.
    public var showsEfforts: Bool { !efforts.isEmpty || effort != nil }

    /// The harnesses of which the sheet says why they cannot be chosen: the one of the last tap, and the picked one, which can go off later.
    public var explained: [ModelOffer.Harness] { shown.harnesses.filter { $0.state == .off && [tapped, picked].contains($0.id) } }
    /// Why nothing can be started on it, in the computer's words. Each with its name, where that does not stand above them already: an older computer
    /// names no harness.
    public func reasons(_ harness: ModelOffer.Harness) -> [String] {
        harness.off.map { off in
            let why = off.hint.map(Exact.shown) ?? ModelWords.notAvailable(Exact.shown(machine?.name ?? ""))
            return harness.off.count > 1 || harness.name.isEmpty ? "\(Exact.shown(off.name)): \(why)" : why
        }
    }
    /// The picked harness, once it went off. Its models are gone then.
    private var pickedOff: ModelOffer.Harness? { explained.first { $0.id == picked } }
    /// The same for VoiceOver, and in the place of the models on the page with all of them.
    public var pickedNotice: String? { pickedOff.map { reasons($0).joined(separator: "\n") } }

    /// The chosen one as the computer has it now. While the sheet is open it can learn the models of a backend that named none, or what else
    /// one of them offers, as from the first session. `model` stays as it was chosen, or the same start would be another request.
    var chosen: ModelItem? { model.flatMap(offer.find) }
    var modelUnavailable: Bool { model != nil && chosen == nil }
    /// Where nobody knows what the model has, nothing speaks against an effort.
    private var effortUnavailable: Bool { effort.map { chosen?.choice?.efforts?.contains($0) == false } ?? false }

    /// Why nothing can be started with what is chosen. Not beside a refusal that says more, unless what runs the model is off since: that is news.
    public var modelNotice: String? { outcome?.saysWhy == true && model.flatMap { offer.off($0.backend) } == nil ? nil : whyNot }

    /// The app takes no other one by itself: that can be one of another provider.
    private var whyNot: String? {
        guard let model, let machine else { return nil }
        let name = Exact.shown(chosen?.name ?? model.name)
        if modelUnavailable {
            guard let off = offer.off(model.backend) else { return ModelWords.gone(name, machine.name) }
            return off.hint.map(Exact.shown) ?? ModelWords.off(name, machine.name)
        }
        return effortUnavailable ? ModelWords.effortGone(name) : whyNoUltracode
    }
    private var isUltracode: Bool { effort == ModelWords.ultracode && agent?.id == "claude-acp" }
    /// It needs workflows, and not every session has them. The list of the computer is for all of them.
    private var whyNoUltracode: String? {
        guard isUltracode else { return nil }
        if isFix { return ModelWords.noUltracode("go with \u{201C}Fix by itself\u{201D}") }
        if word == .auto { return ModelWords.noUltracode("go with \u{201C}\(AskingWords.name(word))\u{201D}") }
        return place?.picked == nil ? nil : ModelWords.noUltracode("work in a folder that is not registered")
    }
    /// Below the efforts: what the chosen one does, where its name does not say it.
    public var effortNote: String? { isUltracode && whyNoUltracode == nil ? ModelWords.howUltracodeIs(asks: word == .ask) : nil }

    /// The refusal of the last try has said it already, and nobody has to hear it twice. What to do is only in a hint, and with Codex and opencode the
    /// refusal has the words of that.
    public var isNoticeKnown: Bool {
        guard let outcome, outcome.isRefusal, let modelNotice else { return false }
        return !outcome.saysWhy && model.flatMap { offer.off($0.backend)?.hint } == nil || outcome.words.hasPrefix(modelNotice)
    }

    /// The first harness of the computer, or monad's own loop where that is off. Any other one can be of another company and on another bill, so it
    /// needs a tap, and without one nothing is chosen. One that was not checked is as good as a ready one.
    private var firstChoice: ModelItem? {
        guard model == nil && picked == nil || isOpen, frozen == nil else { return nil }
        let first = offer.harnesses.first?.id
        return offer.harnesses.first { $0.state != .off && ($0.id == first || $0.items.allSatisfy(\.isNative)) }.flatMap(self.first)
    }
    /// Nobody should begin with a bill because of the order in a file, nor with a company because of the order in a list.
    private func first(of harness: ModelOffer.Harness) -> ModelItem? {
        let items = harness.items.filter { !$0.saysWhoGetsIt }
        return items.first { $0.provider?.paid != true } ?? items.first
    }
    private func chooseFirst() {
        guard let firstChoice else { return }
        if firstChoice.id != model?.id { model = firstChoice }
        let isOpen = !isSeen && offer.harnesses.first?.state == .off
        // Whoever watches would hear of it each time.
        if isOpen != self.isOpen { self.isOpen = isOpen }
    }

    /// One that cannot be chosen says why, and is looked at: the person may have put it right just now.
    public func choose(harness id: String) {
        guard let one = shown.harnesses.first(where: { $0.id == id }) else { return }
        isOpen = false
        tapped = one.state == .off ? id : nil
        if one.state == .off {
            choosingEnded()
            newRound()
        } else if id != harness {
            let next = first(of: one) ?? taken[id].flatMap { old in one.items.first { $0.id.isSameId(old.id) && $0.isSaid(as: old) } }
            if next == nil { picked = id }
            (model, modelSearch) = (next, "")
        }
    }
    /// The harness is chosen and its model is not.
    public var isModelMissing: Bool { picked != nil && pickedOff == nil }

    /// The person is choosing: a finger or VoiceOver is on something that can be chosen. It is over 5 s after the last of these.
    /// `stays`: it goes on until the next call, as while VoiceOver is there.
    public func touched(stays: Bool = false) {
        // Whoever watches would hear of it each time.
        if isOpen { isOpen = false }
        hold(stays: stays)
    }

    /// The page moves under a finger. No row there goes or comes then either, but the choices can be out of sight, so what the app chose is not
    /// the person's yet.
    public func scrolled(stays: Bool = false) {
        let wasPull = isPull
        (isScrolling, isPull) = (stays, isPull && stays)
        if !wasPull { hold(stays: stays) }
    }
    @ObservationIgnored private var isScrolling = false
    /// The page moves because the person pulls it. What they pull for is seen at once, also when the finger lets go only after that.
    @ObservationIgnored private var isPull = false

    private func hold(stays: Bool) {
        // Nothing stands there before the first answer, and what comes with it is not held back.
        guard machine?.info != nil else { return }
        choosing.touched(offer, stays: stays) { [weak self] in self?.choosingEnded() }
    }

    /// At once, as when the person goes on to write.
    public func choosingEnded() {
        choosing.end()
        takeHeld()
        chooseFirst()
        lookIfDue()
    }

    // MARK: Reading again

    /// Reads what the computer offers, as long as the sheet is on screen: whoever calls this ends it. What is wrong there is often being put
    /// right while somebody waits for it. Each call begins with two reads, so the sheet calls it only while the app is in front, and once more
    /// when it is there again.
    public func watch() async {
        async let first: Void = chooseWhenItCan()
        async let news: Void = readFoldersAtNews()
        async let list: Void = endRefusals()
        async let fix: Void = dropFixWhereItGoes()
        async let word: Void = dropWordWhereItGoes()
        while !Task.isCancelled {
            let round = Task { await look() }
            self.round = round
            await withTaskCancellationHandler { await round.value } onCancel: { round.cancel() }
        }
        await first
        await news
        await list
        await fix
        await word
    }

    /// The first answer with something in it can also come with everything else that is read of a computer.
    private func chooseWhenItCan() async {
        for await _ in Observations({ self.firstChoice }) { chooseFirst() }
    }

    /// A list can take it away too, and a later one can have it again.
    private func dropFixWhereItGoes() async {
        for await _ in Observations({ self.offersFix }) { dropFix() }
    }
    private func dropWordWhereItGoes() async {
        for await _ in Observations({ self.agreedWord?.word == self.word }) { dropWord() }
    }

    /// What a refusal said of the choice goes for good with the notice of the list that has the reason. When that comes once more, it is news.
    private func endRefusals() async {
        for await _ in Observations({ (self.outcome?.isRefusal, self.whyNot) }) {
            let isInList = whyNot != nil
            guard let outcome, outcome.isRefusal, outcome.isInList != isInList else { continue }
            if isInList { self.outcome?.isInList = true } else { self.outcome = whatStays }
        }
    }

    /// Now and 2 s later: monadd answers with what it saw last, and looks only then. After that only while nobody can say that the chosen one
    /// can be started, and while the sheet says of one why it cannot be chosen: that is perhaps being put right. And every 2 s for as long as the
    /// next answer can say who gets a message to Claude Code: a look takes longer on a busy computer.
    private func look() async {
        isDue = false
        var answers = 0
        var pauses: [Duration] = [.seconds(5), .seconds(15)]
        while !Task.isCancelled {
            var isMoreToCome = false
            // An older computer does not say how its harnesses stand, so there is nothing to wait for.
            let isOlder = machine?.info?.supportsHarnesses == false
            if isOlder ? answers == 0 : answers < 2 || !explained.isEmpty || picked == nil && chosen?.isUnchecked != false || isWhoToCome {
                if !canRead {
                    isDue = true
                } else if await machine?.readOffer() == true {
                    answers += 1
                    isMoreToCome = answers == 1 || isWhoToCome
                    if answers == 2 {
                        isSeen = true
                        chooseFirst()
                        isOpen = false
                    }
                }
            }
            await app.environment.pause(isMoreToCome ? .seconds(2) : pauses.isEmpty ? .seconds(30) : pauses.removeFirst())
        }
    }

    /// Where nobody watches there is no round, and nothing is read. It begins too when a page that lay over the sheet is gone: the computer can have
    /// changed meanwhile, and once all is well nothing more is read.
    private func newRound() { round?.cancel() }
    private func lookIfDue() { if isDue { newRound() } }

    /// For a pull, as `ConversationModel.lookAgain` has it. Nothing is read while a start is under way or the page is open. Nobody has chosen by it, so
    /// the app's own first choice stays open.
    public func lookAgain() async {
        guard !isBusy, !isCovered, let machine else { return }
        isDue = false
        isPull = isScrolling
        choosingEnded()
        _ = await machine.readOffer()
        // Of a slow computer that was left meanwhile. The next one can have been asked by now.
        guard machine === self.machine else { return }
        secondLook?.cancel()
        secondLook = Task { [weak self, pause = app.environment.pause] in
            await pause(.seconds(2))
            guard !Task.isCancelled, let self, machine === self.machine else { return }
            if canRead { _ = await machine.readOffer() } else { isDue = true }
        }
    }
    /// Not while the rows have to stay, and nothing beside a start.
    private var canRead: Bool { frozen == nil && !isBusy && !isCovered }

    public func load() async {
        guard let selected = machine else { return }
        let request = UUID()
        loading = request
        if !knowsStar {
            let kept = await selected.star()
            guard machine === selected else { return }
            if !knowsStar { (star, keptStar, knowsStar) = (kept, kept, true) }
        }
        // It says whether there are other folders than the registered ones.
        if selected.info == nil { await selected.refresh() }
        await readFolders()
        guard loading == request, machine === selected, app.machine(selected.id) === selected else { return }
        chooseFirst()
    }

    /// What was wrong with the last place is not said of the next one. And the settings of another folder can offer what these left out.
    func placeChosen(isOther: Bool) {
        forget(.place)
        guard isOther else { return }
        refusedWords = [:]
        forget(.choice, .start, .word)
    }

    /// What came when it was not the moment for it.
    private func takeHeld() { if let held { take(held) } }

    public var canStart: Bool {
        guard let machine, app.machine(machine.id) === machine, !machine.isKeyGone, model != nil, !modelUnavailable, !effortUnavailable, whyNoUltracode == nil, named != nil
        else { return false }
        guard tray.making == 0, whyNotThese == nil, !tray.isEmpty || !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        return !isBusy && machine.reach.isOnline
    }

    // MARK: Who gets it

    /// The page that says who gets the message, while it is open. It covers the sheet, on which everything stays. What came meanwhile stands there
    /// once it is gone.
    public private(set) var page: AgreementPage? {
        get { asking.page }
        set {
            let isEnd = asking.page != nil && newValue == nil
            asking.page = newValue
            if newValue == nil { takeHeld() }
            if isEnd { newRound() }
        }
    }
    /// That page, or the one of who says yes. What came meanwhile waits for the end of either.
    var isCovered: Bool { page != nil || wordPage != nil }
    func uncovered() {
        takeHeld()
        newRound()
    }

    /// As the computer has it now. By that the sheet says who gets the message, and the same goes out with the start.
    var entry: MachineInfo.Backend? { model.flatMap { model in machine?.info?.backends?.entry(model.backend) } }
    /// The same, or that of the tapped harness while none of its models is chosen.
    var agent: MachineInfo.Backend? {
        guard let picked, let info = machine?.info else { return entry }
        return info.backends?.first { info.harness(of: $0.id)?.id == picked }
    }

    /// Whether the button of the sheet leads to the page, and only the one there starts. The sheet says it itself, right above that button, where the
    /// provider allows it, if there is room for all of it, and if it is what the person read there.
    public var needsPage: Bool {
        // That no model is chosen is for no page.
        !isModelMissing && (changeNotice != nil || isLineSeen == false || providerNeedsPage)
    }
    private var providerNeedsPage: Bool { entry?.provider?.needsPage(isCompared: machine?.info?.supportsDetails == true) == true }
    /// Whether that button does something: it opens the page, or starts.
    public var isReady: Bool { canStart && (needsPage || isLineSeen == true) }

    /// The sentence that was read, for as long as the start is under way: what stands above the button is what the finger is asked for. Only `isStillSo`
    /// puts another one in its place.
    private var readWho: WhoGetsIt?
    private var who: WhoGetsIt? { readWho ?? newestWho }
    /// By the newest answer. Nil where nothing can be started on what is chosen: the sheet says why then.
    private var newestWho: WhoGetsIt? {
        guard let machine, let entry, let chosen else { return nil }
        return WhoGetsIt(entry, chosen, on: machine.name)
    }
    /// The fallback stands there, and the next answer can say it for sure.
    private var isWhoToCome: Bool { newestWho?.source == .usually && machine?.saysWhoSoon == true }
    /// The chosen one by the newest answer, where nobody but the model says who gets the message.
    private var decider: ModelItem? { entry.flatMap { entry in chosen.flatMap { $0.decides(on: entry) ? $0 : nil } } }

    /// Who gets the message, right above the place, or that no model is chosen. Nil where the provider needs a page, for that says it.
    public var whoLine: String? {
        if isModelMissing { return ModelWords.noModelYet }
        return providerNeedsPage ? nil : who?.sentence
    }
    /// What the computer says of the provider besides. Under the chosen model.
    public var whoGetsIt: String? { whoLine == nil ? nil : who?.more }

    /// The sentence that the person had on screen since they chose this model. By it the sheet knows what is news. Where the model says it, `model`
    /// has the one of the tap.
    private var firstWho: WhoGetsIt?
    /// Above the line, where the person read or tapped another one. That the new one was on screen is not enough: whoever looks away for a moment would
    /// not know of it. A tap on the row of the model takes it. Nil while a start is under way: the line is the one that was read then.
    public var changeNotice: String? {
        guard readWho == nil, whoLine != nil, let machine, let model else { return nil }
        if let decider { return decider.isSaid(as: model) ? nil : ModelWords.changedBeforeTheStart(machine.name) }
        guard let firstWho, let newestWho, newestWho != firstWho, !newestWho.isSameCompany(as: firstWho) else { return nil }
        return newestWho.notice(after: firstWho, on: machine.name)
    }
    /// Both, for VoiceOver to say by itself. Not while the page is open: VoiceOver goes to what that says of it.
    public var spokenChange: String? {
        guard page == nil, let changeNotice, let whoLine else { return nil }
        return "\(changeNotice) \(whoLine)"
    }

    /// The last line that was measured, and whether all of it was on screen.
    private var seenLine: (line: String, isWhole: Bool)?
    /// Nil until this line was measured. Then nothing starts, and the button does not say "Next" for a blink.
    private var isLineSeen: Bool? { seenLine.flatMap { $0.line.isSameId(whoLine) ? $0.isWhole : nil } }
    /// A part of the line, measured while the start is under way, after all of it was seen.
    @ObservationIgnored private var lateReading: (line: String, reading: Reading)?
    /// What of `whoLine` is on screen, each time that this changes.
    public func saw(_ reading: Reading, ofLine line: String) {
        // What was seen at the tap stays seen. The keyboard goes by it, and so does what was said of an earlier try, so the box gets another size, and with
        // very large letters only the end of the line is in it then. Nothing at all is another thing: something covers the line.
        let isLate = readWho != nil && isLineSeen == true && line.isSameId(whoLine) && !reading.isComplete && !reading.isEmpty
        lateReading = isLate ? (line, reading) : nil
        if isLate { return }
        // Whoever watches would hear of it each time.
        if seenLine.map({ $0.isWhole == reading.isComplete && $0.line.isSameId(line) }) != true { seenLine = (line, reading.isComplete) }
        guard isLineSeen == true, let who else { return }
        // Of the fallback and the sentence that names Anthropic the second one counts: with any other one after it, two of the computer differ.
        if firstWho.map({ $0.source == .usually && who.isSameCompany(as: $0) }) ?? true { firstWho = who }
    }

    /// Opens the page. Nothing is sent.
    public func next() {
        guard !isUnseenUnsaid, canStart, !isCovered, needsPage else { return }
        (page, isOpen) = (whoGetsItNow(), false)
    }
    /// Nil where nothing can start with what is chosen. Why stands on the sheet then.
    private func whoGetsItNow(note: String? = nil) -> AgreementPage? {
        guard let entry, let chosen, let newestWho, !effortUnavailable else { return nil }
        return AgreementPage(newestWho, chosen, of: entry, note: note)
    }

    /// Back to the sheet. Nothing was sent, and nothing is remembered.
    public func notNow() {
        guard page != nil, !isBusy else { return }
        backToTheSheet()
    }

    private func backToTheSheet(_ words: String? = nil) {
        (page, outcome) = (nil, words.map { Outcome(words: $0) } ?? whatStays)
    }
    /// Where the person is. `isFinal`: another tap there would bring the same.
    func nothingStarted(_ words: String, isFinal: Bool = false) {
        if page == nil || isFinal { backToTheSheet(withEarlier(words)) } else { page?.stays(withEarlier(words)) }
    }

    /// What of the sentence on the page is on screen, each time that this changes: also when something covers it, and then it is nothing. `page` is
    /// the id for which it was measured.
    public func saw(_ reading: Reading, of page: AgreementPage.ID) { asking.saw(reading, of: page) }

    /// On the button that starts, while the phone waits for a better answer. It is none of `sending`: nothing can be stopped by that.
    public private(set) var askingWho: String?
    /// The same before it is there. The button has the room for it before anybody reads above it, so that nothing moves then.
    public var longestAsking: String? { (page?.entry ?? entry)?.id == "claude-acp" ? machine.map { ModelWords.asking(Exact.shown($0.name)) } : nil }

    /// Asks once more who gets the message, right before the person confirms. Where it is not what they read, nothing is signed. `read`: the model with what
    /// it said there, where it is the one that says it.
    private func isStillSo(_ read: ModelItem?, on machine: MachineModel) async -> Bool {
        let begin = app.environment.now()
        while true {
            if let failure = await machine.askForOffer() {
                // The photos and files are on the computer already, so it cannot say that nothing was sent.
                let words = withEarlier((tray.isEmpty ? nil : whyNotWithPhotos(failure, on: machine)) ?? machine.words(for: failure))
                if page == nil { outcome = Outcome(words: words) } else { page?.stays(words) }
                return false
            }
            // With an effort that is gone nothing starts, whoever gets the message.
            guard isWhoToCome, !effortUnavailable else { break }
            guard app.environment.now().timeIntervalSince(begin) < 10 else {
                machine.nobodyWaitsForWho()
                break
            }
            askingWho = ModelWords.asking(Exact.shown(machine.name))
            await app.environment.pause(.seconds(2))
        }
        askingWho = nil
        let was = readWho, now = whoGetsItNow()
        if let read {
            if now?.model?.isSaid(as: read) == true { return true }
        } else if let page {
            // Of a provider its settings count too, and nobody can read those.
            if let before = page.entry, let entry = now?.entry, page.who == now?.who, Agreement(entry) == Agreement(before) { return true }
        } else if let was, let who = now?.who {
            if who == was { return true }
            if who.isSameCompany(as: was) {
                // It says for sure what the other one supposes, or only got too old. So it stands there for a second, and the finger follows, if all of it
                // has room, and if nothing else came in that second.
                readWho = who
                await app.environment.pause(.seconds(1))
                if isLineSeen == true, isWhoAsRead { return true }
            }
        }
        showWhoGetsItNow(after: was, on: machine)
        return false
    }

    /// Whether the newest answer says what was read, or what is the same company for a person.
    private var isWhoAsRead: Bool {
        guard let readWho, let newestWho else { return false }
        return newestWho == readWho || newestWho.isSameCompany(as: readWho)
    }

    /// It is another one than what was read. What is said now is read before anything is signed, also when it reads the same.
    private func showWhoGetsItNow(after read: WhoGetsIt?, on machine: MachineModel) {
        let notice = read.flatMap { newestWho?.notice(after: $0, on: machine.name) } ?? ModelWords.changedBeforeTheStart(machine.name)
        guard let now = whoGetsItNow(note: withEarlier(notice)) else { return backToTheSheet() }
        page = now
    }

    /// What stood on the sheet of all this, for the computer to compare. Nil for one that would refuse the field.
    private func seen(_ place: Place, _ provider: MachineInfo.Provider?) -> NewSession.Shown? {
        guard machine?.info?.supportsDetails == true else { return nil }
        let folder: NewSession.Shown.Folder? = switch place {
        case .chat: nil
        // The computer registers nothing else.
        case .project: .init(registered: true, repository: true)
        case .folder(let picked): picked.repository.map { .init(registered: false, repository: $0) }
        }
        return provider == nil && folder == nil ? nil : .init(provider: provider.map(NewSession.Shown.Provider.init), folder: folder)
    }

    // MARK: The start

    /// Asks for a fingerprint, and gives the session that began. Where it has to be read first who gets the message, this opens the page for that, and
    /// counts only once it was read there.
    public func start() async -> SessionItem? {
        guard !isUnseenUnsaid else { return nil }
        guard page != nil || isReady && !needsPage else {
            next()
            return nil
        }
        // What stands on the sheet at the tap. The person confirms the words of this one, and the same one is sent.
        guard canStart, wordPage == nil, page?.canSign != false, let machine, let model, let named else { return nil }
        let photos = tray.attachments
        let provider = page == nil ? entry?.provider : page?.entry?.provider
        // What the person read, on the page or on the sheet, where the model says it.
        let read = page == nil ? decider : page?.model
        readWho = page?.who ?? newestWho
        (isBusy, isOpen, outcome) = (true, false, nil)
        // It was read there. At a model without efforts nothing said it, and the start can be in vain.
        if showsEfforts { isEffortLost = false }
        (isFixLost, lostWord) = (false, nil)
        page?.isBusy = true
        defer {
            (isBusy, hasSentPhotos, readWho, askingWho) = (false, false, nil, nil)
            page?.isBusy = false
            // From now on what is on screen counts again.
            if let lateReading { saw(lateReading.reading, ofLine: lateReading.line) }
            takeHeld()
            lookIfDue()
        }
        guard await bring(photos, to: machine) else { return nil }
        // Of a provider that stands above the button the computer compares what was shown, and of everything else nothing.
        if page != nil || provider == nil, await !isStillSo(read, on: machine) { return nil }
        // The computer can have said meanwhile that this model sees none, and the sheet says that.
        if whyNotThese != nil {
            backToTheSheet()
            return nil
        }
        // A tap on the page is one under the sentence there.
        if let read { self.model = read }
        firstWho = readWho
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        var new = NewSession(
            projectId: named.place.project?.id, folder: named.place.picked?.ref, backend: model.backend, model: model.choice?.id, effort: effort,
            mode: named.isFix ? .fix : .interactive, ownCopy: named.isInCopy, prompt: NewPrompt(text: text, attachments: photos), shown: seen(named.place, provider))
        if let attempt, attempt.computer == ObjectIdentifier(machine) {
            var retry = new
            retry.prompt.id = attempt.request.prompt.id
            // No answer came to it, so it goes out as it was signed. With what is shown by now it would be another one, and be refused.
            if unsure[retry.prompt.id] != nil { retry.shown = attempt.request.shown }
            // Who says yes there is not compared. With another one it keeps its id, so that the computer makes one session of it at most.
            if retry == attempt.request, retry.prompt.text.utf8.elementsEqual(attempt.request.prompt.text.utf8) { new = retry }
        }
        attempt = (ObjectIdentifier(machine), new)
        isSent = false
        let isRead: @MainActor @Sendable () -> Bool = {
            // The computer compares a provider with what was shown, and nothing of anybody else.
            if let read {
                guard self.decider?.isSaid(as: read) == true else { return false }
            } else if provider == nil {
                guard self.isWhoAsRead else { return false }
            }
            // And of who says yes there it compares nothing with what was read.
            return self.word == named.word && self.page?.isRead ?? (self.isLineSeen == true)
        }
        // Until the last photo or file is there somebody can have gone to something else, and a finger counts for what was in sight.
        let mayAsk: @MainActor @Sendable () -> Bool = { (photos.isEmpty || self.isInSight(on: machine)) && isRead() }
        // What a person read of who gets it counts for one question.
        let answer = await machine.start(
            new, word: named.word, reason: FolderWords.reason(named, with: readWho?.whom), isOneTry: true, mayAsk: mayAsk, onSending: { self.isSent = $0 })
        switch answer {
        case .success(let summary): return began(summary, named, new.prompt.id, on: machine)
        case .failure(.startedBefore(let session)): return await startedBefore(session, named, new.prompt.id, on: machine)
        case .failure(let failure): await failed(failure, named, new.prompt.id, on: machine)
        }
        return nil
    }

    private func began(_ summary: SessionSummary, _ named: NamedPlace, _ id: String, on machine: MachineModel) -> SessionItem {
        page = nil
        unsure[id] = nil
        if named.place.picked?.repository == true, summary.needsSignature { machine.startNotices[summary.id] = FolderWords.noRepository(named.readsUnasked) }
        return machine.item(summary)
    }

    /// An earlier try with this id made a session, for another word. It is the one that was meant, if the message is in it: where the agent did not start, or
    /// monadd ended, the computer names it too, and nothing will ever run there.
    private func startedBefore(_ session: String, _ named: NamedPlace, _ id: String, on machine: MachineModel) async -> SessionItem? {
        let first = unsure[id] ?? .ask, isMadeToAsk = named.word == .ask && first != .ask
        // Whoever starts it under "Ask me" wants to be asked there, and may put the phone away now. It needs nothing that is read of the session.
        if isMadeToAsk { machine.askAgain(session) }
        await machine.find(session, again: true)
        switch await machine.look(for: id, in: session) {
        case .isThere:
            guard let summary = machine.summary(of: session) else { break }
            // Of several tries in doubt only the session knows which one it was.
            if isMadeToAsk { machine.startNotices[session] = AskingWords.earlierTry(machine.asking(in: session).flatMap { $0.isFree ? $0.word : nil } ?? first) }
            return began(summary, named, id, on: machine)
        case .isNotThere(let why):
            (attempt, unsure[id]) = (nil, nil)
            // As when it refuses the start itself, what it offers can be another by now.
            isDue = true
            (page, outcome) = (nil, Outcome(words: withEarlier(AskingWords.withoutTheMessage(on: machine.name, why)), about: .start))
            return nil
        case .unknown: break
        }
        mayHaveBegun(id, .ask)
        let there = first == .ask ? nil : AskingWords.startedBefore(first, isMadeToAsk: isMadeToAsk)
        backToTheSheet([machine.words(for: .startedBefore(session: session)), there, "Check the list of sessions."].compactMap(\.self).joined(separator: " "))
        return nil
    }

    private func mayHaveBegun(_ id: String, _ word: SessionSummary.Permissions) { unsure[id] = word == .ask ? unsure[id] ?? .ask : word }

    private func failed(_ failure: MachineFailure, _ named: NamedPlace, _ id: String, on machine: MachineModel) async {
        // It went while the number was on its way, and the notice says that.
        if failure == .notAsked, word != named.word {
            dropWord()
            return backToTheSheet()
        }
        let code = if case .refused(_, let code, _) = failure { code } else { "" }
        let isWordRefused = ["permissions_refused", "permissions_changed"].contains(code)
        // That it was not agreed to is said of what was shown, and never of a start whose message went out.
        let isRecorded = [
            "start_failed", "project_rules_unreadable", "folder_changed", "agreement_needed", "model_unavailable", "effort_unavailable", "not_writable", "session_closed",
            "queue_full", "permissions_refused", "permissions_changed", "attachment_missing",
        ].contains(code)
        let isUnsure = failure.mayHaveRun && isSent && !isRecorded
        var about: Outcome.About? =
            switch code {
            case "model_unavailable", "effort_unavailable", "backend_unavailable": .choice
            case "mode_refused": .agent
            case "command_refused": .command
            case "start_failed", "project_rules_unreadable": .start
            case "permissions_refused", "permissions_changed": .word
            default: nil
            }
        // What stands on the sheet was not so any more.
        if about == .choice || ["start_failed", "mode_refused"].contains(code) { isDue = true }
        if ["project_unavailable", "folder_changed"].contains(code), place?.id == named.place.id {
            about = .place
            // A chat gets a new folder at each start, so this one says nothing against the next.
            if named.place != .chat { placeRefused() }
        }
        if isRecorded {
            // The computer records these refusals against this id. A deliberate new Start can try again.
            attempt = nil
            unsure[id] = nil
        }
        if isUnsure { mayHaveBegun(id, named.word) }
        let ofPhotos = tray.isEmpty ? nil : whyNotWithPhotos(failure, on: machine)
        var words = ofPhotos.map(withEarlier) ?? words(for: failure, machine, inDoubt: isUnsure ? unsure[id] : nil)
        if isWordRefused, named.word != .ask {
            // It stands at the row too, for whoever goes there next.
            let why = machine.words(for: failure)
            (refusedWords[named.word], agreedWord, words) = (why, nil, withEarlier("\(why)\n\(ModelWords.fixLost)"))
        }
        // Without an answer the words of the computer have to do.
        if failure.needsAgreement, await machine.readOffer() {
            if let page { return showWhoGetsItNow(after: page.who, on: machine) }
            // This start is over, so the line is the one of now. Right above another sentence stands that it changed.
            readWho = nil
            if modelUnavailable || changeNotice != nil { return backToTheSheet() }
            outcome = Outcome(words: withEarlier(ModelWords.changedBeforeTheStart(machine.name)), about: .choice)
        // It did not go out, or was too late. Whoever is on the page can tap once more there.
        } else if page != nil, ["nonce_refused", "attachment_missing"].contains(code) || !isSent && !failure.isFinal {
            page?.stays(words)
        } else {
            // A local model in Claude Code has no entry that could say why it is off.
            let isLocal = model.map { ModelItem.isLocal($0.backend) } == true && code == "backend_unavailable"
            let saysWhy = isLocal || ["model_unavailable", "effort_unavailable"].contains(code) && !Words.saysNoReason(failure)
            (page, outcome) = (nil, Outcome(words: words, about: about, isRefusal: about == .choice, saysWhy: saysWhy))
        }
    }

    /// The same with that an earlier try may have started a session, where one may. On a line of its own: the words of the computer can end with a
    /// command, and nothing may be put to that.
    func withEarlier(_ words: String) -> String { !mayHaveStarted ? words : "\(words)\n\(Self.earlier)" }

    /// Whoever reads only that this try failed would start a second session beside one that runs. `inDoubt`: this one may have started one, in which this
    /// one says yes.
    private func words(for failure: MachineFailure, _ machine: MachineModel, inDoubt: SessionSummary.Permissions?) -> String {
        let isTooLate = if case .refused(_, "nonce_refused", _) = failure { true } else { false }
        // Where something else than the time can be the reason, the other words say both.
        let isOnlyLate = (entry?.provider != nil || decider != nil) && word == .ask
        let words = isTooLate && isOnlyLate ? ModelWords.tooLateToStart : machine.words(for: failure)
        if unsure.isEmpty { return words }
        if case .notConfirmed = failure {
            return "Not confirmed. This try was not sent, but an earlier one may have started a session. Check the list of sessions."
        }
        guard let inDoubt else { return failure.isDoubt ? Self.earlier : withEarlier(words) }
        let doubt = inDoubt == .ask ? "The session may have started all the same. Check the list of sessions." : AskingWords.mayHaveStarted(inDoubt)
        return failure.isDoubt ? doubt : "\(words)\n\(doubt)"
    }
}
