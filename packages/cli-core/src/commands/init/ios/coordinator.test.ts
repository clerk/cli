import { expect, it } from "@effect/vitest";
import { join } from "node:path";
import { Effect } from "effect";
import { captureLog, captureUi } from "../../../test/lib/effect.ts";
import type { SelectOptions, TextOptions } from "../../../lib/prompts.ts";
import { capabilityFixture } from "./capability-test-helpers.ts";
import {
  runNativeEffect,
  runNativeExitEffect,
  xcodeCommands,
  XcodeFailure,
  type NativeScenario,
} from "./native-platform-test-helpers.ts";
import { useStarterSources } from "./setup-test-helpers.ts";
import { createIOSFixture } from "./test-helpers.ts";
import { appleInit, printSetupPreview, type StarterProjectSummary } from "./coordinator.ts";
import { Xcode } from "./xcode.ts";
import { prepareSetup } from "./workflow.ts";
import { runIOSDoctorChecks } from "../../doctor/ios.ts";
import type { ResolvedProfile } from "../../../lib/config.ts";

const fixture = (starter = false) =>
  Effect.gen(function* () {
    const f = yield* Effect.promise(() => capabilityFixture());
    if (starter) yield* Effect.promise(() => useStarterSources(f.root, f.project));
    f.state.apps.push({
      object: "ios_application",
      id: "ios_existing",
      bundle_id: "com.example.MyApp",
      app_id_prefix: "TEST123456",
    });
    return f;
  });

/** A person at the terminal: every confirmation answered `approve`, every pick "ui". */
function person(approve: boolean) {
  const selects: SelectOptions<unknown>[] = [];
  const texts: TextOptions[] = [];
  const scenario: NativeScenario = {
    mode: "human",
    confirm: async () => approve,
    select: async (options) => {
      selects.push(options);
      return "ui";
    },
    text: async (options) => {
      texts.push(options);
      throw new Error("No identity question expected");
    },
  };
  return { scenario, selects, texts };
}

it.effect(
  "plain interactive starter setup discovers identity, downloads packages, configures capabilities and requested UI",
  () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const f = yield* fixture(true);
      const p = person(true);
      const ui = yield* captureUi;
      const { exit, spawned, prompted } = yield* runNativeExitEffect(
        appleInit({ root: f.root, agent: false }, "app_test"),
        f.dependencies,
        p.scenario,
      );
      expect(exit._tag).toBe("Success");
      expect(p.texts).toEqual([]);
      expect(p.selects).toEqual([]);
      expect(prompted).toEqual([
        "Add Clerk’s prebuilt sign-in screen?",
        "Enable native Sign in with Apple?",
        "Apply this setup?",
      ]);
      const commands = xcodeCommands(spawned);
      expect(commands.some((command) => command.includes("-resolvePackageDependencies"))).toBe(
        true,
      );
      // Debug and Release are read once for planning (the coordinator's inspection is
      // reused), then once more to confirm the Bundle ID from Xcode before registering.
      expect(commands.filter((command) => command.includes("-showBuildSettings"))).toHaveLength(4);
      expect(f.project.read(join(f.root, "MyApp/MyAppApp.swift"))).toContain("Clerk.configure");
      expect(f.project.read(join(f.root, "MyApp/ContentView.swift"))).toContain("AuthView()");
      expect(f.project.read(join(f.root, "MyApp/MyApp.entitlements"))).toContain(
        "webcredentials:fixture.clerk.accounts.dev",
      );
      expect(f.state.events).toEqual(["enable-native", "apple-dry-run", "apple-apply"]);
      expect(captured.err).not.toContain("pk_test_");
      expect(captured.err).not.toContain("SYNTHETIC_PRESERVED_SECRET");
      expect(captured.err.split("Next steps:")[1]?.match(/•/g)).toHaveLength(2);
      expect(captured.err).not.toContain("Associated Domains requires manual setup");
      expect(ui.out).toContain("CLI setup complete; app verification remains");
      expect(captured.err).not.toContain("Swift integration remains");
    }),
);

