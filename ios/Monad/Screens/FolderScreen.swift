import MonadKit
import MonadModels
import SwiftUI

/// The sheet of a new session, and the pages on which another folder or model is looked for. The way through them is in the model, so it stays when
/// the phone is folded.
struct NewSessionSheet: View {
    @State var new: NewSessionModel
    var open: (String) -> Void
    @Environment(\.scenePhase) private var phase

    var body: some View {
        NavigationStack(path: $new.trail) {
            NewSessionScreen(new: new, open: open).titleAtTheLeft()
                .navigationDestination(for: NewSessionPage.self) { page in
                    Group { if page == .models { AllOfNewSession(new: new) } else { FolderScreen(new: new, page: page) } }.titleAtTheLeft()
                }
        }
        // Also on the pages: a swipe would take with it what was written.
        .interactiveDismissDisabled(!new.text.isEmpty || !new.tray.isEmpty || new.isBusy)
        // Here and not on the screen in it, which goes while another page is on top.
        .onAppear { new.appeared() }
        .onDisappear { new.disappeared() }
        // For the pages too: what they show comes and goes at the computer.
        .task(id: phase == .active) { if phase == .active { await new.watch() } }
    }
}

extension View {
    /// Open too, as on the folded phone. Before iOS 27.2 the system puts it in the middle there, and Xcode 27.1 does not know of it.
    @ViewBuilder func titleAtTheLeft() -> some View {
        #if compiler(>=6.4.2)
        if #available(iOS 27.2, *) { toolbarTitleAlignment(.leading) } else { self }
        #else
        self
        #endif
    }
}

/// A page of the picker. What is chosen here goes back to the sheet.
struct FolderScreen: View {
    var new: NewSessionModel
    /// Nil on the first page.
    @State private var folder: FolderModel?

    init(new: NewSessionModel, page: NewSessionPage, search: String = "") {
        self.new = new
        let folder: FolderModel? = if case .level(let step) = page { new.page(step) } else { nil }
        folder?.search = search
        _folder = State(initialValue: folder)
    }

    var body: some View {
        if let folder { LevelScreen(new: new, folder: folder) } else { FirstScreen(new: new) }
    }
}

/// What can be chosen without a look into an area, and the areas.
private struct FirstScreen: View {
    var new: NewSessionModel

    var body: some View {
        let page = new.firstPage
        ScrollView {
            VStack(alignment: .leading, spacing: Look.Gap.wide) {
                if !page.used.isEmpty { choices(FolderWords.usedLast, page.used) }
                if !page.registered.isEmpty { choices(FolderWords.registered, page.registered) }
                if !page.areas.isEmpty {
                    Titled(FolderWords.areas) {
                        VStack(spacing: 0) {
                            ForEach(page.areas) { area in
                                if area.id != page.areas.first?.id { line }
                                ChoiceRow(name: area.name, symbol: "tray.full", opens: true) { new.trail.append(.level(area.step)) }
                            }
                        }
                        .card()
                    }
                }
                if let hint = page.hint { QuietLine(text: hint).textSelection(.enabled) }
            }
            .frame(maxWidth: Look.readingWidth).padding(Look.Gap.large).frame(maxWidth: .infinity)
        }
        .buttonStyle(ChoiceButton())
        .choosesOnlyByTaps()
        .background { Look.page.ignoresSafeArea() }
        .navigationTitle(FolderWords.otherFolder).navigationBarTitleDisplayMode(.inline)
    }

    private var line: some View { Rectangle().fill(Look.line).frame(height: 0.5).padding(.leading, 48) }

    private func choices(_ title: String, _ rows: [FolderRow]) -> some View {
        Titled(title) {
            VStack(spacing: 0) {
                ForEach(rows) { row in
                    if row.id != rows.first?.id { line }
                    FolderChoice(row: row) { new.tap(row) }
                }
            }
            .card()
        }
    }
}

