import { describe, expect, it } from "@effect/vitest";
import { join } from "node:path";
import { Effect } from "effect";
import type { ResolvedProfile } from "../../../lib/config.ts";
import type { IOSApplication } from "../../../lib/plapi.ts";
import { runIOSDoctorChecks } from "../../doctor/ios.ts";
import { doctor } from "./doctor.ts";
import { auditProduction } from "./production.ts";
import {
  ApiAnswer,
  runNativeEffect,
  type CommandRunner,
  type NativeAPI,
} from "./native-platform-test-helpers.ts";
import { nativeProject } from "./native-project-test-helpers.ts";
import { createIOSFixture } from "./test-helpers.ts";
import { inspectSelectedProject } from "./xcode.ts";

const DEV = `pk_test_${btoa("clerk.example.test$")}`;
const LIVE = `pk_live_${btoa("clerk.example.com$")}`;
const OTHER_LIVE = `pk_live_${btoa("clerk.other.com$")}`;
const PRODUCTION_DOMAIN = "webcredentials:clerk.example.com";

const ENTITLEMENTS = (domains: string[]) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>\n\t<key>com.apple.developer.associated-domains</key>\n\t<array>${domains.map((domain) => `<string>${domain}</string>`).join("")}</array>\n</dict></plist>\n`;

interface Fixture {
  production: boolean;
  nativeEnabled: boolean;
  registrations: IOSApplication[];
  /** The development registration's App ID Prefix; the signing team unless a test changes it. */
  devPrefix?: string;
  platform?: "ios" | "macos";
  release: Record<string, string>;
  swift: string;
}

function registration(bundle: string, prefix = "ABCDE12345"): IOSApplication {
  return {
    object: "ios_application",
    id: `ios_${bundle}`,
    bundle_id: bundle,
    app_id_prefix: prefix,
  };
}

/**
 * A fresh project holding the fixture app, the scripted Platform API and
 * Xcode over the mutable `state` a test adjusts, and the runs over them.
 */
const setupOn = (platform: "ios" | "macos") =>
  Effect.gen(function* () {
    const project = nativeProject();
    const root = project.root;
    yield* Effect.promise(() =>
      createIOSFixture(root, { platform, clerkSDK: false, includeKey: false }, project),
    );
    const state: Fixture = {
      production: true,
      nativeEnabled: true,
      registrations: [registration("com.example.MyApp")],
      release: {},
      swift: `Clerk.configure(publishableKey: "${LIVE}")`,
    };

    const api: NativeAPI = {
      async listApplications() {
        return [];
      },
      async fetchApplication(id) {
        return {
          application_id: id,
          instances: [
            { instance_id: "ins_dev", environment_type: "development", publishable_key: DEV },
            ...(state.production
              ? [{ instance_id: "ins_prod", environment_type: "production", publishable_key: LIVE }]
              : []),
          ],
        };
      },
      async getNativeSettings(_app, instance) {
        return {
          object: "native_settings",
          api_enabled: instance === "ins_dev" || state.nativeEnabled,
        };
      },
      async listIOSApplications(_app, instance) {
        return instance === "ins_dev"
          ? [registration("com.example.MyApp", state.devPrefix)]
          : state.registrations;
      },
      async createIOSApplication() {
        throw new Error("Doctor must not register applications.");
      },
      async enableNativeApi() {
        throw new Error("Doctor must not enable Native API.");
      },
    };

    // Synthetic resolved settings for the fixture's two configurations.
    const run: CommandRunner = async (command) => {
      if (command[0] !== "xcodebuild") throw new Error(`${command[0]} is not scripted`);
      const configuration = command[command.indexOf("-configuration") + 1]!;
      return JSON.stringify([
        {
          target: "MyApp",
          buildSettings: {
            TARGET_NAME: "MyApp",
            PRODUCT_BUNDLE_IDENTIFIER: "com.example.MyApp",
            DEVELOPMENT_TEAM: "ABCDE12345",
            GENERATE_INFOPLIST_FILE: "YES",
            SRCROOT: root,
            CONFIGURATION: configuration,
            PLATFORM_NAME: state.platform === "macos" ? "macosx" : "iphoneos",
            MACOSX_DEPLOYMENT_TARGET: "14.0",
            ENABLE_APP_SANDBOX: "YES",
            PROJECT_FILE_PATH: join(root, "MyApp.xcodeproj"),
            PRODUCT_TYPE: "com.apple.product-type.application",
            IPHONEOS_DEPLOYMENT_TARGET: "17.0",
            CODE_SIGN_ENTITLEMENTS: "MyApp/MyApp.entitlements",
            ...(configuration === "Debug" ? { SWIFT_ACTIVE_COMPILATION_CONDITIONS: "DEBUG" } : {}),
            ...(configuration === "Release" ? state.release : {}),
          },
        },
      ]);
    };

    const dependencies = (overrides: Partial<NativeAPI> = {}) => ({
      project,
      run,
      api: { ...api, ...overrides },
    });

    const audit = Effect.gen(function* () {
      project.write(join(root, "MyApp/MyAppApp.swift"), state.swift);
      const checks = yield* runNativeEffect(
        Effect.flatMap(
          inspectSelectedProject({ root, products: "core", minimumVersion: "1.0.0" }),
          (inspection) => auditProduction(inspection, { applicationId: "app_test" }),
        ),
        dependencies(),
      );
      return Object.fromEntries(checks.map((check) => [check.name, check]));
    });

    const withProductionDomain = () =>
      project.write(
        join(root, "MyApp/MyApp.entitlements"),
        ENTITLEMENTS(["webcredentials:clerk.example.test", PRODUCTION_DOMAIN]),
      );

    return { project, root, state, api, dependencies, audit, withProductionDomain };
  });
const setup = setupOn("ios");

it.effect("a Release build ready for production passes every check", () =>
  Effect.gen(function* () {
    const { audit, withProductionDomain } = yield* setup;
    withProductionDomain();
    const checks = yield* audit;
    expect(Object.keys(checks)).toEqual([
      "Production native registration",
      "Production associated domain: Release",
      "Production publishable key: Release",
    ]);
    expect(Object.values(checks).map((check) => check.status)).toEqual(["pass", "pass", "pass"]);
    expect(checks["Production publishable key: Release"]?.message).toBe(
      "Release uses the production instance's publishable key (from a string literal in MyApp/MyAppApp.swift).",
    );
  }),
);

it.effect("without a production instance, one passing note replaces the checks", () =>
  Effect.gen(function* () {
    const { state, audit } = yield* setup;
    state.production = false;
    const checks = Object.values(yield* audit);
    expect(checks).toEqual([
      expect.objectContaining({ name: "Production instance", status: "pass" }),
    ]);
    expect(checks[0]?.message).toContain("clerk deploy");
  }),
);

// Only the fields the early return reads: which configurations were and weren't inspected.
const inspectedOnlyDebug = (unchecked: readonly string[]) =>
  ({
    contexts: [{ selection: { configuration: "Debug" }, settings: {} }],
    uncheckedConfigurations: [...unchecked],
  }) as unknown as Parameters<typeof auditProduction>[0];

it.effect.each([
  {
    name: "a release configuration named Production",
    unchecked: ["Production"],
    selected: false,
    status: "warn",
    text: "Run clerk doctor --xcode-configuration Production",
  },
  {
    name: "a release configuration with a space in its name",
    unchecked: ["App Store"],
    selected: false,
    status: "warn",
    text: "Run clerk doctor --xcode-configuration 'App Store'",
  },
  {
    name: "an explicit --xcode-configuration Debug",
    unchecked: ["Release"],
    selected: true,
    status: "pass",
    text: "Production checks cover non-Debug configurations",
  },
  {
    name: "a target with only Debug",
    unchecked: [],
    selected: false,
    status: "pass",
    text: "only a Debug configuration",
  },
])("with only Debug inspected, $name is $status", ({ unchecked, selected, status, text }) =>
  Effect.gen(function* () {
    const { dependencies } = yield* setup;
    const [check, ...rest] = yield* runNativeEffect(
      auditProduction(inspectedOnlyDebug(unchecked), {
        applicationId: "app_test",
        configurationSelected: selected,
      }),
      dependencies(),
    );
    expect(rest).toEqual([]);
    expect(check).toMatchObject({ name: "Production instance", status });
    expect(`${check?.message} ${check?.remedy ?? ""}`).toContain(text);
  }),
);

it.effect("an unreadable production key has its own remedy", () =>
  Effect.gen(function* () {
    const { dependencies } = yield* setup;
    const releaseOnly = {
      contexts: [{ selection: { configuration: "Release" }, settings: {} }],
      uncheckedConfigurations: [],
    } as unknown as Parameters<typeof auditProduction>[0];
    const [check, ...rest] = yield* runNativeEffect(
      auditProduction(releaseOnly, { applicationId: "app_test" }),
      dependencies({
        async fetchApplication(id) {
          return {
            application_id: id,
            instances: [
              {
                instance_id: "ins_prod",
                environment_type: "production",
                publishable_key: "pk_live_x",
              },
            ],
          };
        },
      }),
    );
    expect(rest).toEqual([]);
    expect(check).toMatchObject({ name: "Production instance", status: "warn" });
    expect(check?.remedy).toContain("API keys in the Clerk Dashboard");
  }),
);

it.effect("a failed production check points at retrying, not clerk init", () =>
  Effect.gen(function* () {
    const { root, api, dependencies } = yield* setup;
    // Development discovery reads the application first; the production audit's read fails.
    let reads = 0;
    const report = yield* runNativeEffect(
      doctor({
        root,
        products: "core",
        minimumVersion: "1.0.0",
        inspectOnly: true,
        remote: { applicationId: "app_test" },
      }),
      dependencies({
        async fetchApplication(id, options) {
          if (++reads > 1) throw new ApiAnswer(503, "offline");
          return api.fetchApplication(id, options);
        },
      }),
    );
    const check = report.checks.find((item) => item.name === "Production instance");
    expect(check).toMatchObject({ status: "warn" });
    expect(check?.remedy).toContain("Rerun clerk doctor");
  }),
);

describe("production native registration", () => {
  it.effect.each([
    {
      name: "a missing registration",
      registrations: [],
      nativeEnabled: true,
      message:
        "com.example.MyApp (App ID Prefix ABCDE12345) isn't registered on the production instance.",
    },
    {
      name: "Native API disabled",
      registrations: [registration("com.example.MyApp")],
      nativeEnabled: false,
      message: "Native API is disabled on the production instance.",
    },
    {
      name: "a registration that differs in letter case",
      registrations: [registration("com.example.myapp")],
      nativeEnabled: true,
      message: "differs in capitalization",
    },
  ])("warns about $name", ({ registrations, nativeEnabled, message }) =>
    Effect.gen(function* () {
      const { state, audit } = yield* setup;
      Object.assign(state, { registrations, nativeEnabled });
      const check = (yield* audit)["Production native registration"];
      expect(check?.status).toBe("warn");
      expect(check?.message).toContain(message);
      expect(check?.remedy).toContain("/instances/ins_prod/native-applications");
    }),
  );

  it.effect("checks the Release Bundle ID, not Debug's", () =>
    Effect.gen(function* () {
      const { state, audit } = yield* setup;
      state.release = { PRODUCT_BUNDLE_IDENTIFIER: "com.example.MyApp.store" };
      state.registrations = [registration("com.example.MyApp.store")];
      expect((yield* audit)["Production native registration"]?.message).toContain(
        "com.example.MyApp.store is registered",
      );
    }),
  );
});

describe("production associated domain", () => {
  it.effect("warns when the shared entitlements list only the development domain", () =>
    Effect.gen(function* () {
      const { audit } = yield* setup;
      const check = (yield* audit)["Production associated domain: Release"];
      expect(check).toMatchObject({ status: "warn" });
      expect(check?.message).toContain(`don't include ${PRODUCTION_DOMAIN}`);
      expect(check?.remedy).toContain("Associated Domains for Release");
    }),
  );

  it.effect("reads Release's own entitlements file", () =>
    Effect.gen(function* () {
      const { project, root, state, audit } = yield* setup;
      project.write(join(root, "MyApp/Release.entitlements"), ENTITLEMENTS([PRODUCTION_DOMAIN]));
      state.release = { CODE_SIGN_ENTITLEMENTS: "MyApp/Release.entitlements" };
      expect((yield* audit)["Production associated domain: Release"]?.status).toBe("pass");
    }),
  );

  it.effect.each([
    {
      name: "expands a build setting to the production host",
      host: "clerk.example.com",
      status: "pass",
    },
    {
      name: "still warns when the setting resolves elsewhere",
      host: "clerk.example.test",
      status: "warn",
    },
    { name: "still warns when the setting is unset", host: undefined, status: "warn" },
  ])("$name", ({ host, status }) =>
    Effect.gen(function* () {
      const { project, root, state, audit } = yield* setup;
      project.write(
        join(root, "MyApp/MyApp.entitlements"),
        ENTITLEMENTS(["webcredentials:$(CLERK_FAPI_HOST)"]),
      );
      if (host) state.release = { CLERK_FAPI_HOST: host };
      expect((yield* audit)["Production associated domain: Release"]?.status).toBe(status);
    }),
  );

  it.effect("warns when Release signs without entitlements", () =>
    Effect.gen(function* () {
      const { state, audit } = yield* setup;
      state.release = { CODE_SIGN_ENTITLEMENTS: "" };
      expect((yield* audit)["Production associated domain: Release"]?.message).toBe(
        `Release signs without an entitlements file, so it lacks ${PRODUCTION_DOMAIN}.`,
      );
    }),
  );
});

