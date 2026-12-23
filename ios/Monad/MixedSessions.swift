import Foundation
import MonadKit
import MonadModels
import SwiftUI

struct MixedSessions: View {
    let access: MixedAccess
    @State private var machine: MachineInfo?
    @State private var sessions: [MixedSessionSummary] = []
    @State private var hasLoadedSessions = false
    @State private var olderSessions: String?
    @State private var startUnverified = false
    @State private var supportsMixed = false
    @State private var projects: [Project]?
    @State private var projectId: String?
    @State private var selection: String?
    @State private var busy = false
    @State private var message: String?

    private var client: MachineClient { access.client }

    private var canStart: Bool {
        guard supportsMixed, !startUnverified else { return false }
        guard let projectId else { return true }
        return projects?.contains { $0.id == projectId } == true
    }

    var body: some View {
        List {
            if let machine {
                Section { MixedMachineLabel(machine: machine) }
            }
            Section("New session") {
                if supportsMixed {
                    if let projects {
                        Picker("Project", selection: $projectId) {
                            Text("No project").tag(String?.none)
                            if let projectId, !projects.contains(where: { $0.id == projectId }) {
                                Text("Unavailable project").tag(Optional(projectId))
                            }
                            ForEach(projects) { project in
                                Text(verbatim: "\(Exact.shown(project.name)) · \(project.id.suffix(8))").tag(Optional(project.id))
                            }
                        }
                        if projects.isEmpty { Text("There are no available projects on this computer.") }
                        Text("A project labels the session. Models get no folder access.").font(.caption)
                    }
                    Button(projects == nil ? "Load registered projects" : "Refresh projects") { loadProjects() }
                }
                Button("Start mixed session") { load(start: true) }
                    .disabled(!canStart)
                Button("Refresh sessions") { load() }
                if busy { ProgressView() }
                if let message { Text(message) }
            }
            Section("Sessions created by this device") {
                ForEach(sessions) { session in
                    NavigationLink(value: session.id) {
                        sessionRow(session)
                    }
                }
                if let olderSessions {
                    Button("Load earlier sessions") { load(before: olderSessions) }
                } else if hasLoadedSessions && sessions.isEmpty {
                    Text("No mixed sessions have been created by this device.")
                }
            }
        }
        .disabled(busy)
        .navigationTitle("Mixed sessions")
        .navigationDestination(item: $selection) { id in
            if let machine { MixedSession(access: access, machine: machine, id: id) }
        }
        .navigationDestination(for: String.self) { id in
            if let machine { MixedSession(access: access, machine: machine, id: id) }
        }
        .task { load() }
    }

    private func sessionRow(_ session: MixedSessionSummary) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            if let project = session.project { MixedProjectLabel(project: project) }
            if let turn = session.lastTurn {
                Text(verbatim: Exact.shown(turn.backend)).font(.subheadline.weight(.medium))
                Text(verbatim: "Destination: \(Exact.shown(turn.destination)) · Role: \(Exact.shown(turn.role))")
                    .font(.caption)
                Text(turnOutcome(turn.outcome)).font(.caption)
            }
            if let turn = session.lastTurn, let time = localTime(turn.at) {
                Text("Latest turn \(time, format: .dateTime.year().month().day().hour().minute())").font(.caption)
            } else if let time = localTime(session.createdAt) {
                Text("Created \(time, format: .dateTime.year().month().day().hour().minute())").font(.caption)
            } else {
                Text(verbatim: Exact.shown(session.createdAt)).font(.caption)
            }
            Text(verbatim: Exact.shown(session.id)).font(.caption)
        }
    }

    private func localTime(_ timestamp: String) -> Date? {
        (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(timestamp))
            ?? (try? Date.ISO8601FormatStyle().parse(timestamp))
    }

    private func turnOutcome(_ outcome: String) -> LocalizedStringKey {
        switch outcome {
        case "running": "Running"
        case "end_turn": "Completed"
        case "max_tokens": "Answer truncated"
        case "cancelled": "Cancelled"
        case "error": "Failed"
        default: "Unknown outcome"
        }
    }

    private func loadProjects() {
        guard !busy, supportsMixed else { return }
        busy = true
        message = nil
        Task {
            defer { busy = false }
            do {
                // Only fetch the ordinary project list on request. The computer checks folder status.
                projects = try await client.projects()
            } catch MachineFailure.unpaired, MachineFailure.removed {
                // `MixedBrowser` closes this page with the pairing.
            } catch {
                message = "Could not refresh registered projects."
            }
        }
    }

    private func load(start: Bool = false, before cursor: String? = nil) {
        guard !busy, !start || canStart else { return }
        busy = true
        message = nil
        if cursor == nil { hasLoadedSessions = false }
        Task {
            defer { busy = false }
            if cursor == nil, !start {
                do throws(MachineFailure) {
                    let machine = try await client.machine()
                    self.machine = machine
                    supportsMixed = machine.supportsMixedSessions
                    guard supportsMixed else {
                        sessions = []
                        olderSessions = nil
                        message = "This computer does not offer mixed sessions. Check the host version and MONAD_APP_MIXED setting."
                        return
                    }
                } catch {
                    // `MixedBrowser` closes this page with the pairing.
                    if error == .unpaired || error.isRemoval { return }
                    supportsMixed = false
                    message = access.words(for: error)
                    return
                }
            }
            if start {
                do {
                    selection = try await client.startMixedSession(projectId: projectId)
                } catch MachineFailure.unpaired, MachineFailure.removed {
                    return
                } catch MachineFailure.refused(_, "project_unavailable", _) {
                    projects?.removeAll { $0.id == projectId }
                    message = "This project is unavailable. Refresh projects or choose another."
                    return
                } catch MachineFailure.notConfirmed {
                    message = "Session creation was not signed."
                    return
                } catch {
                    startUnverified = true
                    message = "Could not verify session creation. Check the session list before starting another."
                }
            }
            do {
                let page = try await client.mixedSessionPage(before: cursor)
                let known = Set(sessions.map(\.id))
                sessions = cursor == nil ? page.sessions : sessions + page.sessions.filter { !known.contains($0.id) }
                olderSessions = page.before
                if cursor == nil {
                    startUnverified = false
                    hasLoadedSessions = true
                }
            } catch MachineFailure.unpaired, MachineFailure.removed {
                // `MixedBrowser` closes this page with the pairing.
            } catch {
                let failure = "Could not load sessions. Try refreshing."
                message = [message, failure].compactMap { $0 }.joined(separator: " ")
            }
        }
    }
}

struct MixedMachineLabel: View {
    let machine: MachineInfo

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("Paired computer").font(.caption)
            Text(verbatim: "\(Exact.shown(machine.name)) · \(Exact.shown(String(machine.id.suffix(8))))")
                .font(.subheadline.weight(.medium))
        }
    }
}

struct MixedProjectLabel: View {
    let project: MixedProject

    var body: some View {
        let label = project.available ? Exact.shown(project.name ?? "Project") : "Unavailable project"
        Text(verbatim: "\(label) · \(project.id.suffix(8))")
            .font(.subheadline.weight(.medium))
    }
}