it.effect.each([
  [true, "ABCDE12345"],
  [false, "LEGACY1234"],
])(
  "a new registration offers the signing team as the App ID Prefix (accepted: %j)",
  ([accept, prefix]) =>
    Effect.gen(function* () {
      yield* captureLog;
      const f = yield* fixture(true);
      f.state.apps.length = 0;
      const run = f.dependencies.run;
      f.dependencies.run = async (command, root) => {
        const output = await run(command, root);
        if (!command.includes("-showBuildSettings")) return output;
        const rows = JSON.parse(output);
        rows[0].buildSettings.DEVELOPMENT_TEAM = "ABCDE12345";
        return JSON.stringify(rows);
      };
      const selects: SelectOptions<unknown>[] = [];
      const texts: string[] = [];
      yield* captureUi;
      yield* runNativeEffect(
        appleInit({ root: f.root, agent: false }, "app_test"),
        f.dependencies,
        {
          mode: "human",
          confirm: async () => true,
          select: async (options) => {
            selects.push(options);
            return accept;
          },
          text: async ({ message, validate }) => {
            texts.push(message);
            expect(validate?.("legacy")).toBe(
              "Enter the 10-character App ID Prefix from Apple Developer.",
            );
            return "LEGACY1234";
          },
        },
      );
      expect(selects[0]!.choices).toEqual([
        { name: "ABCDE12345 (signing team)", value: true },
        { name: "Enter a different App ID Prefix", value: false },
      ]);
      expect(texts).toHaveLength(accept ? 0 : 1);
      expect(f.state.apps.map((app) => app.app_id_prefix)).toEqual([prefix]);
    }),
);

it.effect(
  "an existing registration from another signing team is kept, with a warning in the preview, result, and JSON",
  () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const f = yield* fixture();
      // Registered as TEST123456 (say, while on a Personal Team); the app is now signed by ABCDE12345.
      const run = f.dependencies.run;
      f.dependencies.run = async (command, root) => {
        const output = await run(command, root);
        if (!command.includes("-showBuildSettings")) return output;
        const rows = JSON.parse(output);
        for (const row of rows) row.buildSettings.DEVELOPMENT_TEAM = "ABCDE12345";
        return JSON.stringify(rows);
      };
      const ui = yield* captureUi;
      yield* runNativeEffect(
        appleInit({ root: f.root, agent: false, yes: true }, "app_test"),
        f.dependencies,
        { mode: "human" },
      );
      const warning =
        "Clerk's native registration for com.example.MyApp uses App ID Prefix TEST123456, but the app is signed by team ABCDE12345.";
      expect(captured.err).toContain("Native identity: TEST123456.com.example.MyApp");
      // Once before applying and once among the remaining steps.
      expect(captured.err.split(warning)).toHaveLength(3);
      expect(captured.err).toContain("rerun with --app-id-prefix TEST123456 to confirm it");
      expect(ui.out).toContain("Setup needs attention");
      expect(f.state.apps.map((app) => app.app_id_prefix)).toEqual(["TEST123456"]);

      captured.clear();
      yield* runNativeEffect(
        appleInit({ root: f.root, agent: true, json: true }, "app_test"),
        f.dependencies,
      );
      const result = JSON.parse(captured.out);
      expect(result).toMatchObject({
        status: "manual-steps-required",
        identity: {
          appIdPrefix: "TEST123456",
          prefixSource: "clerk-registration",
          warnings: [expect.stringContaining(warning)],
        },
      });
      expect(result.handoff.remaining).toContainEqual({
        id: "app-id-prefix-review",
        detail: result.identity.warnings[0],
      });
    }),
);

it.effect(
  "existing app receives capabilities and a precise JSON handoff without rewriting Swift; reruns are idempotent",
  () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const f = yield* fixture();
      const before = f.project.read(join(f.root, "MyApp/MyAppApp.swift"));
      const options = { root: f.root, agent: true, json: true };
      yield* runNativeEffect(appleInit(options, "app_test"), f.dependencies);
      const result = JSON.parse(captured.out);
      expect(result).toMatchObject({
        status: "requires-source-integration",
        appIntegrationComplete: false,
        remote: "verified",
        packages: "resolved",
        capabilities: { status: "configured" },
        identity: {
          bundleIdentifier: "com.example.MyApp",
          appIdPrefix: "TEST123456",
          prefixSource: "clerk-registration",
        },
      });
      expect(
        result.handoff.tasks.find((task: { id: string }) => task.id === "initialize-clerk").status,
      ).toBe("pending");
      expect(result.handoff.publishableKey).toMatch(/^pk_test_/);
      expect(result.handoff.xcode).toEqual({
        developerDir: "/Applications/Fixture Xcode.app/Contents/Developer",
        projectFormat: "pbxproj",
      });
      expect(
        result.handoff.tasks.find((task: { id: string }) => task.id === "runtime-verification"),
      ).toMatchObject({
        status: "unverified",
        requiresUserIntent: true,
      });
      expect(captured.out).not.toContain("SYNTHETIC_PRESERVED_SECRET");
      expect(f.project.read(join(f.root, "MyApp/MyAppApp.swift"))).toBe(before);
      captured.clear();
      yield* runNativeEffect(appleInit(options, "app_test"), f.dependencies);
      expect(JSON.parse(captured.out).changedFiles).toEqual([]);
      expect(f.state.events).toEqual(["enable-native"]);
    }),
);

