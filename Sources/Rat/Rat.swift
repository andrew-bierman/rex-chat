#if os(macOS)
import AppKit
import Darwin
import RatCore
import SwiftUI

@main
@MainActor
enum Rat {
    static func main() {
        if RatTerminalApp.handle(Array(CommandLine.arguments.dropFirst())) { return }
        if CommandLine.arguments.dropFirst().first == "bind-codex" {
            // Observational hook. Never interfere with an agent turn.
            try? CodexHook.collect(FileHandle.standardInput.readDataToEndOfFile(),
                                   environment: ProcessInfo.processInfo.environment,
                                   rex: configuration(), registry: registry(),
                                   processIsAncestor: isAncestor)
            return
        }
        if CommandLine.arguments.dropFirst().first == "send" {
            let arguments = Array(CommandLine.arguments.dropFirst(2))
            guard arguments.count == 1,
                  let binding = registry().list().first(where: { $0.thread == arguments[0] }) else { exit(2) }
            do {
                try Conversation(binding: binding, registry: registry(), rex: configuration())
                    .send(String(decoding: FileHandle.standardInput.readDataToEndOfFile(), as: UTF8.self))
            } catch { exit(1) }
            return
        }
        #if DEBUG
        if CommandLine.arguments.dropFirst().first == "render-owner-fixture" {
            RatOwnerCapture.run(Array(CommandLine.arguments.dropFirst(2)))
            return
        }
        if CommandLine.arguments.dropFirst().first == "render-sample" {
            do {
                try RatSample.capture(arguments: Array(CommandLine.arguments.dropFirst(2)))
            } catch {
                FileHandle.standardError.write(Data("\(error.localizedDescription)\n".utf8))
                exit(1)
            }
            return
        }
        #endif
        Self.launch()
    }

    static func launch() { MacApp.main() }

    static func registry() -> Registry {
        let home = ProcessInfo.processInfo.environment["RAT_STATE_HOME"].map { URL(fileURLWithPath: $0) }
            ?? FileManager.default.homeDirectoryForCurrentUser
        return Registry(directory: home.appendingPathComponent("Library/Application Support/Rat/Bindings", isDirectory: true))
    }

    static func configuration() -> Rex {
        Rex(executable: Rex.resolveExecutable(environment: ProcessInfo.processInfo.environment,
                                              home: FileManager.default.homeDirectoryForCurrentUser))
    }

    static func ownerConfiguration() -> OwnerClient? {
        let environment = ProcessInfo.processInfo.environment
        let home = FileManager.default.homeDirectoryForCurrentUser
        let rootPath = environment["RAT_OWNER_ROOT"]
            ?? home.appendingPathComponent("Library/Application Support/Rat/Owners").path
        guard rootPath.hasPrefix("/"), environment["RAT_REX"]?.hasPrefix("/") != false else { return nil }
        let root = URL(fileURLWithPath: rootPath)
        let defaultSocket = home.appendingPathComponent("Library/Application Support/rex/server.sock")
        var endpoint = URLComponents()
        endpoint.scheme = "unix"
        endpoint.host = ""
        endpoint.path = defaultSocket.path
        guard let address = environment["RAT_OWNER_REX_ENDPOINT"] ?? endpoint.string else { return nil }
        return try? OwnerClient(rex: Rex.resolveExecutable(environment: environment, home: home),
                                endpoint: address, root: root)
    }

    static func ownerLaunch() -> OwnerLaunch? {
        let environment = ProcessInfo.processInfo.environment
        let bundled = CommandLine.arguments.first.map { OwnerLaunchSettings.bundledOwnerPath(executablePath: $0) }
        return OwnerLaunchSettings.resolve(environment: environment,
                                            saved: OwnerLaunchSettings.load(),
                                            bundledOwner: bundled)
    }

    static func showRex() {
        if let app = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.superlogical.rex") {
            NSWorkspace.shared.openApplication(at: app, configuration: .init(), completionHandler: nil)
        }
    }

    private static func isAncestor(_ pid: Int) -> Bool {
        let ps = URL(fileURLWithPath: "/bin/ps")
        var current = Int(getppid())
        for _ in 0..<12 {
            if current == pid { return true }
            guard current > 1, let output = try? Rex.run(ps, arguments: ["-o", "ppid=", "-p", String(current)]),
                  let next = Int(String(decoding: output, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)),
                  next != current else { return false }
            current = next
        }
        return false
    }
}

@MainActor
private struct MacApp: App {
    @State private var drafts = ConversationDrafts()
    @State private var ownerDrafts = ConversationDraftStore<OwnerIdentity>()
    @State private var ownerAttachmentDrafts = OwnerAttachmentDrafts()
    private let owner = Rat.ownerConfiguration()