describe("production publishable key", () => {
  it.effect.each([
    {
      name: "the development key",
      swift: `Clerk.configure(publishableKey: "${DEV}")`,
      message:
        "Release uses a development publishable key (from a string literal in MyApp/MyAppApp.swift)",
    },
    {
      name: "another instance's production key",
      swift: `Clerk.configure(publishableKey: "${OTHER_LIVE}")`,
      message: "the production publishable key of a different instance (clerk.other.com",
    },
    {
      name: "a key loaded at runtime",
      swift: `Clerk.configure(publishableKey: ProcessInfo.processInfo.environment["KEY"] ?? "")`,
      message: "Not verified: Clerk.configure in MyApp/MyAppApp.swift gets its key from code",
    },
  ])("warns about $name without printing keys", ({ swift, message }) =>
    Effect.gen(function* () {
      const { state, audit } = yield* setup;
      state.swift = swift;
      const check = (yield* audit)["Production publishable key: Release"];
      expect(check?.status).toBe("warn");
      expect(check?.message).toContain(message);
      expect(check?.remedy).toContain("with the production publishable key from");
      expect(JSON.stringify(check)).not.toMatch(/pk_(test|live)_[A-Za-z0-9]/);
    }),
  );

  it.effect("follows an Info.plist entry to Release's build setting", () =>
    Effect.gen(function* () {
      const { project, root, state, audit } = yield* setup;
      project.write(
        join(root, "MyApp/Info.plist"),
        `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>ClerkPublishableKey</key><string>$(CLERK_PUBLISHABLE_KEY)</string></dict></plist>\n`,
      );
      state.swift = `Clerk.configure(publishableKey: Bundle.main.object(forInfoDictionaryKey: "ClerkPublishableKey") as! String)`;
      state.release = { INFOPLIST_FILE: "MyApp/Info.plist", CLERK_PUBLISHABLE_KEY: LIVE };
      expect((yield* audit)["Production publishable key: Release"]).toMatchObject({
        status: "pass",
        message:
          "Release uses the production instance's publishable key (from the Info.plist entry ClerkPublishableKey, set by the CLERK_PUBLISHABLE_KEY build setting).",
      });
    }),
  );
});

