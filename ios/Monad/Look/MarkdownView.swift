import MonadKit
import SwiftUI
import UIKit

/// A message of the agent.
struct MarkdownView: View {
    var blocks: [MarkdownBlock]

    var body: some View {
        VStack(alignment: .leading, spacing: Look.Gap.medium) {
            ForEach(blocks) { MarkdownBlockView(block: $0) }
        }
    }
}

private struct MarkdownBlockView: View {
    var block: MarkdownBlock

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: Look.Gap.small) {
            if block.listDepth > 0 {
                mark.frame(minWidth: 18, alignment: .trailing).foregroundStyle(Look.quiet)
            }
            content
        }
        .padding(.leading, CGFloat(max(0, block.listDepth - 1)) * 20)
        .padding(.leading, CGFloat(block.quoteDepth) * Look.Gap.medium)
        .overlay(alignment: .leading) {
            if block.quoteDepth > 0 { Capsule().fill(Look.line).frame(width: 3) }
        }
    }

    @ViewBuilder private var mark: some View {
        switch block.mark {
        case .bullet: Text(verbatim: "\u{2022}")
        case .number(let number): Text(verbatim: "\(number).").monospacedDigit()
        case nil: Text(verbatim: " ")
        }
    }

    @ViewBuilder private var content: some View {
        switch block.kind {
        case .paragraph: Text(styled(block.text)).fixedSize(horizontal: false, vertical: true)
        case .heading(let level):
            Text(styled(block.text)).font(level == 1 ? .title3.bold() : level == 2 ? .headline : .subheadline.bold())
                .padding(.top, Look.Gap.hair).accessibilityAddTraits(.isHeader)
        case .code(let language, _): CodeBlock(code: String(block.text.characters), language: language)
        case .rule: Rectangle().fill(Look.line).frame(height: 1).padding(.vertical, Look.Gap.hair)
        case .table(let header, let rows): TableBlock(header: header, rows: rows)
        }
    }

    private func styled(_ text: AttributedString) -> AttributedString {
        var text = text
        for run in text.runs {
            if run.inlinePresentationIntent?.contains(.code) == true {
                text[run.range].font = .callout.monospaced()
                text[run.range].backgroundColor = Look.sunken
            }
            if run.link != nil {
                text[run.range].foregroundColor = Look.act
                text[run.range].underlineStyle = .single
            }
        }
        return text
    }
}

private struct TableBlock: View {
    var header: [AttributedString]
    var rows: [[AttributedString]]

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: Look.Gap.large, verticalSpacing: Look.Gap.small) {
                GridRow { ForEach(header.indices, id: \.self) { Text(header[$0]).font(.footnote.bold()) } }
                Rectangle().fill(Look.line).frame(height: 1).gridCellUnsizedAxes(.horizontal)
                ForEach(rows.indices, id: \.self) { row in
                    GridRow { ForEach(rows[row].indices, id: \.self) { Text(rows[row][$0]).font(.footnote) } }
                }
            }
        }
    }
}

/// iOS draws nothing of a text that is too high, so a long one is several. A finger would select only one of them, which looks like all of it: beside
/// this there has to be a button that copies the whole.
struct LongText: View {
    var parts: [AttributedString]

    var body: some View {
        if parts.count == 1 {
            Text(parts[0])
        } else {
            VStack(alignment: .leading, spacing: 0) { ForEach(Array(parts.enumerated()), id: \.offset) { Text($1) } }.textSelection(.disabled)
        }
    }
}

struct CodeBlock: View {
    var code: String
    var language: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(language ?? "text").font(.fact).foregroundStyle(Look.quiet)
                Spacer()
                Button("Copy", systemImage: "doc.on.doc") { UIPasteboard.general.string = code }
                    .labelStyle(.iconOnly).font(.footnote).foregroundStyle(Look.quiet).frame(minWidth: 44, minHeight: 30)
            }
            .padding(.leading, Look.Gap.medium)
            ScrollView(.horizontal, showsIndicators: false) {
                LongText(parts: CodeInk.colour(Exact.shown(code), language: language).parts()).font(.code).foregroundStyle(Look.ink)
                    .padding([.horizontal, .bottom], Look.Gap.medium)
            }
        }
        .background(Look.sunken, in: .rect(cornerRadius: Look.smallCorner, style: .continuous))
    }
}

enum CodeInk {
    static func colour(_ code: String, language: String?) -> AttributedString {
        var text = AttributedString(code)
        for span in CodeColor.spans(in: code, language: language) {
            guard let range = Range(span.range, in: text) else { continue }
            switch span.kind {
            case .comment: text[range].foregroundColor = Look.quiet
            case .string: text[range].foregroundColor = Look.done
            case .number: text[range].foregroundColor = Look.worksText
            case .keyword: text[range].foregroundColor = Look.act
            case .type: text[range].font = .code.weight(.semibold)
            }
        }
        return text
    }
}

/// What changed in one file.
struct DiffView: View {
    var diff: LineDiff
    /// For a question: a line goes on below, so that nothing is out of sight at the side.
    var wraps = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if wraps {
                lines
            } else {
                ScrollView(.horizontal, showsIndicators: false) {
                    // As wide as the widest line, and at least as the screen.
                    lines.fixedSize(horizontal: true, vertical: false)
                        .containerRelativeFrame(.horizontal, alignment: .leading) { width, _ in width }
                        .frame(minWidth: 0, alignment: .leading)
                }
            }
            if let words = diff.aboutLineEnds {
                Label(words, systemImage: "arrow.turn.down.left").font(.caption).foregroundStyle(Look.quiet).padding(Look.Gap.small)
            }
        }
        .background { Look.sunken }
        .clipShape(.rect(cornerRadius: Look.smallCorner, style: .continuous))
    }

    private var lines: some View {
        let signs = wraps ? ExactText.signs(in: diff.hunks.flatMap { $0.lines.map(\.text) }) : 0
        return VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(diff.hunks.enumerated()), id: \.offset) { index, hunk in
                if wraps { leftOut(before: index) } else if index > 0 { Text(verbatim: "  \u{22EF}").font(.code).foregroundStyle(Look.quiet).padding(.vertical, 2) }
                ForEach(Array(hunk.lines.enumerated()), id: \.offset) { _, line in row(line, of: signs) }
            }
            if wraps { leftOut(before: diff.hunks.count) }
        }
        .padding(.vertical, Look.Gap.hair)
    }

    /// An answer to a question is also about the lines that are not here.
    @ViewBuilder private func leftOut(before index: Int) -> some View {
        if let words = diff.aboutLeftOut(before: index) {
            Text(words).font(.caption).foregroundStyle(Look.quiet).padding(.horizontal, Look.Gap.small).padding(.vertical, 2)
        }
    }

    private func row(_ line: LineDiff.Line, of signs: Int) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: Look.Gap.small) {
            Text(verbatim: "\(line.new ?? line.old ?? 0)").foregroundStyle(Look.quiet).frame(minWidth: 26, alignment: .trailing)
            Text(verbatim: line.kind == .added ? "+" : line.kind == .removed ? "\u{2212}" : " ")
                .foregroundStyle(line.kind == .added ? Look.done : Look.failed)
            Group { if wraps { ExactText(line.text, of: signs) } else { Text(verbatim: line.shown) } }.foregroundStyle(Look.ink)
            Spacer(minLength: 0)
        }
        .font(.code)
        .padding(.vertical, 1.5)
        .padding(.trailing, Look.Gap.medium)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background { Rectangle().fill(line.kind == .added ? Look.doneWash : line.kind == .removed ? Look.failedWash : .clear) }
    }
}