it.effect(
  "an enabled Apple provider automatically gets its local entitlement without provider writes",
  () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const f = yield* fixture();
      const ui = yield* captureUi;
      Object.assign(f.state.apple, { enabled: true, bundle_id: "com.example.MyApp" });
      yield* runNativeEffect(
        appleInit({ root: f.root, agent: false, yes: true }, "app_test"),
        f.dependencies,
        {
          mode: "human",
        },
      );
      expect(f.project.read(join(f.root, "MyApp/MyApp.entitlements"))).toContain(
        "com.apple.developer.applesignin",
      );
      expect(f.state.events).toEqual(["enable-native"]);
      expect(process.exitCode ?? 0).toBe(0);
      expect(ui.out).toContain("Project setup complete; Swift integration remains");
      expect(captured.err).toContain("Initialize Clerk and connect your sign-in flow");
      expect(captured.err).not.toContain("app verification remains");
    }),
);

it.effect("dry run reads no remote settings, resolves no packages, and edits nothing", () =>
  Effect.gen(function* () {
    const captured = yield* captureLog;
    const f = yield* fixture();
    const before = f.project.digest();
    const { requests, spawned } = yield* runNativeExitEffect(
      appleInit(
        { root: f.root, agent: true, dryRun: true, json: true, signInWithApple: true },
        undefined,
      ),
      f.dependencies,
    );
    expect(JSON.parse(captured.out)).toMatchObject({
      mode: "read-only",
      apple: "Requested; planned once a Clerk application is chosen",
    });
    expect(requests).toEqual([]);
    expect(
      xcodeCommands(spawned).some((command) => command.includes("-resolvePackageDependencies")),
    ).toBe(false);
    expect(f.project.digest()).toEqual(before);
  }),
);

it.effect("a human dry run prints the plan and closes the frame without applying it", () =>
  Effect.gen(function* () {
    const captured = yield* captureLog;
    const f = yield* fixture();
    const ui = yield* captureUi;
    yield* runNativeEffect(
      appleInit({ root: f.root, agent: false, dryRun: true }, undefined),
      f.dependencies,
      {
        mode: "human",
      },
    );
    expect(captured.err).toContain("Set up MyApp (Debug, Release)");
    expect(captured.err).toContain(
      "Run clerk init to choose a Clerk application and configure its capabilities.",
    );
    expect(ui.out).toContain("Inspection complete; no setup applied");
  }),
);

it.effect("the plan says when setup uses an Xcode other than the default", () =>
  Effect.gen(function* () {
    const captured = yield* captureLog;
    const f = yield* fixture();
    const note =
      "Using Xcode 27.2 (/Applications/Xcode-beta.app): the default Xcode 26.5 can't open project.xcproj projects.";
    const preview = yield* runNativeEffect(
      prepareSetup({ ...f.options, remote: undefined, signInWithApple: false }),
      f.dependencies,
    );
    yield* runNativeEffect(
      printSetupPreview(preview).pipe(
        Effect.provideService(
          Xcode,
          Xcode.of({
            run: () => Effect.die("unused"),
            developerDirectory: () => Effect.die("unused"),
            nonDefaultNote: Effect.succeed(note),
            selectedFailure: Effect.die("unused"),
            defaults: Effect.die("unused"),
          }),
        ),
      ),
    );
    expect(captured.err).toContain(note);
  }),
);

it.effect("declining the final preview leaves local files and remote settings unchanged", () =>
  Effect.gen(function* () {
    yield* captureLog;
    const f = yield* fixture(true);
    const before = f.project.digest();
    expect(
      yield* Effect.flip(
        runNativeEffect(
          appleInit({ root: f.root, agent: false }, "app_test"),
          f.dependencies,
          person(false).scenario,
        ),
      ),
    ).toBeDefined();
    expect(f.project.digest()).toEqual(before);
    expect(f.state.events).toEqual([]);
  }),
);