it.effect("doctor appends the production checks after the development ones", () =>
  Effect.gen(function* () {
    const { project, root, state, dependencies } = yield* setup;
    project.write(join(root, "MyApp/MyAppApp.swift"), state.swift);
    const report = yield* runNativeEffect(
      doctor({
        root,
        products: "core",
        minimumVersion: "1.0.0",
        inspectOnly: true,
        remote: { applicationId: "app_test" },
      }),
      dependencies(),
    );
    const names = report.checks.map((check) => check.name);
    expect(names.slice(-3)).toEqual([
      "Production native registration",
      "Production associated domain: Release",
      "Production publishable key: Release",
    ]);
    expect(report.checks.find((check) => check.name === "Native identity")?.status).toBe("pass");
  }),
);

it.effect(
  "doctor doesn't carry a development prefix that differs from the signing team to production",
  () =>
    Effect.gen(function* () {
      const { project, root, state, dependencies } = yield* setup;
      project.write(join(root, "MyApp/MyAppApp.swift"), state.swift);
      state.devPrefix = "OLDTEAM123";
      state.registrations = [];
      const report = yield* runNativeEffect(
        doctor({
          root,
          products: "core",
          minimumVersion: "1.0.0",
          inspectOnly: true,
          remote: { applicationId: "app_test" },
        }),
        dependencies(),
      );
      expect(report.checks.find((check) => check.name === "App ID Prefix")?.status).toBe("warn");
      const production = report.checks.find(
        (check) => check.name === "Production native registration",
      );
      expect(production?.status).toBe("warn");
      expect(production?.message).toContain("ABCDE12345");
      expect(production?.message).not.toContain("OLDTEAM123");
    }),
);

