import Foundation
import MonadKit
import MonadModels
import SwiftUI

struct MixedSession: View {
    private enum Sharing: Hashable {
        case none
        case excerpt
        case answer(Int64)
    }

    private struct Review: Identifiable {
        let id = UUID()
        let preview: MixedPreview
        let expires: ContinuousClock.Instant
    }

    let client: MachineClient
    let machine: MachineInfo
    let id: String
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.phoneCovered) private var covered
    @State private var transcript = MixedTranscript()
    @State private var revision = UUID()
    @State private var current = false
    @State private var readNotice: String?
    @State private var awaitingPrompt: Int64?
    @State private var catalogUnavailable = false
    @State private var destinations: [MixedDestination] = []
    @State private var destination = ""
    @State private var role = ""
    @State private var instruction = ""
    @State private var sharing = Sharing.none
    @State private var excerpt = ""
    @State private var review: Review?
    @State private var reviewGeneration = UUID()
    /// Where something was pressed, and what came of it is said there. Said further up, it would push the button off the page.
    private enum Place { case session, compose }
    @State private var busy: Place?
    @State private var message: String?
    @State private var outcome: String?
    private enum Field { case role, instruction, excerpt }
    @FocusState private var field: Field?

    private var readID: UUID? { scenePhase == .active && busy == nil && review == nil ? revision : nil }
    private var events: [LogEvent] { transcript.events }
    private var status: MixedEventPage.Session? { transcript.session }

    private var canReview: Bool {
        guard scenePhase == .active, !covered, current, status?.status == "idle", status?.project?.available != false,
            !destination.isEmpty, !role.isEmpty, validText(instruction)
        else { return false }
        switch sharing {
        case .none: return true
        case .excerpt: return validText(excerpt)
        case .answer(let seq): return answers.contains { $0.seq == seq }
        }
    }

    private func validText(_ text: String) -> Bool {
        text.utf16.count <= 24_000 && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private var answers: [LogEvent] {
        events.filter {
            guard $0.kind == .turnEnded, $0.payload["stopReason"]?.string == "end_turn",
                let text = $0.payload["text"]?.string
            else { return false }
            return validText(text)
        }
    }

    var body: some View {
        Form {
            Section {
                MixedMachineLabel(machine: machine)
                if let status {
                    if let project = status.project {
                        MixedProjectLabel(project: project)
                        if !project.available {
                            Text("The project is unavailable. You can still read this session or stop a running turn.")
                        }
                    }
                    Text(verbatim: "Status: \(Exact.shown(status.status))")
                }
                if let prompt = awaitingPrompt ?? status?.activePrompt {
                    Button("Stop turn \(prompt)", role: .destructive) { stop(prompt) }
                        .accessibilityIdentifier("mixed.stop")
                } else if status?.status == "running" {
                    Text("This turn is running outside this host process. Stop it from the runner that started it.")
                }
                Button("Refresh transcript") {
                    current = false
                    revision = UUID()
                }
                if let readNotice { Text(readNotice) }
                if transcript.catchingUp { ProgressView("Catching up") }
                if let message { Text(message) }
                if busy == .session { ProgressView() }
            }
            Section("Transcript") {
                if transcript.before != nil {
                    Button("Load earlier events") { run(.session) { await loadEarlier() } }
                }
                ForEach(transcript.rows) { row in
                    if let turn = row.turn {
                        eventRow(turn, title: row.title)
                    } else {
                        Text(verbatim: row.title).font(.headline)
                    }
                }
            }
            Section("Compose") {
                if catalogUnavailable {
                    Text("Could not load destinations. Refresh to try again.")
                } else if destinations.isEmpty {
                    Text("No destinations available from this host.")
                }
                Picker("Destination", selection: $destination) {
                    Text("Choose a destination").tag("")
                    ForEach(destinations) { route in
                        Text(verbatim: "\(Exact.shown(route.name)) · \(Exact.shown(route.model))").tag(route.name)
                    }
                }
                .pickerStyle(.menu)
                .accessibilityIdentifier("mixed.destination")
                .onChange(of: destination) { clearRecipient() }
                if let route = destinations.first(where: { $0.name == destination }) {
                    Text(verbatim: Exact.shown(route.backend)).font(.caption)
                    Text(route.transport == .loopback ? "Loopback first hop. The endpoint can forward your message." : "Remote first hop.")
                        .font(.caption)
                    if let scope = route.configuredScope {
                        Text(verbatim: "Configured \(scope.kind.rawValue): \(Exact.shown(scope.label))").font(.caption)
                    }
                }
                TextField("Role (for example, reviewer)", text: $role)
                    .focused($field, equals: .role)
                    .accessibilityIdentifier("mixed.role")
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                TextField("Instruction", text: $instruction, axis: .vertical)
                    .focused($field, equals: .instruction)
                    .accessibilityIdentifier("mixed.instruction")
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                Picker("Share context", selection: $sharing) {
                    Text("None").tag(Sharing.none)
                    Text("Literal excerpt").tag(Sharing.excerpt)
                    ForEach(answers, id: \.seq) { answer in
                        let route = answer.payload["_meta"]?["monad.mixed"]?["destination"]?.string ?? ""
                        Text(verbatim: "Answer \(answer.seq) · \(Exact.shown(route))").tag(Sharing.answer(answer.seq))
                    }
                }
                .pickerStyle(.menu)
                .accessibilityIdentifier("mixed.context")
                if sharing == .excerpt {
                    TextField("Exact text to share", text: $excerpt, axis: .vertical)
                        .focused($field, equals: .excerpt)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }
                if instruction.utf16.count > 24_000 || (sharing == .excerpt && excerpt.utf16.count > 24_000) {
                    Text("Shorten the instruction or excerpt to at most 24,000 UTF-16 units each.")
                }
                Text("Only the role, instruction and selected context go to the model.").font(.caption)
                Button("Review outgoing message") { prepare() }
                    .disabled(!canReview)
                if let outcome { Text(outcome).accessibilityIdentifier("mixed.outcome") }
                if busy == .compose { ProgressView() }
            }
        }
        .accessibilityIdentifier("mixed.form")
        .disabled(busy != nil)
        // Pulled down too far, the sheet would take the text along.
        .interactiveDismissDisabled(!instruction.isEmpty || !excerpt.isEmpty)
        // Not at once: the page moves by itself to the field that was tapped, and that must not take its keyboard away again.
        .scrollDismissesKeyboard(.interactively)
        .navigationTitle("Mixed session")
        .onChange(of: scenePhase) {
            if scenePhase == .background {
                review = nil
                reviewGeneration = UUID()
            }
        }
        // It can come after the page is on screen, and what was asked for before that got nowhere.
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.protectedDataDidBecomeAvailableNotification)) { _ in revision = UUID() }
        .task(id: readID) {
            guard let readID else { return }
            current = false
            await transcript.follow(in: id, using: client, clock: ContinuousClock()) { snapshot, failure in
                guard readID == self.readID else { return }
                current = failure == nil && !snapshot.catchingUp
                if let failure {
                    if failure != .unpaired, !failure.isRemoval { readNotice = Words.ofReading(failure, Exact.shown(machine.name)) }
                    return
                }
                transcript = snapshot
                if current { awaitingPrompt = nil }
                readNotice = nil
            }
        }
        .task(id: scenePhase == .active ? revision : nil) {
            if scenePhase == .active { await loadDestinations() }
        }
        .sheet(item: $review) { item in
            NavigationStack {
                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        MixedMachineLabel(machine: machine)
                        let route = item.preview.destination
                        Text(verbatim: Exact.shown(route.name)).font(.headline)
                        Text(verbatim: Exact.shown(route.backend))
                        Text(verbatim: Exact.shown(route.model))
                        Text(route.transport == .loopback ? "First hop: loopback on the paired host" : "First hop: remote endpoint")
                        if let scope = route.configuredScope {
                            let kind = scope.kind == .pool ? "pool" : "machine"
                            Text(verbatim: "Host-configured \(kind): \(Exact.shown(scope.label))")
                        }
                        Text("The host-configured endpoint may relay this message. Only send text approved for that destination and any downstream recipients.")
                        previewField("Role", item.preview.outgoing.role)
                        previewField("Instruction", item.preview.outgoing.instruction)
                        if let answer = item.preview.shareTurn {
                            Text("Selected answer \(answer)")
                        }
                        if let context = item.preview.outgoing.selectedContext {
                            previewField("Selected context", context)
                        }
                        Button("Confirm and send") { send(item) }
                            .buttonStyle(.borderedProminent)
                            .disabled(covered || scenePhase != .active)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding()
                }
                .navigationTitle("Review outgoing message")
                .accessibilityIdentifier("mixed.preview")
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Cancel") { review = nil }
                    }
                }
            }
            .modifier(SnapshotPrivacy())
        }
    }

    private func previewField(_ title: String, _ value: String) -> some View {
        let escaped = value.replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "\t", with: "\\t")
            .replacingOccurrences(of: "\n", with: "\\n\n")
        return VStack(alignment: .leading, spacing: 4) {
            Text(title).font(.headline)
            Text(verbatim: "\"" + Exact.shown(escaped) + "\"")
                .font(.body.monospaced())
                .textSelection(.enabled)
        }
    }

    private func eventRow(_ event: LogEvent, title: String) -> some View {
        let meta = event.payload["_meta"]?["monad.mixed"]
        let prompt = event.payload["prompt"]?.array
        let text = prompt?.first?["text"]?.string
            ?? event.payload["text"]?.string
            ?? event.payload["message"]?.string
            ?? ""
        let stopReason = event.payload["stopReason"]?.string
        return VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: title).font(.headline)
            let attribution = ["destination", "backend", "role"].compactMap { meta?[$0]?.string }.joined(separator: " · ")
            if !attribution.isEmpty { Text(verbatim: Exact.shown(attribution)).font(.caption) }
            if let transport = meta?["transport"]?.string {
                Text(verbatim: "First hop: \(Exact.shown(transport))").font(.caption)
            }
            if let scope = meta?["configuredScope"], let kind = scope["kind"]?.string, let label = scope["label"]?.string {
                Text(verbatim: "Configured \(Exact.shown(kind)): \(Exact.shown(label))").font(.caption)
            }
            if let usage = event.payload["usage"] {
                let counts = [("inputTokens", "in"), ("outputTokens", "out")].compactMap { key, direction in
                    usage[key]?.integer.map { "\($0) \(direction)" }
                }
                if !counts.isEmpty { Text("Tokens: \(counts.joined(separator: " · "))").font(.caption) }
            }
            if let shared = meta?["shareTurn"]?.integer {
                Text("Shared answer \(shared)").font(.caption)
            }
            switch stopReason {
            case "max_tokens"?: Text("Answer truncated").font(.caption)
            case "cancelled"?: Text("Turn cancelled").font(.caption)
            case let reason? where text.isEmpty: Said(text: reason).textSelection(.enabled)
            default: EmptyView()
            }
            if !text.isEmpty {
                let shown = Exact.shown(text)
                Text(verbatim: event.kind == .error ? Exact.quoted(shown) : shown).textSelection(.enabled)
            }
            if let excerpt = prompt?.dropFirst().first, excerpt["type"]?.string == "text",
                let text = excerpt["text"]?.string {
                Text("Selected excerpt").font(.caption)
                Text(verbatim: Exact.shown(text)).textSelection(.enabled)
            }
        }
    }

    private func run(_ place: Place, _ operation: @escaping @MainActor () async -> Void) {
        guard busy == nil else { return }
        busy = place
        (message, outcome) = (nil, nil)
        Task {
            defer {
                current = false
                revision = UUID()
                busy = nil
            }
            await operation()
        }
    }

    private func loadDestinations() async {
        do {
            let list = try await client.mixedDestinations()
            guard !Task.isCancelled else { return }
            catalogUnavailable = false
            if let previous = destinations.first(where: { $0.name == destination }),
                !list.contains(where: { previous.matches($0) })
            {
                clearRecipient()
                destination = ""
                outcome = "The destination changed. Choose the destination and context again."
            }
            destinations = list
            if !destinations.contains(where: { $0.name == destination }) { destination = "" }
        } catch MachineFailure.unpaired, MachineFailure.removed {
            // `MixedBrowser` closes this page with the pairing.
        } catch {
            guard !Task.isCancelled else { return }
            // What was chosen stays. The preview from the computer is compared with it before anything can be sent.
            catalogUnavailable = true
        }
    }

    private func clearRecipient() {
        sharing = .none
        review = nil
        reviewGeneration = UUID()
    }

    private func loadEarlier() async {
        do {
            transcript = try await transcript.earlier(using: client)
        } catch MachineFailure.unpaired, MachineFailure.removed {
            // `MixedBrowser` closes this page with the pairing.
        } catch {
            message = "Could not load earlier events."
        }
    }

    private func prepare() {
        guard canReview, let route = destinations.first(where: { $0.name == destination }) else { return }
        let context: MixedTurn.Context?
        var selectedAnswer: String?
        switch sharing {
        case .none: context = nil
        case .excerpt: context = .excerpt(excerpt)
        case .answer(let seq):
            guard let selected = answers.first(where: { $0.seq == seq })?.payload["text"]?.string else { return }
            selectedAnswer = selected
            context = .answer(turn: seq)
        }
        let turn = MixedTurn(destination: destination, role: role, text: instruction, context: context)
        let generation = reviewGeneration
        // The form is locked meanwhile. A keyboard that only that closes comes back after it, over the button and what it says then.
        field = nil
        run(.compose) {
            do throws(MachineFailure) {
                let preview = try await client.previewMixedTurn(turn, in: id)
                guard generation == reviewGeneration else { return }
                guard preview.matches(destination: route, selectedAnswer: selectedAnswer) else {
                    destination = ""
                    outcome = "The destination or answer changed. Check the transcript and choose a destination again."
                    return
                }
                review = Review(preview: preview, expires: ContinuousClock.now.advanced(by: .milliseconds(preview.expiresInMs)))
            } catch MachineFailure.unpaired, MachineFailure.removed {
                // `MixedBrowser` closes this page with the pairing.
            } catch MachineFailure.refused(_, "project_unavailable", _) {
                outcome = "The project is unavailable. Check its registration on the computer."
            } catch MachineFailure.notConfirmed {
                outcome = "Preview was not signed."
            } catch {
                outcome = error.mixedTurnRefusalGuidance
                    ?? "Could not prepare the preview. Use a configured destination and a role of up to 64 letters, digits, underscores, or hyphens, starting with a letter or digit."
            }
        }
    }

    private func send(_ item: Review) {
        guard review?.id == item.id, busy == nil, scenePhase == .active, !covered else { return }
        let generation = reviewGeneration
        review = nil
        guard ContinuousClock.now < item.expires else {
            outcome = "The preview expired. Review the outgoing message again."
            return
        }
        run(.compose) {
            current = false
            do throws(MachineFailure) {
                let receipt = try await client.confirmMixedTurn(item.preview) {
                    generation == reviewGeneration && ContinuousClock.now < item.expires
                }
                instruction = ""
                sharing = .none
                excerpt = ""
                awaitingPrompt = receipt.promptSeq
                outcome = "Sent turn \(receipt.promptSeq)."
            } catch MachineFailure.unpaired, MachineFailure.removed {
                // `MixedBrowser` closes this page with the pairing.
            } catch MachineFailure.refused(_, "project_unavailable", _) {
                outcome = "The project changed or is unavailable. Check its registration and review again."
            } catch MachineFailure.notConfirmed {
                outcome = "Turn was not signed. Review it again to send."
            } catch {
                outcome = error.mixedTurnRefusalGuidance
                    ?? "Send could not be verified. Check the transcript before deciding whether to compose another turn."
            }
        }
    }

    private func stop(_ prompt: Int64) {
        run(.session) {
            let notice: String
            do {
                try await client.cancelMixedTurn(promptSeq: prompt, in: id)
                notice = "Stop requested for turn \(prompt)."
            } catch MachineFailure.unpaired, MachineFailure.removed {
                return
            } catch {
                notice = "Stop could not be verified for turn \(prompt). Check its status."
            }
            message = notice
        }
    }
}