it.effect(
  "package failure returns an incomplete result but still completes native registration",
  () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const f = yield* fixture();
      const original = f.dependencies.run;
      f.dependencies.run = async (...args) => {
        if (args[0].includes("-resolvePackageDependencies")) throw new Error("network unavailable");
        return original(...args);
      };
      expect(
        yield* Effect.flip(
          runNativeEffect(
            appleInit({ root: f.root, agent: true, json: true }, "app_test"),
            f.dependencies,
          ),
        ),
      ).toMatchObject({ message: expect.stringContaining("Swift package resolution failed") });
      expect(JSON.parse(captured.out)).toMatchObject({
        status: "incomplete",
        packages: "incomplete",
        remote: "verified",
      });
      expect(f.state.events).toEqual(["enable-native"]);
    }),
);

it.effect("an agent asked to choose between apps gets the choices as JSON", () =>
  Effect.gen(function* () {
    const captured = yield* captureLog;
    const f = yield* fixture();
    yield* Effect.promise(() =>
      createIOSFixture(join(f.root, "Second"), { clerkSDK: false, includeKey: false }, f.project),
    );
    f.project.mkdir(join(f.root, "App.xcworkspace"));
    f.project.write(
      join(f.root, "App.xcworkspace/contents.xcworkspacedata"),
      '<Workspace><FileRef location="group:MyApp.xcodeproj"/><FileRef location="group:Second/MyApp.xcodeproj"/></Workspace>',
    );
    const { error } = yield* runNativeExitEffect(
      appleInit({ root: f.root, agent: true, json: true }, "app_test"),
      f.dependencies,
    );
    expect(error?.message.startsWith("Choose an app with --xcode-project / --xcode-target")).toBe(
      true,
    );
    expect(JSON.parse(captured.out)).toEqual({
      status: "selection-required",
      choices: [
        expect.objectContaining({ project: "MyApp.xcodeproj", targetName: "MyApp" }),
        expect.objectContaining({ project: "Second/MyApp.xcodeproj", targetName: "MyApp" }),
      ],
      appIntegrationComplete: false,
    });
  }),
);

it.effect("an agent whose identity can't be settled gets what was found as JSON", () =>
  Effect.gen(function* () {
    const captured = yield* captureLog;
    const f = yield* fixture();
    f.state.apps.length = 0;
    const { error } = yield* runNativeExitEffect(
      appleInit({ root: f.root, agent: true, json: true }, "app_test"),
      f.dependencies,
    );
    expect(error?.message).toContain("Supply the Apple App ID Prefix");
    expect(JSON.parse(captured.out)).toMatchObject({
      status: "input-required",
      appIntegrationComplete: false,
      identity: { bundleIdentifier: "com.example.MyApp", prefixSource: "missing" },
    });
  }),
);

it.effect(
  "public doctor reads Native API before a prefix is known and never writes or resolves packages",
  () =>
    Effect.gen(function* () {
      yield* captureLog;
      const f = yield* fixture();
      f.state.apps = [];
      const before = f.project.digest();
      const profile = { profile: { appId: "app_test" } } as ResolvedProfile;
      const { exit, spawned } = yield* runNativeExitEffect(
        runIOSDoctorChecks(profile, { root: f.root }),
        f.dependencies,
      );
      const results = exit._tag === "Success" ? exit.value : [];
      expect(results.find((item) => item.name === "Native API")).toMatchObject({
        status: "warn",
        message: "Native API is disabled.",
      });
      expect(results.find((item) => item.name === "Native identity")?.message).toContain(
        "App ID Prefix",
      );
      expect(results.every((item) => !item.fix)).toBe(true);
      expect(f.state.events).toEqual([]);
      expect(
        xcodeCommands(spawned).some((command) => command.includes("-resolvePackageDependencies")),
      ).toBe(false);
      expect(f.project.digest()).toEqual(before);
      f.dependencies.api.fetchApplication = async () => {
        throw new Error("unavailable");
      };
      const offline = yield* runNativeEffect(
        runIOSDoctorChecks(profile, { root: f.root }),
        f.dependencies,
      );
      expect(offline.some((item) => item.name === "SDK project linkage")).toBe(true);
      expect(offline.find((item) => item.name === "Clerk native settings")?.status).toBe("warn");
    }),
);

