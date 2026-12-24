import Foundation
import MonadKit

/// A folder that can be chosen.
public struct FolderRow: Identifiable, Equatable, Sendable {
    public let id: Place.ID
    /// What a tap chooses. For one that changed since the row came it can be another kind of the same folder.
    public let place: Place
    public let name: String
    /// The way to it, whole up to 120 characters. Nil outside of every area.
    public let path: String?
    /// The area that the way begins in, when there are several.
    public let area: String?
    public let branch: String?
    /// Why it cannot be used, or what a tap does now.
    public let note: String?
    public let isStarred: Bool
    public let isChosen: Bool
    /// Where a way that is longer can be read whole. A tap opens that and chooses nothing.
    public let page: FolderStep?
}

/// Where the session starts.
extension NewSessionModel {
    /// What else than the lists speaks against the chosen place. It goes with the next choice. `looking` waits for the folder above it, and
    /// `asking` for new lists.
    enum Doubt { case looking, asking, silent, unusable }

    private enum Standing { case good, looking, silent, unusable, registered }

    private func standing(of place: Place) -> Standing {
        if place.id == self.place?.id, let doubt {
            return switch doubt {
            case .looking, .asking: .looking
            case .silent: .silent
            case .unusable: .unusable
            }
        }
        return switch known?.standing(of: place) {
        case .good?: .good
        case .registered?: .registered
        case .gone?: .unusable
        // A chat needs no list.
        case nil: place == .chat ? .good : .unusable
        }
    }

    // MARK: What stands on the sheet

    /// No folder is known yet, and the answer can still come.
    public var isReadingFolders: Bool { known == nil && foldersProblem == nil }
    /// `load` asks again.
    public var foldersProblem: String? { known == nil && isSilent ? machine.map { FolderWords.noLists($0.name) } : nil }

    /// The folders, without "Other folder" and "No folder". Which ones and in what order is decided once for a sheet: later answers change
    /// only what a row says of itself.
    public var rows: [FolderRow] { order.map(row) }

    /// Whether there is a way to folders that have no row.
    public var hasOtherFolders: Bool { known != nil && machine?.info?.supportsFolders == true }
    /// Beside "Other folder". Nil without an area.
    public var otherFoldersDetail: String? { known.flatMap { $0.areas.isEmpty ? nil : FolderWords.within($0.areas.compactMap { area($0.id) }) } }
    /// Below "No folder", where that is all there is.
    public var nothingToChoose: String? { known.map { $0.projects.isEmpty && $0.recent.isEmpty && $0.areas.isEmpty } == true ? FolderWords.nothingRegistered : nil }

    /// Above Start: where it goes and what the agent can do there. Nil while nothing can start, and then `placeNotice` says why.
    public var placeLine: String? { named.map(FolderWords.line) }

    /// Why nothing starts in the chosen place. The app takes no other one by itself.
    public var placeNotice: String? {
        guard let place, let name = name(place) else { return nil }
        return switch standing(of: place) {
        case .good: nil
        case .looking: FolderWords.looking
        case .silent: FolderWords.unanswered(name)
        case .registered: FolderWords.registeredByNow
        case .unusable: FolderWords.unusable(name)
        }
    }

    /// Under a picked folder, never cut.
    public var placeFacts: [String] {
        guard let picked = place?.picked else { return [] }
        return [FolderWords.asksFirst] + (picked.repository == false ? [FolderWords.readsAll] : [])
    }

    /// The same behind "More".
    public var placeDetails: [String] {
        guard let picked = place?.picked else { return [] }
        return (picked.repository == true ? [FolderWords.register, FolderWords.readsFiles] : []) + [FolderWords.gitRunsPrograms]
            + (model?.isNative == true ? [] : [FolderWords.whichRules])
    }

    /// Under Model: monad's own loop reads neither the instructions nor the rules of a folder.
    public var instructionsNotice: String? { model?.isNative == true && place != nil && place != .chat ? FolderWords.noInstructions : nil }

    // MARK: Names

    private var isMac: Bool { machine?.isMac == true }

    private func path(_ folder: FolderRef, atMost limit: Int? = nil) -> String { Exact.path(folder.path, onMac: isMac, atMost: limit) }

