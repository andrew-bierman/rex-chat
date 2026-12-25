#if os(macOS)
import Darwin
import Foundation

public struct OwnerLocation: Codable, Hashable, Sendable {
    public let endpoint: String
    public let hostID: String
    public let sessionID: String
    public let blockID: String

    private enum CodingKeys: String, CodingKey {
        case endpoint
        case hostID = "host_id"
        case sessionID = "session_id"
        case blockID = "block_id"
    }
}

public struct OwnerIdentity: Hashable, Sendable {
    public let directory: String
    public let location: OwnerLocation
    public let acpSessionID: String
    public var name: String { URL(fileURLWithPath: directory).lastPathComponent }
}

public struct OwnerReplay: Sendable {
    public let cursor: Int
    public let turns: [Turn]
    public let capabilities: OwnerPromptCapabilities?
}

public struct OwnerLaunch: Sendable {
    fileprivate let owner: String
    fileprivate let agent: [String]
    fileprivate let cwd: String

    public init(owner: String, agent: [String], cwd: String) throws {
        let files = FileManager.default
        guard owner.hasPrefix("/"), files.isExecutableFile(atPath: owner),
              let executable = agent.first, executable.hasPrefix("/"), files.isExecutableFile(atPath: executable),
              cwd.hasPrefix("/"), (try? URL(fileURLWithPath: cwd).resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true,
              ([owner, cwd] + agent).allSatisfy({ !$0.utf8.contains(0) }) else {
            throw OwnerError.configuration
        }
        self.owner = owner
        self.agent = agent
        self.cwd = cwd
    }
}

public enum OwnerError: LocalizedError {
    case configuration, unavailable, mismatch, invalidReply, rejected, invalidPrompt
    case cancelled, expiredTurn, interactionsUnavailable
    case invalidAttachment, promptImagesUnavailable, embeddedContextUnavailable

    public var errorDescription: String? {
        switch self {
        case .configuration: return "Check Rat’s local Rex and ACP launch configuration."
        case .unavailable: return "The Rex owner is unavailable. Check the original Rex session."
        case .mismatch: return "The Rex owner no longer matches this conversation."
        case .invalidReply: return "The Rex owner returned an invalid response."
        case .rejected: return "The Rex owner could not complete the request. Check the session in Rex."
        case .cancelled: return "Stopped."
        case .expiredTurn: return "The live turn has changed."
        case .interactionsUnavailable: return "Live controls are unavailable. Continue in the original Rex pane."
        case .invalidPrompt: return "Enter a message or add an attachment. The total request must fit the owner’s size limit."
        case .invalidAttachment: return "The owner rejected the attachment format, size, or path."
        case .promptImagesUnavailable: return "The agent does not support prompt images."
        case .embeddedContextUnavailable: return "The agent does not support embedded file context."
        }
    }
}

/// A presenter for the reviewed Rust owner's local, one-request-per-connection protocol.
public struct OwnerClient: Sendable {
    private let rex: URL
    private let endpoint: String
    private let root: URL
    private static let systemPath = "/usr/bin:/bin:/usr/sbin:/sbin"

    public init(rex: URL, endpoint: String, root: URL) throws {
        guard Self.isLocalEndpoint(endpoint), root.isFileURL, root.path.hasPrefix("/"),
              rex.isFileURL, rex.path.hasPrefix("/"), rex.lastPathComponent == "rex",
              !rex.deletingLastPathComponent().path.contains(":") else { throw OwnerError.configuration }
        self.rex = rex
        self.endpoint = endpoint
        self.root = root
    }

    public func discover() async throws -> [OwnerIdentity] {
        try await Task.detached(priority: .utility) {
            let host = try verifiedHost()
            if !FileManager.default.fileExists(atPath: root.path) { return [] }
            try OwnerSocket.requirePrivateDirectory(root.path)
            return try FileManager.default.contentsOfDirectory(atPath: root.path).sorted().compactMap { name in
                try? resolve(name, host: host).identity
            }
        }.value
    }

