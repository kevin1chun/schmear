import AppKit
import SchmearKit
import ServiceManagement
import SwiftUI

struct PopoverView: View {
    let store: Store
    @State private var contentHeight: CGFloat = 0

    /// A MenuBarExtra window takes the ScrollView's ideal height, which is near zero, so the content's measured height sets it.
    var body: some View {
        ScrollView {
            content.onGeometryChange(for: CGFloat.self) { $0.size.height } action: { contentHeight = $0 }
        }
        .frame(width: 420, height: min(contentHeight, 640))
    }

    var content: some View {
        VStack(alignment: .leading, spacing: 14) {
            header
            switch store.installState {
            case .missing(hasBrew: true):
                SetupView(
                    message: SchmearError.notInstalled.localizedDescription,
                    commands: [("Set Up in Terminal", "brew install kevin1chun/tap/schmear && schmear init")]
                )
            case .missing(hasBrew: false):
                SetupView(
                    message: "Install Homebrew from brew.sh, then run: brew install kevin1chun/tap/schmear && schmear init",
                    commands: []
                )
            case .installed where store.cliNotice != nil:
                let commands = CLIVersion.upgradeCommands
                SetupView(
                    message: ([store.cliNotice!] + commands.map(\.command)).joined(separator: "\n\n"),
                    commands: commands.map { ($0.title, $0.command) }
                )
            case .installed:
                if let error = store.error {
                    ErrorBanner(message: error, dataAge: store.snapshot.map { Format.relative($0.at, now: store.now) })
                }
                if let hint = store.reconnectedHint {
                    Divider()
                    reconnectedBanner(hint)
                }
                if let snapshot = store.snapshot {
                    if !snapshot.unhealthyHosts.isEmpty {
                        Divider()
                        connections(snapshot.unhealthyHosts)
                    }
                    Divider()
                    subscriptions(snapshot)
                    Divider()
                    nextByTier(snapshot)
                    Divider()
                    delegations(snapshot)
                }
            }
            Divider()
            FooterView(offersTierEditor: store.cliNotice == nil)
        }
        .padding(16)
        .frame(width: 420, alignment: .leading)
    }

    private var header: some View {
        HStack(alignment: .firstTextBaseline) {
            Text("schmear").font(.headline)
            if let snapshot = store.snapshot {
                Text("updated \(Format.relative(snapshot.at, now: store.now))")
                    .font(.caption).foregroundStyle(.secondary).monospacedDigit()
            }
            Spacer()
            Button {
                Task { await store.refresh() }
            } label: {
                if store.isRefreshing {
                    ProgressView().controlSize(.mini)
                } else {
                    Image(systemName: "arrow.clockwise")
                }
            }
            .buttonStyle(.borderless)
            .disabled(store.isRefreshing)
            .help("Refresh")
            .accessibilityLabel(store.isRefreshing ? "Refreshing" : "Refresh")
        }
    }