    var body: some Scene {
        Window("Rex Conversations", id: "conversations") {
            ConversationPicker(registry: Rat.registry(), rex: Rat.configuration(), drafts: drafts,
                               owner: owner, ownerDrafts: ownerDrafts,
                               ownerAttachmentDrafts: ownerAttachmentDrafts)
                .frame(minWidth: 680, minHeight: 420)
        }
        .defaultSize(width: 1032, height: 660)
        .handlesExternalEvents(matching: ["pane"])

        WindowGroup("Rat Chat", id: "chat", for: RatCore.Binding.self) { $binding in
            if let binding {
                ConversationView(
                    conversation: Conversation(binding: binding, registry: Rat.registry(), rex: Rat.configuration()),
                    drafts: drafts
                )
                .id(binding)
                .frame(minWidth: 500, minHeight: 400)
            } else {
                ContentUnavailableView("Choose a Rex conversation", systemImage: "terminal")
            }
        }
        .commandsRemoved()
    }
}

@MainActor
private struct ConversationPicker: View {
    private enum Selection: Hashable {
        case codex(RatCore.Binding)
        case owner(OwnerIdentity)
    }

    let registry: Registry
    let rex: Rex
    let drafts: ConversationDrafts
    let owner: OwnerClient?
    let ownerDrafts: ConversationDraftStore<OwnerIdentity>
    let ownerAttachmentDrafts: OwnerAttachmentDrafts
    @Environment(\.openWindow) private var openWindow
    @State private var bindings: [RatCore.Binding] = []
    @State private var owners: [OwnerIdentity] = []
    @State private var status: String?
    @State private var creating = false
    @State private var selection: Selection?
    @State private var showLaunchSettings = false

    private var rows: [ConversationRow<Selection>] {
        var identities = owners
        if case .owner(let selected) = selection, !identities.contains(selected) {
            identities.append(selected)
        }
        return identities.enumerated().map { index, identity in
            ConversationRow(id: .owner(identity), title: "ACP Conversation \(index + 1)",
                            detailHelp: "\(identity.location.sessionID) · \(identity.location.blockID)")
        } + bindings.enumerated().map { index, binding in
            ConversationRow(id: .codex(binding), title: "Codex Conversation \(index + 1)",
                            detailHelp: "\(binding.session) · \(binding.pane)")
        }
    }

    var body: some View {
        ConversationSplit(rows: rows, selection: $selection, status: creating ? "Starting in Rex…" : status) {
            switch selection {
            case .codex(let binding):
                ConversationView(conversation: Conversation(binding: binding, registry: registry, rex: rex),
                                 drafts: drafts)
                    .id(binding)
            case .owner(let identity):
                if let owner {
                    OwnerConversationView(client: owner, identity: identity, drafts: ownerDrafts,
                                          attachmentDrafts: ownerAttachmentDrafts)
                        .id(identity)
                }
            case nil:
                ContentUnavailableView("Select a Conversation", systemImage: "bubble.left.and.bubble.right")
            }
        }
        .toolbar {
            Button("New Conversation", systemImage: "square.and.pencil", action: create)
                .disabled(creating)
                .help("Start an ACP conversation in Rex")
                .keyboardShortcut("n", modifiers: .command)
            Button("ACP Settings…", systemImage: "gearshape") { showLaunchSettings = true }
                .help("Change the ACP agent and working directory")
        }
        .sheet(isPresented: $showLaunchSettings) {
            OwnerLaunchSettingsSheet(
                initial: OwnerLaunchSettings.prefill(environment: ProcessInfo.processInfo.environment,
                                                    saved: OwnerLaunchSettings.load()),
                onSave: { _ in startFromSaved() })
        }
        .task {
            while !Task.isCancelled {
                let available = await Task.detached(priority: .utility) { registry.list() }.value
                guard !Task.isCancelled else { return }
                bindings = available
                try? await Task.sleep(for: .seconds(1))
            }
        }
        .task {
            guard let owner else { return }
            while !Task.isCancelled {
                if let found = try? await owner.discover(), !Task.isCancelled {
                    owners = found
                }
                try? await Task.sleep(for: .seconds(3))
            }
        }
        .handlesExternalEvents(preferring: ["pane"], allowing: ["pane"])
        .onOpenURL { url in
            Task {
                let result = await Task.detached(priority: .userInitiated) {
                    Result { try registry.resolve(PaneLink(url: url), host: rex.hostID()) }
                }.value
                switch result {
                case .success(let binding):
                    status = nil
                    openWindow(id: "chat", value: binding)
                case .failure:
                    status = "No bound Codex conversation for this Rex pane."
                }
            }
        }
    }

    private func create() {
        guard !creating else { return }
        guard owner != nil else {
            status = "Rex is not available. Check the Rex server."
            return
        }
        guard let launch = Rat.ownerLaunch() else {
            showLaunchSettings = true
            return
        }
        start(launch)
    }

    private func startFromSaved() {
        guard owner != nil else {
            status = "Rex is not available. Check the Rex server."
            return
        }
        guard let launch = Rat.ownerLaunch() else {
            status = "The bundled rat-rex-owner was not found next to Rat. Reinstall Rat.app, or set RAT_OWNER_BINARY."
            return
        }
        start(launch)
    }