/// The folders in one folder. A tap only opens the next page. What is used is always the folder whose whole path stands here, and only once it
/// was on screen.
private struct LevelScreen: View {
    var new: NewSessionModel
    @Bindable var folder: FolderModel
    @State private var position = ScrollPosition()
    /// Where the path begins on the page.
    @State private var pathTop: CGFloat = 0
    @Environment(\.scenePhase) private var phase
    @Environment(\.dynamicTypeSize) private var type

    private var isGone: Bool { if case .gone = folder.state { true } else { false } }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Look.Gap.large) {
                VStack(alignment: .leading, spacing: 2) {
                    if let within = folder.within { WrittenOut(within).font(.footnote).foregroundStyle(Look.quiet) }
                    if folder.hasButton { ReadPath(folder: folder).onGeometryChange(for: CGFloat.self) { $0.frame(in: .named(Self.page)).minY } action: { pathTop = $0 } }
                }
                .padding(.horizontal, Look.Gap.hair).frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityElement(children: .ignore).accessibilityLabel(Text(verbatim: folder.spokenPath)).accessibilityIdentifier("folder.path")
                inside
            }
            .coordinateSpace(.named(Self.page))
            .frame(maxWidth: Look.readingWidth).padding(Look.Gap.large).frame(maxWidth: .infinity)
        }
        .scrollPosition($position)
        .scrollDismissesKeyboard(.immediately)
        .choosesOnlyByTaps()
        .readsAnewWhenPulled { await folder.again() }
        .background { Look.page.ignoresSafeArea() }
        // Without the bar below, which covers what scrolls under it.
        .measuresVisibleArea()
        .bottomBar(isShown: !isGone && (folder.hasButton || folder.problem != nil || count != nil)) { foot }
        // Once more inside the search, or it goes to the middle while something is looked for.
        .titleAtTheLeft()
        // At the top and always there, so nobody wonders where other rows are. Below, a folded phone lays the field over the button.
        .searchable(text: $folder.search, placement: .navigationBarDrawer(displayMode: .always))
        .navigationTitle(folder.title).navigationBarTitleDisplayMode(.inline)
        .toolbar {
            // The end of a long name tells more than its middle. All of it stands on the page.
            ToolbarItem(placement: .title) { Text(verbatim: folder.title).font(.headline).foregroundStyle(Look.ink).lineLimit(1).truncationMode(.middle) }
        }
        .task(id: phase == .active) { if phase == .active { await folder.watch() } }
        .onChange(of: folder.state == .level ? folder.countNotice : nil) { announce(folder.state == .level ? folder.countNotice : nil) }
        .onChange(of: folder.failures) { announce(folder.failure) }
    }

    private nonisolated static let page = "page"

    // MARK: What is in it

    @ViewBuilder private var inside: some View {
        switch folder.state {
        case .loading:
            HStack(spacing: Look.Gap.small) {
                ProgressView().controlSize(.small)
                WrittenOut(folder.readingNotice)
            }
            .font(.footnote).foregroundStyle(Look.quiet).padding(.horizontal, Look.Gap.hair)
        case .failed(let words):
            ProblemLine(text: words).padding(.horizontal, Look.Gap.hair)
            Button("Again") { Task { await folder.again() } }.buttonStyle(QuietButton())
        case .gone(let words):
            ProblemLine(text: words).padding(.horizontal, Look.Gap.hair)
            Button(FolderWords.backToTheStart) { new.backToTheStart() }.buttonStyle(QuietButton())
        case .level:
            if type.isAccessibilitySize, let words = folder.repositories { QuietLine(text: words) }
            ForEach(folder.notices, id: \.self) { QuietLine(text: $0) }
            if let nothing = folder.emptyNotice { QuietLine(text: nothing) }
            if !folder.hits.isEmpty {
                LazyVStack(spacing: 0) {
                    ForEach(folder.hits) { row in
                        if row.id != folder.hits.first?.id { Rectangle().fill(Look.line).frame(height: 0.5).padding(.leading, type.isAccessibilitySize ? Look.Gap.medium : 48) }
                        if let step = row.step {
                            NavigationLink(value: NewSessionPage.level(step)) { label(row) }.accessibilityHint("Opens")
                        } else {
                            label(row)
                        }
                    }
                }
                .buttonStyle(ChoiceButton()).card()
            }
        }
    }

    private func label(_ row: FolderModel.Row) -> some View {
        let isLarge = type.isAccessibilitySize
        let symbol = Image(systemName: row.detail == nil ? "folder" : "folder.fill").foregroundStyle(Look.quiet)
        let detail = row.detail.map { Text($0).font(.fact).foregroundStyle(Look.quiet).fixedSize(horizontal: !isLarge, vertical: true) }
        return HStack(spacing: Look.Gap.medium) {
            if !isLarge { symbol.frame(minWidth: 22) }
            VStack(alignment: .leading, spacing: 2) {
                WrittenOut(row.name).foregroundStyle(Look.ink).lineLimit(isLarge ? 4 : 2).truncationMode(.middle).multilineTextAlignment(.leading)
                if isLarge { HStack(spacing: Look.Gap.small) { symbol; detail } }
            }
            Spacer(minLength: 0)
            if !isLarge { detail }
            if row.step != nil { Image(systemName: "chevron.right").font(.footnote.bold()).foregroundStyle(Look.quiet) }
        }
        .padding(.horizontal, Look.Gap.medium).padding(.vertical, Look.Gap.small).frame(minHeight: 46).contentShape(.rect)
        .accessibilityElement(children: .ignore).accessibilityLabel(Text(verbatim: row.name)).accessibilityValue(row.detail ?? "")
    }

    // MARK: Below

    /// With very large letters the bar has only the button.
    private var count: String? { type.isAccessibilitySize ? nil : folder.repositories }

    private var foot: some View {
        VStack(spacing: Look.Gap.small) {
            if let problem = folder.problem {
                let layout = type.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0)) : AnyLayout(HStackLayout(spacing: Look.Gap.medium))
                layout {
                    ProblemLine(text: problem)
                    Button("Again") { Task { await folder.again() } }.font(.footnote.weight(.semibold)).foregroundStyle(Look.act).frame(minWidth: 44, minHeight: 44)
                }
            }
            if let count { QuietLine(text: count) }
            if folder.hasButton {
                Button { if folder.canUse { new.use(folder.step) } else { readOn() } } label: {
                    ZStack {
                        Text(FolderWords.useThisFolder).opacity(folder.canUse ? 1 : 0)
                        Label(ModelWords.readOn, systemImage: "arrow.down").opacity(folder.canUse ? 0 : 1)
                    }
                }
                .buttonStyle(MainButton(isQuiet: !folder.canUse))
                .accessibilityLabel(Text(verbatim: folder.canUse ? folder.useLabel : ModelWords.readOn)).accessibilityIdentifier("folder.use")
            }
        }
    }

    /// To the first part of the path that was not seen, with a line of what was.
    private func readOn() {
        withAnimation(.easeOut(duration: 0.25)) { position.scrollTo(y: max(0, pathTop + (folder.reading.firstUnseen ?? 0) - 20)) }
    }
}

/// The way to the folder, as exact as a path on a permission card, and what of it was on screen.
private struct ReadPath: View {
    var folder: FolderModel
    @State private var frame = CGRect.null
    @Environment(\.visibleArea) private var area

    var body: some View {
        ExactText(folder.path).font(.callout.monospaced()).foregroundStyle(Look.ink)
            .fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading)
            .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { frame = $0 }
            .onChange(of: [frame, area], initial: true) { look() }
    }

    /// By the lines alone: the keyboard for the search takes nothing back that was read, and another width or size of letters does.
    private func look() {
        guard !area.isNull, !frame.isNull else { return }
        var now = folder.reading
        now.saw(from: area.minY - frame.minY, to: area.maxY - Look.fade - frame.minY, of: frame.height, width: frame.width)
        if now != folder.reading { folder.reading = now }
    }
}