it.effect(
  "installed core products and a compatible resolved SDK are preserved without unnecessary questions",
  () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const f = yield* fixture();
      yield* Effect.promise(() =>
        createIOSFixture(f.root, { clerkSDK: "core-only", includeKey: false }, f.project),
      );
      const directory = join(f.root, "MyApp.xcodeproj/project.xcworkspace/xcshareddata/swiftpm");
      const pin = (version: string) =>
        JSON.stringify({
          version: 2,
          pins: [
            {
              identity: "clerk-ios",
              location: "https://github.com/clerk/clerk-ios",
              state: { version },
            },
          ],
        });
      f.project.write(join(directory, "Package.resolved"), pin("1.5.8"));
      yield* captureUi;
      const p = person(true);
      yield* runNativeEffect(
        appleInit({ root: f.root, agent: false, signInWithApple: false }, "app_test"),
        f.dependencies,
        p.scenario,
      );
      expect(p.selects).toEqual([]);
      expect(process.exitCode ?? 0).toBe(0);
      expect(captured.err).not.toContain("permits versions below");
      expect(f.project.read(f.path)).not.toContain("ClerkKitUI");
      captured.clear();
      f.project.write(join(directory, "Package.resolved"), pin("1.0.0"));
      yield* runNativeEffect(
        appleInit({ root: f.root, agent: true, json: true }, "app_test"),
        f.dependencies,
      );
      expect(JSON.parse(captured.out)).toMatchObject({ status: "manual-steps-required" });
      expect(JSON.parse(captured.out).handoff.remaining).toContainEqual({
        id: "sdk-version",
        detail: expect.stringContaining("below the 1.5.8 baseline"),
      });
      expect(process.exitCode ?? 0).toBe(0);
    }),
);

// Signed by PERSONAL01; Xcode's account list marks it a Personal Team only while `team.personal` is set.
const signedFixture = (platform: "ios" | "macos", starter: boolean, personal: boolean) =>
  Effect.gen(function* () {
    const f = yield* Effect.promise(() => capabilityFixture(platform));
    if (starter) yield* Effect.promise(() => useStarterSources(f.root, f.project));
    // Apple is on in Clerk, so setup would add its entitlement unless the team rules it out.
    f.state.apple = { ...f.state.apple, enabled: true, bundle_id: "com.example.MyApp" };
    const team = { id: "PERSONAL01", name: "Sean Perez", personal };
    const run = f.dependencies.run;
    f.dependencies.run = async (command, root) => {
      // Xcode's settings, as `defaults` exports them and `plutil` extracts the account list.
      if (command[0] === "defaults") return "<plist/>";
      if (command[0] === "plutil") {
        if (command[2] !== "IDEProvisioningTeamByIdentifier")
          throw new XcodeFailure("Could not extract value", 1);
        return JSON.stringify({
          account: [
            { teamID: team.id, teamName: team.name, isFreeProvisioningTeam: team.personal },
          ],
        });
      }
      const rows = JSON.parse(await run(command, root));
      for (const row of rows) row.buildSettings.DEVELOPMENT_TEAM = "PERSONAL01";
      return JSON.stringify(rows);
    };
    return { f, team };
  });

it.effect.each([
  {
    name: "a macOS starter on a Personal Team",
    platform: "macos",
    starter: true,
    personal: true,
    domain: false,
    apple: false,
  },
  {
    name: "a macOS starter on a paid team",
    platform: "macos",
    starter: true,
    personal: false,
    domain: true,
    apple: true,
  },
  // A simulator build signs locally, so an iOS starter keeps the domain on a Personal Team.
  {
    name: "an iOS starter on a Personal Team",
    platform: "ios",
    starter: true,
    personal: true,
    domain: true,
    apple: false,
  },
  // The signing team decides, not whether the files still match the template, so a rerun after
  // the first setup, or any existing app, gets the same limits.
  {
    name: "a customized macOS app on a Personal Team",
    platform: "macos",
    starter: false,
    personal: true,
    domain: false,
    apple: false,
  },
  {
    name: "a customized macOS app on a paid team",
    platform: "macos",
    starter: false,
    personal: false,
    domain: true,
    apple: true,
  },
] as const)(
  "$name: Associated Domain $domain, Sign in with Apple $apple",
  ({ platform, starter, personal, domain, apple }) =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { f } = yield* signedFixture(platform, starter, personal);
      // No starterProject: the agent's run after creating the starter reads the team from the project.
      yield* runNativeEffect(
        appleInit({ root: f.root, agent: true, json: true, appIdPrefix: "PERSONAL01" }, "app_test"),
        f.dependencies,
      );
      const entitlements = f.project.read(join(f.root, "MyApp/MyApp.entitlements"));
      expect(entitlements.includes("webcredentials:")).toBe(domain);
      expect(entitlements.includes("com.apple.developer.applesignin")).toBe(apple);
      if (platform === "macos") expect(entitlements).toContain("com.apple.security.network.client");
      // What was left out is explained, never as "rerun with --sign-in-with-apple".
      const remaining: string[] = JSON.parse(captured.out).handoff.remaining.map(
        (item: { detail: string }) => item.detail,
      );
      const explained = (text: string) => remaining.some((detail) => detail.includes(text));
      expect(explained("signed by a Personal Team, which can't use Sign in with Apple")).toBe(
        personal,
      );
      expect(explained("Associated Domains were left out")).toBe(!domain);
      expect(explained("rerun with --sign-in-with-apple")).toBe(false);
    }),
);