    /// Also one that went off the list while the picker shows it.
    private var namedAreas: [Area] {
        let now = known?.areas ?? []
        return now + (pickerLists?.areas ?? []).filter { old in !now.contains { $0.id == old.id } }
    }

    /// Two with one name are told apart by the end of the id, as two computers are. Nil when nobody knows its name.
    func area(_ id: String) -> String? {
        let areas = namedAreas
        func name(_ area: Area) -> String { Exact.name(area.name, onMac: isMac, atMost: Exact.roomInAQuestion) }
        guard let own = areas.first(where: { $0.id == id }).map(name) else { return nil }
        return areas.count { name($0) == own } > 1 ? "\(own) \u{B7} \(id.suffix(8))" : own
    }

    private func name(_ project: Project) -> (own: String, isTwin: Bool) {
        let own = Exact.name(project.name, onMac: isMac)
        // The way to a picked folder can be the same words.
        let hasWay = order.contains { $0.picked.map { path($0.ref) } == own && !$0.isSameFolder(as: .project(project)) }
        return (own, hasWay || known?.isTwin(project, own) == true)
    }

    private func areaIfSeveral(_ folder: FolderRef) -> String? { namedAreas.count > 1 ? area(folder.areaId) : nil }

    /// As one line has room for it.
    private func name(_ place: Place) -> NamedPlace? {
        guard let machine else { return nil }
        var named = NamedPlace(place: place, name: "", machine: machine.name)
        switch place {
        case .chat: break
        case .project(let project):
            let isTwin = name(project).isTwin
            named.name = Exact.name(project.name, onMac: isMac, atMost: Exact.roomInAQuestion)
            if isTwin, let folder = project.folder {
                (named.path, named.area) = (path(folder, atMost: Exact.roomInAQuestion), areaIfSeveral(folder))
            } else if isTwin {
                named.name += " \u{B7} \(project.id.suffix(8))"
            }
        case .folder(let picked):
            named.name = path(picked.ref, atMost: Exact.roomInAQuestion)
            // A way that could be the name of a registered folder says where it begins, so that nobody takes it for that one.
            let isLikeAName = picked.ref.path.count == 1 || known?.hasProject(named: path(picked.ref)) == true
            named.area = isLikeAName ? area(picked.ref.areaId) : areaIfSeveral(picked.ref)
        }
        return named
    }

    /// Nil while nothing can start there.
    var named: NamedPlace? {
        guard let place, standing(of: place) == .good, var named = name(place) else { return nil }
        if place.project != nil { (named.isFix, named.isInCopy) = (isFix, isFix || inItsOwnCopy) }
        return named
    }

    func row(_ place: Place) -> FolderRow {
        let standing = standing(of: place)
        var (next, note): (Place, String?) = (place, nil)
        switch standing {
        case .good: break
        case .looking: note = FolderWords.looking
        case .silent: note = FolderWords.notKnown
        case .unusable:
            note = FolderWords.cannotBeUsed
            // As it is it can be used all the same, but only a person decides that the agent works on the files.
            if let folder = place.project?.folder, let known, known.standing(of: place) == .gone, known.standing(of: .folder(PickedFolder(ref: folder, repository: nil))) == .good {
                (next, note) = (known.renewed(.folder(PickedFolder(ref: folder, repository: nil))), FolderWords.onlyWithoutCopy)
            }
        case .registered:
            // With one area inside another the same project can have a row of its own. Where that one is chosen there is nothing left to do here.
            if case .registered(let project)? = known?.standing(of: place) {
                next = .project(project)
                note = next.id == self.place?.id ? nil : FolderWords.registeredByNow
            }
        }
        let whole = place.ref.map { path($0) }
        let isLong = (whole?.count ?? 0) > 120
        let shown = place.project.map(name)
        return FolderRow(
            id: place.id, place: next,
            name: shown.map { $0.isTwin && whole == nil ? "\($0.own) \u{B7} \(place.project!.id.suffix(8))" : $0.own }
                ?? Exact.name(place.ref?.path.last ?? "", onMac: isMac),
            path: isLong ? place.ref.map { path($0, atMost: 120) } : whole, area: place.ref.flatMap(areaIfSeveral),
            branch: place.project?.branch.map(Exact.shown), note: note, isStarred: star?.isAt(place) == true, isChosen: [place.id, next.id].contains(self.place?.id),
            page: isLong ? place.ref.map { FolderStep(folder: $0, repository: next.picked?.repository, projectId: next.project?.id) } : nil)
    }

