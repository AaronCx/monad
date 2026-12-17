import MonadKit
import SwiftUI

struct NeedsYouScreen: View {
    struct Item: Identifiable {
        var id: String
        var session: String
        var machine: String
        var waited: String
        var card: QuestionCard
    }

    var items: [Item]

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: Look.Gap.wide) {
                ForEach(items) { item in
                    VStack(alignment: .leading, spacing: Look.Gap.small) {
                        HStack {
                            Text(item.session).font(.subheadline.weight(.semibold)).foregroundStyle(Look.ink)
                            Spacer()
                            Button("Open") {}.font(.subheadline)
                        }
                        .padding(.horizontal, Look.Gap.hair)
                        PermissionCard(card: item.card, session: item.session, machine: item.machine, waited: item.waited, tallest: 120)
                    }
                }
            }
            .frame(maxWidth: Look.readingWidth).padding(Look.Gap.large).frame(maxWidth: .infinity)
        }
        .background(Look.paper)
        .navigationTitle("Needs you")
        .navigationBarTitleDisplayMode(.inline)
        .tint(Look.accent)
    }
}

struct NewSessionScreen: View {
    var machines: [String]
    var projects: [(name: String, branch: String)]
    @State private var text: String
    @State private var ownCopy = true

    init(machines: [String], projects: [(name: String, branch: String)], text: String) {
        self.machines = machines
        self.projects = projects
        _text = State(initialValue: text)
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Look.Gap.wide) {
                section("Computer") {
                    HStack(spacing: Look.Gap.small) {
                        ForEach(Array(machines.enumerated()), id: \.offset) { Chip(text: $1, symbol: "desktopcomputer", isOn: $0 == 0) }
                    }
                }
                section("Where") {
                    VStack(spacing: 0) {
                        ForEach(Array(projects.enumerated()), id: \.offset) { index, project in
                            choice(project.name, project.branch, "folder", isOn: index == 0)
                            Rectangle().fill(Look.line).frame(height: 0.5).padding(.leading, 48)
                        }
                        choice("Just chat", "in a folder of its own", "bubble", isOn: false)
                    }
                    .card()
                }
                section("Who") {
                    HStack(spacing: Look.Gap.small) {
                        Chip(text: "Opus 5.5", isOn: true)
                        Chip(text: "Sonnet 5.5")
                        Chip(text: "Qwen3.8 27B", symbol: "house")
                    }
                    HStack(spacing: Look.Gap.small) {
                        Text("Effort").font(.footnote).foregroundStyle(Look.quiet)
                        Chip(text: "Medium")
                        Chip(text: "High", isOn: true)
                    }
                }
                section("How") {
                    Toggle(isOn: $ownCopy) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("In its own copy").foregroundStyle(Look.ink)
                            Text("On a new branch. Your files stay as they are.").font(.footnote).foregroundStyle(Look.quiet)
                        }
                    }
                    .tint(Look.accent).padding(Look.Gap.large).card()
                }
                section("What") {
                    TextField("What should it do?", text: $text, axis: .vertical).lineLimit(3...8)
                        .foregroundStyle(Look.ink).padding(Look.Gap.large).card()
                }
            }
            .frame(maxWidth: Look.readingWidth).padding(Look.Gap.large).frame(maxWidth: .infinity)
        }
        .background(Look.paper)
        .safeAreaInset(edge: .bottom) {
            Button {} label: { Label("Start", systemImage: "touchid") }.buttonStyle(MainButton())
                .frame(maxWidth: Look.readingWidth).padding(.horizontal, Look.Gap.large).padding(.vertical, Look.Gap.small)
        }
        .navigationTitle("New session")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .topBarLeading) { Button("Close", systemImage: "xmark") {} } }
        .tint(Look.accent)
    }

    private func section(_ title: LocalizedStringKey, @ViewBuilder _ content: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: Look.Gap.small) {
            Text(title).font(.footnote.weight(.semibold)).foregroundStyle(Look.quiet).padding(.leading, Look.Gap.hair)
            content()
        }
    }

    private func choice(_ name: String, _ detail: String, _ symbol: String, isOn: Bool) -> some View {
        HStack(spacing: Look.Gap.medium) {
            Image(systemName: symbol).foregroundStyle(isOn ? Look.accent : Look.quiet).frame(width: 22)
            Text(name).foregroundStyle(Look.ink)
            Text(verbatim: detail).font(.fact).foregroundStyle(Look.quiet).lineLimit(1)
            Spacer(minLength: 0)
            if isOn { Image(systemName: "checkmark").fontWeight(.semibold).foregroundStyle(Look.accent) }
        }
        .padding(.horizontal, Look.Gap.medium).frame(minHeight: 46)
    }
}

struct PairScreen: View {
    /// Nil before a code was scanned.
    var digits: String?
    var machine: String

    var body: some View {
        VStack(spacing: Look.Gap.wide) {
            Spacer(minLength: 0)
            if let digits { compare(digits) } else { scan }
            Spacer(minLength: 0)
        }
        .frame(maxWidth: 420).padding(Look.Gap.wide).frame(maxWidth: .infinity)
        .background(Look.paper)
        .navigationTitle("Add a computer")
        .navigationBarTitleDisplayMode(.inline)
        .tint(Look.accent)
    }

    private var scan: some View {
        VStack(spacing: Look.Gap.wide) {
            ZStack {
                Circle().stroke(Look.line, lineWidth: 18)
                Circle().trim(from: 0, to: 0.22).stroke(Look.accent, style: StrokeStyle(lineWidth: 18, lineCap: .round)).rotationEffect(.degrees(-128))
                Image(systemName: "qrcode").font(.system(size: 64, weight: .light)).foregroundStyle(Look.quiet)
            }
            .frame(width: 200, height: 200).accessibilityHidden(true)
            VStack(spacing: Look.Gap.small) {
                Text("On your computer, run").foregroundStyle(Look.quiet)
                Text(verbatim: "monad device pair").font(.title3.monospaced().weight(.semibold)).foregroundStyle(Look.ink)
                Text("and point the camera at the code.").foregroundStyle(Look.quiet)
            }
            Button("Paste the link instead") {}.font(.subheadline.weight(.medium))
        }
    }

    private func compare(_ digits: String) -> some View {
        VStack(spacing: Look.Gap.wide) {
            StateRing(.working, size: 72)
            Text("Type these on \(machine)").foregroundStyle(Look.quiet)
            HStack(spacing: Look.Gap.small) {
                ForEach(Array(digits.enumerated()), id: \.offset) { index, digit in
                    Text(verbatim: String(digit)).font(.largeTitle.monospaced().weight(.semibold)).foregroundStyle(Look.ink)
                        .frame(width: 46, height: 62).card().padding(.trailing, index == 2 ? Look.Gap.medium : 0)
                }
            }
            .accessibilityElement().accessibilityLabel(digits.map(String.init).joined(separator: " "))
            Text("They prove that this phone and no other is being added. Your computer does not show them.")
                .font(.footnote).foregroundStyle(Look.quiet).multilineTextAlignment(.center)
        }
    }
}

/// List and conversation side by side, when there is room, and one after the other when there is not.
struct WideScreen<Side: View, Main: View>: View {
    @ViewBuilder var side: Side
    @ViewBuilder var main: Main

    var body: some View {
        NavigationSplitView(columnVisibility: .constant(.all)) {
            side.navigationSplitViewColumnWidth(min: 300, ideal: 340, max: 380)
        } detail: {
            NavigationStack { main }
        }
        .navigationSplitViewStyle(.balanced)
    }
}
