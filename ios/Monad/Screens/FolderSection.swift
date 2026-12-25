import MonadKit
import MonadModels
import SwiftUI

/// Where a new session starts: the folders of the computer, the way to others, and none. The marked one stays marked also when it cannot be
/// used any more: another one is chosen by the person.
struct FolderSection: View {
    var new: NewSessionModel
    /// All that is so of a session in a picked folder.
    @Binding var showsMore: Bool
    /// The lists are asked for once more, by a tap here.
    @State private var isAsking = false

    var body: some View {
        Titled(FolderWords.folder) {
            if let problem = new.foldersProblem {
                ProblemLine(text: problem).padding(.horizontal, Look.Gap.hair)
                Button {
                    isAsking = true
                    Task {
                        await new.load()
                        isAsking = false
                    }
                } label: {
                    if isAsking { ProgressView() } else { Text("Again") }
                }
                .buttonStyle(QuietButton()).disabled(isAsking)
            }
            VStack(spacing: 0) {
                if new.isReadingFolders, let machine = new.machine {
                    HStack(spacing: Look.Gap.small) {
                        ProgressView().controlSize(.small)
                        Text(ModelWords.asking(Exact.shown(machine.name))).font(.footnote).foregroundStyle(Look.quiet)
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, Look.Gap.medium).frame(minHeight: 46)
                    line
                }
                ForEach(new.rows) { row in
                    FolderChoice(row: row) { new.tap(row) }
                    line
                }
                if new.hasOtherFolders {
                    ChoiceRow(name: FolderWords.otherFolder, detail: new.otherFoldersDetail, symbol: "folder.badge.plus", opens: true) { new.openPicker() }
                    line
                }
                ChoiceRow(name: FolderWords.noFolder, detail: FolderWords.justAChat, symbol: "bubble", isOn: new.place == .chat) { new.choose(.chat) }
            }
            .card()
            if let nothing = new.nothingToChoose { QuietLine(text: nothing).textSelection(.enabled) }
            if new.place != nil {
                Toggle(isOn: Binding(get: { new.isStarred }, set: { new.star($0) })) {
                    Text(FolderWords.startHereFirst).foregroundStyle(Look.ink)
                }
                .tint(Look.act).padding(.horizontal, Look.Gap.large).padding(.vertical, Look.Gap.small).frame(minHeight: 46).card()
            }
            if !new.placeFacts.isEmpty { facts }
        }
        .buttonStyle(ChoiceButton())
    }

    private var line: some View { Rectangle().fill(Look.line).frame(height: 0.5).padding(.leading, 48) }