    private func start(_ launch: OwnerLaunch) {
        guard let owner else { return }
        creating = true
        status = nil
        Task {
            defer { creating = false }
            do {
                let identity = try await owner.create(launch)
                if !owners.contains(identity) { owners.append(identity) }
                selection = .owner(identity)
            } catch {
                status = error.localizedDescription
            }
        }
    }
}

@MainActor
private struct OwnerLaunchSettingsSheet: View {
    let initial: OwnerLaunchSettings
    let onSave: (OwnerLaunchSettings) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var agentExecutable: String
    @State private var argumentsText: String
    @State private var cwd: String
    @State private var errors: [String] = []

    init(initial: OwnerLaunchSettings, onSave: @escaping (OwnerLaunchSettings) -> Void) {
        self.initial = initial
        self.onSave = onSave
        _agentExecutable = State(initialValue: initial.agentExecutable)
        _argumentsText = State(initialValue: initial.arguments.joined(separator: " "))
        _cwd = State(initialValue: initial.cwd)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("ACP Agent").font(.title2)
            Text("Set the agent Rat starts for a new conversation. Environment variables (RAT_ACP_COMMAND, RAT_ACP_CWD) take precedence over these saved values.")
                .foregroundStyle(.secondary)
            HStack {
                TextField("Agent executable (absolute path)", text: $agentExecutable)
                Button("Choose…") { chooseFile() }
            }
            TextField("Arguments (optional, space-separated)", text: $argumentsText)
            HStack {
                TextField("Working directory (absolute path)", text: $cwd)
                Button("Choose…") { chooseDirectory() }
            }
            Text("Do not put credentials in the arguments: the owner saves them in its local launch configuration.")
                .foregroundStyle(.secondary)
            ForEach(errors, id: \.self) { Text($0).foregroundStyle(.red) }
            HStack {
                Spacer()
                Button("Cancel") { dismiss() }
                Button("Save and Start") { save() }
            }
        }
        .padding()
        .frame(minWidth: 520)
    }

    private func save() {
        let settings = OwnerLaunchSettings(
            agentExecutable: agentExecutable.trimmingCharacters(in: .whitespacesAndNewlines),
            arguments: argumentsText.components(separatedBy: CharacterSet.whitespacesAndNewlines).filter { !$0.isEmpty },
            cwd: cwd.trimmingCharacters(in: .whitespacesAndNewlines))
        let problems = settings.validationErrors()
        guard problems.isEmpty else { errors = problems; return }
        settings.save()
        onSave(settings)
        dismiss()
    }

    private func chooseFile() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsOtherFileTypes = true
        panel.prompt = "Choose"
        panel.message = "Choose an ACP agent executable."
        if panel.runModal() == .OK, let url = panel.url { agentExecutable = url.path }
    }

    private func chooseDirectory() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.prompt = "Choose"
        panel.message = "Choose the working directory for new conversations."
        if panel.runModal() == .OK, let url = panel.url { cwd = url.path }
    }
}

@MainActor
private struct ConversationView: View {
    let conversation: Conversation
    let drafts: ConversationDrafts
    @State private var snapshot: TranscriptSnapshot?
    @State private var revision: Date?
    @State private var status: String?

    var body: some View {
        let binding = conversation.binding
        ConversationContent(
            turns: snapshot?.turns,
            draft: SwiftUI.Binding(
                get: { drafts.text(for: binding) },
                set: { drafts.update($0, for: binding) }
            ),
            status: status,
            sending: drafts.isSending(for: binding),
            assistantName: "Codex",
            send: send
        )
        .navigationTitle("Codex")
        .task {
            while !Task.isCancelled {
                await reload()
                try? await Task.sleep(for: .seconds(1))
            }
        }
        .toolbar {
            Button("Open Terminal", systemImage: "terminal") {
                let conversation = conversation
                Task {
                    let result = await Task.detached { Result { try conversation.focusTerminal() } }.value
                    switch result {
                    case .success:
                        Rat.showRex()
                    case .failure(let error):
                        status = error.localizedDescription
                    }
                }
            }
            .help("Rex session \(binding.session), block \(binding.pane)")
        }
    }

    private func reload() async {
        let conversation = conversation
        let previous = revision
        let result = await Task.detached(priority: .utility) {
            Result { try conversation.snapshot(after: previous) }
        }.value
        guard !Task.isCancelled else { return }
        switch result {
        case .success(let update):
            if let update {
                snapshot = update.snapshot
                revision = update.modified
            }
        case .failure:
            snapshot = nil
            revision = nil
        }
    }

    private func send() {
        let conversation = conversation
        guard let submission = drafts.beginSend(for: conversation.binding) else { return }
        status = nil
        Task {
            let result = await Task.detached {
                Result { try conversation.send(submission.text) }
            }.value
            switch result {
            case .success:
                drafts.finishSend(submission, succeeded: true)
            case .failure(let error):
                drafts.finishSend(submission, succeeded: false)
                status = error.localizedDescription
            }
        }
    }
}
#else
@main enum Rat {
    static func main() { print("Rat requires macOS 14 or later.") }
}
#endif
