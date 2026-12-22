import MonadKit
import MonadModels
import SwiftUI

struct NeedsYouScreen: View {
    var app: AppModel
    var open: (String) -> Void

    var body: some View {
        QuestionList(
            items: app.questions, now: app.environment.now(), open: { open("\($0.machineId) \($0.question.sessionId)") },
            notice: app.notice, nothing: app.nothingWaits,
            isReadOnly: { app.machine($0.machineId)?.summary(of: $0.question.sessionId)?.writable == false }
        ) { item, yes, note in
            _ = await app.machine(item.machineId)?.answer(item, yes: yes, note: note)
        }
        .navigationTitle("Needs you")
        .navigationBarTitleDisplayMode(.inline)
        .closeButton()
        .onDisappear { app.forgetNotice() }
    }
}

struct NewSessionScreen: View {
    @State var new: NewSessionModel
    var open: (String) -> Void

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Look.Gap.wide) {
                TextField("What should it do?", text: $new.text, prompt: Text("What should it do?").foregroundStyle(Look.quiet), axis: .vertical).lineLimit(3...8)
                    .foregroundStyle(Look.ink).padding(Look.Gap.large).card()
                if new.machines.count > 1 {
                    section("Computer") {
                        Flow {
                            ForEach(new.machines) { machine in
                                Button { new.machine = machine } label: { Chip(text: machine.name, symbol: machine.reach.isOnline ? "desktopcomputer" : "moon.zzz", isOn: new.machine?.id == machine.id) }
                            }
                        }
                    }
                }
                section("Project") {
                    if new.projectUnavailable { ProblemLine(text: "This project is unavailable. Choose another project or No project.") }
                    VStack(spacing: 0) {
                        ForEach(new.projects) { project in
                            choice(project.name, project.branch ?? "", "folder", isOn: new.project?.id == project.id) { new.project = project }
                            Rectangle().fill(Look.line).frame(height: 0.5).padding(.leading, 48)
                        }
                        choice("No project", "just a chat", "bubble", isOn: new.project == nil) {
                            new.project = nil
                            new.isFix = false
                        }
                    }
                    .card()
                }
                section("Model") {
                    Flow {
                        ForEach(new.models) { model in
                            Button { new.model = model } label: { Chip(text: Exact.shown(model.name), isOn: new.model?.id == model.id) }
                                .disabled(!model.isReady).opacity(model.isReady ? 1 : 0.5)
                        }
                    }
                    if let model = new.model, let machine = new.machine {
                        Text(verbatim: "\(Exact.shown(machine.name)) · \(Exact.shown(model.backend))").font(.fact).foregroundStyle(Look.quiet)
                        Text("The computer chooses the endpoint. It may send messages and session context to a remote provider.").font(.footnote).foregroundStyle(Look.quiet)
                    }
                    if let efforts = new.model?.choice?.efforts, !efforts.isEmpty {
                        Flow {
                            Text("Effort").font(.footnote).foregroundStyle(Look.quiet).padding(.vertical, 7)
                            ForEach(efforts, id: \.self) { effort in Button { new.effort = effort } label: { Chip(text: effort.capitalized, isOn: new.effort == effort) } }
                        }
                    }
                }
                section("Permissions") {
                    VStack(spacing: 0) {
                        mode("Ask me", "The computer’s permission rules apply. Answer any requests on the computer.", isOn: !new.isFix) { new.isFix = false }
                        if new.project != nil, !new.projectUnavailable {
                            Rectangle().fill(Look.line).frame(height: 0.5).padding(.leading, Look.Gap.large)
                            mode("Fix by itself", "It can change files in its own copy without asking. Check the computer for permission requests.", isOn: new.isFix) { new.isFix = true }
                        }
                    }
                    .card()
                    if !new.isFix, new.project != nil, !new.projectUnavailable {
                        Toggle(isOn: $new.inItsOwnCopy) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("In its own copy").foregroundStyle(Look.ink)
                                Text("On a new branch. Your files stay as they are.").font(.footnote).foregroundStyle(Look.quiet)
                            }
                        }
                        .tint(Look.act).padding(Look.Gap.large).card()
                    }
                }
            }
            .buttonStyle(.plain)
            .frame(maxWidth: Look.readingWidth).padding(Look.Gap.large).frame(maxWidth: .infinity)
        }
        .scrollDismissesKeyboard(.interactively)
        .disabled(new.isBusy)
        .background { Look.page.ignoresSafeArea() }
        .bottomBar {
            VStack(spacing: Look.Gap.small) {
                if let problem = new.problem { ProblemLine(text: problem) }
                if let machine = new.machine, !machine.reach.isOnline { Text("\(machine.name) cannot be reached now.").font(.footnote).foregroundStyle(Look.quiet) }
                Button {
                    Task { if let item = await new.start() { open(item.id) } }
                } label: {
                    if new.isBusy { ProgressView().tint(Look.onAct) } else { Label("Start", systemImage: "touchid") }
                }
                .buttonStyle(MainButton()).disabled(!new.canStart)
            }
        }
        .navigationTitle("New session")
        .navigationBarTitleDisplayMode(.inline)
        // A swipe would take with it what was written.
        .interactiveDismissDisabled(!new.text.isEmpty)
        .closeButton()
        .task { await new.load() }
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

    private func choice(_ name: String, _ detail: String, _ symbol: String, isOn: Bool, choose: @escaping () -> Void) -> some View {
        Button(action: choose) {
            HStack(spacing: Look.Gap.medium) {
                Image(systemName: symbol).foregroundStyle(isOn ? Look.act : Look.quiet).frame(width: 22)
                Text(name).foregroundStyle(Look.ink)
                Text(verbatim: detail).font(.fact).foregroundStyle(Look.quiet).lineLimit(1)
                Spacer(minLength: 0)
                if isOn { Image(systemName: "checkmark").fontWeight(.semibold).foregroundStyle(Look.act) }
            }
            .padding(.horizontal, Look.Gap.medium).frame(minHeight: 46).contentShape(.rect)
        }
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }
}

