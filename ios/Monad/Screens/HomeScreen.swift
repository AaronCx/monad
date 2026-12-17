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

struct HomeMachine: Identifiable {
    var name: String
    var isReachable = true
    /// When it was seen last.
    var seen: String?
    var id: String { name }
}

struct HomeScreen: View {
    var sessions: [HomeSession]
    var machines: [HomeMachine]
    var waiting: Int
    @Binding var selection: String?
    /// With a band of paint above.
    var isBold = false
    @State private var search = ""
    @State private var isAtTop = true

    var body: some View {
        Group { if machines.isEmpty { nothing } else { list } }
            .background {
                ZStack(alignment: .top) {
                    Look.page
                    if isBold { band.opacity(isAtTop ? 1 : 0).animation(.easeOut(duration: 0.2), value: isAtTop) }
                }
                .ignoresSafeArea()
            }
            .navigationTitle(machines.isEmpty ? "" : "Sessions")
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) { Button("Usage", systemImage: "chart.bar") {} }
                ToolbarItem(placement: .topBarTrailing) { Button("Settings", systemImage: "gearshape") {} }
            }
            .tint(Look.act)
    }

    private var list: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if machines.count > 1 {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: Look.Gap.small) {
                            Chip(text: "All", isOn: true)
                            ForEach(machines) { Chip(text: $0.name, symbol: $0.isReachable ? "desktopcomputer" : "moon.zzz") }
                        }
                        .padding(.horizontal, Look.Gap.large)
                    }
                    .padding(.bottom, Look.Gap.medium)
                }
                ForEach(machines.filter { !$0.isReachable && machines.count == 1 }) { unreachable($0) }
                if waiting > 0 { needsYou }
                ForEach(sessions) { session in
                    SessionRow(session: session, isSelected: selection == session.id)
                        .contentShape(.rect)
                        .onTapGesture { selection = session.id }
                }
            }
            .padding(.top, Look.Gap.hair)
        }
        .onScrollGeometryChange(for: Bool.self) { $0.contentOffset.y + $0.contentInsets.top < 8 } action: { isAtTop = $1 }
        .bottomBar {
            HStack(spacing: Look.Gap.small) {
                HStack(spacing: Look.Gap.small) {
                    Image(systemName: "magnifyingglass").foregroundStyle(Look.quiet)
                    TextField("Search", text: $search, prompt: Text("Titles and conversations").foregroundStyle(Look.quiet)).foregroundStyle(Look.ink)
                }
                .padding(.horizontal, Look.Gap.large).frame(minHeight: 48)
                .background(Look.raised, in: .capsule).overlay { Capsule().strokeBorder(Look.line) }
                Button("New session", systemImage: "plus") {}
                    .labelStyle(.iconOnly).font(.title3.weight(.semibold)).foregroundStyle(Look.onAct)
                    .frame(width: 50, height: 50).background(Look.act, in: .circle)
            }
        }
    }

    private var band: some View {
        // From the upper edge of the screen, and gone before the title begins.
        Marble(name: "home", flows: true, enlarged: 1.3).frame(height: 124).clipped()
            .mask { LinearGradient(stops: [.init(color: .black, location: 0.25), .init(color: .clear, location: 1)], startPoint: .top, endPoint: .bottom) }
    }

    private var needsYou: some View {
        HStack(spacing: Look.Gap.medium) {
            StateRing(.waiting, size: 26)
            Text(waiting == 1 ? "1 question waits for you" : "\(waiting) questions wait for you").font(.subheadline.weight(.semibold))
            Spacer()
            Image(systemName: "chevron.right").font(.footnote.bold())
        }
        .foregroundStyle(Look.waitsText)
        .padding(Look.Gap.medium)
        .background(Look.waitsWash, in: .rect(cornerRadius: Look.corner, style: .continuous))
        .padding(.horizontal, Look.Gap.large)
        .padding(.bottom, Look.Gap.small)
        .accessibilityElement(children: .combine).accessibilityAddTraits(.isButton)
    }

    private func unreachable(_ machine: HomeMachine) -> some View {
        VStack(alignment: .leading, spacing: Look.Gap.small) {
            Label("\(machine.name) cannot be reached", systemImage: "moon.zzz").font(.subheadline.weight(.semibold)).foregroundStyle(Look.ink)
            Text("Is it awake, and is Tailscale on here and there? Until then you see what was there at \(machine.seen ?? "the last time").")
                .font(.footnote).foregroundStyle(Look.quiet)
            Button("Try again") {}.font(.footnote.weight(.semibold)).foregroundStyle(Look.act)
        }
        .padding(Look.Gap.large).frame(maxWidth: .infinity, alignment: .leading).card()
        .padding(.horizontal, Look.Gap.large).padding(.bottom, Look.Gap.small)
    }

    private var nothing: some View {
        VStack(spacing: Look.Gap.wide) {
            Spacer(minLength: 0)
            BigRing()
            VStack(spacing: Look.Gap.small) {
                Text("Your computer is the one that works").font(.title3.weight(.semibold)).foregroundStyle(Look.ink)
                Text("monad runs the coding sessions there. Connect it once, and you can follow them, answer their questions and start new ones from here.")
                    .font(.subheadline).foregroundStyle(Look.quiet)
            }
            .multilineTextAlignment(.center)
            Spacer(minLength: 0)
        }
        .frame(maxWidth: 420).padding(.horizontal, Look.Gap.wide).frame(maxWidth: .infinity)
        .bottomBar { Button("Add a computer") {}.buttonStyle(MainButton()) }
    }
}

struct SessionRow: View {
    var session: HomeSession
    var isSelected = false

    var body: some View {
        HStack(alignment: .top, spacing: Look.Gap.medium) {
            StateRing(session.activity, context: session.summary.context?.share, name: session.id).padding(.top, 2)
            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .firstTextBaseline) {
                    Text(session.summary.title ?? "New session").font(.body.weight(.semibold)).lineLimit(1)
                    Spacer(minLength: Look.Gap.small)
                    if session.summary.pinned { Image(systemName: "pin.fill").font(.caption2).foregroundStyle(Look.quiet) }
                    Text(session.ago).font(.fact).foregroundStyle(session.activity == .waiting ? Look.waitsText : Look.quiet)
                }
                if let line = session.summary.lastLine { Text(line).font(.subheadline).foregroundStyle(Look.quiet).lineLimit(2) }
                Text(verbatim: facts).font(.caption.monospaced()).foregroundStyle(Look.quiet).lineLimit(1)
            }
        }
        .foregroundStyle(Look.ink)
        .opacity(session.isReachable ? 1 : 0.6)
        .padding(.horizontal, Look.Gap.large).padding(.vertical, Look.Gap.medium)
        .background { Rectangle().fill(isSelected ? Look.actWash : .clear) }
        .overlay(alignment: .bottom) { Rectangle().fill(Look.line).frame(height: 0.5).padding(.leading, 56) }
        .accessibilityElement(children: .combine)
    }

    private var facts: String {
        [session.summary.project?.name ?? "chat", session.machine, session.summary.model].compactMap(\.self).joined(separator: " \u{00B7} ")
    }
}
