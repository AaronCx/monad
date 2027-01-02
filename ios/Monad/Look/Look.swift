import MonadModels
import SwiftUI
import UIKit

/// The colours, sizes and shapes of the app. Everything on a screen comes from here.
///
/// The idea is the icon: a ring around a point. The ring is a session and is made of flowing paint, the point is what the
/// session does. Around it everything is calm, and a colour always means the same: violet is what one can do, turquoise
/// works, yellow waits for the person, crimson failed, lime green is done. None of them says it alone.
enum Look {
    /// Behind everything: a breath of lavender, or a violet black.
    static let page = Color(light: 0xFAF8FC, dark: 0x0E0B14)
    /// Cards, fields, bars.
    static let raised = Color(light: 0xFFFFFF, dark: 0x1A1524)
    /// Code and output.
    static let sunken = Color(light: 0xF1EDF6, dark: 0x14101D)
    static let line = Color(light: 0xE0D8EA, dark: 0x2E2640)
    /// The part of a ring that is not filled.
    static let track = Color(light: 0xDDD3E8, dark: 0x352C48)
    static let ink = Color(light: 0x17121F, dark: 0xF0EBF8)
    /// Second in rank, still readable.
    static let quiet = Color(light: 0x655C72, dark: 0xA79DB6)

    static let act = Color(light: 0x7A35C9, dark: 0xBD93F7)
    /// On a button of that colour.
    static let onAct = Color(light: 0xFFFFFF, dark: 0x170E26)
    static let actWash = Color(light: 0xEFE6FB, dark: 0x2A1D42)
    static let works = Color(light: 0x12908A, dark: 0x74D3C8)
    static let worksText = Color(light: 0x0B736E, dark: 0x74D3C8)
    static let waits = Color(light: 0xF6CF3C, dark: 0xEFCF5A)
    static let waitsText = Color(light: 0x7D5500, dark: 0xEFCF5A)
    static let waitsWash = Color(light: 0xFCF3D0, dark: 0x2B2411)
    static let failed = Color(light: 0xC4204A, dark: 0xFF7390)
    static let failedWash = Color(light: 0xFBE5EB, dark: 0x35151F)
    static let done = Color(light: 0x44771A, dark: 0xA6D977)
    static let doneWash = Color(light: 0xE7F3DA, dark: 0x1B2A13)

    /// Steps of 4.
    enum Gap {
        static let hair: CGFloat = 4
        static let small: CGFloat = 8
        static let medium: CGFloat = 12
        static let large: CGFloat = 16
        static let wide: CGFloat = 24
    }

    static let corner: CGFloat = 16
    static let smallCorner: CGFloat = 10
    /// Text is easier to read when a line is not longer than this.
    static let readingWidth: CGFloat = 640
    /// How much of a page fades before the bar at its lower edge.
    static let fade: CGFloat = 22
}

extension Color {
    init(light: UInt32, dark: UInt32) {
        self.init(uiColor: UIColor { $0.userInterfaceStyle == .dark ? UIColor(rgb: dark) : UIColor(rgb: light) })
    }
}

extension UIColor {
    convenience init(rgb: UInt32) {
        self.init(
            red: CGFloat(rgb >> 16 & 0xFF) / 255, green: CGFloat(rgb >> 8 & 0xFF) / 255, blue: CGFloat(rgb & 0xFF) / 255, alpha: 1)
    }
}

extension Font {
    /// Facts as the computer has them: names of computers and folders, numbers, times.
    static let fact = Font.footnote.monospaced()
    static let code = Font.footnote.monospaced()
}

extension View {
    func card(_ fill: Color = Look.raised, edge: Color = Look.line) -> some View {
        background(fill, in: .rect(cornerRadius: Look.corner, style: .continuous))
            .overlay { RoundedRectangle(cornerRadius: Look.corner, style: .continuous).strokeBorder(edge) }
    }