it.effect("a second run on a macOS starter's Personal Team adds nothing it can't sign", () =>
  Effect.gen(function* () {
    const captured = yield* captureLog;
    const { f } = yield* signedFixture("macos", true, true);
    const options = { root: f.root, agent: true, json: true, appIdPrefix: "PERSONAL01" };
    yield* runNativeEffect(appleInit(options, "app_test"), f.dependencies);
    captured.clear();
    yield* runNativeEffect(appleInit(options, "app_test"), f.dependencies);
    const entitlements = f.project.read(join(f.root, "MyApp/MyApp.entitlements"));
    expect(entitlements).not.toContain("webcredentials:");
    expect(entitlements).not.toContain("com.apple.developer.applesignin");
  }),
);

const profile = { profile: { appId: "app_test" } } as ResolvedProfile;

it.effect("doctor applies the Personal Team rule instead of pointing back at clerk init", () =>
  Effect.gen(function* () {
    yield* captureLog;
    const { f } = yield* signedFixture("macos", true, true);
    yield* runNativeEffect(
      appleInit({ root: f.root, agent: true, json: true, appIdPrefix: "PERSONAL01" }, "app_test"),
      f.dependencies,
    );
    const results = yield* runNativeEffect(
      runIOSDoctorChecks(profile, { root: f.root }),
      f.dependencies,
    );
    const personal = results.find((result) => result.name === "Personal Team");
    expect(personal?.status).toBe("warn");
    // Doctor changes nothing, so it doesn't say anything was left out.
    expect(personal?.message).not.toContain("left out");
    // Sign in with Apple is on in Clerk, but the team can't use it, so its entitlement isn't required.
    expect(results.some((result) => result.name.startsWith("Apple entitlement:"))).toBe(false);
    expect(
      results
        .filter((result) => result.name.startsWith("Capabilities:"))
        .map((result) => result.status),
    ).toEqual(["pass", "pass"]);
  }),
);

it.effect("names entitlements a Personal Team can't sign when an app moves to one", () =>
  Effect.gen(function* () {
    const captured = yield* captureLog;
    // Set up on a team Xcode doesn't mark personal, as 4.0.0 did, so both entitlements are added.
    const { f, team } = yield* signedFixture("macos", false, false);
    const options = { root: f.root, agent: true, json: true, appIdPrefix: "PERSONAL01" };
    yield* runNativeEffect(appleInit(options, "app_test"), f.dependencies);
    team.personal = true;
    const results = yield* runNativeEffect(
      runIOSDoctorChecks(profile, { root: f.root }),
      f.dependencies,
    );
    const conflicts = results.filter((result) =>
      result.name.startsWith("Personal Team entitlements:"),
    );
    expect(conflicts.map((result) => result.status)).toEqual(["warn", "warn"]);
    expect(conflicts[0]!.message).toContain(
      "still has Sign in with Apple and Associated Domains, which a Personal Team can't sign",
    );

    captured.clear();
    yield* runNativeEffect(appleInit(options, "app_test"), f.dependencies);
    const remaining: { id: string; detail: string }[] = JSON.parse(captured.out).handoff.remaining;
    // One note for the shared file, and nothing claims the entitlements were left out.
    expect(remaining.filter((item) => item.id === "personal-team-entitlements")).toHaveLength(1);
    expect(remaining.some((item) => item.detail.includes("left out"))).toBe(false);
  }),
);

