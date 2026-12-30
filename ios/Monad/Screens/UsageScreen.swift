import Charts
import MonadKit
import MonadModels
import SwiftUI

/// What was used: of the plan, and in tokens.
struct UsageScreen: View {
    @State var usage: UsageModel
    @Environment(\.dynamicTypeSize) private var type
    @Environment(\.scenePhase) private var phase

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Look.Gap.wide) {
                // By their place: two computers with one name can say the same.
                ForEach(Array(usage.problems.enumerated()), id: \.offset) { ProblemLine(text: $0.element) }
                if let plan = usage.limits.first { self.plan(plan.limits) }
                ForEach([usage.planProblem, usage.older].compactMap(\.self), id: \.self) { QuietLine(text: $0) }
                Picker("Time", selection: $usage.span) { ForEach(UsageModel.Span.allCases, id: \.self) { Text($0.rawValue) } }.pickerStyle(.segmented)
                total
                parts("Models", usage.models)
                if usage.harnesses.count > 1 { parts("Harnesses", usage.harnesses) }
                parts("Projects", usage.projects)
                parts("Sessions", usage.sessions)
                if usage.machines.count > 1 { parts("Computers", usage.machines) }
                if let uncounted = usage.uncounted { QuietLine(text: uncounted) }
            }
            .frame(maxWidth: Look.readingWidth).padding(Look.Gap.large).frame(maxWidth: .infinity)
        }
        .background { Look.page.ignoresSafeArea() }
        .navigationTitle("Usage")
        .navigationBarTitleDisplayMode(.inline)
        .closeButton()
        .readsAnewWhenPulled { await usage.load() }
        // All below it is another one then.
        .onChange(of: usage.chosenDay) { if usage.state == .sums { announce("\(title): \(UsageWords.amount(usage.total))") } }
        // Also when the app is back: a day can have begun meanwhile, and a load that was cut off by leaving says nothing.
        .task(id: phase == .active ? usage.occasion : nil) { if phase == .active { await usage.load() } }
        .task(id: phase == .active) { if phase == .active { await usage.watch() } }
    }

    private func plan(_ limits: Limits) -> some View {
        VStack(alignment: .leading, spacing: Look.Gap.large) {
            HStack(alignment: .firstTextBaseline) {
                Text("Claude plan").font(.headline).foregroundStyle(Look.ink)
                Spacer()
                if let read = limits.readAt { Text(Ago.since(read, now: usage.now)).font(.caption).foregroundStyle(Look.quiet) }
            }
            ForEach(limits.windows) { window in
                let isNearlyGone = window.usedPercent >= 90
                VStack(alignment: .leading, spacing: 6) {
                    HStack(alignment: .firstTextBaseline) {
                        Text(window.name).foregroundStyle(Look.ink)
                        Spacer()
                        if isNearlyGone { Image(systemName: "exclamationmark.triangle.fill").font(.caption).foregroundStyle(Look.failed) }
                        Text(verbatim: "\(Int(window.usedPercent.rounded())) %").monospacedDigit().foregroundStyle(Look.ink).fixedSize()
                    }
                    .font(.subheadline)
                    Bar(share: window.usedPercent / 100, tint: isNearlyGone ? Look.failed : Look.act, height: 8)
                    if let resets = window.resetsAt { Text("Resets \(Ago.until(resets, now: usage.now))").font(.caption).foregroundStyle(Look.quiet) }
                }
                .accessibilityElement(children: .combine)
            }
        }
        .padding(Look.Gap.large).card()
    }

    /// Not there when no computer answered: a 0 would say that nothing was used, and the lines above say what is wrong.
    @ViewBuilder private var total: some View {
        let state = usage.state
        if state != .missing {
            VStack(alignment: .leading, spacing: Look.Gap.medium) {
                let sum = usage.total
                VStack(alignment: .leading, spacing: 2) {
                    HStack(alignment: .firstTextBaseline) {
                        Text(title).font(.subheadline).foregroundStyle(Look.quiet)
                        Spacer(minLength: 0)
                        // One computer is there, and another one still has to answer.
                        if usage.isLoading, state == .sums { ProgressView().controlSize(.small) }
                        // As high as the words beside it, so that the bars stay where they are when it comes.
                        if !type.isAccessibilitySize { allDays.padding(.vertical, -Chip.reach) }
                    }
                    if state == .sums {
                        Text(verbatim: UsageWords.amount(sum)).font(.system(.largeTitle, weight: .semibold)).foregroundStyle(Look.ink)
                        if let words = usage.inAndOut { Text(verbatim: words).font(.footnote).foregroundStyle(Look.quiet) }
                    }
                }
                switch state {
                case .loading: ProgressView().frame(maxWidth: .infinity, minHeight: 150)
                case .nothing: Text(UsageWords.nothing).foregroundStyle(Look.ink)
                case .sums:
                    chart
                    // Very large letters leave no room for it beside the words above.
                    if type.isAccessibilitySize { allDays }
                    ForEach(UsageWords.gaps(sum), id: \.self, content: quiet)
                case .missing: EmptyView()
                }
                if let elsewhere = usage.elsewhere { quiet(elsewhere) }
            }
            .padding(Look.Gap.large).frame(maxWidth: .infinity, alignment: .leading).card()
        }
    }

    private var title: String { usage.chosenDay.map { "Tokens on \(short($0))" } ?? (usage.span == .day ? "Tokens today" : "Tokens in \(usage.span.rawValue)") }

    @ViewBuilder private var allDays: some View {
        if usage.chosenDay != nil { Button { usage.chosenDay = nil } label: { Chip(text: UsageWords.allDays) }.buttonStyle(.plain) }
    }

    /// Inside a card, where a line begins at its edge.
    private func quiet(_ text: String) -> some View { Text(text).font(.footnote).foregroundStyle(Look.quiet) }

    @ViewBuilder private var chart: some View {
        let days = usage.perDay
        let most = days.map(\.sum.tokens).max() ?? 0
        // Eight dates do not fit side by side.
        let step = days.count <= 7 ? 1 : days.count <= 14 ? 2 : 7
        // A day of which nobody knows anything has no bar, and only such days are no chart.
        if days.count > 1, most > 0 {
            Chart(days) { day in
                BarMark(x: .value("Day", day.id), y: .value("Tokens", day.sum.tokens), width: .ratio(0.62))
                    .clipShape(.rect(topLeadingRadius: 4, topTrailingRadius: 4))
                    .foregroundStyle(usage.chosenDay == nil || usage.chosenDay == day.id ? Look.act : Look.act.opacity(0.35))
                    // It is wider than its bar, and stays inside where that is the last one.
                    .annotation(position: .top, spacing: 3, overflowResolution: .init(x: .fit(to: .chart))) {
                        if day.sum.tokens == most { Text(verbatim: UsageWords.amount(day.sum)).font(.caption2).foregroundStyle(Look.quiet).fixedSize() }
                    }
                    // A bar cannot say that it is a button. What lies over it does.
                    .accessibilityHidden(true)
            }
            .chartOverlay { chart in
                GeometryReader { space in
                    if let plot = chart.plotFrame.map({ space[$0] }) {
                        toChoose(days, width: plot.width).frame(width: plot.width, height: max(0, space.size.height - plot.minY)).offset(x: plot.minX, y: plot.minY)
                    }
                }
            }
            .chartYAxis {
                AxisMarks(position: .trailing, values: .automatic(desiredCount: 3)) { value in
                    AxisGridLine().foregroundStyle(Look.line)
                    AxisValueLabel { if let tokens = value.as(Int64.self) { Text(verbatim: UsageWords.amount(tokens)).font(.caption2).foregroundStyle(Look.quiet) } }
                }
            }
            .chartXAxis {
                AxisMarks(values: days.map(\.id).enumerated().filter { $0.offset % step == 0 }.map(\.element)) { value in
                    AxisValueLabel { if let day = value.as(String.self) { Text(short(day)).font(.caption2).foregroundStyle(Look.quiet) } }
                }
            }
            .frame(height: 150)
            // Seven names of days stand beside each other. What the bars say is above in letters of any size, for a day after a tap on it.
            .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        }
    }

    /// Over the bars and the names below them. The selection of iOS is over when the finger leaves, and then nobody can read the lists of that day.
    private func toChoose(_ days: [UsageModel.Part], width: CGFloat) -> some View {
        HStack(spacing: 0) {
            ForEach(days) { day in
                let isOn = usage.chosenDay == day.id
                Color.clear.accessibilityElement().accessibilityLabel(short(day.id)).accessibilityValue(UsageWords.amount(day.sum))
                    .accessibilityHint(isOn ? UsageWords.allOfThem : UsageWords.onlyThisDay).accessibilityAddTraits(isOn ? [.isButton, .isSelected] : .isButton)
                    .accessibilityAction { usage.tapped(day.id) }
            }
        }
        .contentShape(.rect)
        .gesture(SpatialTapGesture().onEnded { usage.tapped(usage.day(at: $0.location.x / width)) })
        // Thirty bars are narrower than a finger, so one can also hold and move on to the right one.
        .gesture(Hold(move: { usage.held(at: $0.x / width, moved: $1) }, end: { usage.letGo() }))
    }

    @ViewBuilder private func parts(_ title: LocalizedStringKey, _ parts: [UsageModel.Part]) -> some View {
        if !parts.isEmpty {
            // Not the first one: the row of all other sessions can have more.
            let most = max(1, parts.map(\.sum.tokens).max() ?? 1)
            VStack(alignment: .leading, spacing: Look.Gap.medium) {
                Text(title).font(.headline).foregroundStyle(Look.ink).accessibilityAddTraits(.isHeader)
                ForEach(parts) { row($0, most: most) }
            }
            .padding(Look.Gap.large).frame(maxWidth: .infinity, alignment: .leading).card()
        }
    }

    private func row(_ part: UsageModel.Part, most: Int64) -> some View {
        // With very large letters the amount is below the name, or one of the two would break in the middle of a word.
        let isLarge = type.isAccessibilitySize
        let layout = isLarge ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0)) : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: Look.Gap.medium))
        return VStack(alignment: .leading, spacing: 5) {
            layout {
                Text(verbatim: part.name).foregroundStyle(Look.ink).lineLimit(isLarge ? 4 : 2)
                if !isLarge { Spacer(minLength: 0) }
                Text(verbatim: UsageWords.amount(part.sum)).monospacedDigit().foregroundStyle(Look.quiet).fixedSize(horizontal: !isLarge, vertical: true)
            }
            .font(.subheadline)
            if let note = part.note { Text(verbatim: note).font(.caption).foregroundStyle(Look.quiet) }
            Bar(share: Double(part.sum.tokens) / Double(most), tint: Look.act, height: 6)
        }
        .accessibilityElement(children: .combine)
    }

    private func short(_ day: String) -> String {
        guard let date = try? Date.ISO8601FormatStyle().year().month().day().parse(day) else { return day }
        // With more than seven a name of the week would stand there twice.
        var style = usage.days.count > 7 ? Date.FormatStyle().day().month(.abbreviated) : Date.FormatStyle().weekday(.abbreviated)
        style.timeZone = .gmt
        return date.formatted(style)
    }
}

