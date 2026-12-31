import MonadKit
import MonadModels
import SwiftUI
import UIKit.UIGestureRecognizerSubclass

/// What can be tapped in a `ModelList`: a model by the id of its row, an effort by the computer's word for it, or what does not work by its backend.
enum ModelPart: Hashable { case model(String), effort(String), off(String) }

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
    /// Below them: what the marked one does.
    var means: String?
    /// "Default" is `ModelItem.vendorsOwn`.
    var choose: (String) -> Void
}

/// The models that a session can run on, and the efforts of the marked one. It knows no session: whoever shows it says what is marked and what
/// a tap does. All of them are buttons and none is a part of a Picker, because a tap on what is marked counts too.
struct ModelList<Under: View>: View {
    /// The name of the computer, to be shown as it is.
    var computer: String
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
    /// A tap on something that cannot be chosen. The person can have put it right just now.
    var lookAgain: () -> Void
    /// VoiceOver came to something in here, or left it all.
    var heard: (_ isInside: Bool) -> Void = { _ in }
    /// Between the models and their efforts.
    @ViewBuilder var under: Under
    @AccessibilityFocusState private var focus: ModelPart?
    @Environment(\.dynamicTypeSize) private var type

    var body: some View {
        VStack(alignment: .leading, spacing: Look.Gap.wide) {
            Titled(ModelWords.model) {
                ForEach(groups) { part($0) }
                under
            }
            if let efforts {
                Titled(ModelWords.effort) {
                    if let note = efforts.note {
                        QuietLine(text: note)
                    } else {
                        Flow { ForEach([ModelItem.vendorsOwn] + efforts.values, id: \.self) { chip($0, of: efforts) } }
                        if let means = efforts.means { QuietLine(text: means) }
                    }
                }
            }
        }
        .buttonStyle(ChoiceButton())
        .onChange(of: focus) { heard(focus != nil) }
    }

    /// The models of one provider, or all of them where nobody is named, and below them what of it does not work.
    private func part(_ group: ModelGroup) -> some View {
        VStack(alignment: .leading, spacing: Look.Gap.small) {
            if let title = group.title { StayingTitle(text: title) }
            if !group.items.isEmpty {
                VStack(spacing: 0) {
                    ForEach(group.items) { item in
                        // One view for each, or the line would be what the page scrolls to.
                        VStack(spacing: 0) {
                            if item.id != group.items.first?.id { Rectangle().fill(Look.line).frame(height: 0.5).padding(.leading, Look.Gap.medium) }
                            row(item, under: group.title)
                        }
                    }
                }
                .card()
            }
            ForEach(group.off) { off($0) }
        }
        .coordinateSpace(.named(StayingTitle.group))
    }

    private func row(_ item: ModelItem, under title: String?) -> some View {
        let part = ModelPart.model(item.id), isOn = item.id == marked, canBeChosen = canChoose && item.isReady
        let name = Exact.shown(item.name), note = item.noteInRow.map(Exact.shown)
        return Button { if item.isReady { choose(item) } else { lookAgain() } } label: {
            HStack(alignment: .firstTextBaseline, spacing: Look.Gap.medium) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: name).foregroundStyle(isOn || canBeChosen ? Look.ink : Look.quiet)
                    if type.isAccessibilitySize, let title { Text(verbatim: title).font(.footnote).foregroundStyle(Look.quiet) }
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
        .disabled(!canChoose || busy != nil)
        // That it is marked is said by the trait.
        .accessibilityLabel(Text(verbatim: ModelWords.spoken(item, under: title, isMarked: false))).accessibilityInputLabels([Text(verbatim: name)])
        .accessibilityHint(item.isReady ? "" : Self.looksAgain).accessibilityIdentifier(name)
        .accessibilityAddTraits(isOn ? .isSelected : [])
        .accessibilityFocused($focus, equals: part)
    }