it.effect("rejects --sign-in-with-apple for a starter on a Personal Team", () =>
  Effect.gen(function* () {
    yield* captureLog;
    const { f } = yield* signedFixture("ios", true, true);
    expect(
      yield* Effect.flip(
        runNativeEffect(
          appleInit(
            {
              root: f.root,
              agent: true,
              json: true,
              appIdPrefix: "PERSONAL01",
              signInWithApple: true,
            },
            "app_test",
          ),
          f.dependencies,
        ),
      ),
    ).toMatchObject({
      message: expect.stringContaining(
        "Sign in with Apple needs a paid Apple Developer Program team",
      ),
    });
  }),
);

it.effect.each([
  { name: "takes the starter's sign-in screen default", options: {}, authView: true },
  {
    name: "keeps an explicit ClerkKit-only choice",
    options: { appleSdk: "core" as const },
    authView: false,
  },
  { name: "keeps --prebuilt-auth-ui off", options: { prebuiltAuthUi: false }, authView: false },
  {
    name: "leaves an agent's UI to the user",
    options: { agent: true, json: true },
    authView: false,
  },
])("a new starter with --yes $name", ({ options, authView }) =>
  Effect.gen(function* () {
    yield* captureLog;
    const f = yield* fixture(true);
    yield* captureUi;
    const { exit, prompted } = yield* runNativeExitEffect(
      appleInit(
        {
          root: f.root,
          agent: false,
          yes: true,
          starterProject: { projectName: "MyApp", platform: "ios" },
          ...options,
        },
        "app_test",
      ),
      f.dependencies,
      { mode: "agent" in options ? "agent" : "human" },
    );
    expect(exit._tag).toBe("Success");
    expect(prompted).toEqual([]);
    expect(f.project.read(join(f.root, "MyApp/MyAppApp.swift"))).toContain("Clerk.configure");
    expect(f.project.read(join(f.root, "MyApp/ContentView.swift")).includes("AuthView()")).toBe(
      authView,
    );
  }),
);

const NEW_APP: StarterProjectSummary = {
  projectName: "MyApp",
  platform: "ios",
  projectDir: "/work/MyApp",
  continuation: "cd MyApp && clerk init --app app_test --json --app-id-prefix TEST123456",
};

it.effect("a new starter's JSON result names the app and how to continue it", () =>
  Effect.gen(function* () {
    const captured = yield* captureLog;
    const f = yield* fixture(true);
    yield* runNativeEffect(
      appleInit({ root: f.root, agent: true, json: true, starterProject: NEW_APP }, "app_test"),
      f.dependencies,
    );
    expect(JSON.parse(captured.out)).toMatchObject({ starter: NEW_APP });
  }),
);

/** `f` with an `xcodebuild` that fails reading build settings. */
function hung(f: Awaited<ReturnType<typeof capabilityFixture>>) {
  const run = f.dependencies.run;
  f.dependencies.run = async (command, root) => {
    if (command.includes("-showBuildSettings")) throw new XcodeFailure("xcodebuild hung", 1);
    return run(command, root);
  };
  return f;
}

it.effect("an error with no status of its own reports the new starter as interrupted", () =>
  Effect.gen(function* () {
    const captured = yield* captureLog;
    const f = hung(yield* fixture(true));
    const { error } = yield* runNativeExitEffect(
      appleInit({ root: f.root, agent: true, json: true, starterProject: NEW_APP }, "app_test"),
      f.dependencies,
    );
    expect(error?.message).toContain("xcodebuild hung");
    expect(JSON.parse(captured.out)).toEqual({
      status: "setup-interrupted",
      appIntegrationComplete: false,
      error: error?.message,
      starter: NEW_APP,
      next: [
        "Resolve the error, then run `cd MyApp && clerk init --app app_test --json --app-id-prefix TEST123456` to finish setting up the new app. Don't run --starter again.",
      ],
    });
  }),
);

it.effect("an existing app's error prints no extra status", () =>
  Effect.gen(function* () {
    const captured = yield* captureLog;
    const f = hung(yield* fixture());
    const { error } = yield* runNativeExitEffect(
      appleInit({ root: f.root, agent: true, json: true }, "app_test"),
      f.dependencies,
    );
    expect(error?.message).toContain("xcodebuild hung");
    expect(captured.out).toBe("");
  }),
);