/// Labels beside each other, and on the next line when there is no more room.
struct Flow: Layout {
    var spacing = Look.Gap.small

    private func places(_ width: CGFloat, _ views: Subviews) -> (points: [CGPoint], size: CGSize) {
        var (x, y, height, widest): (CGFloat, CGFloat, CGFloat, CGFloat) = (0, 0, 0, 0)
        var points: [CGPoint] = []
        for view in views {
            let size = view.sizeThatFits(ProposedViewSize(width: width, height: nil))
            if x > 0, x + size.width > width { (x, y, height) = (0, y + height + spacing, 0) }
            points.append(CGPoint(x: x, y: y))
            x += size.width + spacing
            widest = max(widest, x - spacing)
            height = max(height, size.height)
        }
        return (points, CGSize(width: widest, height: y + height))
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache _: inout ()) -> CGSize { places(proposal.width ?? .infinity, subviews).size }

    func placeSubviews(in bounds: CGRect, proposal _: ProposedViewSize, subviews: Subviews, cache _: inout ()) {
        for (view, point) in zip(subviews, places(bounds.width, subviews).points) {
            view.place(at: CGPoint(x: bounds.minX + point.x, y: bounds.minY + point.y), proposal: ProposedViewSize(width: bounds.width, height: nil))
        }
    }
}