    // MARK: The picker

    /// "Other folder". Where that is one area and nothing else, the area opens at once.
    public func openPicker() {
        guard hasOtherFolders else { return }
        pickerLists = known
        let page = firstPage
        trail = [page.areas.count == 1 && page.used.isEmpty && page.registered.isEmpty ? .level(page.areas[0].step) : .first]
    }

    /// Its first page. Which rows there are and their order stay as they were when it was opened, and what a row says is of now.
    public var firstPage: FirstPage {
        guard let lists = pickerLists, let known else { return FirstPage() }
        func rows(_ places: [Place]) -> [FolderRow] { places.map { row(known.renewed($0)) } }
        let isWhole = lists.projects.allSatisfy { project in order.contains { $0.id == .project(project.id) } }
        return FirstPage(
            used: rows(lists.recent.map { .folder(PickedFolder(ref: $0.folder, repository: nil)) }), registered: isWhole ? [] : rows(lists.projects.map(Place.project)),
            areas: lists.areas.compactMap { one in area(one.id).map { FirstPage.Row(id: one.id, name: $0, step: FolderStep(folder: FolderRef(areaId: one.id, path: []))) } },
            hint: lists.areas.isEmpty ? machine.map { $0.info?.platform == "win32" ? FolderWords.noAreas($0.name) : FolderWords.nameAnArea } : nil)
    }

    /// The model of a page. The screen keeps it for as long as the page is there.
    public func page(_ step: FolderStep) -> FolderModel? { machine.map { FolderModel(machine: $0, step: step, area: area(step.folder.areaId)) } }

    /// From a page whose folder a phone cannot use any more. What else there is can have changed too.
    public func backToTheStart() {
        trail = [.first]
        Task {
            await readFolders()
            pickerLists = known
        }
    }

    /// "Use this folder", on the page where its path was read. A registered one is the project, with its copy and fix mode.
    public func use(_ step: FolderStep) {
        guard let name = step.folder.path.last else { return }
        choose(step.projectId.map { .project(Project(id: $0, name: name, folder: step.folder)) } ?? .folder(PickedFolder(ref: step.folder, repository: step.repository)))
    }

    // MARK: Choosing

    public func tap(_ row: FolderRow) {
        if let page = row.page { trail.append(.level(page)) } else { choose(row.place) }
    }

    public func choose(_ place: Place) {
        guard !isBusy else { return }
        trail = []
        let place = known?.taken(place) ?? place
        let isOther = place.id != self.place?.id
        self.place = place
        lookup?.cancel()
        doubt = nil
        placeChosen(isOther: isOther)
        // Fix mode and a copy are of a registered folder. What was set for one says nothing about another kind.
        if place.project == nil { (isFix, inItsOwnCopy) = (false, true) }
        if place != .chat {
            // The same folder keeps its row. One that has none is chosen on another page, so nothing moves under a finger.
            if let index = order.firstIndex(where: { $0.id == place.id }) ?? order.firstIndex(where: place.isSameFolder) { order[index] = place } else { order.insert(place, at: 0) }
        }
        guard let known else { return }
        switch known.standing(of: place) {
        case .good: findIfUnknown()
        // It was chosen by something newer than the lists, or once more. Only a newer list can say more of it.
        case .gone, .registered:
            doubt = .asking
            listOrder.drop()
            lookup = Task { await readFolders() }
        }
    }

