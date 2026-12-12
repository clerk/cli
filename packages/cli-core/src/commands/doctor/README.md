# Doctor Command

Runs a series of diagnostic checks on your Clerk CLI setup and reports
the status of each check. The command is read-only and never modifies
any state (unless `--fix` is used).

## Usage

```sh
clerk doctor             # Run all checks
clerk doctor --verbose   # Show detailed output
clerk doctor --json      # Output results as JSON
clerk doctor --spotlight # Only show warnings and failures
clerk doctor --fix       # Offer to auto-fix issues
```

## Options

| Flag                                | Description                                                                           |
| ----------------------------------- | ------------------------------------------------------------------------------------- |
| `--verbose`                         | Show detailed diagnostic info for each check                                          |
| `--json`                            | Output results as machine-readable JSON                                               |
| `--spotlight`                       | Only show warnings and failures (hide passing checks)                                 |
| `--fix`                             | Offer to auto-fix issues with known remedies                                          |
| `--xcode-project <path>`            | Xcode project or workspace to check; also selects the iOS checks                      |
| `--xcode-target <name-or-id>`       | Xcode app target to check                                                             |
| `--xcode-configuration <name>`      | Xcode build configuration to check                                                    |
| `--app-id-prefix <prefix>`          | Apple App ID Prefix to check the native registration against, such as a legacy prefix |
| `--android-module <path>`           | Android application module to check; also selects the Android checks                  |
| `--android-package <id>`            | Installed `applicationId` to check, including any variant suffix                      |
| `--android-fingerprint <sha256...>` | Signing certificate fingerprints to check against the registration                    |

## Checks

| Check                 | Category       | What it verifies                                                                                                                                                                                                                                                                                       |
| --------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Account credentials   | Authentication | Credential store has a session or a Platform API key is configured                                                                                                                                                                                                                                     |
| Token validity        | Authentication | OAuth access is verified through `/oauth/userinfo` or an account-scoped application-list fallback; Platform API-key access uses the same read-only application-list request                                                                                                                            |
| Project linkage       | Project        | Current directory is linked to a Clerk app                                                                                                                                                                                                                                                             |
| Linked application    | Project        | Linked application ID is accessible via the API                                                                                                                                                                                                                                                        |
| Instances             | Project        | Configured dev/prod instance IDs match the application's instances                                                                                                                                                                                                                                     |
| Environment variables | Environment    | .env.local or .env has Clerk keys                                                                                                                                                                                                                                                                      |
| Pinned JWT key        | Environment    | When a `*CLERK_JWT_KEY` is set (env file or environment), the installed `@clerk/backend` is 3.36.0+ (Core 3) or 2.35.0+ (Core 2), which verify tokens from 3072-bit signing keys. Warns otherwise, or when the version can't be found (skipped without a `package.json`); key values are never printed |
| CLI configuration     | Configuration  | CLI config file exists and parses                                                                                                                                                                                                                                                                      |
| Shell completion      | Configuration  | Shell autocompletion is installed for the detected shell                                                                                                                                                                                                                                               |
| MCP server            | Integration    | If a Clerk MCP entry is installed, every distinct configured server answers the `initialize` handshake; warns on an unreadable client config (skipped when nothing is installed; warns, never fails)                                                                                                   |

### Accountless applications

The Authentication token, Token validity, and Project linkage checks resolve
the same accountless fallback the rest of the CLI uses (`lib/keyless-target.ts`):
a project with no account session and no linked profile, but a `sk_...` key
on disk (or in `CLERK_SECRET_KEY`/framework env var), is running on an
**unclaimed accountless application** — a legitimate, healthy state, not a broken
one.

- No token, accountless key present → **pass**, naming the instance. The claim
  hint depends on where the app came from: with a `.clerk/keyless.json`
  breadcrumb (left by `clerk init`) it says `clerk auth login` claims it;
  without one — an SDK-minted `.clerk/.tmp/keyless.json`, or a hand-copied
  `CLERK_SECRET_KEY` — it says to claim from the Clerk Dashboard instead,
  because `clerk auth login` only auto-claims apps `clerk init` created.
