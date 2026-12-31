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
        let saved = OwnerLaunchSettings(agentExecutable: "/usr/bin/false", arguments: [], cwd: directory.path)
        let resolved = OwnerLaunchSettings.resolve(
            environment: ["RAT_OWNER_BINARY": "/usr/bin/true",
                           "RAT_ACP_COMMAND": "[\"/usr/bin/true\", \"--flag\"]",
                           "RAT_ACP_CWD": directory.path],
            saved: saved, bundledOwner: "/usr/bin/false")
        XCTAssertNotNil(resolved)
        // Environment wins, so the saved /bin/false agent is not used.
        XCTAssertEqual(resolved?.agent, ["/usr/bin/true", "--flag"])
    }

    func testResolveFallsBackToSavedSettingsAndBundledOwner() throws {
        let saved = OwnerLaunchSettings(agentExecutable: "/usr/bin/true", arguments: ["--flag"], cwd: directory.path)
        let resolved = OwnerLaunchSettings.resolve(environment: [:], saved: saved, bundledOwner: "/usr/bin/true")
        XCTAssertNotNil(resolved)
        XCTAssertEqual(resolved?.agent, ["/usr/bin/true", "--flag"])
        XCTAssertEqual(resolved?.cwd, directory.path)
    }

    func testResolveFallsBackToSavedSettingsWhenEnvironmentCommandIsInvalid() throws {
        let saved = OwnerLaunchSettings(agentExecutable: "/usr/bin/true", arguments: [], cwd: directory.path)
        let resolved = OwnerLaunchSettings.resolve(
            environment: ["RAT_ACP_COMMAND": "not json"], saved: saved, bundledOwner: "/usr/bin/true")
        XCTAssertNotNil(resolved)
        XCTAssertEqual(resolved?.agent, ["/usr/bin/true"])
    }

    func testResolveIsNilWithoutAgentOrWorkingDirectory() {
        XCTAssertNil(OwnerLaunchSettings.resolve(environment: [:], saved: nil, bundledOwner: "/usr/bin/true"))
        XCTAssertNil(OwnerLaunchSettings.resolve(
            environment: ["RAT_ACP_COMMAND": "[\"/usr/bin/true\"]"], saved: nil, bundledOwner: "/usr/bin/true"))
        XCTAssertNil(OwnerLaunchSettings.resolve(
            environment: ["RAT_ACP_COMMAND": "[\"/usr/bin/true\"]", "RAT_ACP_CWD": directory.path],
            saved: nil, bundledOwner: nil))
    }

    func testValidationErrorsAreReadable() {
        let settings = OwnerLaunchSettings(agentExecutable: "relative/agent", arguments: [], cwd: "/no/such/directory")
        XCTAssertEqual(settings.validationErrors(), [
            "The agent executable must be an absolute path.",
            "The working directory does not exist: /no/such/directory",
        ])
        XCTAssertTrue(OwnerLaunchSettings(agentExecutable: "/usr/bin/true", arguments: [], cwd: directory.path)
            .validationErrors().isEmpty)
    }

    func testSaveAndLoadRoundTrip() throws {
        let suite = "rat-launch-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let settings = OwnerLaunchSettings(agentExecutable: "/usr/bin/true", arguments: ["--flag"], cwd: directory.path)
        settings.save(to: defaults)
        XCTAssertEqual(OwnerLaunchSettings.load(from: defaults), settings)
    }
}
#endif
