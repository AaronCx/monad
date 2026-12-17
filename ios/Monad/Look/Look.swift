import SwiftUI
import UIKit

/// The colours, sizes and shapes of the app. Everything on a screen comes from here.
///
/// The idea is the icon: a ring around a point. The ring is a session, the point is what it does. So there is one accent,
/// the blue of the point, and one other colour that means something: amber, for what waits for the person. Green and red
/// are for the result of a thing and for nothing else.
enum Look {
    /// Behind everything.
    static let paper = Color(light: 0xF5F7FB, dark: 0x0A0E16)
    /// Cards, bars, fields.
    static let raised = Color(light: 0xFFFFFF, dark: 0x141B28)
    /// Code and output.
    static let sunken = Color(light: 0xE9EDF5, dark: 0x0F1520)
    static let line = Color(light: 0xD3DAE6, dark: 0x273349)
    static let ink = Color(light: 0x10151F, dark: 0xE9EEF8)
    /// Second in rank, still readable.
    static let quiet = Color(light: 0x556073, dark: 0x97A4BA)
    static let accent = Color(light: 0x1B63C4, dark: 0x73B8FF)
    static let accentWash = Color(light: 0xDFEBFB, dark: 0x172A45)
    static let signal = Color(light: 0x935000, dark: 0xFFB84D)
    static let signalWash = Color(light: 0xFFF0D9, dark: 0x2C210E)
    static let good = Color(light: 0x146B4C, dark: 0x5FCBA2)
    static let goodWash = Color(light: 0xDDF3E9, dark: 0x10291F)
    static let bad = Color(light: 0xB0261E, dark: 0xFF8F86)
    static let badWash = Color(light: 0xFBE3E1, dark: 0x331715)

    /// Steps of 4.
    enum Gap {
        static let hair: CGFloat = 4
        static let small: CGFloat = 8
        static let medium: CGFloat = 12
        static let large: CGFloat = 16
        static let wide: CGFloat = 24
    }

    static let corner: CGFloat = 14
    static let smallCorner: CGFloat = 8
    /// Text is easier to read when a line is not longer than this.
    static let readingWidth: CGFloat = 640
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
    /// Facts as the machine has them: names of computers and folders, numbers, times.
    static let fact = Font.footnote.monospaced()
    static let code = Font.footnote.monospaced()
}

extension View {
    func card(_ fill: Color = Look.raised, edge: Color = Look.line) -> some View {
        background(fill, in: .rect(cornerRadius: Look.corner, style: .continuous))
            .overlay { RoundedRectangle(cornerRadius: Look.corner, style: .continuous).strokeBorder(edge) }
    }
}

/// A ring around a point. The ring fills with the context that is used. The point says what goes on: none when nothing
/// does, blue and breathing at work, amber and large when the person is asked, red when something failed.
struct StateRing: View {
    enum Activity { case idle, working, waiting, failed, off }

    var activity: Activity
    /// 0 to 1, or nil when it is not known.
    var context: Double?
    @ScaledMetric private var unit: CGFloat
    @Environment(\.accessibilityReduceMotion) private var isStill
    @State private var isOut = false

    init(_ activity: Activity, context: Double? = nil, size: CGFloat = 28) {
        self.activity = activity
        self.context = context
        _unit = ScaledMetric(wrappedValue: size, relativeTo: .body)
    }

    var body: some View {
        let width = unit * 0.13
        ZStack {
            Circle().inset(by: width / 2).stroke(Look.line, lineWidth: width)
            if let context, activity != .off {
                Circle().inset(by: width / 2).trim(from: 0, to: max(0.03, context))
                    .stroke(context > 0.85 ? Look.signal : Look.ink.opacity(0.75), style: StrokeStyle(lineWidth: width, lineCap: .round))
                    .rotationEffect(.degrees(-90))
            }
            switch activity {
            case .idle, .off: EmptyView()
            case .working:
                Circle().fill(Look.accent).frame(width: unit * 0.3)
                    .scaleEffect(isOut && !isStill ? 1.25 : 0.85)
                    .animation(isStill ? nil : .easeInOut(duration: 0.9).repeatForever(), value: isOut)
                    .onAppear { isOut = true }
            case .waiting: Circle().fill(Look.signal).frame(width: unit * 0.46)
            case .failed: Circle().fill(Look.bad).frame(width: unit * 0.34)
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
            case .off: "Computer not reachable"
            }
        guard let context else { return Text(state) }
        return Text("\(Text(state)), context \(context.formatted(.percent.precision(.fractionLength(0)))) full")
    }
}

/// A small label that can be chosen.
struct Chip: View {
    var text: String
    var symbol: String?
    var isOn = false

    var body: some View {
        HStack(spacing: Look.Gap.hair) {
            if let symbol { Image(systemName: symbol).imageScale(.small) }
            Text(text)
        }
        .font(.footnote.weight(.medium))
        .foregroundStyle(isOn ? Look.paper : Look.ink)
        .padding(.horizontal, Look.Gap.medium)
        .padding(.vertical, 7)
        .background(isOn ? Look.ink : Look.raised, in: .capsule)
        .overlay { if !isOn { Capsule().strokeBorder(Look.line) } }
    }
}

struct MainButton: ButtonStyle {
    var tint = Look.accent
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.body.weight(.semibold))
            .foregroundStyle(Look.paper)
            .frame(maxWidth: .infinity, minHeight: 48)
            .background(tint.opacity(!isEnabled ? 0.35 : configuration.isPressed ? 0.8 : 1), in: .rect(cornerRadius: Look.corner, style: .continuous))
    }
}

struct QuietButton: ButtonStyle {
    var tint = Look.ink

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.body.weight(.semibold))
            .foregroundStyle(tint)
            .frame(maxWidth: .infinity, minHeight: 48)
            .background(Look.sunken.opacity(configuration.isPressed ? 0.6 : 1), in: .rect(cornerRadius: Look.corner, style: .continuous))
    }
}