    /// Creates one Rex session, then attaches only to the owner in its returned block.
    public func create(_ launch: OwnerLaunch) async throws -> OwnerIdentity {
        try await Task.detached(priority: .userInitiated) {
            let host = try verifiedHost()
            if !FileManager.default.fileExists(atPath: root.path) {
                try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true,
                                                        attributes: [.posixPermissions: 0o700])
            }
            let name = String(UUID().uuidString.prefix(12)).lowercased()
            let directory = try ownerDirectory(name, mustExist: false)
            try OwnerSocket.checkPathLength(directory + "/sock")
            guard mkdir(directory, 0o700) == 0 else { throw OwnerError.configuration }
            let path = rex.deletingLastPathComponent().path + ":" + Self.systemPath
            let created: Created = try decode(rexCommand([
                "new", "Rat", "--json", "--shell=none", "--keep-open", "-c", launch.cwd, "--",
                "/usr/bin/env", "PATH=\(path)", "REX_SERVER=\(endpoint)", launch.owner, directory, "create"
            ] + launch.agent))
            let blocks = created.initialWindows.flatMap(\.blockIds)
            guard blocks.count == 1 else { throw OwnerError.invalidReply }
            for _ in 0..<40 {
                if let socket = try? OwnerSocket(directory: directory) {
                    let identity = try identify(name, socket: socket, host: host).identity
                    guard identity.location.sessionID == created.sessionId,
                          identity.location.blockID == blocks[0] else { throw OwnerError.mismatch }
                    try verifyBlock(identity.location)
                    return identity
                }
                try await Task.sleep(for: .milliseconds(100))
            }
            throw OwnerError.unavailable
        }.value
    }

    public func replay(_ identity: OwnerIdentity, cursor: Int) async throws -> OwnerReplay {
        try await Self.performBlocking {
            guard cursor >= 0 else { throw OwnerError.invalidReply }
            let owner = try verifiedOwner(identity)
            let supportsRich = owner.capabilities != nil
            var next = cursor
            var turns: [Turn] = []
            while true {
                let page: Page = try owner.socket.request(Request(op: "replay", cursor: next,
                                                                  rich: supportsRich ? true : nil,
                                                                  limit: supportsRich ? 24 : nil))
                guard page.cursor >= next, page.cursor - next == page.turns.count,
                      page.cursor <= Int.max / 2,
                      page.more != true || page.cursor > next else { throw OwnerError.invalidReply }
                for (index, turn) in page.turns.enumerated() {
                    let id = 2 * (next + index)
                    let prompt = turn.content?.prompt.map { OwnerContentEntry(source: "prompt", content: $0) }
                    turns.append(Turn(id: id, role: "user", text: turn.prompt, content: prompt))
                    turns.append(Turn(id: id + 1, role: "assistant", text: turn.reply, content: turn.content?.reply))
                }
                next = page.cursor
                if page.more != true {
                    return OwnerReplay(cursor: next, turns: turns, capabilities: owner.capabilities)
                }
            }
        }
    }

    public func promptCapabilities(for identity: OwnerIdentity) async throws -> OwnerPromptCapabilities? {
        try await Self.performBlocking {
            try verifiedOwner(identity).capabilities
        }
    }