struct PairScreen: View {
    @State var pairing: PairingModel
    @State private var isAllowed = CodeCamera.isAllowed
    @State private var link = ""
    @State private var isPasting = false
    @State private var operation: Task<Void, Never>?
    @State private var closed = false
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        ScrollView {
            VStack(spacing: Look.Gap.wide) {
                switch pairing.step {
                case .scan: scan
                case .replace(let machine):
                    Text("Replace the pairing with \(machine)?").font(.headline)
                    Text("A new pairing cannot open mixed sessions created with the current pairing.")
                    Button("Replace pairing", role: .destructive) { run { await pairing.request(replace: true) } }
                    Button("Keep current pairing", role: .cancel) { close() }
                case .asking:
                    if pairing.isBusy { ProgressView("Requesting pairing") }
                    else { Button("Retry pairing request") { run { await pairing.request() } }.buttonStyle(MainButton()) }
                case .digits(let digits): compare(digits)
                case .saving:
                    if pairing.isBusy { ProgressView("Saving pairing") }
                    else { Button("Retry saving pairing") { run { await pairing.save() } }.buttonStyle(MainButton()) }
                case .done(let machine): done(machine)
                }
                if !closed, let problem = pairing.problem { ProblemLine(text: problem) }
            }
            .frame(maxWidth: 420).padding(Look.Gap.wide).frame(maxWidth: .infinity)
        }
        .defaultScrollAnchor(.center, for: .alignment)
        .background { Look.page.ignoresSafeArea() }
        .bottomBar {
            switch pairing.step {
            case .asking, .digits, .saving:
                VStack(spacing: Look.Gap.small) {
                    if case .digits = pairing.step {
                        Button { run { await pairing.typed() } } label: { if pairing.isBusy { ProgressView().tint(Look.onAct) } else { Label("I typed them", systemImage: "touchid") } }
                            .buttonStyle(MainButton()).disabled(pairing.isBusy)
                    }
                    Button("Start over") { pairing.again() }.font(.footnote).foregroundStyle(Look.quiet).disabled(pairing.isBusy)
                }
            case .done: Button("Show the sessions") { dismiss() }.buttonStyle(MainButton())
            default: EmptyView()
            }
        }
        .navigationTitle("Add a computer")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .topBarLeading) { Button("Close", systemImage: "xmark") { close() } } }
        .interactiveDismissDisabled(pairing.isBusy)
        .onDisappear { cancel() }
        .modifier(SnapshotPrivacy())
        .alert("The link from the computer", isPresented: $isPasting) {
            SecureField("monad-pair://", text: $link)
                .textContentType(.none)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            Button("Continue") {
                let text = link
                link = ""
                run { await pairing.take(text) }
            }
            Button("Cancel", role: .cancel) { link = "" }
        }
    }

    private func run(_ action: @escaping @MainActor () async -> Void) {
        guard !closed, operation == nil else { return }
        operation = Task {
            defer { operation = nil }
            if !Task.isCancelled { await action() }
        }
    }

    private func cancel() {
        closed = true
        operation?.cancel()
        link = ""
        pairing.again()
    }

    private func close() {
        cancel()
        dismiss()
    }

    private var scan: some View {
        VStack(spacing: Look.Gap.wide) {
            // The camera looks through the ring.
            ZStack {
                if isAllowed, !isPasting, !closed {
                    CodeCamera { text in
                        if !isPasting { run { await pairing.take(text) } }
                    }.frame(width: 186, height: 186).clipShape(.circle)
                }
                BigRing(size: 236, point: nil)
                if !isAllowed {
                    RoundedRectangle(cornerRadius: Look.smallCorner, style: .continuous).strokeBorder(Look.quiet, style: StrokeStyle(lineWidth: 2, dash: [14, 10])).frame(width: 96, height: 96)
                    Image(systemName: "qrcode").font(.system(size: 46, weight: .light)).foregroundStyle(Look.quiet)
                }
            }
            .accessibilityHidden(true)
            VStack(spacing: Look.Gap.small) {
                Text("On your computer, run").foregroundStyle(Look.quiet)
                Text(verbatim: "monad device pair").font(.title3.monospaced().weight(.semibold)).foregroundStyle(Look.ink).textSelection(.enabled)
                Text("and point the camera at the code.").foregroundStyle(Look.quiet)
            }
            .multilineTextAlignment(.center)
            if !isAllowed {
                Button("Use the camera") {
                    Task {
                        isAllowed = await CodeCamera.ask()
                        // Once it was refused, only the settings of the phone can change it.
                        if !isAllowed, let settings = URL(string: UIApplication.openSettingsURLString) { await UIApplication.shared.open(settings) }
                    }
                }
                .buttonStyle(MainButton())
            }
            Button("Paste the link instead") { isPasting = true }.font(.subheadline.weight(.medium)).foregroundStyle(Look.act)
        }
    }

    private func compare(_ digits: String) -> some View {
        VStack(spacing: Look.Gap.wide) {
            BigRing(size: 112, share: 0.66, point: Look.works)
            Text("Type these on the computer").foregroundStyle(Look.quiet)
            HStack(spacing: Look.Gap.small) {
                ForEach(Array(digits.enumerated()), id: \.offset) { index, digit in
                    Text(verbatim: String(digit)).font(.largeTitle.monospaced().weight(.semibold)).foregroundStyle(Look.ink).minimumScaleFactor(0.5)
                        .frame(maxWidth: 46, minHeight: 62).card().padding(.trailing, index == 2 ? Look.Gap.medium : 0)
                }
            }
            .accessibilityElement().accessibilityLabel(digits.map(String.init).joined(separator: " "))
            Text("They prove that this phone and no other is being added. The computer does not show them, and will call this phone \u{201C}\(pairing.phoneName)\u{201D}.")
                .font(.footnote).foregroundStyle(Look.quiet).multilineTextAlignment(.center)
        }
    }

    private func done(_ machine: String) -> some View {
        VStack(spacing: Look.Gap.wide) {
            BigRing(size: 168, point: Look.done)
            Text("\(machine) is here").font(.title3.weight(.semibold)).foregroundStyle(Look.ink)
        }
    }
}