    private func reconnectedBanner(_ hint: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Label {
                Text(hint).fixedSize(horizontal: false, vertical: true)
            } icon: {
                Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
            }
            .font(.callout)
            Spacer(minLength: 8)
            Button("OK") { store.dismissReconnectedHint() }
        }
    }

    private func connections(_ hosts: [Snapshot.Host]) -> some View {
        Section("Connections") {
            ForEach(hosts) { host in
                Label {
                    Text("\(host.displayName) isn't connected to schmear.")
                        .fixedSize(horizontal: false, vertical: true)
                } icon: {
                    Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
                }
                .font(.callout)
            }
            HStack(spacing: 8) {
                Button("Reconnect") {
                    Task { await store.reconnect() }
                }
                .disabled(store.isReconnecting)
                if store.isReconnecting {
                    ProgressView().controlSize(.small)
                }
            }
            if let error = store.reconnectError {
                Text(error)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func subscriptions(_ snapshot: Snapshot) -> some View {
        Section("Subscriptions") {
            if !snapshot.readings.isEmpty, snapshot.readings.allSatisfy({ $0.skipped == "not configured" }) {
                SetupView(message: "No subscriptions set up.", commands: [("Set Up in Terminal", "schmear init")])
            } else {
                ForEach(snapshot.accounts) { account in
                    let lone = account.reading.map { $0.skipped == nil && $0.pools.count == 1 && $0.pools[0].id == $0.id } ?? false
                    VStack(alignment: .leading, spacing: 6) {
                        if !lone {
                            Text(account.title).font(.callout.weight(.semibold))
                        }
                        if let reading = account.reading {
                            if let skipped = reading.skipped {
                                Text(skipped).font(.caption).foregroundStyle(.secondary)
                            } else {
                                ForEach(reading.pools, id: \.id) { pool in
                                    let title = lone ? account.title : (pool.id == reading.id ? "All models" : pool.id)
                                    let detail = Format.creditDetail(pool) ?? pool.name
                                    PoolView(pool: pool, title: title, titleProminent: lone, detail: detail, now: store.now)
                                }
                                warnings(reading.warnings)
                            }
                        }
                        ForEach(account.credits, id: \.id) { credit in
                            if let skipped = credit.skipped {
                                warnings([account.reading == nil ? skipped : "API credits: \(skipped)"])
                            } else {
                                ForEach(credit.pools, id: \.id) {
                                    PoolView(pool: $0, title: "API credits", titleProminent: false, detail: Format.creditDetail($0), now: store.now)
                                }
                                warnings(credit.warnings)
                            }
                        }
                    }
                }
            }
        }
    }

    private func warnings(_ warnings: [String]) -> some View {
        ForEach(warnings, id: \.self) { warning in
            Label(warning, systemImage: "exclamationmark.triangle").font(.caption).foregroundStyle(.secondary)
        }
    }

    private func nextByTier(_ snapshot: Snapshot) -> some View {
        Section("Next task by tier") {
            Grid(alignment: .leading, horizontalSpacing: 8, verticalSpacing: 4) {
                ForEach(snapshot.next, id: \.tier) { next in
                    GridRow {
                        Text("Tier \(next.tier)").monospacedDigit()
                        Text("→").foregroundStyle(.secondary)
                        Text(next.lane.map { lane in next.effort.map { "\(lane) (\($0))" } ?? lane } ?? "none")
                            .foregroundStyle(next.lane == nil ? .secondary : .primary)
                            .lineLimit(1).truncationMode(.middle)
                    }
                }
            }
            .font(.callout)
            if !snapshot.notOffered.isEmpty {
                Text("Not offered: " + snapshot.notOffered.joined(separator: ", "))
                    .font(.caption).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func delegations(_ snapshot: Snapshot) -> some View {
        let running = snapshot.tasks.filter { $0.status == "running" }
        let rest = snapshot.tasks.filter { $0.status != "running" }.sorted { $0.startedAt > $1.startedAt }
        let tasks = Array((running.sorted { $0.startedAt > $1.startedAt } + rest).prefix(10))
        return Section("Delegations") {
            if tasks.isEmpty {
                Text("No delegations in the last 24 hours.").font(.callout).foregroundStyle(.secondary)
            } else {
                ForEach(tasks) { TaskRow(task: $0, now: store.now) }
            }
        }
    }

}

private struct Section<Content: View>: View {
    let title: String
    @ViewBuilder let content: Content

    init(_ title: String, @ViewBuilder content: () -> Content) {
        self.title = title
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).font(.caption.weight(.semibold)).foregroundStyle(.secondary).textCase(.uppercase)
            content
        }
    }
}

private struct FooterView: View {
    let offersTierEditor: Bool
    @Environment(\.openWindow) private var openWindow
    @State private var opensAtLogin = false
    @State private var loginError: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                if offersTierEditor {
                    Button("Edit Tiers…") {
                        openWindow(id: "tiers")
                        NSApp.activate()
                    }
                    Spacer()
                }
                Toggle("Open at Login", isOn: Binding(get: { opensAtLogin }, set: { setOpensAtLogin($0) }))
                    .toggleStyle(.checkbox).controlSize(.small)
                Spacer()
                Button("Quit") { NSApp.terminate(nil) }
            }
            .buttonStyle(.borderless)
            if let loginError {
                Text(loginError).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
        }
        .onAppear { opensAtLogin = SMAppService.mainApp.status == .enabled }
    }

    private func setOpensAtLogin(_ on: Bool) {
        do {
            if on { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
            opensAtLogin = on
            loginError = nil
        } catch {
            loginError = error.localizedDescription
        }
    }
}

private struct SetupView: View {
    let message: String
    let commands: [(title: String, command: String)]
    @State private var error: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(message)
                .font(.callout)
                .foregroundStyle(.secondary)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 8) {
                ForEach(commands, id: \.command) { item in
                    Button(item.title) { run(item.command) }
                }
            }
            if let error {
                Text(error).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func run(_ command: String) {
        do {
            let caches = try FileManager.default.url(
                for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true
            )
            let dir = caches.appendingPathComponent(
                Bundle.main.bundleIdentifier ?? "io.github.kevin1chun.schmear", isDirectory: true
            )
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let script = dir.appendingPathComponent("schmear-setup.command")
            try "#!/bin/sh\n\(command)\n".write(to: script, atomically: true, encoding: .utf8)
            try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: script.path)
            NSWorkspace.shared.open(script)
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }
}

private struct ErrorBanner: View {
    let message: String
    let dataAge: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Label {
                Text(message).fixedSize(horizontal: false, vertical: true)
            } icon: {
                Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
            }
            .font(.callout)
            if let dataAge {
                Text("Showing data from \(dataAge).").font(.caption).foregroundStyle(.secondary).monospacedDigit()
            }
        }
    }
}