- Stored session expired, accountless key present → **warn** (not fail): the
  accountless key still works, logging in again is optional.
- Signed in (has account credentials) but this directory isn't linked, accountless
  key present → **warn**: the account could reach the fuller configuration by
  running `clerk link`, so that's called out unlike the fully unclaimed case.
- No token **and** no accountless key found anywhere → still **fail**. Accountless
  only changes the outcome when there's actually a secret key to fall back to.

The Linked application and Instances checks are account-only (the Platform
API application/instance-list concepts have no accountless equivalent), so they
continue to skip for an accountless project — the skip reason names the accountless
application instead of reading like a problem.

### iOS and macOS projects

When the directory is an Xcode project (or an `--xcode-*` or `--app-id-prefix` flag is given), doctor
skips the env-file check, since native apps configure Clerk in Swift, and adds
read-only checks from the same engine as `clerk init`: configuration coverage,
SDK linkage and version, capabilities, Native API, registration, and the Apple
connection. It never edits the project, resolves packages, or writes to Clerk.
Without Xcode (another OS, or a Mac with only the Command Line Tools) these checks become one warning and the env-file check stays, matching `clerk init`'s fallback. If Clerk can't
be reached, the local checks still run and a warning says so.

A Multiplatform target (one whose `SUPPORTED_PLATFORMS` lists both iOS and macOS, whether its `SDKROOT` is `auto` or a single SDK) is checked for iOS and for macOS in each inspected configuration, and each per-build check names its configuration and platform, such as `Apple entitlement: Debug (macOS)` or `Production associated domain: Release (macOS)`. Platforms Clerk doesn't set up, such as visionOS, are named in `Xcode configuration coverage`, which then warns, and aren't checked. A Personal Team is judged per platform: when `DEVELOPMENT_TEAM[sdk=macosx*]` gives one platform a team Xcode lists as paid, that platform's build is checked as a paid team's, and the `Personal Team` check names the platform the Personal Team signs.

When the App ID Prefix of the app's Clerk registration differs from the signing team (for example after the app moved to another Apple team), an `App ID Prefix` check warns that passkeys and password AutoFill (and device attestation, where used) fail if the registration differs from the App ID's actual prefix in Apple Developer, and the production check doesn't treat that prefix as confirmed (for a Mac app it checks production against the signing team, the only prefix a Mac App ID can have). When no development prefix is carried over, a `Production App ID Prefix` check warns in the same way if production's own registration differs from the team signing the release build; otherwise a production registration with another prefix is reported as a conflict under `Production native registration`. For an iOS App ID that really uses a legacy prefix, `--app-id-prefix <prefix>` confirms it, as it does for `clerk init`; a Mac App ID can't have one, so on macOS the flag doesn't clear the warning.

`clerk init` sets up only the development instance, so doctor also checks the
non-Debug configurations it inspected (Release by default) against the
production instance. Each warning carries its own remedy rather than pointing
back at `clerk init`:

| Check                                 | Passes when                                                                                                                                                                                               |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Production native registration        | Release's Bundle ID is registered on production with the app's App ID Prefix, and Native API is enabled there                                                                                             |
| Production App ID Prefix              | Reported only as a warning, when production's registration uses a prefix other than the release build's signing team                                                                                      |
| Production associated domain: Release | The entitlements file Release signs with (resolved by Xcode, including `[sdk=…]` conditions) lists `webcredentials:<production Frontend API host>`, with `$(…)` build settings expanded as Xcode signs it |
| Production publishable key: Release   | Release passes the production instance's publishable key to `Clerk.configure`                                                                                                                             |

The publishable key is read without building, and only when the argument to
`Clerk.configure` is a string literal or an Info.plist read
(`Bundle.main.object(forInfoDictionaryKey:)` or `infoDictionary[…]`) whose
entry is a literal or a `$(BUILD_SETTING)`, so xcconfig values per
configuration count. Only the selected target's Swift files count (its
compile-sources files and synchronized folders less their membership
exceptions, or its `target-membership` entries in a `.xcproj`), less the
configuration's `EXCLUDED_SOURCE_FILE_NAMES`. Anything else is reported as
"Not verified" with the reason: a constant, a call inside `#if`, a fallback
(`?? "pk_…"`), the environment, a bundled file, a build script, or CI. Keys are compared, never printed.