    /// Whether the chosen folder is there and a repository says the folder above it.
    private func findIfUnknown() {
        guard case .folder(let picked)? = place, picked.repository == nil, known?.standing(of: .folder(picked)) == .good, let machine, let above = picked.ref.above,
            let name = picked.ref.path.last else { return }
        doubt = .looking
        lookup?.cancel()
        lookup = Task {
            let answer = await machine.folders(in: above)
            guard !Task.isCancelled, machine === self.machine, place?.id == .folder(picked.ref) else { return }
            switch answer {
            case .success(let level):
                guard let found = level.folders.first(where: { $0.name.utf8.elementsEqual(name.utf8) }) else {
                    doubt = level.more || level.unreadable > 0 ? .silent : .unusable
                    return
                }
                said(picked.ref, isRepository: found.repository, projectId: found.projectId)
                doubt = nil
                if let id = found.projectId, known?.project(id) == nil {
                    // The lists do not have that yet.
                    doubt = .asking
                    listOrder.drop()
                    await readFolders()
                }
            case .failure(.refused(_, "project_unavailable", _)): doubt = .unusable
            case .failure: doubt = .silent
            }
        }
    }

    /// Of the chosen folder, by the computer. Nil: what it said before is not so any more.
    private func said(_ folder: FolderRef, isRepository: Bool?, projectId: String? = nil) {
        known?.repositories[folder] = isRepository
        var picked = PickedFolder(ref: folder, repository: isRepository)
        picked.projectId = projectId
        let now = Place.folder(picked)
        place = now
        order = order.map { $0.id == now.id ? now : $0 }
    }

    /// The computer looked at the folder itself at the start, and did not take it. No list can speak for it after that, also none that came
    /// meanwhile, and only the person can take it again.
    func placeRefused() {
        doubt = .unusable
        if let picked = place?.picked { said(picked.ref, isRepository: nil) }
        held = nil
        listOrder.drop()
        Task { await readFolders() }
    }

    // MARK: What the computer says

    /// When the computer says that its folders changed. While a read is under way there is no second one, and one more after it, however often it
    /// was said. Not while the page of who gets it lies over the sheet.
    func readFoldersAtNews() async {
        var (of, seen) = (machine?.id, machine?.folderNews)
        for await (computer, news, isFree) in Observations({ (self.machine?.id, self.machine?.folderNews, self.reads == 0 && self.page == nil) }) {
            // What is chosen anew is read by whoever chose it.
            if computer != of { (of, seen) = (computer, news) }
            guard isFree, news != seen else { continue }
            seen = news
            await readFolders()
        }
    }

    func readFolders() async {
        guard let machine else { return }
        reads += 1
        defer { reads -= 1 }
        let question = listOrder.ask()
        let answer = await machine.loadProjects()
        guard machine === self.machine, app.machine(machine.id) === machine else { return }
        switch answer {
        case .success(let list): if listOrder.takes(question) { take(list) }
        case .failure:
            guard listOrder.isNewest(question) else { return }
            isSilent = true
            if doubt == .asking { doubt = .silent }
        }
    }

    /// The first lists wait while the person chooses something below, because that would move down. Any wait while a start is under way, and while
    /// the page of who gets it lies over the sheet: what the person confirms stays as they read it.
    func take(_ list: ProjectList) {
        if isBusy || page != nil || known == nil && frozen != nil {
            held = list
            return
        }
        (held, isSilent) = (nil, false)
        let new = KnownFolders(list, isMac: isMac)
        let isFirst = known == nil
        known = new
        if isFirst {
            let first = place ?? new.first(star)
            place = first
            order = new.rows(star, chosen: first, all: machine?.info?.supportsFolders != true)
            findIfUnknown()
        } else {
            place = place.map(new.renewed)
            order = order.map(new.renewed)
            // Also one whose area is back, and in which nobody could look before. A refused one waits for the person.
            if doubt != .unusable {
                doubt = nil
                findIfUnknown()
            }
        }
        if let place, place.project != nil, standing(of: place) == .unusable { (isFix, inItsOwnCopy) = (false, true) }
    }

    // MARK: The star

    /// Whether the chosen place is the one where the person starts first.
    public var isStarred: Bool { place.map { star?.isAt($0) == true } ?? false }

    /// It moves no row before the next sheet. When the phone does not keep it, it goes back.
    public func star(_ on: Bool) {
        guard let machine, let place, on != isStarred else { return }
        let next = on ? Star(place) : nil
        star = next
        saving = Task { [before = saving] in
            await before?.value
            let isKept = await machine.keep(next)
            guard machine === self.machine else { return }
            if isKept { keptStar = next } else if star == next { star = keptStar }
        }
    }
}
