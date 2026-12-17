import MonadKit
import SwiftUI

struct HomeSession: Identifiable {
    var summary: SessionSummary
    var machine: String
    var isReachable = true
    var ago: String
    var id: String { summary.id }

    var activity: StateRing.Activity {
        if !isReachable { return .off }
        return switch summary.state {
        case .running: .working
        case .waiting: .waiting
        case .error: .failed
        default: .idle
        }
    }
}

struct HomeScreen: View {
    var sessions: [HomeSession]
    var machines: [(name: String, isReachable: Bool)]
    var waiting: Int
    @Binding var selection: String?
    @State private var search = ""

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: Look.Gap.small) {
                        Chip(text: "All", isOn: true)
                        ForEach(machines, id: \.name) { Chip(text: $0.name, symbol: $0.isReachable ? "desktopcomputer" : "moon.zzz") }
                    }
                    .padding(.horizontal, Look.Gap.large)
                }
                .padding(.bottom, Look.Gap.medium)
                if waiting > 0 { needsYou }
                ForEach(sessions) { session in
                    SessionRow(session: session, isSelected: selection == session.id)
                        .contentShape(.rect)
                        .onTapGesture { selection = session.id }
                }
            }
            .padding(.top, Look.Gap.hair)
        }
        .background(Look.paper)
        .navigationTitle("Sessions")
        .searchable(text: $search, prompt: "Titles and conversations")
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) { Button("Settings", systemImage: "gearshape") {} }
            DefaultToolbarItem(kind: .search, placement: .bottomBar)
            ToolbarSpacer(.fixed, placement: .bottomBar)
            ToolbarItem(placement: .bottomBar) { Button("New session", systemImage: "plus") {} }
        }
        .tint(Look.accent)
    }

    private var needsYou: some View {
        HStack(spacing: Look.Gap.medium) {
            StateRing(.waiting, size: 26)
            Text(waiting == 1 ? "1 question waits for you" : "\(waiting) questions wait for you").font(.subheadline.weight(.semibold))
            Spacer()
            Image(systemName: "chevron.right").font(.footnote.bold())
        }
        .foregroundStyle(Look.signal)
        .padding(Look.Gap.medium)
        .background(Look.signalWash, in: .rect(cornerRadius: Look.corner, style: .continuous))
        .padding(.horizontal, Look.Gap.large)
        .padding(.bottom, Look.Gap.small)
        .accessibilityElement(children: .combine).accessibilityAddTraits(.isButton)
    }
}

struct SessionRow: View {
    var session: HomeSession
    var isSelected = false

    var body: some View {
        HStack(alignment: .top, spacing: Look.Gap.medium) {
            StateRing(session.activity, context: session.summary.context?.share).padding(.top, 2)
            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .firstTextBaseline) {
                    Text(session.summary.title ?? "New session").font(.body.weight(.semibold)).lineLimit(1)
                    Spacer(minLength: Look.Gap.small)
                    if session.summary.pinned { Image(systemName: "pin.fill").font(.caption2).foregroundStyle(Look.quiet) }
                    Text(session.ago).font(.fact).foregroundStyle(session.activity == .waiting ? Look.signal : Look.quiet)
                }
                if let line = session.summary.lastLine { Text(line).font(.subheadline).foregroundStyle(Look.quiet).lineLimit(2) }
                Text(verbatim: facts).font(.caption.monospaced()).foregroundStyle(Look.quiet).lineLimit(1)
            }
        }
        .foregroundStyle(Look.ink)
        .opacity(session.isReachable ? 1 : 0.55)
        .padding(.horizontal, Look.Gap.large).padding(.vertical, Look.Gap.medium)
        .background(isSelected ? Look.accentWash : .clear)
        .overlay(alignment: .bottom) { Rectangle().fill(Look.line).frame(height: 0.5).padding(.leading, 56) }
        .accessibilityElement(children: .combine)
    }

    private var facts: String {
        [session.summary.project?.name ?? "chat", session.machine, session.summary.model].compactMap(\.self).joined(separator: " \u{00B7} ")
    }
}
