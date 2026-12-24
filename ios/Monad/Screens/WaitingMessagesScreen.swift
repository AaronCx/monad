import MonadKit
import MonadModels
import SwiftUI

struct WaitingMessagesScreen: View {
    private let talk: ConversationModel
    /// Opens where another model or effort is chosen.
    private let choose: () -> Void
    @State private var model: WaitingMessagesModel
    @State private var onScreen = false
    @Environment(\.scenePhase) private var phase
    @Environment(\.phoneCovered) private var covered
    @Environment(\.isUnderSomething) private var under

    init(talk: ConversationModel, choose: @escaping () -> Void) {
        (self.talk, self.choose) = (talk, choose)
        _model = State(initialValue: WaitingMessagesModel(talk))
    }

    var body: some View {
        let visible = onScreen && phase == .active && !covered && !under
        let read = visible ? model.read : nil
        ScrollView {
            if visible {
                VStack(alignment: .leading, spacing: Look.Gap.large) {
                    switch model.state {
                    case .unavailable: Text("Waiting messages are unavailable for this session.")
                    case .loading: ProgressView("Reading the queue")
                    case .failed: Text("Could not read waiting messages. Try refreshing.")
                    case .ready(let queue): messages(queue)
                    }
                }
                .foregroundStyle(Look.ink)
                .frame(maxWidth: Look.readingWidth, alignment: .leading).padding(Look.Gap.large)
                .frame(maxWidth: .infinity)
            }
        }
        .accessibilityIdentifier("waiting.messages")
        .background { Look.page.ignoresSafeArea() }
        .navigationTitle("Waiting messages").navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button("Refresh", systemImage: "arrow.clockwise") { model.show() }
                    .disabled(read == nil).accessibilityIdentifier("waiting.refresh")
            }
        }
        .onAppear { onScreen = true }
        .onDisappear { onScreen = false; model.hide() }
        .onChange(of: visible, initial: true) {
            if visible { model.show() } else { model.hide() }
        }
        .task(id: read) { await model.load(read) }
        .modifier(SnapshotPrivacy())
    }

    @ViewBuilder private func messages(_ queue: WaitingQueue) -> some View {
        if queue.held {
            Text("On hold").font(.headline).foregroundStyle(Look.waitsText)
            Text(talk.holdReason ?? "A stop, an error or a restart can put the queue on hold. The computer does not report the reason.")
                .font(.subheadline).foregroundStyle(Look.quiet).accessibilityIdentifier("waiting.why")
            if talk.waitsFor != nil, talk.canChoose {
                Button(action: choose) { Chip(text: "Choose").frame(minHeight: 44).contentShape(.rect) }.buttonStyle(.plain)
                    .accessibilityHint("Shows the models and efforts").accessibilityIdentifier("waiting.choose")
            }
        }
        if queue.prompts.isEmpty {
            Text("No messages are waiting.")
        } else {
            if !queue.held { Text("Waiting in order").font(.headline) }
            ForEach(Array(queue.prompts.enumerated()), id: \.element.id) { index, message in
                VStack(alignment: .leading, spacing: Look.Gap.small) {
                    Text(index == 0 ? "First in line" : "Message \(index + 1)").font(.subheadline.bold())
                    Text(verbatim: message.id).font(.caption.monospaced()).foregroundStyle(Look.quiet)
                    Text(verbatim: message.preview).lineLimit(4).padding(Look.Gap.small)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Look.sunken, in: .rect(cornerRadius: Look.smallCorner))
                        .accessibilityIdentifier("waiting.preview.\(index)")
                    signature(message.signatureRecorded)
                        .font(.subheadline.weight(.semibold))
                        .accessibilityIdentifier("waiting.signature.\(index)")
                }
                .padding(Look.Gap.large).card()
            }
            Text("In fix mode, a message with no signature on record cannot start. Messages behind it wait too. A recorded signature applies only to that send. It does not mean the queue can run.")
                .font(.footnote).foregroundStyle(Look.quiet)
        }
    }

    @ViewBuilder private func signature(_ value: Bool?) -> some View {
        switch value {
        case .some(true): Text("Signature recorded")
        case .some(false): Text("No signature recorded").foregroundStyle(Look.waitsText)
        case nil: Text("Signature status unavailable").foregroundStyle(Look.quiet)
        }
    }
}