    /// A card that goes on beyond one of its edges, in another view.
    func cardPart(without edge: Edge.Set) -> some View {
        background {
            RoundedRectangle(cornerRadius: Look.corner, style: .continuous).fill(Look.raised)
                .overlay { RoundedRectangle(cornerRadius: Look.corner, style: .continuous).strokeBorder(Look.line) }
                .padding(edge, -2 * Look.corner)
        }
        .clipped()
    }

    /// A bar at the lower edge that nothing shines through. What scrolls fades before it. `isShown`: false while there is nothing in it.
    func bottomBar(isShown: Bool = true, @ViewBuilder _ content: () -> some View) -> some View {
        safeAreaInset(edge: .bottom, spacing: 0) {
            if isShown {
                content()
                    .frame(maxWidth: Look.readingWidth)
                    .padding(.horizontal, Look.Gap.large).padding(.vertical, Look.Gap.small)
                    .frame(maxWidth: .infinity)
                    .background { Look.page.ignoresSafeArea(edges: .bottom) }
                    .overlay(alignment: .top) { Fade().offset(y: -Look.fade) }
            }
        }
        // A bar that is higher than what the keyboard leaves would make the page as high, half of the rest above it and half below. Whoever measures that page to
        // know what the bar may take would find what it has taken, and it would never become smaller.
        .frame(minHeight: 0, maxHeight: .infinity, alignment: .bottom)
    }
}

private struct CloseButton: ViewModifier {
    var isOff: Bool
    @Environment(\.dismiss) private var dismiss

    func body(content: Content) -> some View {
        content.toolbar { ToolbarItem(placement: .topBarLeading) { Button("Close", systemImage: "xmark") { dismiss() }.disabled(isOff) } }
    }
}

private struct ComesBack: ViewModifier {
    @Binding var isShown: Bool
    var isOpen: Bool
    var isLate: Bool
    @Environment(\.phoneCovered) private var isCovered

    func body(content: Content) -> some View {
        content
            .onChange(of: isOpen, initial: true) { isShown = isOpen && !isLate }
            .task(id: isOpen && !isShown && !isCovered) {
                // The other display is on its way, and nothing can be shown until it is there. An alert with a field brings the keyboard, and that
                // would be above the cover.
                guard isOpen, !isShown, !isCovered, (try? await Task.sleep(for: .milliseconds(500))) != nil else { return }
                isShown = true
            }
    }
}

extension View {
    /// A pull at the top reads anew. iOS 27.1 can end the task of a pull as soon as the page is drawn anew, a few hundredths of a second after it began, and
    /// nothing came of it then. So the reading has a task of its own, and only the sign of iOS waits for it.
    func readsAnewWhenPulled(_ read: @escaping @MainActor () async -> Void) -> some View { refreshable { await Task { await read() }.value } }

    /// Every sheet is closed in the same way. `isOff`: something is under way that would go on without it.
    func closeButton(isOff: Bool = false) -> some View { modifier(CloseButton(isOff: isOff)) }

    /// For what only its own buttons end, as an alert with a field. iOS takes it away when the phone is folded shut, as if somebody had tapped
    /// "Cancel". Until it is over it comes back, with what was typed. `isLate`: it waits before the first time too. Nobody tapped for it, and what was over
    /// the screen until now can still be on its way out.
    func comesBack(_ isShown: Binding<Bool>, while isOpen: Bool, isLate: Bool = false) -> some View {
        modifier(ComesBack(isShown: isShown, isOpen: isOpen, isLate: isLate))
    }
}

/// The paint. It is behind no text, no code and no question. Scripts/marble.swift makes it.
struct Marble: View {
    /// Everyone with the same name gets the same piece of it.
    var name = ""
    var flows = false
    /// How much larger the whole is than the piece that shows. Small things need a small piece, or it is only noise.
    var enlarged: CGFloat = 1.9
    @Environment(\.accessibilityReduceMotion) private var isStill
    @State private var isOn = false