    public func submit(_ text: String, attachments: [OwnerAttachment] = [], to identity: OwnerIdentity) async throws -> Int {
        try await Self.performBlocking {
            guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !attachments.isEmpty else {
                throw OwnerError.invalidPrompt
            }
            let request = Request(op: "submit", text: text, attachments: attachments.isEmpty ? nil : attachments)
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.withoutEscapingSlashes]
            let data = try encoder.encode(request)
            let limit = attachments.isEmpty ? 64 * 1024 : 2 * 1024 * 1024
            guard data.count <= limit else { throw OwnerError.invalidPrompt }
            let socket = try verifiedOwner(identity).socket
            // The owner replies only after the turn ends and is journaled, however long
            // that takes. Zero disables the read timeout; the owner exiting still ends the read.
            let receipt: Receipt = try socket.exchange(data, replySeconds: 0)
            guard receipt.cursor > 0 else { throw OwnerError.invalidReply }
            return receipt.cursor
        }
    }

    public func events(_ identity: OwnerIdentity, turnID: String? = nil, cursor: Int = 0) async throws -> OwnerTurnPage? {
        try await Self.performBlocking {
            let socket = try verifiedOwner(identity).socket
            let request = Request(op: "events", cursor: cursor, turnID: turnID)
            let reply: Events
            do {
                reply = try socket.request(request)
            } catch OwnerError.expiredTurn where turnID != nil {
                let latest: Events = try socket.request(Request(op: "events", cursor: 0))
                return latest.turn
            }
            return reply.turn
        }
    }

    public func select(_ option: OwnerPermission.Option, permission: OwnerPermission,
                       turnID: String, for identity: OwnerIdentity) async throws {
        guard permission.options.contains(where: { $0.id == option.id }) else { throw OwnerError.rejected }
        try await queue(Request(op: "select_permission", turnID: turnID,
                                permissionID: permission.id, optionID: option.id), for: identity)
    }

    public func stop(turnID: String, for identity: OwnerIdentity) async throws {
        try await queue(Request(op: "stop", turnID: turnID), for: identity)
    }

    private func queue(_ request: Request, for identity: OwnerIdentity) async throws {
        try await Self.performBlocking {
            let ack: Queued = try verifiedOwner(identity).socket.request(request)
            guard ack.queued else { throw OwnerError.invalidReply }
        }
    }

    // Blocking socket reads must leave Swift's cooperative executor available for live controls.
    private static func performBlocking<T: Sendable>(_ work: @escaping @Sendable () throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                continuation.resume(with: Result(catching: work))
            }
        }
    }

    public func focus(_ identity: OwnerIdentity) async throws {
        try await Task.detached(priority: .userInitiated) {
            _ = try verifiedOwner(identity).socket
            _ = try rexCommand(["focus", "-s", identity.location.sessionID, identity.location.blockID])
        }.value
    }

    static func isLocalEndpoint(_ endpoint: String) -> Bool {
        guard endpoint.hasPrefix("unix:///"), let url = URLComponents(string: endpoint),
              url.scheme == "unix", url.host == "", url.path.hasPrefix("/"), url.path != "/",
              !url.path.utf8.contains(0), url.query == nil, url.fragment == nil else { return false }
        return true
    }

    private func verifiedHost() throws -> String {
        guard let path = URLComponents(string: endpoint)?.path else { throw OwnerError.configuration }
        _ = try OwnerSocket.stamp(path)
        let server: Server = try decode(rexCommand(["whoami", "--json"]))
        guard server.endpoint == endpoint, !server.hostId.isEmpty else { throw OwnerError.mismatch }
        return server.hostId
    }

    private func verifyBlock(_ location: OwnerLocation) throws {
        _ = try rexCommand(["block", "inspect", "-s", location.sessionID, location.blockID, "--json"])
    }

    private func verifiedOwner(_ identity: OwnerIdentity) throws -> ResolvedOwner {
        let host = try verifiedHost()
        guard host == identity.location.hostID, endpoint == identity.location.endpoint else {
            throw OwnerError.mismatch
        }
        guard identity.directory == (try ownerDirectory(identity.name)) else { throw OwnerError.mismatch }
        let resolved = try resolve(identity.name, host: host)
        guard resolved.identity == identity else { throw OwnerError.mismatch }
        return resolved
    }

    private struct ResolvedOwner {
        let identity: OwnerIdentity
        let socket: OwnerSocket
        let capabilities: OwnerPromptCapabilities?
    }

    private func resolve(_ name: String, host: String) throws -> ResolvedOwner {
        let socket = try OwnerSocket(directory: ownerDirectory(name))
        let owner = try identify(name, socket: socket, host: host)
        try verifyBlock(owner.identity.location)
        return owner
    }

    private func identify(_ name: String, socket: OwnerSocket, host: String) throws -> ResolvedOwner {
        let live: Discovery = try socket.request(Request(op: "discover"))
        guard live.version == 1, live.rex.endpoint == endpoint, live.rex.hostID == host,
              Self.isID(live.rex.sessionID, prefix: "session:"), Self.isID(live.rex.blockID, prefix: "block:"),
              !live.acpSessionID.isEmpty else { throw OwnerError.mismatch }
        let identity = OwnerIdentity(directory: root.appendingPathComponent(name).path,
                                     location: live.rex, acpSessionID: live.acpSessionID)
        return ResolvedOwner(identity: identity, socket: socket, capabilities: live.capabilities)
    }

    private static func isID(_ id: String, prefix: String) -> Bool {
        id.hasPrefix(prefix) && id.count > prefix.count &&
            id.dropFirst(prefix.count).utf8.allSatisfy {
                (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45
            }
    }

    private func ownerDirectory(_ name: String, mustExist: Bool = true) throws -> String {
        guard !name.isEmpty, name != ".", name != "..", !name.contains("/"), !name.utf8.contains(0)
        else { throw OwnerError.mismatch }
        try OwnerSocket.requirePrivateDirectory(root.path)
        let path = root.appendingPathComponent(name).path
        if mustExist { try OwnerSocket.requirePrivateDirectory(path) }
        return path
    }

    private func rexCommand(_ arguments: [String]) throws -> Data {
        do {
            return try Rex.run(
                rex, arguments: ["--autostart=false", "--timeout", "3s", "-S", endpoint] + arguments,
                environment: ["HOME": FileManager.default.homeDirectoryForCurrentUser.path, "PATH": Self.systemPath]
            )
        } catch {
            throw OwnerError.unavailable
        }
    }

    private func decode<T: Decodable>(_ data: Data) throws -> T {
        do {
            let decoder = JSONDecoder()
            decoder.keyDecodingStrategy = .convertFromSnakeCase
            return try decoder.decode(T.self, from: data)
        } catch { throw OwnerError.invalidReply }
    }

    private struct Server: Decodable { let endpoint: String; let hostId: String }
    private struct Created: Decodable {
        struct Window: Decodable { let blockIds: [String] }
        let sessionId: String
        let initialWindows: [Window]
    }
    private struct Discovery: Decodable {
        let version: Int
        let rex: OwnerLocation
        let acpSessionID: String
        let capabilities: OwnerPromptCapabilities?

        enum CodingKeys: String, CodingKey {
            case version, rex
            case acpSessionID = "acp_session_id"
            case capabilities = "prompt_capabilities"
        }
    }
    private struct Request: Encodable {
        let op: String
        var cursor: Int? = nil
        var text: String? = nil
        var attachments: [OwnerAttachment]? = nil
        var rich: Bool? = nil
        var limit: Int? = nil
        var turnID: String? = nil
        var permissionID: UInt64? = nil
        var optionID: String? = nil

        enum CodingKeys: String, CodingKey {
            case op, cursor, text, attachments, rich, limit
            case turnID = "turn_id"
            case permissionID = "permission_id"
            case optionID = "option_id"
        }
    }
    private struct Events: Decodable { let turn: OwnerTurnPage? }
    private struct Queued: Decodable { let queued: Bool }
    private struct Receipt: Decodable { let cursor: Int }
    private struct Page: Decodable {
        struct Pair: Decodable {
            struct Content: Decodable {
                let prompt: [OwnerContent]
                let reply: [OwnerContentEntry]
            }
            let prompt: String
            let reply: String
            let content: Content?
        }
        let cursor: Int
        let turns: [Pair]
        let more: Bool?
    }
}
#endif