private struct PoolView: View {
    let pool: Snapshot.Pool
    let title: String?
    let titleProminent: Bool
    let detail: String?
    let now: Date

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                if let title {
                    Text(title).font(titleProminent ? .callout.weight(.semibold) : .callout)
                }
                if let models = pool.models, !models.isEmpty {
                    Text(models.joined(separator: ", ")).font(.caption).foregroundStyle(.secondary)
                }
                Spacer(minLength: 8)
                Text("pace \(Format.pace(pool.pace))").font(.caption).foregroundStyle(.secondary).monospacedDigit()
                if let status = pool.status { StatusLabel(status: status) }
            }
            .lineLimit(1)
            let isOut = pool.status?.hasPrefix("out: ") == true
            if let credit = Format.creditLine(pool) {
                HStack(spacing: 8) {
                    if let first = pool.windows.first {
                        RemainingBar(remaining: first.remaining, isOut: isOut)
                    }
                    Text(credit).font(.caption).monospacedDigit()
                }
                if let detail {
                    Text(detail).font(.caption).foregroundStyle(.secondary).monospacedDigit()
                        .fixedSize(horizontal: false, vertical: true)
                }
            } else {
                ForEach(Array(pool.windows.enumerated()), id: \.offset) { _, window in
                    HStack(spacing: 8) {
                        RemainingBar(remaining: window.remaining, isOut: isOut)
                        Text(Format.windowLine(window, now: now)).font(.caption).monospacedDigit()
                    }
                }
                if let detail {
                    Text(detail).font(.caption).foregroundStyle(.secondary).monospacedDigit()
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }
}

private struct StatusLabel: View {
    let status: String

    var body: some View {
        let (symbol, color, text): (String, Color, String) =
            if status == "ok" { ("checkmark.circle.fill", .green, "ok") }
            else if status.hasPrefix("out: ") { ("xmark.circle", .red, String(status.dropFirst(5))) }
            else if status.hasPrefix("skipped: ") { ("minus.circle", .secondary, String(status.dropFirst(9))) }
            else { ("questionmark.circle", .secondary, status) }
        HStack(spacing: 3) {
            Image(systemName: symbol).foregroundStyle(color)
            Text(text)
        }
        .font(.caption)
    }
}

private struct RemainingBar: View {
    let remaining: Double
    var isOut = false

    private var fillColor: Color {
        if isOut { return .red }
        if remaining >= 0.5 { return .green }
        if remaining >= 0.2 { return .orange }
        return .red
    }

    var body: some View {
        Capsule().fill(.quaternary)
            .overlay(alignment: .leading) {
                GeometryReader { geo in
                    Capsule().fill(fillColor)
                        .frame(width: geo.size.width * min(max(remaining, 0), 1))
                }
            }
            .frame(width: 72, height: 5)
            .accessibilityLabel("\(Int((remaining * 100).rounded()))% left")
    }
}

private struct TaskRow: View {
    let task: Snapshot.Task
    let now: Date

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            symbol.frame(width: 16)
            VStack(alignment: .leading, spacing: 2) {
                Text(task.description).font(.callout).lineLimit(1).truncationMode(.tail)
                Text(details).font(.caption).foregroundStyle(.secondary).monospacedDigit().lineLimit(1)
            }
        }
        .help(task.cwd)
    }

    private var details: String {
        ([task.lane, "tier \(task.tier)", Format.elapsed(task, now: now)] + [task.costUsd.map(Format.cost)])
            .compactMap { $0 }.joined(separator: " · ")
    }

    @ViewBuilder private var symbol: some View {
        switch task.status {
        case "running": ProgressView().controlSize(.mini)
        case "done": Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
        case "failed": Image(systemName: "xmark.octagon.fill").foregroundStyle(.red)
        case "lost": Image(systemName: "questionmark.circle.fill").foregroundStyle(.orange)
        case "cancelled": Image(systemName: "slash.circle").foregroundStyle(.secondary)
        default: Image(systemName: "minus.circle").foregroundStyle(.secondary)
        }
    }
}