/// How much of something. What is left is a quieter step of the same colour. Nothing is nothing, and anything else can be seen.
private struct Bar: View {
    var share: Double
    var tint: Color
    var height: CGFloat

    var body: some View {
        GeometryReader { space in
            ZStack(alignment: .leading) {
                Capsule().fill(tint.opacity(0.18))
                if share > 0 { Capsule().fill(tint).frame(width: max(height, space.size.width * min(1, share))) }
            }
        }
        .frame(height: height).accessibilityHidden(true)
    }
}

/// A finger that stays where it came down and may move after that. A gesture of SwiftUI that begins with a long press takes the tap and the scrolling away
/// from what is below it, already while nobody knows which one it is.
private struct Hold: UIGestureRecognizerRepresentable {
    /// Where it is, and how far from where it came down.
    var move: (_ place: CGPoint, _ points: Double) -> Void
    var end: () -> Void

    final class Start { var place: CGPoint? }

    func makeCoordinator(converter _: CoordinateSpaceConverter) -> Start { Start() }
    func makeUIGestureRecognizer(context _: Context) -> UILongPressGestureRecognizer {
        let recognizer = UILongPressGestureRecognizer()
        // Whoever rests a thumb for a moment and then scrolls means the page.
        recognizer.minimumPressDuration = 0.35
        return recognizer
    }
    func handleUIGestureRecognizerAction(_ recognizer: UILongPressGestureRecognizer, context: Context) {
        switch recognizer.state {
        case .began, .changed:
            let place = context.converter.localLocation, start = context.coordinator.place ?? place
            context.coordinator.place = start
            move(place, hypot(place.x - start.x, place.y - start.y))
        default:
            context.coordinator.place = nil
            end()
        }
    }
}
