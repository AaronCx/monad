import MonadKit
import MonadModels
import SwiftUI

/// Who says yes, as a row that can be chosen: its name, what it means, and whether it is the one.
struct WhoRow: View {
    var name: String
    var detail: String
    /// What else there is to say of it, although it can be tapped.
    var more: [String] = []
    var isOn: Bool
    var choose: () -> Void

    var body: some View {
        Button(action: choose) {
            HStack(spacing: Look.Gap.medium) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: name).foregroundStyle(Look.ink)
                    ForEach([detail] + more, id: \.self) { Text(verbatim: $0).font(.footnote).foregroundStyle(Look.quiet) }
                }
                .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
                Image(systemName: isOn ? "checkmark.circle.fill" : "circle").font(.title3).foregroundStyle(isOn ? Look.act : Look.quiet)
            }
            .padding(Look.Gap.large).contentShape(.rect)
        }
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }
}

/// Below "Ask me": the ways for a session to run without asking a person, each as it is offered here. All of one size and one colour. No sign praises or
/// warns one of them: what it means stands on the page that a tap opens.
struct FreeChoiceRows: View {
    var choices: [FreeChoice]
    var marked: SessionSummary.Permissions?
    var look: LastLook?
    var choose: (SessionSummary.Permissions) -> Void
    var lookAgain: (SessionSummary.Permissions) -> Void
    var switchOffCopy: () -> Void = {}

    var body: some View {
        ForEach(choices) { choice in
            Rectangle().fill(Look.line).frame(height: 0.5).padding(.leading, Look.Gap.large)
            if let why = choice.why {
                off(choice, why)
            } else {
                WhoRow(
                    name: AskingWords.name(choice.id), detail: AskingWords.sentence(choice.id), more: [choice.says, choice.note].compactMap(\.self),
                    isOn: marked == choice.id
                ) { choose(choice.id) }
                .accessibilityHint("Opens").accessibilityIdentifier(Self.name(choice.id))
            }
        }
    }

    /// For the tests that drive the app: the words of the wire are on no screen.
    private static func name(_ word: SessionSummary.Permissions) -> String { "who.\(word.rawValue)" }

    /// It is no button, so that the reason can be copied: the computer can name a command in it.
    private func off(_ choice: FreeChoice, _ why: String) -> some View {
        let last = look.flatMap { $0.isAt(choice) ? $0 : nil }
        return VStack(alignment: .leading, spacing: 2) {
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: AskingWords.name(choice.id)).font(.body)
                ForEach([AskingWords.sentence(choice.id), choice.says].compactMap(\.self), id: \.self) { Text(verbatim: $0) }
            }
            .foregroundStyle(Look.quiet).accessibilityElement(children: .combine).accessibilityValue("Not available").accessibilityIdentifier(Self.name(choice.id))
            Text(verbatim: why).foregroundStyle(Look.ink).textSelection(.enabled).padding(.top, Look.Gap.hair)
                .accessibilityIdentifier("\(Self.name(choice.id)).why")
            if choice.canSwitchOffCopy { small(AskingWords.switchOffTheCopy, "nocopy", choice, switchOffCopy) }
            if choice.canLookAgain { small(AskingWords.lookAgain, "again", choice, isBusy: last != nil && last?.words == nil) { lookAgain(choice.id) } }
            if let words = last?.words { Text(verbatim: words).foregroundStyle(Look.quiet).accessibilityIdentifier("\(Self.name(choice.id)).looked") }
        }
        .font(.footnote).multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
        .padding([.horizontal, .top], Look.Gap.large).padding(.bottom, last?.words == nil && (choice.canSwitchOffCopy || choice.canLookAgain) ? Look.Gap.hair : Look.Gap.large)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func small(_ words: String, _ id: String, _ choice: FreeChoice, isBusy: Bool = false, _ act: @escaping () -> Void) -> some View {
        Button(action: act) {
            HStack(spacing: Look.Gap.small) {
                Text(verbatim: words).fontWeight(.semibold).foregroundStyle(isBusy ? Look.quiet : Look.act)
                if isBusy { ProgressView().controlSize(.small).accessibilityHidden(true) }
            }
            .frame(minHeight: 44).contentShape(.rect)
        }
        .disabled(isBusy).accessibilityLabel(Text(verbatim: words)).accessibilityValue(isBusy ? "In progress" : "").accessibilityIdentifier("\(Self.name(choice.id)).\(id)")
    }
}
