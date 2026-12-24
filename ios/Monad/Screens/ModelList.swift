import MonadKit
import MonadModels
import SwiftUI
import UIKit.UIGestureRecognizerSubclass

/// What can be tapped in a `ModelList`: a model by the id of its row, or an effort by the computer's word for it.
enum ModelPart: Hashable { case model(String), effort(String) }

/// The efforts in a `ModelList`.
struct EffortChoice {
    /// Those beside "Default", in the computer's words.
    var values: [String]
    /// Nil is "Default". One that is not among them is marked nowhere.
    var marked: String?
    /// Not every computer takes the vendor's own.
    var canBeDefault = true
    /// Stands in the place of the chips.
    var note: String?
    /// "Default" is `ModelItem.vendorsOwn`.
    var choose: (String) -> Void
}

/// The models that a session can run on, and the efforts of the marked one. It knows no session: whoever shows it says what is marked and what
/// a tap does. All of them are buttons and none is a part of a Picker, because a tap on what is marked counts too.
struct ModelList<Under: View>: View {
    var groups: [ModelGroup]
    /// The id of a row.
    var marked: String?
    /// What was tapped and is under way. Everything waits for it.
    var busy: ModelPart?
    /// False where this only says how things are.
    var canChoose = true
    /// Nil where there is nothing to say of efforts.
    var efforts: EffortChoice?
    var choose: (ModelItem) -> Void
    /// VoiceOver came to something in here, or left it all.
    var heard: (_ isInside: Bool) -> Void = { _ in }
    /// Between the models and their efforts.
    @ViewBuilder var under: Under
    @AccessibilityFocusState private var focus: ModelPart?

    var body: some View {
        VStack(alignment: .leading, spacing: Look.Gap.wide) {
            Titled(ModelWords.model) {
                ForEach(groups) { group in
                    if let title = group.title {
                        Text(verbatim: Exact.shown(title)).font(.footnote).foregroundStyle(Look.quiet).padding(.leading, Look.Gap.hair).accessibilityAddTraits(.isHeader)
                    }
                    VStack(spacing: 0) {
                        ForEach(group.items) { item in
                            if item.id != group.items.first?.id { Rectangle().fill(Look.line).frame(height: 0.5).padding(.leading, Look.Gap.medium) }
                            row(item)
                        }
                    }
                    .card()
                }
                under
            }
            if let efforts {
                Titled(ModelWords.effort) {
                    if let note = efforts.note {
                        QuietLine(text: note)
                    } else {
                        Flow { ForEach([ModelItem.vendorsOwn] + efforts.values, id: \.self) { chip($0, of: efforts) } }
                    }
                }
            }
        }
        .buttonStyle(ChoiceButton())
        .onChange(of: focus) { heard(focus != nil) }
    }

    private func row(_ item: ModelItem) -> some View {
        let part = ModelPart.model(item.id), isOn = item.id == marked, canBeChosen = canChoose && item.isReady
        let name = Exact.shown(item.name), note = item.note.map(Exact.shown)
        return Button { choose(item) } label: {
            HStack(alignment: .firstTextBaseline, spacing: Look.Gap.medium) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: name).foregroundStyle(isOn || canBeChosen ? Look.ink : Look.quiet)
                    if let note { Text(verbatim: note).font(.footnote).foregroundStyle(Look.quiet) }
                }
                .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
                // Every row has room for it, so that no line breaks elsewhere once it is marked.
                Image(systemName: "checkmark").fontWeight(.semibold).foregroundStyle(Look.act).opacity(isOn && busy != part ? 1 : 0)
                    .overlay { if busy == part { ProgressView() } }
            }
            .padding(.horizontal, Look.Gap.medium).padding(.vertical, Look.Gap.small).frame(minHeight: 46).contentShape(.rect)
        }
        .disabled(!canBeChosen || busy != nil)
        .accessibilityLabel(Text(verbatim: name)).accessibilityValue(Text(verbatim: note ?? ""))
        .accessibilityAddTraits(isOn ? .isSelected : [])
        .accessibilityFocused($focus, equals: part)
    }

    private func chip(_ effort: String, of efforts: EffortChoice) -> some View {
        let part = ModelPart.effort(effort), isDefault = effort == ModelItem.vendorsOwn
        let name = isDefault ? ModelWords.defaultEffort : ModelWords.name(ofEffort: effort)
        let isOn = isDefault ? efforts.marked == nil : efforts.marked == effort, canBeChosen = canChoose && (!isDefault || efforts.canBeDefault)
        return Button { efforts.choose(effort) } label: {
            Chip(text: name, isOn: isOn, isOff: !isOn && !canBeChosen).opacity(busy == part ? 0.3 : 1)
                .overlay { if busy == part { ProgressView().controlSize(.small) } }
        }
        .disabled(!canBeChosen || busy != nil)
        .accessibilityLabel(Text(verbatim: "\(ModelWords.effort), \(name)"))
        .accessibilityFocused($focus, equals: part)
    }
}

/// What cannot be tapped says so by its own colour, and is not made pale as well.
struct ChoiceButton: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View { configuration.label.opacity(configuration.isPressed ? 0.6 : 1) }
}

/// In the place of the list, until the computer has said what it offers.
struct AskingForModels: View {
    var computer: String

    var body: some View {
        Titled(ModelWords.model) {
            UnderWayLine(text: ModelWords.asking(computer))
        }
    }
}

/// A `QuietLine` of something that is not over yet.
struct UnderWayLine: View {
    var text: String

    var body: some View {
        HStack(spacing: Look.Gap.small) {
            ProgressView().controlSize(.small)
            Text(text)
        }
        .font(.footnote).foregroundStyle(Look.quiet).padding(.horizontal, Look.Gap.hair).frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// Hears of a finger as soon as it is down, and takes nothing from the buttons and the scrolling: it is over at once.
struct FingerDown: UIGestureRecognizerRepresentable {
    var act: () -> Void

    final class Recognizer: UIGestureRecognizer {
        var act = {}

        override func touchesBegan(_: Set<UITouch>, with _: UIEvent) {
            act()
            state = .failed
        }
    }

    func makeUIGestureRecognizer(context _: Context) -> Recognizer { Recognizer() }
    func updateUIGestureRecognizer(_ recognizer: Recognizer, context _: Context) { recognizer.act = act }
}
