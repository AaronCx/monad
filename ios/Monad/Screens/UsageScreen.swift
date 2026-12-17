import Charts
import MonadKit
import MonadModels
import SwiftUI

/// What was used: of the plan, and in tokens.
struct UsageScreen: View {
    @State var usage: UsageModel
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Look.Gap.wide) {
                ForEach(usage.problems, id: \.self) { ProblemLine(text: $0) }
                if let plan = usage.limits.first { self.plan(plan.limits) }
                Picker("Time", selection: $usage.span) { ForEach(UsageModel.Span.allCases, id: \.self) { Text($0.rawValue) } }.pickerStyle(.segmented)
                total
                parts("Models", usage.models)
                parts("Projects", usage.projects)
                if usage.machines.count > 1 { parts("Computers", usage.machines) }
                Text("The cost is an estimate from list prices. A plan is not charged by it, and a model on your own computer costs nothing.")
                    .font(.footnote).foregroundStyle(Look.quiet)
            }
            .frame(maxWidth: Look.readingWidth).padding(Look.Gap.large).frame(maxWidth: .infinity)
        }
        .background { Look.page.ignoresSafeArea() }
        .navigationTitle("Usage")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .topBarLeading) { Button("Close", systemImage: "xmark") { dismiss() } } }
        .refreshable { await usage.load() }
        .task(id: usage.span) { await usage.load() }
    }

    private func plan(_ limits: Limits) -> some View {
        VStack(alignment: .leading, spacing: Look.Gap.large) {
            HStack(alignment: .firstTextBaseline) {
                Text("Claude plan").font(.headline).foregroundStyle(Look.ink)
                Spacer()
                if let read = limits.readAt { Text("as of \(Ago.text(read, now: usage.now))").font(.caption).foregroundStyle(Look.quiet) }
            }
            ForEach(limits.windows) { window in
                let isNearlyGone = window.usedPercent >= 90
                VStack(alignment: .leading, spacing: 6) {
                    HStack(alignment: .firstTextBaseline) {
                        Text(window.name).foregroundStyle(Look.ink)
                        Spacer()
                        if isNearlyGone { Image(systemName: "exclamationmark.triangle.fill").font(.caption).foregroundStyle(Look.failed) }
                        Text(verbatim: "\(Int(window.usedPercent.rounded())) %").monospacedDigit().foregroundStyle(Look.ink)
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

    private var total: some View {
        let sum = usage.total
        let days = usage.perDay
        let most = days.map(\.sum.tokens).max() ?? 0
        return VStack(alignment: .leading, spacing: Look.Gap.medium) {
            VStack(alignment: .leading, spacing: 2) {
                Text(usage.chosenDay.map { "Tokens on \(short($0))" } ?? (usage.span == .day ? "Tokens today" : "Tokens in \(usage.span.rawValue)")).font(.subheadline).foregroundStyle(Look.quiet)
                Text(verbatim: amount(sum.tokens)).font(.system(.largeTitle, weight: .semibold)).foregroundStyle(Look.ink)
                Text("\(amount(sum.input)) read, of them \(amount(sum.cached)) from the cache. \(amount(sum.output)) written.").font(.footnote).foregroundStyle(Look.quiet)
                if let cost = sum.cost { Text("About $\(cost.formatted(.number.precision(.fractionLength(2)))), an estimate").font(.footnote.weight(.medium)).foregroundStyle(Look.ink) }
            }
            if days.count > 1 {
                Chart(days) { day in
                    BarMark(x: .value("Day", day.id), y: .value("Tokens", day.sum.tokens), width: .ratio(0.62))
                        .clipShape(.rect(topLeadingRadius: 4, topTrailingRadius: 4))
                        .foregroundStyle(usage.chosenDay == nil || usage.chosenDay == day.id ? Look.act : Look.act.opacity(0.35))
                        .annotation(position: .top, spacing: 3) {
                            if day.sum.tokens == most, most > 0 { Text(verbatim: amount(most)).font(.caption2).foregroundStyle(Look.quiet).fixedSize() }
                        }
                        .accessibilityLabel(short(day.id)).accessibilityValue(amount(day.sum.tokens))
                }
                .chartXSelection(value: $usage.chosenDay)
                .chartYAxis {
                    AxisMarks(position: .trailing, values: .automatic(desiredCount: 3)) { value in
                        AxisGridLine().foregroundStyle(Look.line)
                        AxisValueLabel { if let tokens = value.as(Int64.self) { Text(verbatim: amount(tokens)).font(.caption2).foregroundStyle(Look.quiet) } }
                    }
                }
                .chartXAxis {
                    AxisMarks(values: days.map(\.id).enumerated().filter { days.count <= 7 || $0.offset % 7 == 0 }.map(\.element)) { value in
                        AxisValueLabel { if let day = value.as(String.self) { Text(short(day)).font(.caption2).foregroundStyle(Look.quiet) } }
                    }
                }
                .frame(height: 150)
            }
            if sum.unknownTurns > 0 {
                Label("\(sum.unknownTurns) turns are missing here: they failed, or their server counts no tokens.", systemImage: "questionmark.circle")
                    .font(.footnote).foregroundStyle(Look.quiet)
            }
        }
        .padding(Look.Gap.large).frame(maxWidth: .infinity, alignment: .leading).card()
        .overlay(alignment: .topTrailing) { if usage.isLoading { ProgressView().padding(Look.Gap.large) } }
    }

    @ViewBuilder private func parts(_ title: LocalizedStringKey, _ parts: [UsageModel.Part]) -> some View {
        if !parts.isEmpty {
            let most = max(1, parts.first?.sum.tokens ?? 1)
            VStack(alignment: .leading, spacing: Look.Gap.medium) {
                Text(title).font(.headline).foregroundStyle(Look.ink)
                ForEach(parts) { part in
                    VStack(alignment: .leading, spacing: 5) {
                        HStack(alignment: .firstTextBaseline) {
                            Text(part.name).foregroundStyle(Look.ink)
                            Spacer()
                            Text(verbatim: amount(part.sum.tokens)).monospacedDigit().foregroundStyle(Look.quiet)
                        }
                        .font(.subheadline)
                        Bar(share: Double(part.sum.tokens) / Double(most), tint: Look.act, height: 6)
                    }
                    .accessibilityElement(children: .combine)
                }
            }
            .padding(Look.Gap.large).frame(maxWidth: .infinity, alignment: .leading).card()
        }
    }

    private func amount(_ tokens: Int64) -> String { tokens.formatted(.number.notation(.compactName).precision(.significantDigits(1...3))) }

    private func short(_ day: String) -> String {
        guard let date = try? Date.ISO8601FormatStyle().year().month().day().parse(day) else { return day }
        var style = usage.span == .month ? Date.FormatStyle().day().month(.abbreviated) : Date.FormatStyle().weekday(.abbreviated)
        style.timeZone = .gmt
        return date.formatted(style)
    }
}

/// How much of something. What is left is a quieter step of the same colour.
private struct Bar: View {
    var share: Double
    var tint: Color
    var height: CGFloat

    var body: some View {
        GeometryReader { space in
            ZStack(alignment: .leading) {
                Capsule().fill(tint.opacity(0.18))
                Capsule().fill(tint).frame(width: max(height, space.size.width * min(1, max(0, share))))
            }
        }
        .frame(height: height).accessibilityHidden(true)
    }
}
