import MonadModels
import SwiftUI
import UIKit

/// What a command printed. Only its last lines, also when its end has brought all of it: whoever reads further down would lose their place.
struct PrintedBlock: View {
    /// As they are to be drawn.
    var lines: [String]
    /// For Copy.
    var output: String
    var isRunning: Bool
    @Binding var showsAll: Bool
    @Environment(\.dynamicTypeSize) private var type

    /// Lines in one text. Very large letters make it so high that iOS may not draw many more to their end.
    private static let most = 100

    var body: some View {
        let few = type.isAccessibilitySize ? 4 : 8, shown = showsAll ? lines : lines.suffix(few)
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 0) {
                Text(Printed.title).font(.fact).foregroundStyle(Look.quiet)
                Spacer(minLength: 0)
                Button { UIPasteboard.general.string = output } label: {
                    Label("Copy", systemImage: "doc.on.doc").labelStyle(.iconOnly).font(.footnote).foregroundStyle(Look.quiet)
                        .frame(minWidth: 44, minHeight: 44).contentShape(.rect)
                }
                .buttonStyle(.plain)
            }
            .padding(.leading, Look.Gap.medium)
            if lines.count > few {
                Button { showsAll.toggle() } label: {
                    Text(showsAll ? Printed.onlyTheEnd : Printed.above).font(.footnote).foregroundStyle(Look.act).multilineTextAlignment(.leading)
                        .padding(.horizontal, Look.Gap.medium).frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(.rect)
                }
                .buttonStyle(.plain)
            }
            ScrollView(.horizontal, showsIndicators: false) {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(stride(from: 0, to: shown.count, by: Self.most)), id: \.self) { start in
                        // An empty line at the end is as high as the others.
                        Text(verbatim: shown.dropFirst(start).prefix(Self.most).map { $0.isEmpty ? " " : $0 }.joined(separator: "\n"))
                            .accessibilityAddTraits(isRunning ? .updatesFrequently : [])
                    }
                }
                .font(.code).foregroundStyle(Look.ink).textSelection(.enabled).padding([.horizontal, .bottom], Look.Gap.medium)
            }
            .scrolls(above: ToolStep.highest, isEndFirst: true, on: Look.sunken)
        }
        .background(Look.sunken, in: .rect(cornerRadius: Look.smallCorner, style: .continuous))
    }
}