    /// Why nothing can be chosen of it, in the computer's words.
    private func off(_ one: ModelOffer.Off) -> some View {
        let name = Exact.shown(one.name), why = one.hint.map(Exact.shown) ?? ModelWords.notAvailable(computer)
        return Button(action: lookAgain) {
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: name).fontWeight(.semibold)
                Text(verbatim: why)
            }
            .font(.footnote).foregroundStyle(Look.quiet).multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, Look.Gap.hair).frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(.rect)
        }
        .disabled(!canChoose || busy != nil)
        .accessibilityLabel(Text(verbatim: name)).accessibilityValue(Text(verbatim: why)).accessibilityHint(Self.looksAgain)
        .accessibilityFocused($focus, equals: .off(one.id))
    }

    private static var looksAgain: LocalizedStringKey { "Looks again" }

    private func chip(_ effort: String, of efforts: EffortChoice) -> some View {
        let part = ModelPart.effort(effort), isDefault = effort == ModelItem.vendorsOwn
        let name = isDefault ? ModelWords.defaultEffort : ModelWords.name(ofEffort: effort)
        let isOn = isDefault ? efforts.marked == nil : efforts.marked == effort, canBeChosen = canChoose && (!isDefault || efforts.canBeDefault)
        return Button { efforts.choose(effort) } label: {
            Chip(text: name, isOn: isOn, isOff: !isOn && !canBeChosen, isBusy: busy == part)
        }
        .disabled(!canBeChosen || busy != nil)
        .accessibilityLabel(Text(verbatim: "\(ModelWords.effort), \(name)"))
        .accessibilityFocused($focus, equals: part)
    }
}

/// Says who gets a chat on a model of its group, so it stays at the top as long as a row of that is below it. Very large letters would cover half
/// of the list, and there each row has it.
private struct StayingTitle: View {
    /// The name of the space around the title and what belongs to it.
    nonisolated static let group = "group"
    var text: String
    private static let above: CGFloat = 120
    @Environment(\.dynamicTypeSize) private var type

    var body: some View {
        let stays = !type.isAccessibilitySize
        Text(verbatim: text).font(.footnote).foregroundStyle(Look.quiet)
            .padding(.horizontal, Look.Gap.hair).padding(.vertical, Look.Gap.hair).frame(maxWidth: .infinity, alignment: .leading)
            .background(Look.page)
            // The bar above can go away while a finger scrolls, and then there is room for half a row over the title.
            .background(alignment: .top) {
                Look.page.frame(height: Self.above).alignmentGuide(.top) { $0[.bottom] }
                    .visualEffect { cover, place in cover.opacity(stays && place.frame(in: .scrollView(axis: .vertical)).maxY < 0 ? 1 : 0) }
                    // It lies over what is above the title, also while nobody sees it.
                    .allowsHitTesting(false)
            }
            .accessibilityAddTraits(.isHeader)
            .visualEffect { title, place in title.offset(y: stays ? Self.way(of: place) : 0) }
            // A visual effect changes what is drawn, and not where a tap goes. So this is where both are drawn, and takes the taps there: what is under
            // them is not to be seen, and nobody chooses it.
            .overlay {
                GeometryReader { place in
                    let down = stays ? Self.way(of: place) : 0
                    if down > 0, !ProcessInfo.processInfo.arguments.contains("-titleTakesNothing") { Color.clear.contentShape(.rect).padding(.top, -Self.above).offset(y: down) }
                }
            }
            .zIndex(1)
    }

    /// How far it has to go down, and never out of its group.
    private nonisolated static func way(of place: GeometryProxy) -> CGFloat {
        let above = -place.frame(in: .scrollView(axis: .vertical)).minY, room = place.bounds(of: .named(group)).map { $0.maxY - place.size.height } ?? 0
        return min(max(0, above), max(0, room))
    }
}

extension View {
    /// For the scroll view of a `ModelList` that is a page of its own: once there are rows, the marked one is in view, or the top while something is
    /// looked for. After that only a finger moves the page, and another `search`, whose hits are read from the top.
    func begins(at marked: String?, hasRows: Bool, search: String = "") -> some View { modifier(BeginsAtARow(marked: marked, hasRows: hasRows, search: search)) }
    /// All that is in that scroll view, where one can search in it.
    func isSearched() -> some View { id(BeginsAtARow.top) }
}

private struct BeginsAtARow: ViewModifier {
    var marked: String?
    var hasRows: Bool
    var search: String
    static let top = "top of the page"
    @State private var hasBegun = false

    func body(content: Content) -> some View {
        ScrollViewReader { page in
            content.onChange(of: hasRows, initial: true) {
                guard hasRows, !hasBegun else { return }
                hasBegun = true
                if let marked, search.isEmpty { page.scrollTo(marked) }
            }
            .onChange(of: search) { page.scrollTo(Self.top, anchor: .top) }
        }
    }
}

extension EnvironmentValues {
    /// A finger moves the page.
    @Entry fileprivate var isDragged = false
    /// The one on the page around this, where only a tap chooses.
    @Entry var finger: Finger?
}

