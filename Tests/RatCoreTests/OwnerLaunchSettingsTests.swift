#if os(macOS)
import Foundation
import XCTest
@testable import RatCore

final class OwnerLaunchSettingsTests: XCTestCase {
    private var directory: URL!

    override func setUpWithError() throws {
        directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("rat-launch-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: directory)
    }

    func testBundledOwnerPathIsNextToTheExecutable() {
        XCTAssertEqual(
            OwnerLaunchSettings.bundledOwnerPath(executablePath: "/Applications/Rat.app/Contents/MacOS/Rat"),
            "/Applications/Rat.app/Contents/MacOS/rat-rex-owner")
    }

    func testResolveUsesEnvironmentOverSavedSettings() throws {
        let saved = OwnerLaunchSettings(agentExecutable: "/bin/false", arguments: [], cwd: directory.path)
        let resolved = OwnerLaunchSettings.resolve(
            environment: ["RAT_OWNER_BINARY": "/bin/true",
                           "RAT_ACP_COMMAND": "[\"/bin/true\", \"--flag\"]",
                           "RAT_ACP_CWD": directory.path],
            saved: saved, bundledOwner: "/bin/false")
        XCTAssertNotNil(resolved)
        // Environment wins, so the saved /bin/false agent is not used.
        XCTAssertEqual(resolved?.agent, ["/bin/true", "--flag"])
    }

    func testResolveFallsBackToSavedSettingsAndBundledOwner() throws {
        let saved = OwnerLaunchSettings(agentExecutable: "/bin/true", arguments: ["--flag"], cwd: directory.path)
        let resolved = OwnerLaunchSettings.resolve(environment: [:], saved: saved, bundledOwner: "/bin/true")
        XCTAssertNotNil(resolved)
        XCTAssertEqual(resolved?.agent, ["/bin/true", "--flag"])
        XCTAssertEqual(resolved?.cwd, directory.path)
    }

    func testResolveFallsBackToSavedSettingsWhenEnvironmentCommandIsInvalid() throws {
        let saved = OwnerLaunchSettings(agentExecutable: "/bin/true", arguments: [], cwd: directory.path)
        let resolved = OwnerLaunchSettings.resolve(
            environment: ["RAT_ACP_COMMAND": "not json"], saved: saved, bundledOwner: "/bin/true")
        XCTAssertNotNil(resolved)
        XCTAssertEqual(resolved?.agent, ["/bin/true"])
    }

    func testResolveIsNilWithoutAgentOrWorkingDirectory() {
        XCTAssertNil(OwnerLaunchSettings.resolve(environment: [:], saved: nil, bundledOwner: "/bin/true"))
        XCTAssertNil(OwnerLaunchSettings.resolve(
            environment: ["RAT_ACP_COMMAND": "[\"/bin/true\"]"], saved: nil, bundledOwner: "/bin/true"))
        XCTAssertNil(OwnerLaunchSettings.resolve(
            environment: ["RAT_ACP_COMMAND": "[\"/bin/true\"]", "RAT_ACP_CWD": directory.path],
            saved: nil, bundledOwner: nil))
    }

    func testValidationErrorsAreReadable() {
        let settings = OwnerLaunchSettings(agentExecutable: "relative/agent", arguments: [], cwd: "/no/such/directory")
        XCTAssertEqual(settings.validationErrors(), [
            "The agent executable must be an absolute path.",
            "The working directory does not exist: /no/such/directory",
        ])
        XCTAssertTrue(OwnerLaunchSettings(agentExecutable: "/bin/true", arguments: [], cwd: directory.path)
            .validationErrors().isEmpty)
    }

    func testSaveAndLoadRoundTrip() throws {
        let defaults = try XCTUnwrap(UserDefaults(suiteName: "rat-launch-\(UUID().uuidString)"))
        defer { defaults.removePersistentDomain(forName: defaults.persistentDomainName ?? \"\") }
        let settings = OwnerLaunchSettings(agentExecutable: "/bin/true", arguments: ["--flag"], cwd: directory.path)
        settings.save(to: defaults)
        XCTAssertEqual(OwnerLaunchSettings.load(from: defaults), settings)
    }
}
#endif