    /// What the agent does in a picked folder, and what only some want to know.
    private var facts: some View {
        VStack(alignment: .leading, spacing: Look.Gap.small) {
            ForEach(new.placeFacts, id: \.self) { Text(verbatim: $0).foregroundStyle(Look.ink) }
            Button { showsMore.toggle() } label: {
                Label("More", systemImage: showsMore ? "chevron.down" : "chevron.right").fontWeight(.semibold).foregroundStyle(Look.act)
                    .frame(minHeight: 44).contentShape(.rect)
            }
            .accessibilityLabel("More").accessibilityValue(showsMore ? "Open" : "Closed")
            if showsMore {
                ForEach(new.placeDetails, id: \.self) { Text(verbatim: $0).foregroundStyle(Look.quiet).textSelection(.enabled) }
            }
        }
        .font(.footnote).fixedSize(horizontal: false, vertical: true).padding(.horizontal, Look.Gap.hair).frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// A folder that can be chosen, on the sheet and on the first page of the picker.
struct FolderChoice: View {
    var row: FolderRow
    var choose: () -> Void

    var body: some View {
        ChoiceRow(
            name: row.name, detail: row.branch, more: more, note: row.note, symbol: row.note == nil ? "folder" : "questionmark.folder", isOn: row.isChosen, isStarred: row.isStarred,
            opens: row.page != nil, choose: choose)
    }

    /// The way to it, where that says more than its name, and the area that the way begins in.
    private var more: [String] { [row.path == row.name ? nil : row.path, row.area.map { "In \($0)" }].compactMap(\.self) }
}

/// One of several places. It is as high as its words need.
struct ChoiceRow: View {
    var name: String
    var detail: String?
    var more: [String] = []
    var note: String?
    var symbol: String
    var isOn = false
    var isStarred = false
    /// A tap chooses nothing and opens a page.
    var opens = false
    var choose: () -> Void

    var body: some View {
        Button(action: choose) {
            HStack(spacing: Look.Gap.medium) {
                Image(systemName: symbol).foregroundStyle(isOn ? Look.act : Look.quiet).frame(minWidth: 22)
                VStack(alignment: .leading, spacing: 2) {
                    let name = WrittenOut(name).foregroundStyle(Look.ink)
                    if let detail {
                        let detail = WrittenOut(detail).font(.fact).foregroundStyle(Look.quiet)
                        ViewThatFits(in: .horizontal) {
                            HStack(spacing: Look.Gap.medium) { name; detail }
                            VStack(alignment: .leading, spacing: 2) { name; detail }
                        }
                    } else {
                        name
                    }
                    ForEach(more, id: \.self) { WrittenOut($0).font(.fact).foregroundStyle(Look.quiet) }
                    if let note { Text(verbatim: note).font(.footnote).foregroundStyle(isOn ? Look.ink : Look.quiet) }
                }
                .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
                if isStarred { Image(systemName: "star.fill").font(.footnote).foregroundStyle(Look.quiet) }
                if opens { Image(systemName: "chevron.right").font(.footnote.bold()).foregroundStyle(Look.quiet) }
                // Every row has room for it, so that no line breaks elsewhere once it is marked.
                if isOn || !opens { Image(systemName: "checkmark").fontWeight(.semibold).foregroundStyle(Look.act).opacity(isOn ? 1 : 0) }
            }
            .padding(.horizontal, Look.Gap.medium).padding(.vertical, Look.Gap.small).frame(minHeight: 46).contentShape(.rect)
        }
        .accessibilityLabel(Text(verbatim: name))
        .accessibilityValue(Text(verbatim: ([detail] + more + [note, isStarred ? FolderWords.startHereFirst : nil]).compactMap(\.self).joined(separator: ", ")))
        .accessibilityHint(opens ? "Opens" : "")
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }
}

/// Names and ways as the engine wrote them out. A long one can end a row after each letter, or the layout would put a hyphen there, and nobody
/// could tell it from one in the name.
struct WrittenOut: View {
    var text: String
    /// For how many letters fit in a row.
    @ScaledMetric(relativeTo: .footnote) private var size: CGFloat = 13

    init(_ text: String) { self.text = text }

    var body: some View {
        let room = max(3, Int(400 / size))
        let rows = text.split(separator: "/", omittingEmptySubsequences: false).map { way in
            way.split(separator: " ", omittingEmptySubsequences: false).map { Exact.breakable(String($0), after: room) }.joined(separator: " ")
        }
        Text(verbatim: rows.joined(separator: "/\u{200B}"))
            .typesettingLanguage(Locale.Language(identifier: "zxx"))
            .accessibilityLabel(Text(verbatim: text))
    }
}

/// Above the button that starts: where that is and what the agent can do there, or why nothing starts there. It is on screen at the tap, wherever
/// the sheet is scrolled to.
struct PlaceLine: View {
    var new: NewSessionModel
    /// Goes to the folders.
    var show: () -> Void
    @Environment(\.dynamicTypeSize) private var type

    var body: some View {
        let isGood = new.placeLine != nil
        if let words = new.placeLine ?? new.placeNotice {
            Button(action: show) {
                HStack(alignment: .firstTextBaseline, spacing: Look.Gap.small) {
                    if !type.isAccessibilitySize { Image(systemName: !isGood ? "questionmark.folder" : new.place == .chat ? "bubble" : "folder").foregroundStyle(Look.quiet) }
                    WrittenOut(words).foregroundStyle(Look.ink).multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                }
                .font(.footnote).padding(.horizontal, Look.Gap.hair).frame(minHeight: 28)
                // A finger finds it above and below too.
                .contentShape([.interaction, .accessibility], Rectangle().inset(by: -Look.Gap.small))
            }
            .buttonStyle(ChoiceButton()).accessibilityHint("Shows the folders").accessibilityIdentifier("start.place")
        }
    }
}