it.effect("doctor warns when production's own registration differs from the signing team", () =>
  Effect.gen(function* () {
    const { project, root, state, dependencies } = yield* setup;
    project.write(join(root, "MyApp/MyAppApp.swift"), state.swift);
    state.devPrefix = "OLDTEAM123";
    state.registrations = [registration("com.example.MyApp", "PRODTEAM12")];
    const options = {
      root,
      products: "core" as const,
      minimumVersion: "1.0.0",
      inspectOnly: true,
      remote: { applicationId: "app_test" },
    };
    const report = yield* runNativeEffect(doctor(options), dependencies());
    const check = report.checks.find((check) => check.name === "Production App ID Prefix");
    expect(check?.status).toBe("warn");
    expect(check?.message).toContain(
      "Release: Clerk's production native registration for com.example.MyApp uses App ID Prefix PRODTEAM12, but the app is signed by team ABCDE12345.",
    );
    expect(check?.remedy).toContain("on the production instance in the Clerk Dashboard");
    expect(check?.remedy).toContain("the production registration is right as it is");
    expect(check?.remedy).not.toContain("--app-id-prefix");
    expect(check?.remedy).toContain("/instances/ins_prod/native-applications");

    // A production registration that matches the signing team passes, as before.
    state.registrations = [registration("com.example.MyApp")];
    const matched = yield* runNativeEffect(doctor(options), dependencies());
    expect(matched.checks.some((check) => check.name === "Production App ID Prefix")).toBe(false);
    expect(
      matched.checks.find((check) => check.name === "Production native registration")?.status,
    ).toBe("pass");
  }),
);

