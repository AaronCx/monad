import MonadModels
import SwiftUI

extension EnvironmentValues {
    /// The part of the screen between the bars and above the keyboard, in global coordinates. Null until it is measured, and
    /// then nothing counts as seen.
    @Entry var visibleArea = CGRect.null
    /// A sheet, the list of sessions or the cover of the lock is above this.
    @Entry var isUnderSomething = false
}

extension CGRect {
    /// To whole points: a half one more or less is no news, and one that comes and goes would never end.
    fileprivate var rounded: CGRect { CGRect(x: minX.rounded(), y: minY.rounded(), width: width.rounded(), height: height.rounded()) }
}

private struct MeasuredArea: ViewModifier {
    @State private var area = CGRect.null
    @Environment(\.isUnderSomething) private var isUnder
    @Environment(\.scenePhase) private var phase
    var isCovered: Bool
    var changed: (CGRect) -> Void

    func body(content: Content) -> some View {
        content
            .environment(\.visibleArea, isCovered || isUnder || phase != .active ? .null : area)
            .background {
                Color.clear.onGeometryChange(for: CGRect.self) { $0.frame(in: .global).rounded } action: {
                    area = $0
                    changed($0)
                }
            }
    }
}

/// Where a text, the box that it scrolls in and the free part of the screen are.
struct Sight: Equatable {
    let text, box, area: CGRect
    let type: DynamicTypeSize
    var goesOn: Bool { !text.isNull && text.maxY > box.maxY + 2 }
}

/// What of a text was on screen since its lines broke last. It is kept by whoever asks for a yes under one: nobody says yes to what they
/// have not had on screen.
struct Seen {
    private(set) var reading = Reading()
    private(set) var sight: Sight?

    /// What of the text is between the edges of its box and on the screen now. `inline`: the box counts only where all of it is on the
    /// screen. `fade`: how much of its lower edge fades while the text goes on below.
    mutating func look(_ frame: Sight, inline: Bool, fade: CGFloat) {
        if sight?.type != frame.type { reading = Reading() }
        reading.saw(text: frame.text, box: frame.box, in: frame.area, inline: inline, fade: frame.goesOn ? fade : 0)
        sight = frame
    }

    /// Not before it was measured for this area and these letters.
    func isRead(in area: CGRect, _ type: DynamicTypeSize) -> Bool { reading.isComplete && !area.isNull && sight?.area == area && sight?.type == type }

    /// How far to scroll to the first part that was not seen, with a line of what was: mostly a page further, and after folding the
    /// phone also back up. Nil when the box is there already.
    var next: CGFloat? {
        guard let sight, !sight.text.isNull, !sight.box.isNull else { return nil }
        let (text, box) = (sight.text, sight.box)
        let now = box.minY - text.minY
        let target = min(max(0, (reading.firstUnseen ?? 0) - 20), max(0, text.height - box.height))
        return abs(target - now) < 2 ? nil : target
    }
}

private struct TextBounds: PreferenceKey {
    static var defaultValue: Anchor<CGRect>? { nil }
    static func reduce(value: inout Anchor<CGRect>?, nextValue: () -> Anchor<CGRect>?) { value = nextValue() ?? value }
}

private struct SaysWhatIsSeen: ViewModifier {
    /// What was drawn last. No view is drawn anew for it.
    private final class Last {
        var frame: Sight?
        var look: (Sight) -> Void = { _ in }
        var isWaiting = false
    }

    @State private var last = Last()
    @Environment(\.visibleArea) private var area
    @Environment(\.dynamicTypeSize) private var type
    var id: String?
    var look: (Sight) -> Void

    func body(content: Content) -> some View {
        // Resolve both frames together. Two independent callbacks can combine a new box with an old line break.
        content.overlayPreferenceValue(TextBounds.self) { anchor in
            GeometryReader { proxy in
                let box = proxy.frame(in: .global)
                let text = anchor.map { proxy[$0].offsetBy(dx: box.minX, dy: box.minY) } ?? .null
                let frame = Sight(text: text.isNull ? .null : text.rounded, box: box.rounded, area: area, type: type)
                let _ = (last.frame, last.look) = (frame, look)
                Color.clear.onChange(of: frame, initial: true) { _, frame in
                    look(frame)
                    lookAgain()
                }
                // By its bytes: for Swift two spellings of an accent are one text, and the second one would never be measured.
                .id(id.map { Array($0.utf8) })
            }
            .allowsHitTesting(false)
        }
    }

    /// Where it changes several times while one frame is drawn, as when the bar above goes away, iOS says only the first of them, by `onChange`
    /// and by `task(id:)`. What is all on the screen would stay unread until the page moves again. So once that frame is over, what it ended
    /// with is looked at too.
    private func lookAgain() {
        guard !last.isWaiting else { return }
        last.isWaiting = true
        Task {
            try? await Task.sleep(for: .milliseconds(50))
            last.isWaiting = false
            if let frame = last.frame { last.look(frame) }
        }
    }
}

extension View {
    /// For a screen that shows something to read before a yes: goes around everything that it can be on, also a bar below that has it.
    /// `isCovered` while this screen has a sheet above it.
    func measuresVisibleArea(isCovered: Bool = false, _ changed: @escaping (CGRect) -> Void = { _ in }) -> some View {
        modifier(MeasuredArea(isCovered: isCovered, changed: changed))
    }

    /// The text that has to be read, all that scrolls in its box.
    func isToBeRead() -> some View { anchorPreference(key: TextBounds.self, value: .bounds) { $0 } }

    /// Around the box: says where the text in it is, at each step of scrolling. `id`: another text is measured too where it has the same place. Only what
    /// measures begins anew with it, and the box stays where it was scrolled to.
    func saysWhatIsSeen(of id: String? = nil, _ look: @escaping (Sight) -> Void) -> some View { modifier(SaysWhatIsSeen(id: id, look: look)) }
}
