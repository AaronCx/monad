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
                                Button { new.machine = machine } label: { Chip(text: machine.name, symbol: machine.symbol, isOn: new.machine?.id == machine.id) }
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
                    if new.modelUnavailable {
                        ProblemLine(text: "This model is unavailable. Choose another one.")
                    } else if let notice = new.modelNotice { ProblemLine(text: notice) }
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
                            ForEach(efforts, id: \.self) { effort in Button { new.effort = effort } label: { Chip(text: effort.capitalized, isOn: (new.effort ?? "default") == effort) } }
                        }
                    }
                }
                section("Permissions") {
                    VStack(spacing: 0) {
                        mode("Ask me", "The computer’s permission rules apply. Its questions come to this phone and to the computer.", isOn: !new.isFix) { new.isFix = false }
                        if new.project != nil, !new.projectUnavailable {
                            Rectangle().fill(Look.line).frame(height: 0.5).padding(.leading, Look.Gap.large)
                            mode("Fix by itself", "It can change files in its own copy without asking. Other questions come to this phone and to the computer.", isOn: new.isFix) { new.isFix = true }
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
                if let absence = new.machine?.absence { Text(absence).font(.footnote).foregroundStyle(Look.quiet) }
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
