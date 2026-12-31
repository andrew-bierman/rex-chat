#if os(macOS)
import Foundation

/// Agent and working-directory settings saved in `UserDefaults` for Finder launches,
/// where no `RAT_*` environment variables are set.
public struct OwnerLaunchSettings: Sendable, Equatable {
    public let agentExecutable: String
    public let arguments: [String]
    public let cwd: String

    public init(agentExecutable: String, arguments: [String], cwd: String) {
        self.agentExecutable = agentExecutable
        self.arguments = arguments
        self.cwd = cwd
    }

    /// The full agent command: executable followed by its arguments.
    public var agent: [String] { [agentExecutable] + arguments }

    public static let agentExecutableKey = "RatACP.agentExecutable"
    public static let argumentsKey = "RatACP.arguments"
    public static let cwdKey = "RatACP.cwd"

    public static func load(from defaults: UserDefaults = .standard) -> Self? {
        guard let executable = defaults.string(forKey: agentExecutableKey),
              let cwd = defaults.string(forKey: cwdKey) else { return nil }
        return Self(agentExecutable: executable,
                    arguments: defaults.stringArray(forKey: argumentsKey) ?? [],
                    cwd: cwd)
    }

    public func save(to defaults: UserDefaults = .standard) {
        defaults.set(agentExecutable, forKey: Self.agentExecutableKey)
        defaults.set(arguments, forKey: Self.argumentsKey)
        defaults.set(cwd, forKey: Self.cwdKey)
    }

    /// Readable problems with the agent command or working directory. Mirrors the
    /// checks `OwnerLaunch` performs, so the settings sheet can explain a
    /// rejection instead of only reporting `OwnerError.configuration`.
    public func validationErrors() -> [String] {
        var errors: [String] = []
        if agentExecutable.isEmpty {
            errors.append("Choose an ACP agent executable.")
        } else if !agentExecutable.hasPrefix("/") {
            errors.append("The agent executable must be an absolute path.")
        } else if !FileManager.default.isExecutableFile(atPath: agentExecutable) {
            errors.append("The agent executable is not an executable file: \(agentExecutable)")
        }
        if arguments.contains(where: { $0.utf8.contains(0) }) {
            errors.append("Arguments must not contain null bytes.")
        }
        if cwd.isEmpty {
            errors.append("Choose a working directory.")
        } else if !cwd.hasPrefix("/") {
            errors.append("The working directory must be an absolute path.")
        } else if (try? URL(fileURLWithPath: cwd).resourceValues(forKeys: [.isDirectoryKey]).isDirectory) != true {
            errors.append("The working directory does not exist: \(cwd)")
        }
        if cwd.utf8.contains(0) {
            errors.append("The working directory must not contain null bytes.")
        }
        return errors
    }

    /// Settings to prefill the sheet with: saved values first, then the
    /// environment, then blanks.
    public static func prefill(environment: [String: String], saved: Self?) -> Self {
        if let saved { return saved }
        var executable = ""
        var arguments: [String] = []
        if let raw = environment["RAT_ACP_COMMAND"],
           let decoded = try? JSONDecoder().decode([String].self, from: Data(raw.utf8)),
           let first = decoded.first {
            executable = first
            arguments = Array(decoded.dropFirst())
        }
        return Self(agentExecutable: executable, arguments: arguments,
                    cwd: environment["RAT_ACP_CWD"] ?? "")
    }

    /// The owner bundled next to the app executable, e.g.
    /// `Contents/MacOS/rat-rex-owner` beside `Contents/MacOS/Rat`.
    public static func bundledOwnerPath(executablePath: String) -> String {
        URL(fileURLWithPath: executablePath).deletingLastPathComponent()
            .appendingPathComponent("rat-rex-owner").path
    }

    /// Resolves a launch, in precedence order: environment variables, then saved
    /// settings, then the bundled owner. Returns `nil` when anything needed is
    /// missing or fails `OwnerLaunch` validation, so the caller can ask.
    public static func resolve(environment: [String: String], saved: Self?,
                               bundledOwner: String?) -> OwnerLaunch? {
        let owner = nonEmpty(environment["RAT_OWNER_BINARY"]) ?? bundledOwner
        guard let owner else { return nil }
        let agent: [String]
        if let raw = environment["RAT_ACP_COMMAND"],
           let decoded = try? JSONDecoder().decode([String].self, from: Data(raw.utf8)),
           !decoded.isEmpty {
            agent = decoded
        } else if let saved {
            agent = saved.agent
        } else {
            return nil
        }
        let cwd = nonEmpty(environment["RAT_ACP_CWD"]) ?? saved?.cwd
        guard let cwd else { return nil }
        return try? OwnerLaunch(owner: owner, agent: agent, cwd: cwd)
    }

    private static func nonEmpty(_ value: String?) -> String? {
        guard let value, !value.isEmpty else { return nil }
        return value
    }
}
#endif
