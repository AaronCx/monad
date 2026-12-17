import Charts
import MonadKit
import SwiftUI

/// What was used: of the plan, and in tokens. Every sum is made here from the same entries, so that totals and parts agree.
struct UsageScreen: View {
    enum Span: String, CaseIterable { case day = "Today", week = "7 days", month = "30 days" }

    var limits: Limits
    /// How old the numbers of the plan are.
    var age: String
    var usage: Usage
    @State private var span = Span.week
    @State private var chosen: String?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Look.Gap.wide) {
                plan
                Picker("Time", selection: $span) { ForEach(Span.allCases, id: \.self) { Text($0.rawValue) } }.pickerStyle(.segmented)
                total
                parts("Models", by: { $0.model ?? $0.backend }, name: { $0 })
                parts("Projects", by: { $0.projectId ?? "" }, name: { usage.projects[$0] ?? "No project" })
                Text("The cost is an estimate from list prices. A plan is not charged by it, and a model on your own computer costs nothing.")
                    .font(.footnote).foregroundStyle(Look.quiet)
            }
            .frame(maxWidth: Look.readingWidth).padding(Look.Gap.large).frame(maxWidth: .infinity)
        }
        .background { Look.page.ignoresSafeArea() }
        .navigationTitle("Usage")
        .navigationBarTitleDisplayMode(.inline)
        .tint(Look.act)
    }

    // MARK: The plan

    private var plan: some View {
        VStack(alignment: .leading, spacing: Look.Gap.large) {
            HStack(alignment: .firstTextBaseline) {
                Text("Claude plan").font(.headline).foregroundStyle(Look.ink)
                Spacer()
                Text(age).font(.caption).foregroundStyle(Look.quiet)
            }
            ForEach(limits.windows, id: \.id) { window in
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
                    if let resets = window.resetsAt { Text("Resets at \(resets)").font(.caption).foregroundStyle(Look.quiet) }
                }
                .accessibilityElement(children: .combine)
            }
        }
        .padding(Look.Gap.large).card()
    }

    // MARK: Tokens

    private struct Day: Identifiable {
        var id: String
        var tokens: Int64
    }

    private var days: [Day] {
        Dictionary(grouping: usage.entries, by: \.day).map { Day(id: $0, tokens: $1.reduce(0) { $0 + $1.tokens.input + $1.tokens.output }) }.sorted { $0.id < $1.id }
    }

    private var total: some View {
        let entries = usage.entries.filter { chosen == nil || $0.day == chosen }.map(\.tokens)
        let (input, output, cached) = (entries.reduce(0) { $0 + $1.input }, entries.reduce(0) { $0 + $1.output }, entries.reduce(0) { $0 + $1.cached })
        let unknown = entries.reduce(0) { $0 + $1.unknownTurns }
        let cost = entries.compactMap(\.estimatedCost).reduce(0, +)
        return VStack(alignment: .leading, spacing: Look.Gap.medium) {
            VStack(alignment: .leading, spacing: 2) {
                Text(chosen.map { "Tokens on \(short($0))" } ?? "Tokens in 7 days").font(.subheadline).foregroundStyle(Look.quiet)
                Text(verbatim: amount(input + output)).font(.system(.largeTitle, weight: .semibold)).foregroundStyle(Look.ink)
                Text("\(amount(input)) read, of them \(amount(cached)) from the cache. \(amount(output)) written.")
                    .font(.footnote).foregroundStyle(Look.quiet)
                if cost > 0 {
                    Text("About $\(cost.formatted(.number.precision(.fractionLength(2)))), an estimate").font(.footnote.weight(.medium)).foregroundStyle(Look.ink)
                }
            }
            Chart(days) { day in
                BarMark(x: .value("Day", short(day.id)), y: .value("Tokens", day.tokens), width: .ratio(0.62))
                    .clipShape(.rect(topLeadingRadius: 4, topTrailingRadius: 4))
                    .foregroundStyle(chosen == nil || chosen == day.id ? Look.act : Look.act.opacity(0.35))
                    .annotation(position: .top, spacing: 3) {
                        if day.tokens == days.map(\.tokens).max() { Text(verbatim: amount(day.tokens)).font(.caption2).foregroundStyle(Look.quiet) }
                    }
            }
            .chartXSelection(value: Binding(get: { chosen.map(short) }, set: { name in chosen = days.first { short($0.id) == name }?.id }))
            .chartYAxis {
                AxisMarks(position: .trailing, values: .automatic(desiredCount: 3)) { value in
                    AxisGridLine().foregroundStyle(Look.line)
                    AxisValueLabel { if let tokens = value.as(Int64.self) { Text(verbatim: amount(tokens)).font(.caption2).foregroundStyle(Look.quiet) } }
                }
            }
            .chartXAxis { AxisMarks { _ in AxisValueLabel().font(.caption2).foregroundStyle(Look.quiet) } }
            .frame(height: 150)
            if unknown > 0 {
                Label("\(unknown) turns are missing here: they failed, or their server counts no tokens.", systemImage: "questionmark.circle")
                    .font(.footnote).foregroundStyle(Look.quiet)
            }
        }
        .padding(Look.Gap.large).card()
    }

    private func parts(_ title: LocalizedStringKey, by key: (Usage.Entry) -> String, name: (String) -> String) -> some View {
        let sums = Dictionary(grouping: usage.entries.filter { chosen == nil || $0.day == chosen }, by: key)
            .map { (key: $0, name: name($0), tokens: $1.reduce(Int64(0)) { $0 + $1.tokens.input + $1.tokens.output }) }
            .sorted { ($0.tokens, $1.key) > ($1.tokens, $0.key) }
        let most = sums.first?.tokens ?? 1
        return VStack(alignment: .leading, spacing: Look.Gap.medium) {
            Text(title).font(.headline).foregroundStyle(Look.ink)
            ForEach(sums, id: \.key) { sum in
                VStack(alignment: .leading, spacing: 5) {
                    HStack(alignment: .firstTextBaseline) {
                        Text(sum.name).foregroundStyle(Look.ink)
                        Spacer()
                        Text(verbatim: amount(sum.tokens)).monospacedDigit().foregroundStyle(Look.quiet)
                    }
                    .font(.subheadline)
                    Bar(share: Double(sum.tokens) / Double(max(1, most)), tint: Look.act, height: 6)
                }
                .accessibilityElement(children: .combine)
            }
        }
        .padding(Look.Gap.large).frame(maxWidth: .infinity, alignment: .leading).card()
    }

    private func amount(_ tokens: Int64) -> String { tokens.formatted(.number.notation(.compactName).precision(.significantDigits(1...3))) }

    private static let parse = Date.ISO8601FormatStyle().year().month().day()

    private func short(_ day: String) -> String {
        guard let date = try? Self.parse.parse(day) else { return day }
        var style = Date.FormatStyle().weekday(.abbreviated)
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