it.effect(
  "on macOS, doctor checks production against the signing team when the development prefix is stale",
  () =>
    Effect.gen(function* () {
      const { project, root, state, dependencies } = yield* setupOn("macos");
      project.write(join(root, "MyApp/MyAppApp.swift"), state.swift);
      state.platform = "macos";
      state.devPrefix = "DEVTEAM123";
      state.registrations = [registration("com.example.MyApp", "PRODTEAM12")];
      const report = yield* runNativeEffect(
        doctor({
          root,
          products: "core",
          minimumVersion: "1.0.0",
          inspectOnly: true,
          // Passing the stale prefix doesn't confirm it on a Mac.
          remote: { applicationId: "app_test", appIdPrefix: "DEVTEAM123" },
        }),
        dependencies(),
      );
      expect(report.checks.find((check) => check.name === "App ID Prefix")?.status).toBe("warn");
      expect(
        report.checks.find((check) => check.name === "Production native registration")?.status,
      ).toBe("warn");

      state.registrations = [registration("com.example.MyApp", "ABCDE12345")];
      const fixed = yield* runNativeEffect(
        doctor({
          root,
          products: "core",
          minimumVersion: "1.0.0",
          inspectOnly: true,
          remote: { applicationId: "app_test" },
        }),
        dependencies(),
      );
      expect(
        fixed.checks.find((check) => check.name === "Production native registration")?.status,
      ).toBe("pass");
    }),
);

it.effect(
  "clerk doctor gives the App ID Prefix warning its own remedy and takes --app-id-prefix",
  () =>
    Effect.gen(function* () {
      const { project, root, state, dependencies } = yield* setup;
      project.write(join(root, "MyApp/MyAppApp.swift"), state.swift);
      state.devPrefix = "LEGACY1234";
      const profile = { profile: { appId: "app_test" } } as unknown as ResolvedProfile;
      const warned = yield* runNativeEffect(runIOSDoctorChecks(profile, { root }), dependencies());
      expect(warned.find((result) => result.name === "App ID Prefix")).toMatchObject({
        status: "warn",
        remedy: expect.stringContaining("rerun with --app-id-prefix LEGACY1234 to confirm it"),
      });
      const confirmed = yield* runNativeEffect(
        runIOSDoctorChecks(profile, { root, appIdPrefix: "LEGACY1234" }),
        dependencies(),
      );
      expect(confirmed.some((result) => result.name === "App ID Prefix")).toBe(false);
      expect(confirmed.find((result) => result.name === "Native identity")?.status).toBe("pass");
    }),
);

it.effect("clerk doctor shows each production check's own remedy, not clerk init's", () =>
  Effect.gen(function* () {
    const { project, root, state, dependencies } = yield* setup;
    project.write(join(root, "MyApp/MyAppApp.swift"), state.swift);
    const profile = { profile: { appId: "app_test" } } as unknown as ResolvedProfile;
    const results = yield* runNativeEffect(runIOSDoctorChecks(profile, { root }), dependencies());
    const domain = results.find(
      (result) => result.name === "Production associated domain: Release",
    );
    expect(domain?.status).toBe("warn");
    expect(domain?.remedy).toContain("Associated Domains for Release");
    expect(
      results.find((result) => result.name === "Production native registration"),
    ).toMatchObject({
      status: "pass",
      remedy: undefined,
    });
  }),
);
