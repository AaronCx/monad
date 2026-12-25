import MonadModels
import SwiftUI

/// Who says yes where not everything asks, in a few words, wherever sessions are.
struct WhoDecides: View {
    var words: String

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: Look.Gap.small) {
            Image(systemName: "bolt.fill").imageScale(.small).accessibilityHidden(true)
            Text(words).fixedSize(horizontal: false, vertical: true).accessibilityIdentifier("asking.who")
        }
        .fontWeight(.semibold).foregroundStyle(Look.ink)
    }
}

/// The same right above the place to write, and the button that has the session ask. Nothing closes it.
struct AskingLine: View {
    var line: AskingWords.Line
    /// Somebody writes, and with the keyboard up there is only room for what a tap does.
    var isShort: Bool
    /// Its sentences scroll where they are higher than this.
    var limit: CGFloat
    var ask: () -> Void
    /// Opens the list of the messages that wait.
    var showWaiting: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: Look.Gap.medium) {
                    WhoDecides(words: line.first)
                    Spacer(minLength: 0)
                    button
                }
                VStack(alignment: .leading, spacing: 0) {
                    WhoDecides(words: line.first).padding(.top, Look.Gap.small)
                    button
                }
            }
            .font(.subheadline)
            if line.hasTaps || line.more != nil && !isShort { sentences.scrolls(above: limit, on: Look.failedWash) }
        }
        .padding(.horizontal, Look.Gap.medium).padding(.bottom, Look.Gap.hair)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Look.failedWash, in: .rect(cornerRadius: Look.corner, style: .continuous))
        .accessibilityElement(children: .contain).accessibilityIdentifier("asking")
    }

    private var button: some View {
        Button(action: ask) {
            HStack(spacing: Look.Gap.small) {
                if line.isBusy { ProgressView().controlSize(.small).tint(Look.onAct).accessibilityHidden(true) }
                Text(line.button).multilineTextAlignment(.leading)
            }
            .font(.footnote.weight(.semibold)).foregroundStyle(Look.onAct)
            .padding(.horizontal, Look.Gap.medium).padding(.vertical, 7)
            .background(Look.act, in: .rect(cornerRadius: Look.corner, style: .continuous))
            .frame(minHeight: 44).contentShape(.rect)
        }
        .buttonStyle(.plain).accessibilityHint(line.hint).accessibilityIdentifier("asking.ask")
    }

    private var sentences: some View {
        VStack(alignment: .leading, spacing: Look.Gap.hair) {
            if let notYet = line.notYet { text(notYet) }
            if let waiting = line.waiting {
                Button(action: showWaiting) {
                    HStack(spacing: Look.Gap.medium) {
                        text(waiting)
                        Spacer(minLength: 0)
                        Image(systemName: "chevron.up").font(.footnote.bold())
                    }
                    .frame(minHeight: 44).contentShape(.rect)
                }
                .buttonStyle(.plain).accessibilityHint("Shows the waiting messages").accessibilityIdentifier("chat.waiting")
            }
            if let risk = line.risk { text(risk) }
            if let more = line.more, !isShort { text(more) }
        }
        .foregroundStyle(Look.ink).padding(.bottom, Look.Gap.hair).frame(maxWidth: .infinity, alignment: .leading)
    }

    private func text(_ words: String) -> some View {
        Text(words).font(.footnote).multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
    }
}