extension View {
    /// For a scroll view with choices in it. In a sheet iOS lets a button go off when the finger that moved the page comes up over it, and the
    /// button goes with the finger. Nobody has tapped it then.
    func choosesOnlyByTaps() -> some View { modifier(ChoosesOnlyByTaps()) }
}

private struct ChoosesOnlyByTaps: ViewModifier {
    @State private var isDragged = false
    @State private var finger = Finger()

    func body(content: Content) -> some View {
        content.environment(\.isDragged, isDragged).environment(\.finger, finger).gesture(FingerPath(finger: finger))
            .onScrollPhaseChange { _, phase in isDragged = phase == .interacting }
    }
}

/// What a button asks at the tap itself. That it is disabled while the page moves comes with the next picture, and an app that was busy hears of a
/// whole drag in one go, when the finger is gone.
@MainActor final class Finger {
    /// Of each finger on the page: another one can rest there while one taps.
    private var starts: [ObjectIdentifier: CGPoint] = [:]
    private var dragging: Set<ObjectIdentifier> = []
    /// When one went that had moved the page.
    private var left: ContinuousClock.Instant?

    /// One moves the page, or did a moment ago. What is chosen without a finger, by a voice or a keyboard, is no drag.
    var isDragging: Bool { !dragging.isEmpty || left.map { .now - $0 < .seconds(1) } ?? false }

    fileprivate func comes(_ touch: UITouch) { (starts[ObjectIdentifier(touch)], left) = (touch.location(in: nil), nil) }

    /// As far as iOS lets one move before the page does, to whichever side. `event` has the places between, where it says several in one go.
    fileprivate func moves(_ touch: UITouch, _ event: UIEvent) {
        guard let start = starts[ObjectIdentifier(touch)] else { return }
        let places = ((event.coalescedTouches(for: touch) ?? []) + [touch]).map { $0.location(in: nil) }
        if places.contains(where: { hypot($0.x - start.x, $0.y - start.y) > 10 }) { dragging.insert(ObjectIdentifier(touch)) }
    }

    fileprivate func goes(_ touch: UITouch) {
        starts[ObjectIdentifier(touch)] = nil
        if dragging.remove(ObjectIdentifier(touch)) != nil { left = .now }
    }

    fileprivate func areAllGone() {
        if !dragging.isEmpty { left = .now }
        (starts, dragging) = ([:], [])
    }
}

/// Tells a `Finger` where each is, and takes nothing from the buttons and the scrolling.
private struct FingerPath: UIGestureRecognizerRepresentable {
    var finger: Finger

    final class Recognizer: UIGestureRecognizer {
        var finger: Finger?

        override func canBePrevented(by _: UIGestureRecognizer) -> Bool { false }
        override func canPrevent(_: UIGestureRecognizer) -> Bool { false }
        override func touchesBegan(_ touches: Set<UITouch>, with _: UIEvent) { for touch in touches { finger?.comes(touch) } }
        override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) { for touch in touches { finger?.moves(touch, event) } }
        override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) { end(touches, event) }
        override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) { end(touches, event) }

        override func reset() {
            super.reset()
            finger?.areAllGone()
        }

        private func end(_ touches: Set<UITouch>, _ event: UIEvent) {
            for touch in touches {
                finger?.moves(touch, event)
                finger?.goes(touch)
            }
            if event.touches(for: self)?.contains(where: { $0.phase != .ended && $0.phase != .cancelled }) != true { state = .failed }
        }
    }

    func makeUIGestureRecognizer(context _: Context) -> Recognizer { Recognizer() }
    func updateUIGestureRecognizer(_ recognizer: Recognizer, context _: Context) { recognizer.finger = finger }
}

/// For a button on a page that `choosesOnlyByTaps`. It looks as `style` says.
struct OnlyByTap<Style: ButtonStyle>: PrimitiveButtonStyle {
    var style: Style
    @Environment(\.finger) private var finger

    func makeBody(configuration: Configuration) -> some View {
        Button(role: configuration.role) { if finger?.isDragging != true { configuration.trigger() } } label: { configuration.label }.buttonStyle(style)
    }
}

/// What cannot be tapped says so by its own colour, and is not made pale as well.
struct ChoiceButton: PrimitiveButtonStyle {
    @Environment(\.isDragged) private var isDragged

    func makeBody(configuration: Configuration) -> some View { Button(configuration).buttonStyle(OnlyByTap(style: Pressed())).disabled(isDragged) }

    private struct Pressed: ButtonStyle {
        func makeBody(configuration: Configuration) -> some View { configuration.label.opacity(configuration.isPressed ? 0.6 : 1) }
    }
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