Without a production instance these become one passing note, since production
is optional (the Instances check already mentions it). Selecting only Debug with
`--xcode-configuration Debug` skips them the same way. Without the flag, doctor inspects only configurations named Debug and Release, so when a target's release configuration has another name (such as Production), it warns that nothing was checked and names the configuration to pass.

### Android projects

When the directory is an Android project (an `AndroidManifest.xml` at `app/src/main/` or
`src/main/`, or an `--android-*` flag is given), doctor skips the env-file check, since
native apps configure Clerk in Kotlin, and adds read-only checks from the same engine as
`clerk init` (see [Android (Kotlin)](../init/README.md#android-kotlin)). It never edits the
project, runs Gradle, or writes to Clerk; `keytool` is the only tool it runs, to read the
debug certificate. The local checks never block on what setup would refuse to edit: a Kotlin
version the SDK can't be consumed by is a failing check, not an error. If Clerk can't be
reached, the local checks still run and a warning says so. A layout the engine doesn't read
(no module applying `com.android.application` directly, a stale Clerk entry in the version
catalog, and the others `clerk init` refuses) is one failing `Android project` check that
gives the reason and points at `clerk init`'s manual steps; `--android-module` is suggested
only when the project couldn't be found or there are several modules to choose from. Each
failing check carries its own remedy:

| Check                       | Passes when                                                                                                                                                                                                                                                                                                               |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Android module coverage     | Always; names the build script, manifest, and `applicationId` inspected (the debug variant's when a suffix applies). Other modules, variants, and signing remain unverified                                                                                                                                               |
| SDK dependency              | `com.clerk:clerk-android-api` or `clerk-android-ui` is declared, directly or through the version catalog                                                                                                                                                                                                                  |
| SDK version requirement     | The declared version meets the `1.3.0` baseline (warns when it can't be read)                                                                                                                                                                                                                                             |
| Kotlin compiler             | The Kotlin version the build declares (catalog, plugin version, classpath, or settings `pluginManagement`) is 2.3 or newer; AGP 9's built-in Kotlin without a declared plugin counts as its bundled 2.2.10; with convention plugins an undeclared version warns                                                           |
| minSdk                      | `defaultConfig.minSdk` is 24 or more (warns when it can't be read, as with a convention plugin)                                                                                                                                                                                                                           |
| Manifest                    | `<application>` registers an `Application` subclass and the `INTERNET` permission is declared                                                                                                                                                                                                                             |
| Clerk initialization        | That class calls `Clerk.initialize`                                                                                                                                                                                                                                                                                       |
| Development publishable key | The key it passes (the `clerk_publishable_key` resource or a string literal) is the linked development instance's; warns when it can't be read. Keys are compared, never printed                                                                                                                                          |
| Native API                  | Native API is enabled on the development instance                                                                                                                                                                                                                                                                         |
| Native registration         | The `applicationId` is registered there. A registration that lacks this machine's debug fingerprint fails with the Dashboard remedy, since the CLI can't update it yet                                                                                                                                                    |
| Debug signing fingerprint   | This machine's debug certificate could be read and is registered (warns when there is no keystore or `keytool` yet, or when the debug build type signs with its own config)                                                                                                                                               |
| Google connection           | Google is enabled for authentication on the development instance. Passes when it's off and nothing requires it; warns when it's off but the app uses `clerk-android-ui` (which renders a Google button) or the provider settings can't be read; fails when the enabled connection is blocked, such as not authenticatable |
| Google Web client ID        | Shown when Google is enabled or required. The connection has a custom Web client ID, which the Android SDK reads as the One Tap client ID: fails when Google is enabled without one and the app uses `clerk-android-ui`, warns otherwise                                                                                  |
| Google Cloud Android client | Never passes: a note, while Google is enabled and the app uses it natively (`clerk-android-ui`), that Google Cloud must have an Android OAuth client for the package and each signing certificate's SHA-1, which can't be checked from here                                                                               |

Without a linked application the four Clerk checks (development publishable key, Native API, registration, and debug signing fingerprint) become one warning.

## Auto-Fix (`--fix`)

When `--fix` is passed in human mode, the command prompts to fix each
issue after all checks complete. After applying fixes, all checks are
re-run to verify the results.

`--fix` only works in human mode because the underlying fix actions are
interactive (`clerk auth login` opens a browser, `clerk link` shows a
picker). It is ignored in `--json` mode and agent mode.

Fixable issues:

| Issue                              | Fix action                          |
| ---------------------------------- | ----------------------------------- |
| Not logged in / expired token      | Log in with `clerk auth login`      |
| Not linked to an app / stale app   | Link project with `clerk link`      |
| Missing environment variables      | Pull env vars with `clerk env pull` |
| Missing or corrupt CLI config file | Log in with `clerk auth login`      |

Duplicate fix actions (e.g., multiple checks suggesting `clerk auth login`)
are deduplicated.

## Agent / CI Usage

AI agents and CI pipelines should use `--json` to get structured output:

```sh
clerk doctor --json              # Diagnose, output JSON
clerk doctor --json --spotlight  # JSON with only warnings/errors
```

Each result includes `name`, `status` (`pass` / `warn` / `fail`),
`message`, and optionally `detail` (extra diagnostic info), `remedy`
(a human-readable fix instruction), `fix` (a label describing
the auto-fix action), and `crashed` (see below).

Agents cannot use `--fix` directly because the fix actions are interactive.
Instead, agents should read the `remedy` field from the JSON output and
orchestrate fixes themselves (e.g., ask the user to run `clerk auth login`,
or call `clerk link --app <id>` with a known app ID).

Exit code 1 signals one or more checks failed.

## A check that crashed is not a finding

A check that throws learned nothing about what it was meant to verify, so it is
reported as the CLI's own failure rather than as a problem with the user's
project: the result carries `crashed: true` and names the check that broke, and
the command exits with the error code `doctor_check_crashed` instead of
`doctor_failed`. It still counts as a failing check — a question was asked and
has no answer — so the exit code is unchanged.

The name comes from the check registry in `index.ts`, because a check that
threw never returned a result to read one from. Both it and the name the check
gives its own results come from `CHECK_NAME` in `checks.ts`, so they cannot
drift apart.

## Exit Codes

| Code | Meaning                                  |
| ---- | ---------------------------------------- |
| 0    | All checks passed (warnings are allowed) |
| 1    | One or more checks failed                |

## API Endpoints

| Method | Endpoint                            | Description                                                         |
| ------ | ----------------------------------- | ------------------------------------------------------------------- |
| `GET`  | `/oauth/userinfo`                   | Validates the stored auth token                                     |
| `GET`  | `/v1/platform/applications/{appId}` | Verifies the linked app and its instances exist                     |
| `GET`  | `/v1/instance`                      | Names the accountless application (best-effort, via its secret key) |

Xcode projects also read, for the development and (when present) production
instances:

| Method | Endpoint                                                                           | Description                        |
| ------ | ---------------------------------------------------------------------------------- | ---------------------------------- |
| `GET`  | `/v1/platform/applications/{appID}/instances/{instanceID}/native_settings`         | Whether Native API is enabled      |
| `GET`  | `/v1/platform/applications/{appID}/instances/{instanceID}/native_applications/ios` | Registered Bundle IDs and prefixes |

Android projects read, for the development instance:

| Method | Endpoint                                                                                       | Description                                       |
| ------ | ---------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `GET`  | `/v1/platform/applications/{appID}/instances/{instanceID}/native_settings`                     | Whether Native API is enabled                     |
| `GET`  | `/v1/platform/applications/{appID}/instances/{instanceID}/native_applications/android`         | Registered package names and signing fingerprints |
| `GET`  | `/v1/platform/applications/{appID}/instances/{instanceID}/config?keys=connection_oauth_google` | Whether Google is enabled and has a Web client ID |
