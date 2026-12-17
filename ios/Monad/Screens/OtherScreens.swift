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
        .background { Look.page.ignoresSafeArea() }
        .navigationTitle("Needs you")
        .navigationBarTitleDisplayMode(.inline)
        .tint(Look.act)
    }
}

struct NewSessionScreen: View {
    var machines: [String]
    var projects: [(name: String, branch: String)]
    @State private var text: String
    @State private var isFix: Bool
    @State private var ownCopy = true

    init(machines: [String], projects: [(name: String, branch: String)], text: String, isFix: Bool = false) {
        self.machines = machines
        self.projects = projects
        _text = State(initialValue: text)
        _isFix = State(initialValue: isFix)
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Look.Gap.wide) {
                TextField("What should it do?", text: $text, prompt: Text("What should it do?").foregroundStyle(Look.quiet), axis: .vertical).lineLimit(3...8)
                    .foregroundStyle(Look.ink).padding(Look.Gap.large).card()
                section("Computer") {
                    HStack(spacing: Look.Gap.small) {
                        ForEach(Array(machines.enumerated()), id: \.offset) { Chip(text: $1, symbol: "desktopcomputer", isOn: $0 == 0) }
                    }
                }
                section("Project") {
                    VStack(spacing: 0) {
                        ForEach(Array(projects.enumerated()), id: \.offset) { index, project in
                            choice(project.name, project.branch, "folder", isOn: index == 0)
                            Rectangle().fill(Look.line).frame(height: 0.5).padding(.leading, 48)
                        }
                        choice("No project", "just a chat", "bubble", isOn: false)
                    }
                    .card()
                }
                section("Model") {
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
                section("Permissions") {
                    VStack(spacing: 0) {
                        mode("Ask me", "It asks before it changes a file or runs a command.", isOn: !isFix) { isFix = false }
                        Rectangle().fill(Look.line).frame(height: 0.5).padding(.leading, Look.Gap.large)
                        mode("Fix by itself", "It changes files in its own copy without asking, and asks about commands.", isOn: isFix) { isFix = true }
                    }
                    .card()
                    if !isFix {
                        Toggle(isOn: $ownCopy) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("In its own copy").foregroundStyle(Look.ink)
                                Text("On a new branch. Your files stay as they are.").font(.footnote).foregroundStyle(Look.quiet)
                            }
                        }
                        .tint(Look.act).padding(Look.Gap.large).card()
                    }
                }
            }
            .frame(maxWidth: Look.readingWidth).padding(Look.Gap.large).frame(maxWidth: .infinity)
        }
        .background { Look.page.ignoresSafeArea() }
        .bottomBar { Button {} label: { Label("Start", systemImage: "touchid") }.buttonStyle(MainButton()) }
        .navigationTitle("New session")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .topBarLeading) { Button("Close", systemImage: "xmark") {} } }
        .tint(Look.act)
    }

    private func section(_ title: LocalizedStringKey, @ViewBuilder _ content: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: Look.Gap.small) {
            Text(title).font(.footnote.weight(.semibold)).foregroundStyle(Look.quiet).padding(.leading, Look.Gap.hair)
            content()
        }
    }

    private func mode(_ name: LocalizedStringKey, _ detail: LocalizedStringKey, isOn: Bool, choose: @escaping () -> Void) -> some View {
        Button(action: choose) {
            HStack(spacing: Look.Gap.medium) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(name).foregroundStyle(Look.ink)
                    Text(detail).font(.footnote).foregroundStyle(Look.quiet).multilineTextAlignment(.leading)
                }
                Spacer(minLength: 0)
                Image(systemName: isOn ? "checkmark.circle.fill" : "circle").font(.title3).foregroundStyle(isOn ? Look.act : Look.quiet)
            }
            .padding(Look.Gap.large).contentShape(.rect)
        }
        .buttonStyle(.plain).accessibilityAddTraits(isOn ? .isSelected : [])
    }

    private func choice(_ name: String, _ detail: String, _ symbol: String, isOn: Bool) -> some View {
        HStack(spacing: Look.Gap.medium) {
            Image(systemName: symbol).foregroundStyle(isOn ? Look.act : Look.quiet).frame(width: 22)
            Text(name).foregroundStyle(Look.ink)
            Text(verbatim: detail).font(.fact).foregroundStyle(Look.quiet).lineLimit(1)
            Spacer(minLength: 0)
            if isOn { Image(systemName: "checkmark").fontWeight(.semibold).foregroundStyle(Look.act) }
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
        .background { Look.page.ignoresSafeArea() }
        .navigationTitle("Add a computer")
        .navigationBarTitleDisplayMode(.inline)
        .tint(Look.act)
    }

    private var scan: some View {
        VStack(spacing: Look.Gap.wide) {
            // The camera looks through the ring.
            ZStack {
                BigRing(size: 236, point: nil)
                RoundedRectangle(cornerRadius: Look.smallCorner, style: .continuous).strokeBorder(Look.quiet, style: StrokeStyle(lineWidth: 2, dash: [14, 10])).frame(width: 96, height: 96)
                Image(systemName: "qrcode").font(.system(size: 46, weight: .light)).foregroundStyle(Look.quiet)
            }
            .accessibilityHidden(true)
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
            BigRing(size: 112, share: 0.66, point: Look.works)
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
