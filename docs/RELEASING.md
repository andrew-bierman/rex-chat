# Releasing Rat

This runbook covers standalone Rat for macOS with Rex-owned ACP conversations. See the [go-live roadmap](ROADMAP.md) for the launch queue and the [release preflight](RELEASE-PREFLIGHT.md) for bundle checks.

## Publishing is automatic

Nobody edits a version number. When a merge to `main` contains a fix or a feature, and the Cross-OS, E2E, Installer, Rat Chat and Swift workflows pass on that commit, [version.yml](../.github/workflows/version.yml) tags the next version. It then starts [release.yml](../.github/workflows/release.yml), which builds, signs, notarizes and publishes the GitHub release, and the Rat Chat workflow, which keeps the macOS `rat-chat` binary as a run artifact. The Homebrew tap picks up the new release within about an hour. `scripts/install.sh` does not: it installs the version pinned in it until someone verifies a newer archive and [advances the pin](#installer-release-checks).

- A feature or a breaking change raises the minor number, and any other change that ships raises the patch. Merges with only docs, tests or CI commits release nothing. The commit subjects decide: see the [table](https://github.com/andrew-bierman/.github#versionyml).
- The version in `packages/rat-chat/package.json` and `scripts/Info.plist` reads `0.0.0` on branches, and the real number in the tag.
- To choose the next number yourself, raise `start` in [version.json](../.github/version.json) in a PR.
- If a workflow fails on `main`, rerun it and then rerun the Version job, or merge a fix: the next tag covers both merges.

## Candidate and evidence

| Gate | Evidence or next action |
| --- | --- |
| Source | `214b951b5b8017f8dd5c86927434ce31245652d0` (`origin/main` PR #42, tag `v0.1.0`) is the published and verified `v0.1.0` release commit, superseding `5ef3564` (#41) and stale tag target `ced227b` (#40). Its source bundle declares `0.1.0` build `1` with macOS 14 minimum. [Source plist](../scripts/Info.plist) |
| Hosted macOS | `.github/workflows/release.yml` run `48460046148` (job `148857829199`) on `v0.1.0` (`214b951b5b8017f8dd5c86927434ce31245652d0`) succeeded, signed with `Developer ID Application: Bierman Collective LLC (666HGMV2LU)`, notarized (`Accepted`), stapled, and published [GitHub Release `v0.1.0`](https://github.com/andrew-bierman/rex-chat/releases/tag/v0.1.0). |
| Linux checks | `scripts/test-setup.sh` passed in an offline sandbox with stubbed Apple tools. |
| Native package and UI | `v0.1.0` extracted `rat-rex-owner` passed `OwnerTests.testNativeOwnerLifecycle` (28.612s; 26/26 `swift test -j 3 -Xswiftc -warnings-as-errors`, 0 failures) on `macbook-pro`. Candidate `ca7899d1d4a6cb7562ba3f10f98808f67fb8a250` (`0.1.0` build `1`, `arm64`) also passed `./scripts/test-setup.sh`, `./scripts/smoke-packaged-hook.sh`, `./scripts/setup.sh --with-acp`, and `swift test -j 3 -Xswiftc -warnings-as-errors` (26/26, `OwnerTests.testNativeOwnerLifecycle` 21.635s, 0 failures) with bundled `rat-rex-owner` (`5a98ed68bea8f7b6ec0b6647cc6e6232ea7bcd95caf0f5d81d71bee219c178e1`) and `Rat` (`0e65823b69a2ead591f5848ced0491f41c57d821dbc8f88cb85a1fefe100c48d`). |
| Standalone UI E2E | Verified on `macbook-pro` (`macOS 27.2.1`, `BuildVersion 26B131`, `arm64`) against `ca7899d1d4a6cb7562ba3f10f98808f67fb8a250` using disposable `rex 1.0.1` (API revision `31`) and deterministic local ACP v1 Python fixture (`Python 3.15.2`, no external inference/credentials): all 6 flows passed (New Conversation & streaming, tool permission Reject & Approve, Stop & follow-up, Open in Rex focus, Quit/Reopen exact session persistence). See [ACP harness matrix](ACP-HARNESS-MATRIX.md#standalone-ratapp-ui-e2e-receipt). |
| Channel and architectures | Developer ID signed & notarized `Rat.zip` (`arm64` / macOS 27.2.1 `26B131` verified). |
| Distribution | Verified on `macbook-pro` (`macOS 27.2.1`, `BuildVersion 26B131`, `arm64`): `Rat.zip` (`2385686` bytes, SHA-256 `72fd7c342fa996acb0b8b0af349a7bc273e94105e3ef6d9b52a0cf93bae19b1e`) checksum OK; `codesign --verify --strict` (`rat-rex-owner`) & `--deep --strict` (`Rat.app`) passed; `xcrun stapler validate` (`The validate action worked!`); `spctl --assess --type execute --verbose=4` (`accepted`, `source=Notarized Developer ID`); first-launch `open` launched and quit cleanly without Gatekeeper rejection. |

## Installer release checks

Use the [one-line commands](../README.md#install-native-macos-app-macos-14-apple-silicon) or run one of these from the reviewed checkout with Rat closed.

```sh
scripts/install.sh
scripts/install.sh upgrade
scripts/install.sh rollback
scripts/install.sh uninstall
```

The installer targets native arm64 macOS with Apple command line tools. Before advancing the release URL and SHA-256 together in `scripts/install.sh`, independently verify the published ZIP, its checksum file, the signing team, bundle ID, architecture, staple and Gatekeeper as described below. Refresh the fixture digest in `scripts/test-install.sh` and run it on Linux and macOS. Keep unsupported architectures closed until their archives have separate receipts.

A changed release moves the verified current app to `~/Applications/.Rat-previous.app`. An identical upgrade preserves that backup. Rollback replaces the current app once. Uninstall removes both verified bundles. If an interrupted run leaves `~/Applications/.rat-install`, check for a live installer and recover any staged bundles before retrying. Never remove quarantine metadata.

On 2026-12-14 the published arm64 v0.1.0 ZIP above passed install, identical upgrade and uninstall on macOS 27.2.1 (26B131) with a disposable HOME. The installer verified the release digest, Developer ID, architecture, staple and Gatekeeper before installation. A disposable HOME alone cannot establish first launch in a fresh account.

[Clean-account first launch](https://github.com/andrew-bierman/rex-chat/actions/runs/49482050744/job/152327677966) passed on 2026-12-15 UTC with installer revision `a84bbc688e86d0d35bd1ecc91c065f5705535157` and the published v0.1.0 archive. The fresh GitHub-hosted arm64 macOS 15.8.3 (24H241) account had no Rat installation or support directory. Gatekeeper reported assessments enabled. After installation, Launch Services opened the exact installed bundle and AppKit reported that it finished launching without interaction. No Gatekeeper prompt required a response. This covers the command-line download path only.

## 1. Build and verify on a Mac

On an authorized Mac, select **Xcode → Settings → Locations → Command Line Tools** if the tools are missing or pointing at the wrong installation. Confirm the selected tools with `xcode-select -p` and record `sw_vers`, `uname -m`, `swift --version`, `rustc --version`, `rex --version`, and `python3 --version`. Use a fresh detached worktree from the private Rat repository. Replace the proposed SHA only when the candidate owner records the new selection and its checks.

Run each shell block on its own. A failed command stops that block and returns control to your shell. Continue only after the block succeeds.

```sh
(
  set -eu
  candidate=5ef35646f322f8c9f0eb748ba1134975f71aec36
  git fetch origin main
  git worktree add --detach ../rat-release "$candidate"
  cd ../rat-release
  checkout_sha=$(git rev-parse HEAD)
  test "$checkout_sha" = "$candidate"
  checkout_status=$(git status --porcelain)
  test -z "$checkout_status"
  printf 'Build checkout SHA: %s\n' "$checkout_sha"
  python=$(command -v python3)
  ./scripts/test-setup.sh
  ./scripts/smoke-packaged-hook.sh
  ./scripts/setup.sh --with-acp
  RAT_TEST_OWNER="$PWD/dist/Rat.app/Contents/MacOS/rat-rex-owner" \
  RAT_TEST_PYTHON="$python" \
  swift test -Xswiftc -warnings-as-errors
)
```

Run the hook smoke before the ACP build because it rebuilds the Swift-only bundle. Return the line showing `OwnerTests.testNativeOwnerLifecycle` executed and passed, plus the run’s test totals. The disposable fixture verifies exact Rex and ACP identity, approval and Stop, and rejects substituted or closed identities. A skipped fixture leaves this gate open. Inspect the newly built app and nested owner using the [preflight commands](RELEASE-PREFLIGHT.md#inspect-an-existing-local-build). Return the candidate SHA, host and toolchain versions, bundle version and build, architectures of both executables, both SHA-256 hashes, and the expected ad-hoc signature results.

## 2. Exercise the standalone product UI

The Mac UI verifier uses an agent-owned desktop and a disposable Rex server, with a fresh owner root and a trusted, versioned ACP harness. Point Rat at that server with `RAT_OWNER_REX_ENDPOINT` and `RAT_OWNER_ROOT`. Start with the [native ACP launcher and configuration](NATIVE-ACP.md#configure-new-conversation). Keep test messages harmless and use sanitized receipts.

1. Open Rat and choose **New Conversation**. Send a prompt and observe streaming before the turn completes.
2. Trigger a harmless tool permission. Reject once and confirm the action had no effect. Approve on a separate turn and confirm the expected effect. Press **Stop** during a turn, wait for **Stopped**, and send another prompt in the same session.
3. Choose **Open in Rex** and verify focus lands in the original session and block. Quit and reopen Rat, select the conversation from **Rex Conversations**, and confirm the same owner, ACP session, and prior context. The Rex terminal should survive quitting Rat.
4. Return the exact app commit, bundle hashes, harness name/version and inference mode, and per-flow results. Redact endpoints, credentials, and private transcript data. Repeat with an independently qualified harness before claiming its support.

Use the [ACP harness matrix](ACP-HARNESS-MATRIX.md#remaining-launch-evidence) to distinguish owner fixture evidence from the product UI and real inference evidence needed for the release claim.

## 3. Sign and notarize the Developer ID build

Andrew confirms the architectures, signing owner, and distribution destination. In the Apple Developer account, the authorized signer opens **Certificates, Identifiers & Profiles → Certificates** and selects the approved **Developer ID Application** certificate for the team. If the certificate or its private key is missing, Andrew or the team account holder supplies approved signing access before this step. Verify the usable identity with `security find-identity -v -p codesigning`. Use the team’s approved `notarytool` Keychain profile and record the team and profile reference with the receipt without exposing credentials.

For each selected architecture, run both blocks from the release checkout containing the verified ACP build (for example, `../rat-release` from step 1). Set `RAT_DEVELOPER_ID` and `RAT_NOTARY_PROFILE` to the approved identity and Keychain profile. Set `RAT_RELEASE_OUTPUT_DIR` to the absolute path of a new output directory per architecture, outside the release checkout. Set `RAT_NOTICE_DIR` to the absolute path of the prepared notice directory for that target. Verify that `lipo -archs` reports the declared architecture on both executables.

```sh
(
  set -eu
  : "${RAT_DEVELOPER_ID:?Select the approved Developer ID Application identity}"
  : "${RAT_NOTARY_PROFILE:?Select the approved notarization profile}"
  output=${RAT_RELEASE_OUTPUT_DIR:?Set the new absolute release output path}
  app="$PWD/dist/Rat.app"
  owner="$app/Contents/MacOS/rat-rex-owner"
  candidate=$(git rev-parse HEAD)
  mkdir "$output"
  codesign --force --options runtime --timestamp --sign "$RAT_DEVELOPER_ID" "$owner"
  codesign --force --options runtime --timestamp --sign "$RAT_DEVELOPER_ID" "$app"
  codesign --verify --strict "$owner"
  codesign --verify --deep --strict "$app"
  codesign -dv --verbose=4 "$owner"
  codesign -dv --verbose=4 "$app"
  ditto -c -k --keepParent "$app" "$output/Rat-notary.zip"
  xcrun notarytool submit "$output/Rat-notary.zip" --keychain-profile "$RAT_NOTARY_PROFILE" \
    --wait --output-format plist > "$output/Rat-notary.plist"
  notary_status=$(plutil -extract status raw -o - "$output/Rat-notary.plist")
  printf 'Notarization status: %s\n' "$notary_status"
  test "$notary_status" = Accepted
  printf '%s\n' "$candidate" > "$output/Rat-candidate.sha"
)
```

Keep `Rat-notary.plist` and `Rat-candidate.sha` with the signing receipt, along with the signing identity and bundle versions. Proceed to the next block after Apple returns `Accepted`. If Apple rejects the submission, use the ID in `Rat-notary.plist` to retrieve diagnostics with `xcrun notarytool log <submission-id> --keychain-profile "$RAT_NOTARY_PROFILE"` and resolve the findings before submitting a new archive. [Apple notarization workflow](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow)

```sh
(
  set -eu
  : "${RAT_NOTICE_DIR:?Prepare the applicable release notices}"
  output=${RAT_RELEASE_OUTPUT_DIR:?Use the same absolute release output path}
  app="$PWD/dist/Rat.app"
  candidate=$(git rev-parse HEAD)
  receipt_candidate=$(cat "$output/Rat-candidate.sha")
  test "$candidate" = "$receipt_candidate"
  notary_status=$(plutil -extract status raw -o - "$output/Rat-notary.plist")
  test "$notary_status" = Accepted
  xcrun stapler staple "$app"
  xcrun stapler validate "$app"
  cd "$output"
  mkdir rat-distribution
  ditto "$app" rat-distribution/Rat.app
  ditto "$RAT_NOTICE_DIR" rat-distribution/Notices
  ditto -c -k rat-distribution Rat.zip
  shasum -a 256 Rat.zip > Rat.zip.sha256
)
```

Include the applicable texts and notices from the [third-party inventory](THIRD-PARTY.md) with the production archive. Record the final archive size and checksum and the signed executable hashes.

## 4. Verify the final archive on a clean Mac

Transfer the final ZIP and checksum via the approved distribution route. Put the downloaded ZIP and checksum together, then run the checks on a clean Mac with its normal Gatekeeper settings and download quarantine intact. Set `RAT_CANDIDATE_SHA` to the full SHA in `Rat-candidate.sha` from the trusted signing receipt. Set `RAT_CANDIDATE_CHECKOUT` to the absolute path of a clean worktree of that candidate for the final Swift fixture.

```sh
(
  set -eu
  : "${RAT_CANDIDATE_SHA:?Use the full SHA from the signing receipt}"
  : "${RAT_CANDIDATE_CHECKOUT:?Set the absolute fixture checkout path}"
  shasum -a 256 -c Rat.zip.sha256
  mkdir rat-verified
  ditto -x -k Rat.zip rat-verified
  app="$PWD/rat-verified/Rat.app"
  owner="$app/Contents/MacOS/rat-rex-owner"
  codesign --verify --strict "$owner"
  codesign --verify --deep --strict "$app"
  xcrun stapler validate "$app"
  spctl --assess --type execute --verbose=4 "$app"
  cd "$RAT_CANDIDATE_CHECKOUT"
  checkout_sha=$(git rev-parse HEAD)
  test "$checkout_sha" = "$RAT_CANDIDATE_SHA"
  checkout_status=$(git status --porcelain)
  test -z "$checkout_status"
  printf 'Clean fixture checkout SHA: %s\n' "$checkout_sha"
  python=$(command -v python3)
  open "$app"
  RAT_TEST_OWNER="$owner" RAT_TEST_PYTHON="$python" \
  swift test -Xswiftc -warnings-as-errors
)
```

Run the fixture from a clean checkout of the same candidate. Return matching checksums, signature and staple passes, an accepted Gatekeeper assessment, first launch, and the passing native lifecycle test with the extracted owner. Match the release tag and notes to the tested commit and return the receipt for each architecture. Andrew approves the destination and any public source, license, or distribution change before publishing.

## If Andrew selects TestFlight

The current shell build supports the Developer ID path. A TestFlight choice requires an approved Xcode archive target, signing and entitlements, an App Store Connect app record matching the bundle ID, a build number and a tester group. Andrew or the authorized account owner creates or confirms the app record in **App Store Connect → Apps**, then selects the approved team and signing settings in Xcode. After the archive target is available, choose **Product → Archive**, then **Distribute App** in Organizer. Use **TestFlight & App Store** or **TestFlight Internal Only** as appropriate, then upload under the selected team. In **App Store Connect → Apps → Rat → TestFlight**, wait for processing and add the build to the approved tester group after any required review. Return the processed build ID, tester group, and tester install and smoke receipt tied to the source commit. [Apple’s Xcode distribution guide](https://developer.apple.com/documentation/xcode/distributing-your-app-for-beta-testing-and-releases)

## Roadmap merge handoff

The publish stage opens the private documentation PR. Andrew, or a Rat maintainer with explicit merge authorization, checks the current PR head, review approval and the applicable CI results before merging. Record the canonical merged PR URL and [the lessons link](../AGENTS.md#rat-release-evidence) on the original roadmap bead `rat-kkj4`. The documentation merge and the tested app release each need their own receipt.