    var body: some View {
        // Not Hasher, which gives another number each time the app starts.
        let seed = name.unicodeScalars.reduce(UInt32(7)) { $0 &* 31 &+ $1.value }
        GeometryReader { space in
            let side = max(space.size.width, space.size.height) * enlarged
            // As far from the middle as it can be without its edge coming in sight, also when it turns.
            let reach = max(0, side / 2 - max(space.size.width, space.size.height) * 0.75)
            Image("Marble").resizable()
                .frame(width: side, height: side)
                .rotationEffect(.degrees(Double(seed % 360) + (isOn ? 360 : 0)))
                .animation(flows && !isStill ? .linear(duration: 40).repeatForever(autoreverses: false) : nil, value: isOn)
                .position(
                    x: space.size.width / 2 + reach * 0.7 * (CGFloat(seed / 360 % 7) / 3 - 1), y: space.size.height / 2 + reach * 0.7 * (CGFloat(seed / 2520 % 7) / 3 - 1))
                .onAppear { isOn = flows }
                // In a ring it is there before it has something to show, or before work begins.
                .onChange(of: flows) { if flows { isOn = true } }
        }
        .accessibilityHidden(true)
    }
}

/// A ring around a point. The ring fills with the context that is used. The point says what goes on: none when nothing
/// does, small and breathing at work, large when the person is asked, a cross when something failed.
struct StateRing: View {
    enum Activity { case idle, working, waiting, failed, off }

    var activity: Activity
    /// 0 to 1, or nil when it is not known.
    var context: Double?
    var name: String
    /// iOS takes the image for that of the button there, and one that comes or goes changes the button. So it is there also when nothing of it
    /// shows. In any other button an image of which nothing shows only makes the button larger than it looks.
    var isInBar: Bool
    @ScaledMetric private var unit: CGFloat
    @Environment(\.accessibilityReduceMotion) private var isStill
    @Environment(\.colorSchemeContrast) private var contrast
    @Environment(\.colorScheme) private var scheme
    @State private var isOut = false

    init(_ activity: Activity, context: Double? = nil, name: String = "", size: CGFloat = 28, isInBar: Bool = false) {
        self.activity = activity
        self.context = context
        self.name = name
        self.isInBar = isInBar
        _unit = ScaledMetric(wrappedValue: size, relativeTo: .body)
    }

    var body: some View {
        let width = unit * 0.145
        ZStack {
            Circle().inset(by: width / 2).stroke(Look.track, lineWidth: width)
            let share = activity == .off ? nil : context
            if share != nil || isInBar {
                Marble(name: name, flows: activity == .working && share != nil && contrast != .increased, enlarged: 6)
                    .overlay { if contrast == .increased { Look.ink } }
                    .mask {
                        Circle().inset(by: width / 2).trim(from: 0, to: min(1, max(0.04, share ?? 0)))
                            .stroke(style: StrokeStyle(lineWidth: width, lineCap: .round)).rotationEffect(.degrees(-90))
                    }
                    .opacity(share == nil ? 0 : 1)
            }
            switch activity {
            case .idle, .off: EmptyView()
            case .working:
                Circle().fill(Look.works).frame(width: unit * 0.3)
                    .scaleEffect(isOut && !isStill ? 1.2 : 0.9)
                    .animation(isStill ? nil : .easeInOut(duration: 0.9).repeatForever(), value: isOut)
                    .onAppear { isOut = true }
            case .waiting:
                Circle().fill(Look.waits).frame(width: unit * 0.46)
                    .overlay { if scheme == .light { Circle().strokeBorder(Look.waitsText, lineWidth: max(1, unit * 0.045)) } }
            case .failed:
                // Drawn, and no symbol: the button of a bar takes that for its own image, and is then as large as half of a folded screen.
                ForEach([45.0, -45], id: \.self) { angle in
                    Capsule().fill(Look.failed).frame(width: unit * 0.38, height: unit * 0.095).rotationEffect(.degrees(angle))
                }
            }
        }
        .frame(width: unit, height: unit)
        .accessibilityElement()
        .accessibilityLabel(label)
    }

    private var label: Text {
        let state: LocalizedStringKey =
            switch activity {
            case .idle: "Idle"
            case .working: "Working"
            case .waiting: "Waits for you"
            case .failed: "Failed"
            case .off: LocalizedStringKey(Words.nothingComes)
            }
        guard let context else { return Text(state) }
        return Text("\(Text(state)), context \(context.formatted(.percent.precision(.fractionLength(0)))) full")
    }
}

/// The sign of the app, large: where there is nothing else to see yet.
struct BigRing: View {
    var size: CGFloat = 168
    /// Nil for all of it.
    var share: Double?
    var point: Color? = Look.ink

    var body: some View {
        let width = size * 0.135
        ZStack {
            Circle().inset(by: width / 2).stroke(Look.track, lineWidth: width)
            Marble(name: "monad", flows: true)
                .mask {
                    Circle().inset(by: width / 2).trim(from: 0, to: share ?? 1)
                        .stroke(style: StrokeStyle(lineWidth: width, lineCap: .round)).rotationEffect(.degrees(-90))
                }
            if let point { Circle().fill(point).frame(width: size * 0.2) }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// A small label that can be chosen.
struct Chip: View {
    /// As far above and below it a finger still finds it. It is drawn less than 30 points high, and 44 can be tapped, also with the smallest letters.
    nonisolated static let reach = Look.Gap.small

    var text: String
    /// Right behind it, and never cut or broken.
    var end: String?
    var symbol: String?
    var isOn = false
    /// It cannot be chosen now.
    var isOff = false
    /// It is being changed. The sign for that is where the words were, so nothing lies over them and it stays as wide.
    var isBusy = false

    var body: some View {
        HStack(spacing: Look.Gap.hair) {
            if let symbol { Image(systemName: symbol).imageScale(.small) }
            HStack(alignment: .lastTextBaseline, spacing: 0) {
                Text(text)
                if let end { Text(end).fixedSize() }
            }
        }
        .opacity(isBusy ? 0 : 1).overlay { if isBusy { ProgressView().controlSize(.small) } }
        .font(.footnote.weight(isOn ? .semibold : .medium))
        .foregroundStyle(isOff ? Look.quiet : isOn ? Look.act : Look.ink)
        .padding(.horizontal, Look.Gap.medium)
        .padding(.vertical, 7)
        // As round as its height allows, but the ends of two lines of large letters would stand outside of a capsule.
        .background(isOn ? Look.actWash : isOff ? Look.sunken : Look.raised, in: .rect(cornerRadius: Look.corner, style: .continuous))
        .overlay { RoundedRectangle(cornerRadius: Look.corner, style: .continuous).strokeBorder(isOn ? Look.act : Look.line, lineWidth: isOn ? 1.5 : 1) }
        .contentShape([.interaction, .accessibility], Reach())
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }

    private struct Reach: Shape {
        func path(in rect: CGRect) -> Path { Path(rect.insetBy(dx: -Look.Gap.hair, dy: -Chip.reach)) }
    }
}

/// A part of a page under its title.
struct Titled<Content: View>: View {
    var title: String
    @ViewBuilder var content: Content

    init(_ title: String, @ViewBuilder content: () -> Content) { (self.title, self.content) = (title, content()) }

    var body: some View {
        VStack(alignment: .leading, spacing: Look.Gap.small) {
            Text(title).font(.footnote.weight(.semibold)).foregroundStyle(Look.quiet).padding(.leading, Look.Gap.hair)
                .accessibilityAddTraits(.isHeader)
            content
        }
    }
}

/// A no and a yes: beside each other in the same width when both can be read whole, or else the yes above the no.
struct ButtonPair: Layout {
    var spacing = Look.Gap.small

    private func isWide(_ views: Subviews, in width: CGFloat?) -> Bool {
        guard views.count > 1, let width else { return false }
        let widest = views.map { $0.sizeThatFits(.unspecified).width }.max() ?? 0
        return widest * CGFloat(views.count) + spacing * CGFloat(views.count - 1) <= width
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache _: inout ()) -> CGSize {
        let width = proposal.replacingUnspecifiedDimensions(by: CGSize(width: 320, height: 0)).width
        if isWide(subviews, in: width) {
            let part = (width - spacing * CGFloat(subviews.count - 1)) / CGFloat(subviews.count)
            return CGSize(width: width, height: subviews.map { $0.sizeThatFits(ProposedViewSize(width: part, height: nil)).height }.max() ?? 0)
        }
        let heights = subviews.map { $0.sizeThatFits(ProposedViewSize(width: width, height: nil)).height }
        return CGSize(width: width, height: heights.reduce(0, +) + spacing * CGFloat(max(0, subviews.count - 1)))
    }

    func placeSubviews(in bounds: CGRect, proposal _: ProposedViewSize, subviews: Subviews, cache _: inout ()) {
        if isWide(subviews, in: bounds.width) {
            let part = (bounds.width - spacing * CGFloat(subviews.count - 1)) / CGFloat(subviews.count)
            for (index, view) in subviews.enumerated() {
                view.place(at: CGPoint(x: bounds.minX + (part + spacing) * CGFloat(index), y: bounds.minY), proposal: ProposedViewSize(width: part, height: bounds.height))
            }
        } else {
            var y = bounds.minY
            for view in subviews.reversed() {
                let size = ProposedViewSize(width: bounds.width, height: nil)
                view.place(at: CGPoint(x: bounds.minX, y: y), proposal: size)
                y += view.sizeThatFits(size).height + spacing
            }
        }
    }
}

/// Offers no more than this height to what is in it, and is as high as that is.
struct Capped: Layout {
    var height: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache _: inout ()) -> CGSize {
        subviews.first?.sizeThatFits(ProposedViewSize(width: proposal.width, height: height)) ?? .zero
    }

    func placeSubviews(in bounds: CGRect, proposal _: ProposedViewSize, subviews: Subviews, cache _: inout ()) {
        subviews.first?.place(at: bounds.origin, proposal: ProposedViewSize(width: bounds.width, height: height))
    }
}

/// Before the lower edge of what scrolls, or a line that ends just there would look like the last one.
struct Fade: View {
    var color = Look.page
    var height = Look.fade

    var body: some View {
        LinearGradient(colors: [color.opacity(0), color], startPoint: .top, endPoint: .bottom).frame(height: height).allowsHitTesting(false)
    }
}

extension EnvironmentValues {
    /// This scrolls, and is pale below the upper edge.
    @Entry var fadesAbove = false
    /// What this stands in keeps its end in sight when more comes. It does not hear by itself that somebody reads in a box that scrolls in itself, so
    /// that box says it here, and takes it back when it goes.
    @Entry var boxBeingRead: Binding<UUID?>?
}

/// Scrolls in itself, and is pale where it goes on. One that begins at its end stays there when more comes, until somebody reads further up.
private struct ScrollBox<Content: View>: View {
    var isEndFirst: Bool
    var ground: Color
    var fade: CGFloat
    var content: Content
    @State private var name = UUID()
    @Environment(\.boxBeingRead) private var boxBeingRead

    var body: some View {
        ScrollView { content.padding(isEndFirst ? .top : .bottom, fade).environment(\.fadesAbove, isEndFirst) }
            .defaultScrollAnchor(isEndFirst ? .bottom : nil).scrollIndicatorsFlash(onAppear: true)
            .onScrollPhaseChange { _, phase in
                // A quick finger is gone before the first of the two is told.
                if phase == .interacting || phase == .decelerating, boxBeingRead?.wrappedValue != name { boxBeingRead?.wrappedValue = name }
            }
            .onDisappear { if boxBeingRead?.wrappedValue == name { boxBeingRead?.wrappedValue = nil } }
            .overlay(alignment: isEndFirst ? .top : .bottom) { Fade(color: ground, height: fade).scaleEffect(y: isEndFirst ? -1 : 1) }
    }
}

/// As high as what is in it. Where that is more than `height` it scrolls, and begins at its end. It is the same view either way, so a field in it keeps the
/// keyboard.
@MainActor @Observable final class Numbers {
    static let all = Numbers()
    var of: [String: String] = [:]
    func say(_ name: String, _ what: Any) { let new = "\(what)"; if of[name] != new { of[name] = new } }
}

struct EndInSight<Content: View>: View {
    var height: CGFloat
    @ViewBuilder var content: Content
    @State private var whole: CGFloat = 0
    @State private var position = ScrollPosition(edge: .bottom)

    var body: some View {
        ScrollView {
            content.frame(maxWidth: .infinity).onGeometryChange(for: CGFloat.self) { $0.size.height.rounded(.up) } action: { whole = $0 }
        }
        .scrollPosition($position).defaultScrollAnchor(.bottom).scrollBounceBehavior(.basedOnSize).scrollDismissesKeyboard(.never)
        // Once a finger has moved it, iOS keeps its beginning at a new size. A new position is one that no finger has moved.
        .onChange(of: [whole, height]) { position = ScrollPosition(edge: .bottom) }
        .onScrollGeometryChange(for: String.self) { "off \(Int($0.contentOffset.y)) content \(Int($0.contentSize.height)) box \(Int($0.containerSize.height)) in \(Int($0.contentInsets.top))/\(Int($0.contentInsets.bottom))" } action: { Numbers.all.say("scroll", $1) }
        .frame(height: min(whole, height))
        .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { Numbers.all.say("boxframe", $0.integral) }
        .onChange(of: [whole, height], initial: true) { Numbers.all.say("whole,height", "\(whole),\(height)") }
    }
}

extension View {
    /// Scrolls where it is higher than this, as some sentences are with very large letters. `isEndFirst`: it begins at its end, for the most important
    /// words are there. `ground`: what it stands on. `fade`: how much of it is pale there, less where it is hardly higher than a line.
    func scrolls(above height: CGFloat, isEndFirst: Bool = false, on ground: Color = Look.page, fade: CGFloat = Look.fade) -> some View {
        Capped(height: height) {
            ViewThatFits(in: .vertical) {
                self
                ScrollBox(isEndFirst: isEndFirst, ground: ground, fade: fade, content: self)
            }
        }
    }
}

struct MainButton: ButtonStyle {
    /// In the same size, for something that comes before it.
    var isQuiet = false
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.body.weight(.semibold)).multilineTextAlignment(.center)
            .foregroundStyle(isQuiet ? Look.act : Look.onAct)
            .padding(.horizontal, Look.Gap.medium).padding(.vertical, Look.Gap.small)
            .frame(maxWidth: .infinity, minHeight: 50)
            .background((isQuiet ? Look.sunken : Look.act).opacity(!isEnabled ? 0.35 : configuration.isPressed ? 0.8 : 1), in: .rect(cornerRadius: Look.corner, style: .continuous))
    }
}

struct QuietButton: ButtonStyle {
    var tint = Look.ink

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.body.weight(.semibold)).multilineTextAlignment(.center)
            .foregroundStyle(tint)
            .padding(.horizontal, Look.Gap.medium).padding(.vertical, Look.Gap.small)
            .frame(maxWidth: .infinity, minHeight: 50)
            .background(Look.sunken.opacity(configuration.isPressed ? 0.6 : 1), in: .rect(cornerRadius: Look.corner, style: .continuous))
    }
}
