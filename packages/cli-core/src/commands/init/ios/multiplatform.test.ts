import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { build, parse } from "@bacons/xcode/json";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { useCaptureLog } from "../../../test/lib/stubs.ts";
import { capabilityFixture } from "./capability-test-helpers.ts";
import { IOS_FIXTURE_IDS as ids, treeDigest } from "./test-helpers.ts";
import { planAllCapabilities } from "./capabilities.ts";
import * as coordinator from "./coordinator.ts";
import * as files from "./files.ts";
import { runAppleInit } from "./coordinator.ts";
import { doctor } from "./doctor.ts";
import { applySetup, describePreview, prepareSetup } from "./workflow.ts";
import { inspectSelectedProject, type CommandRunner } from "./xcode.ts";
import { runIOSDoctorChecks } from "../../doctor/ios.ts";
import type { DoctorContext } from "../../doctor/types.ts";

const captured = useCaptureLog();
const roots: string[] = [];
// Doctor's iOS checks run only where Xcode can set up the project.
let canSetUpXcode: ReturnType<typeof spyOn>;
beforeAll(() => {
  canSetUpXcode = spyOn(coordinator, "canSetUpXcode").mockReturnValue(true);
});
afterAll(() => canSetUpXcode.mockRestore());
afterEach(async () => {
  process.exitCode = 0;
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const DOMAIN = "webcredentials:fixture.clerk.accounts.dev";

/** Xcode's Multiplatform App template, signed by a team Xcode marks personal or paid. */
async function fixture(
  options: { personal?: boolean; entitlements?: boolean; appleInClerk?: boolean } = {},
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "clerk-multiplatform-")));
  roots.push(root);
  const f = await capabilityFixture(root, "multiplatform");
  if (options.entitlements === false) await editTargetSettings(f.path, {});
  if (options.appleInClerk)
    f.state.apple = { ...f.state.apple, enabled: true, bundle_id: "com.example.MyApp" };
  const run = f.dependencies.run;
  const dependencies = {
    ...f.dependencies,
    xcodeTeams: [{ id: "TEAMID1234", name: "Sean Perez", personal: options.personal === true }],
    run: (async (command, cwd, signal) => {
      const rows = JSON.parse(await run(command, cwd, signal));
      for (const row of rows) row.buildSettings.DEVELOPMENT_TEAM = "TEAMID1234";
      return JSON.stringify(rows);
    }) satisfies CommandRunner,
  };
  return { ...f, dependencies };
}

/** Replaces the target's entitlement routes in both configurations, leaving other settings alone. */
async function editTargetSettings(path: string, settings: Record<string, string>) {
  const graph = parse(await readFile(path, "utf8"));
  for (const id of [ids.targetDebug, ids.targetRelease]) {
    const buildSettings = (graph.objects![id] as any).buildSettings;
    delete buildSettings.CODE_SIGN_ENTITLEMENTS;
    Object.assign(buildSettings, settings);
  }
  await writeFile(path, build(graph));
}

function targetSettings(source: string, id: string): Record<string, string> {
  return (parse(source).objects as Record<string, any>)[id].buildSettings;
}

/** The target's values for `keys` in Debug and then Release, so a failure names the configuration. */
function configurationSettings(source: string, keys: string[]) {
  return [ids.targetDebug, ids.targetRelease].map((id) => {
    const settings = targetSettings(source, id);
    return Object.fromEntries(keys.map((key) => [key, settings[key]]));
  });
}

const MAC_ROUTE = "CODE_SIGN_ENTITLEMENTS[sdk=macosx*]";

async function init(f: Awaited<ReturnType<typeof fixture>>) {
  captured.clear();
  await runAppleInit(
    { root: f.root, agent: true, json: true, appIdPrefix: "TEAMID1234" },
    "app_test",
    f.dependencies,
  );
  return JSON.parse(captured.out);
}

async function doctorChecks(f: Awaited<ReturnType<typeof fixture>>) {
  const ctx = {
    getProfile: async () => ({ profile: { appId: "app_test" } }),
  } as unknown as DoctorContext;
  return runIOSDoctorChecks(ctx, { root: f.root }, f.dependencies);
}

test("inspects each configuration for iOS and macOS, and names the platforms it leaves alone", async () => {
  const f = await fixture();
  const commands: string[][] = [];
  const inspection = await inspectSelectedProject(
    { root: f.root, products: "ui", minimumVersion: "1.0.0" },
    async (command, cwd, signal) => {
      commands.push(command);
      return f.dependencies.run(command, cwd, signal);
    },
  );
  expect(
    inspection.contexts.map(({ selection }) => `${selection.configuration}/${selection.sdk}`),
  ).toEqual(["Debug/iphoneos", "Debug/macosx", "Release/iphoneos", "Release/macosx"]);
  expect(inspection.unsupportedPlatforms).toEqual(["xros"]);
  expect(inspection.platformNeutralSettingsJSON).toHaveLength(2);
  expect(
    commands.map((command) =>
      command.includes("-sdk") ? command[command.indexOf("-sdk") + 1] : "auto",
    ),
  ).toEqual(["auto", "iphoneos", "macosx", "auto", "iphoneos", "macosx"]);
});

test("a target whose default SDK is iOS but which also lists macOS is inspected for both", async () => {
  const f = await fixture();
  const run: CommandRunner = async (command, cwd, signal) => {
    const rows = JSON.parse(await f.dependencies.run(command, cwd, signal));
    // SDKROOT = iphoneos: Xcode resolves iOS by default and macOS only when asked.
    if (!command.includes("-sdk")) rows[0].buildSettings.PLATFORM_NAME = "iphoneos";
    return JSON.stringify(rows);
  };
  const inspection = await inspectSelectedProject(
    { root: f.root, products: "ui", minimumVersion: "1.0.0" },
    run,
  );
  expect(
    inspection.contexts.map(({ selection }) => `${selection.configuration}/${selection.sdk}`),
  ).toEqual(["Debug/iphoneos", "Debug/macosx", "Release/iphoneos", "Release/macosx"]);
  expect(inspection.unsupportedPlatforms).toEqual(["xros"]);
});

test("an iOS target that also lists visionOS names it as a platform Clerk doesn't set up", async () => {
  const f = await fixture();
  const run: CommandRunner = async (command, cwd, signal) => {
    const rows = JSON.parse(await f.dependencies.run(command, cwd, signal));
    Object.assign(rows[0].buildSettings, {
      PLATFORM_NAME: "iphoneos",
      SUPPORTED_PLATFORMS: "iphoneos iphonesimulator xros xrsimulator",
    });
    return JSON.stringify(rows);
  };
  const inspection = await inspectSelectedProject(
    { root: f.root, products: "ui", minimumVersion: "1.0.0" },
    run,
  );
  expect(
    inspection.contexts.map(({ selection }) => `${selection.configuration}/${selection.sdk}`),
  ).toEqual(["Debug/iphoneos", "Release/iphoneos"]);
  expect(inspection.unsupportedPlatforms).toEqual(["xros"]);
});

test("a target listing only platforms Clerk doesn't set up still needs manual setup", async () => {
  const f = await fixture();
  const run: CommandRunner = async (command, cwd, signal) => {
    const rows = JSON.parse(await f.dependencies.run(command, cwd, signal));
    rows[0].buildSettings.SUPPORTED_PLATFORMS = "xros xrsimulator";
    return JSON.stringify(rows);
  };
  await expect(
    inspectSelectedProject({ root: f.root, products: "ui", minimumVersion: "1.0.0" }, run),
  ).rejects.toThrow("Select an iOS or macOS build context; this platform needs manual setup.");
});

test("a paid team keeps one shared entitlements file for both platforms", async () => {
  const f = await fixture({ appleInClerk: true });
  const result = await init(f);
  expect(result.status).not.toBe("incomplete");
  const shared = await readFile(join(f.root, "MyApp/MyApp.entitlements"), "utf8");
  expect(shared).toContain(DOMAIN);
  expect(shared).toContain("com.apple.developer.applesignin");
  // The sandboxed Mac build needs outgoing network access; iOS ignores the sandbox keys.
  expect(shared).toContain("com.apple.security.network.client");
  expect(shared).toContain("com.apple.security.files.user-selected.read-only");
  const source = await readFile(f.path, "utf8");
  const sharedSettings = {
    CODE_SIGN_ENTITLEMENTS: "MyApp/MyApp.entitlements",
    [MAC_ROUTE]: undefined,
    "ENABLE_OUTGOING_NETWORK_CONNECTIONS[sdk=macosx*]": "YES",
  };
  expect(configurationSettings(source, Object.keys(sharedSettings))).toEqual([
    sharedSettings,
    sharedSettings,
  ]);
  expect(result.changedFiles).toEqual([
    "MyApp/MyApp.entitlements",
    "MyApp.xcodeproj/project.pbxproj",
  ]);
  // One registration covers both platforms.
  expect(f.state.apps.map((app) => app.bundle_id)).toEqual(["com.example.MyApp"]);
  expect(result.handoff.context.platforms).toEqual(["iphoneos", "macosx"]);
  expect(result.handoff.context.unsupportedPlatforms).toEqual(["xros"]);
  expect(result.handoff.configurations).toEqual(["Debug", "Release"]);
  expect(
    result.handoff.remaining.some((item: { id: string }) => item.id === "associated-domains"),
  ).toBe(false);
});

test("a Personal Team splits the shared file so the Mac build has no Associated Domain", async () => {
  const f = await fixture({ personal: true, appleInClerk: true });
  const original = await readFile(join(f.root, "MyApp/MyApp.entitlements"), "utf8");
  const result = await init(f);
  expect(result.status).toBe("manual-steps-required");
  const iOS = await readFile(join(f.root, "MyApp/MyApp.entitlements"), "utf8");
  expect(iOS).toContain(DOMAIN);
  expect(iOS).not.toContain("com.apple.developer.applesignin");
  const mac = await readFile(join(f.root, "MyApp/MyApp-macOS.entitlements"), "utf8");
  expect(mac).not.toContain("com.apple.developer.associated-domains");
  expect(mac).not.toContain("com.apple.developer.applesignin");
  // The copy keeps everything the shared file had.
  const kept = [
    "com.apple.security.app-sandbox",
    "com.apple.security.files.user-selected.read-only",
  ];
  expect(kept.filter((key) => !original.includes(key))).toEqual([]);
  expect(kept.filter((key) => !mac.includes(key))).toEqual([]);
  expect(mac).toContain("com.apple.security.network.client");
  const source = await readFile(f.path, "utf8");
  const splitSettings = {
    CODE_SIGN_ENTITLEMENTS: "MyApp/MyApp.entitlements",
    [MAC_ROUTE]: "MyApp/MyApp-macOS.entitlements",
  };
  expect(configurationSettings(source, Object.keys(splitSettings))).toEqual([
    splitSettings,
    splitSettings,
  ]);
  // The JSON handoff says the Mac side lost passkeys and AutoFill, and that iOS keeps them.
  const domains = result.handoff.remaining.filter(
    (item: { id: string }) => item.id === "associated-domains",
  );
  expect(domains).toHaveLength(1);
  expect(domains[0].detail).toContain("left out of the macOS app");
  expect(domains[0].detail).toContain("passkeys and password AutoFill stay off on Mac");
  expect(domains[0].detail).toContain("The iOS app keeps them");

  // Rerunning changes nothing, and doctor finds both platforms set up.
  const project = await readFile(f.path, "utf8");
  const rerun = await init(f);
  expect(rerun.changedFiles).toEqual([]);
  expect(await readFile(f.path, "utf8")).toBe(project);
  const checks = await doctorChecks(f);
  expect(
    checks
      .filter((check) => check.name.startsWith("Capabilities:"))
      .map((check) => [/MyApp, (\w+, \w+);/.exec(check.name)?.[1], check.status]),
  ).toEqual([
    ["Debug, iphoneos", "pass"],
    ["Debug, macosx", "pass"],
    ["Release, iphoneos", "pass"],
    ["Release, macosx", "pass"],
  ]);
  const personal = checks.find((check) => check.name === "Personal Team");
  expect(personal?.message).toContain("those stay off in the macOS app");
  expect(personal?.message).toContain("The iOS app keeps its Associated Domains");
  expect(personal?.message).not.toContain("left out");
});

test("a Mac build its own paid team signs keeps Associated Domains when a Personal Team signs iOS", async () => {
  const f = await fixture({ personal: true });
  const run = f.dependencies.run;
  f.dependencies.run = async (command, cwd, signal) => {
    const rows = JSON.parse(await run(command, cwd, signal));
    if (command.includes("macosx"))
      for (const row of rows) row.buildSettings.DEVELOPMENT_TEAM = "PAIDTEAM12";
    return JSON.stringify(rows);
  };
  f.dependencies.xcodeTeams = [
    ...f.dependencies.xcodeTeams,
    { id: "PAIDTEAM12", name: "Example Inc.", personal: false },
  ];
  const result = await init(f);
  // One shared file, with the domain both builds can sign.
  expect(await readFile(join(f.root, "MyApp/MyApp.entitlements"), "utf8")).toContain(DOMAIN);
  await expect(readFile(join(f.root, "MyApp/MyApp-macOS.entitlements"), "utf8")).rejects.toThrow();
  const remaining: { id: string; detail: string }[] = result.handoff.remaining;
  expect(remaining.some((item) => item.id === "associated-domains")).toBe(false);
  expect(remaining.some((item) => item.id.startsWith("capabilities:"))).toBe(false);
  const personal = (await doctorChecks(f)).find((check) => check.name === "Personal Team");
  expect(personal?.message).toBe(
    "This app's iOS build is signed by a Personal Team, which can't use Sign in with Apple. Its macOS build is signed by a paid team.",
  );
});

test("the setup preview tells a person at the terminal the Mac side has no passkeys", async () => {
  const f = await fixture({ personal: true });
  const preview = await prepareSetup(
    { ...f.options, signInWithApple: false, personalTeam: true },
    f.dependencies,
  );
  coordinator.printSetupPreview(preview);
  expect(captured.err).toContain("Set up MyApp for iOS and macOS (Debug, Release)");
  expect(captured.err).toContain("Create MyApp/MyApp-macOS.entitlements");
  expect(captured.err).toContain("Associated Domains were left out of the macOS app");
  expect(captured.err).toContain("visionOS build isn't set up or checked");
  const described = describePreview(preview);
  expect(described.context).toMatchObject({ platforms: ["iphoneos", "macosx"] });
  expect(described.coverage).toMatchObject({ unsupportedPlatforms: ["xros"] });
  expect(preview.local.postInstructions[0]).toContain(
    "Platforms Clerk doesn't set up or check: visionOS (they still link the same packages",
  );
});

test("the human setup result says the Mac side has no passkeys and iOS keeps them", async () => {
  const f = await fixture({ personal: true });
  await runAppleInit(
    { root: f.root, agent: true, appIdPrefix: "TEAMID1234" },
    "app_test",
    f.dependencies,
  );
  const result = captured.err.split("Next steps:")[0]!.split("native registration verified")[1];
  expect(result).toContain("Associated Domains were left out of the macOS app");
  expect(result).toContain("The iOS app keeps them");
});

test("without an entitlements file, a paid team gets one file and a Personal Team only an iOS one", async () => {
  const paid = await fixture({ entitlements: false });
  await init(paid);
  let source = await readFile(paid.path, "utf8");
  expect(targetSettings(source, ids.targetDebug)).toMatchObject({
    "CODE_SIGN_ENTITLEMENTS[sdk=iphone*]": "MyApp.entitlements",
    "CODE_SIGN_ENTITLEMENTS[sdk=macosx*]": "MyApp.entitlements",
  });
  expect(await readFile(join(paid.root, "MyApp.entitlements"), "utf8")).toContain(DOMAIN);
  expect(await Bun.file(join(paid.root, "MyApp-macOS.entitlements")).exists()).toBe(false);

  const personal = await fixture({ personal: true, entitlements: false });
  const result = await init(personal);
  source = await readFile(personal.path, "utf8");
  const settings = targetSettings(source, ids.targetRelease);
  expect(settings["CODE_SIGN_ENTITLEMENTS[sdk=iphone*]"]).toBe("MyApp.entitlements");
  expect(settings["CODE_SIGN_ENTITLEMENTS[sdk=macosx*]"]).toBeUndefined();
  expect(settings["ENABLE_OUTGOING_NETWORK_CONNECTIONS[sdk=macosx*]"]).toBe("YES");
  expect(await readFile(join(personal.root, "MyApp.entitlements"), "utf8")).toContain(DOMAIN);
  expect(
    result.handoff.remaining.some((item: { detail: string }) =>
      item.detail.includes("left out of the macOS app"),
    ),
  ).toBe(true);
});

test("a Mac copy that would replace an existing file needs manual setup instead", async () => {
  const f = await fixture();
  await writeFile(join(f.root, "MyApp/MyApp-macOS.entitlements"), "<plist/>");
  const inspection = await inspectSelectedProject(
    { root: f.root, products: "ui", minimumVersion: "1.0.0" },
    f.dependencies.run,
  );
  const plan = await planAllCapabilities(
    inspection,
    inspection.document.source,
    "fixture.clerk.accounts.dev",
    false,
    (selection) => selection.sdk !== "macosx",
  );
  expect(plan.status).toBe("manual");
  expect(plan.reason).toContain("The proposed new entitlement file already exists");
  expect(plan.actions.some((action) => action.path.endsWith("-macOS.entitlements"))).toBe(false);
});

test("different Bundle IDs per platform stop setup before any write, and doctor names them", async () => {
  const f = await fixture();
  await editTargetSettings(f.path, {
    CODE_SIGN_ENTITLEMENTS: "MyApp/MyApp.entitlements",
    "PRODUCT_BUNDLE_IDENTIFIER[sdk=macosx*]": "com.example.MyApp.mac",
  });
  const before = await readFile(f.path, "utf8");
  await expect(
    runAppleInit(
      { root: f.root, agent: true, json: true, appIdPrefix: "TEAMID1234" },
      "app_test",
      f.dependencies,
    ),
  ).rejects.toThrow(
    "This target builds com.example.MyApp for iOS and com.example.MyApp.mac for macOS. Clerk registers one Bundle ID",
  );
  expect(await readFile(f.path, "utf8")).toBe(before);
  expect(f.state.events).toEqual([]);
  const report = await doctor(
    { ...f.options, remote: { applicationId: "app_test" } },
    f.dependencies,
  );
  expect(report.checks.find((check) => check.name === "Native identity")?.message).toContain(
    "com.example.MyApp.mac for macOS",
  );
});

test("a configuration whose platforms build different Bundle IDs stops setup, even when another configuration agrees", async () => {
  const f = await fixture();
  const graph = parse(await readFile(f.path, "utf8"));
  Object.assign((graph.objects![ids.targetDebug] as any).buildSettings, {
    PRODUCT_BUNDLE_IDENTIFIER: "com.example.MyApp.dev",
  });
  Object.assign((graph.objects![ids.targetRelease] as any).buildSettings, {
    "PRODUCT_BUNDLE_IDENTIFIER[sdk=macosx*]": "com.example.MyApp.mac",
  });
  await writeFile(f.path, build(graph));
  const before = await readFile(f.path, "utf8");
  await expect(
    runAppleInit(
      {
        root: f.root,
        agent: true,
        json: true,
        bundleId: "com.example.MyApp.dev",
        appIdPrefix: "TEAMID1234",
      },
      "app_test",
      f.dependencies,
    ),
  ).rejects.toThrow(
    "This target builds com.example.MyApp for iOS and com.example.MyApp.mac for macOS.",
  );
  expect(await readFile(f.path, "utf8")).toBe(before);
  expect(f.state.events).toEqual([]);
});

test.each([
  ["read from Xcode", undefined],
  ["passed with --bundle-id", "com.example.MyApp"],
])(
  "a Mac Bundle ID that changes after the preview stops setup before anything is written (%s)",
  async (_name, bundleIdentifier) => {
    const f = await fixture();
    const preview = await prepareSetup(
      {
        ...f.options,
        remote: {
          applicationId: "app_test",
          appIdPrefix: "TEAMID1234",
          ...(bundleIdentifier && { bundleIdentifier }),
        },
      },
      f.dependencies,
    );
    const before = await treeDigest(f.root);
    // As if an xcconfig gave the Mac build its own Bundle ID while the user reviewed the preview.
    const run: CommandRunner = async (command, cwd, signal) => {
      const rows = JSON.parse(await f.dependencies.run(command, cwd, signal));
      if (command.includes("macosx"))
        rows[0].buildSettings.PRODUCT_BUNDLE_IDENTIFIER = "com.example.MyApp.mac";
      return JSON.stringify(rows);
    };
    await expect(applySetup(preview, { ...f.dependencies, run })).rejects.toThrow(
      "This target builds com.example.MyApp for iOS and com.example.MyApp.mac for macOS.",
    );
    expect(await treeDigest(f.root)).toEqual(before);
    expect(f.state.events).toEqual([]);
  },
);

test("a registration whose prefix differs from the signing team warns, as for a Mac app", async () => {
  const f = await fixture();
  f.state.apps.push({
    object: "ios_application",
    id: "ios_existing",
    bundle_id: "com.example.MyApp",
    app_id_prefix: "OLDTEAM123",
  });
  captured.clear();
  await runAppleInit({ root: f.root, agent: true, json: true }, "app_test", f.dependencies);
  const result = JSON.parse(captured.out);
  expect(result.identity).toMatchObject({
    appIdPrefix: "OLDTEAM123",
    prefixSource: "clerk-registration",
  });
  expect(result.identity.warnings).toHaveLength(1);
  expect(
    result.handoff.remaining.filter((item: { id: string }) => item.id === "app-id-prefix-review"),
  ).toHaveLength(1);
});

test("doctor checks each configuration on both platforms", async () => {
  const f = await fixture({ appleInClerk: true });
  const checks = await doctorChecks(f);
  const coverage = checks.find((check) => check.name === "Xcode configuration coverage");
  expect(coverage?.status).toBe("warn");
  expect(coverage?.message).toContain("Inspected Debug, Release for iOS and macOS");
  expect(coverage?.message).toContain(
    "Clerk doesn't set up this target's other platforms: visionOS.",
  );
  expect(
    checks
      .filter((check) => check.name.startsWith("Apple entitlement:"))
      .map((check) => check.name),
  ).toEqual([
    "Apple entitlement: Debug (iOS)",
    "Apple entitlement: Debug (macOS)",
    "Apple entitlement: Release (iOS)",
    "Apple entitlement: Release (macOS)",
  ]);
  expect(
    checks.filter((check) => check.name.startsWith("Capabilities:")).map((check) => check.status),
  ).toEqual(["warn", "warn", "warn", "warn"]);
});

test("production checks name the platform of each Release build", async () => {
  const f = await fixture({ personal: true });
  await init(f);
  const live = `pk_live_${btoa("clerk.example.com$")}`;
  const fetchApplication = f.dependencies.api.fetchApplication;
  f.dependencies.api.fetchApplication = async (id, options) => {
    const application = await fetchApplication(id, options);
    return {
      ...application,
      instances: [
        ...application.instances,
        { instance_id: "ins_prod", environment_type: "production", publishable_key: live },
      ],
    };
  };
  const report = await doctor(
    { ...f.options, remote: { applicationId: "app_test" } },
    f.dependencies,
  );
  const domains = report.checks.filter((check) =>
    check.name.startsWith("Production associated domain:"),
  );
  expect(domains.map((check) => check.name)).toEqual([
    "Production associated domain: Release (iOS)",
    "Production associated domain: Release (macOS)",
  ]);
  expect(domains[1]!.message).toContain("Release (macOS) entitlements don't include");
});

const SHARED_WITH_DOMAIN = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>com.apple.security.app-sandbox</key>
\t<true/>
\t<key>com.apple.developer.associated-domains</key>
\t<array>
\t\t<string>${DOMAIN}</string>
\t\t<string>applinks:example.com</string>
\t</array>
\t<key>com.apple.developer.applesignin</key>
\t<array>
\t\t<string>Default</string>
\t</array>
\t<key>com.apple.security.files.user-selected.read-only</key>
\t<true/>
</dict>
</plist>
`;

test("a Personal Team's shared file that already has Associated Domains is split too", async () => {
  const f = await fixture({ personal: true });
  const sharedPath = join(f.root, "MyApp/MyApp.entitlements");
  await writeFile(sharedPath, SHARED_WITH_DOMAIN);

  // Doctor writes nothing, so before setup it warns and says setup can split the file.
  const before = await doctorChecks(f);
  const macWarnings = before.filter((check) =>
    check.name.startsWith("Personal Team entitlements:"),
  );
  expect(macWarnings.map((check) => check.name)).toEqual([
    "Personal Team entitlements: Debug (iOS and macOS)",
    "Personal Team entitlements: Release (iOS and macOS)",
  ]);
  expect(macWarnings[0]!.message).toContain(
    "MyApp/MyApp.entitlements gives the Mac build Associated Domains, which a Personal Team can't sign for a Mac app. Run clerk init to give macOS its own copy without them",
  );
  // Sign in with Apple blocks both platforms, so it's still reported, not removed.
  expect(macWarnings[0]!.message).toContain("still has Sign in with Apple");

  const result = await init(f);
  // iOS keeps the shared file untouched.
  expect(await readFile(sharedPath, "utf8")).toBe(SHARED_WITH_DOMAIN);
  const mac = await readFile(join(f.root, "MyApp/MyApp-macOS.entitlements"), "utf8");
  expect(mac).not.toContain("com.apple.developer.associated-domains");
  expect(mac).not.toContain("applinks:");
  expect(
    [
      "com.apple.security.app-sandbox",
      "com.apple.developer.applesignin",
      "com.apple.security.files.user-selected.read-only",
      "com.apple.security.network.client",
    ].filter((key) => !mac.includes(key)),
  ).toEqual([]);
  expect(mac).toContain(
    "\t<key>com.apple.security.app-sandbox</key>\n\t<true/>\n\t<key>com.apple.developer.applesignin</key>",
  );
  expect(mac).toContain("\t<key>com.apple.security.files.user-selected.read-only</key>\n\t<true/>");
  const source = await readFile(f.path, "utf8");
  expect(configurationSettings(source, [MAC_ROUTE])).toEqual([
    { [MAC_ROUTE]: "MyApp/MyApp-macOS.entitlements" },
    { [MAC_ROUTE]: "MyApp/MyApp-macOS.entitlements" },
  ]);
  const remaining: { id: string; detail: string }[] = result.handoff.remaining;
  expect(remaining.some((item) => item.detail.includes("Associated Domains (on macOS)"))).toBe(
    false,
  );
  expect(remaining.find((item) => item.id === "associated-domains")?.detail).toContain(
    "left out of the macOS app",
  );
  expect(
    remaining.filter((item) => item.id === "personal-team-entitlements").map((item) => item.detail),
  ).toEqual([expect.stringContaining("MyApp/MyApp.entitlements still has Sign in with Apple,")]);

  const project = await readFile(f.path, "utf8");
  const rerun = await init(f);
  expect(rerun.changedFiles).toEqual([]);
  expect(await readFile(f.path, "utf8")).toBe(project);
  expect(await readFile(sharedPath, "utf8")).toBe(SHARED_WITH_DOMAIN);

  const after = await doctorChecks(f);
  const warnings = after.filter((check) => check.name.startsWith("Personal Team entitlements:"));
  expect(warnings.map((check) => check.name)).toEqual([
    "Personal Team entitlements: Debug (iOS)",
    "Personal Team entitlements: Debug (macOS)",
    "Personal Team entitlements: Release (iOS)",
    "Personal Team entitlements: Release (macOS)",
  ]);
  expect(warnings.some((check) => check.message.includes("Associated Domains"))).toBe(false);
  expect(warnings.every((check) => check.message.includes("Sign in with Apple"))).toBe(true);
});

test("a shared file the Mac build of a configuration this run doesn't set up signs with is left alone", async () => {
  const f = await fixture({ personal: true });
  const sharedPath = join(f.root, "MyApp/MyApp.entitlements");
  const shared = await readFile(sharedPath, "utf8");
  const before = await readFile(f.path, "utf8");
  captured.clear();
  await runAppleInit(
    {
      root: f.root,
      agent: true,
      json: true,
      appIdPrefix: "TEAMID1234",
      xcodeConfiguration: "Debug",
    },
    "app_test",
    f.dependencies,
  );
  const result = JSON.parse(captured.out);
  // Release's Mac build would sign the domain a Personal Team can't sign for a Mac app.
  expect(await readFile(sharedPath, "utf8")).toBe(shared);
  await expect(readFile(join(f.root, "MyApp/MyApp-macOS.entitlements"), "utf8")).rejects.toThrow();
  const source = await readFile(f.path, "utf8");
  expect(configurationSettings(source, [MAC_ROUTE])).toEqual(
    configurationSettings(before, [MAC_ROUTE]),
  );
  const remaining: { id: string; detail: string }[] = result.handoff.remaining;
  const capabilities = remaining.filter((item) => item.id.startsWith("capabilities:"));
  expect(capabilities.map((item) => /MyApp, (\w+, \w+);/.exec(item.id)?.[1])).toEqual([
    "Debug, iphoneos",
    "Debug, macosx",
  ]);
  for (const item of capabilities)
    expect(item.detail).toContain(
      "The macOS build in Release, which this run doesn't set up, also signs with MyApp/MyApp.entitlements",
    );
  expect(capabilities[0]!.detail).toContain(
    "MyApp/MyApp.entitlements can't get the Associated Domain.",
  );
});

test("a shared file with Associated Domains whose Mac copy can't be made leaves iOS for review too", async () => {
  const f = await fixture({ personal: true });
  const sharedPath = join(f.root, "MyApp/MyApp.entitlements");
  await writeFile(sharedPath, SHARED_WITH_DOMAIN);
  await writeFile(join(f.root, "MyApp/MyApp-macOS.entitlements"), "<plist/>");
  const result = await init(f);
  expect(await readFile(sharedPath, "utf8")).toBe(SHARED_WITH_DOMAIN);
  const capabilities = (result.handoff.remaining as { id: string; detail: string }[]).filter(
    (item) => item.id.startsWith("capabilities:"),
  );
  expect(capabilities.map((item) => /MyApp, (\w+, \w+);/.exec(item.id)?.[1])).toEqual([
    "Debug, iphoneos",
    "Debug, macosx",
    "Release, iphoneos",
    "Release, macosx",
  ]);
  for (const item of capabilities.filter((item) => item.id.includes("iphoneos")))
    expect(item.detail).toContain(
      "MyApp/MyApp.entitlements has Associated Domains, and the macOS build signs with it too",
    );
  for (const item of capabilities.filter((item) => item.id.includes("macosx")))
    expect(item.detail).toContain("The proposed new entitlement file already exists");
});

test("a single-platform Mac app's Associated Domains are still reported, not changed", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "clerk-multiplatform-")));
  roots.push(root);
  const f = await capabilityFixture(root, "macos");
  await writeFile(join(root, "MyApp/MyApp.entitlements"), SHARED_WITH_DOMAIN);
  const run = f.dependencies.run;
  const dependencies = {
    ...f.dependencies,
    xcodeTeams: [{ id: "TEAMID1234", name: "Sean Perez", personal: true }],
    run: (async (command, cwd, signal) => {
      const rows = JSON.parse(await run(command, cwd, signal));
      for (const row of rows) row.buildSettings.DEVELOPMENT_TEAM = "TEAMID1234";
      return JSON.stringify(rows);
    }) satisfies CommandRunner,
  };
  const result = await init({ ...f, dependencies } as Awaited<ReturnType<typeof fixture>>);
  expect(await Bun.file(join(root, "MyApp/MyApp-macOS.entitlements")).exists()).toBe(false);
  expect(await readFile(join(root, "MyApp/MyApp.entitlements"), "utf8")).toContain(
    "com.apple.developer.associated-domains",
  );
  expect(
    result.handoff.remaining.find(
      (item: { id: string }) => item.id === "personal-team-entitlements",
    )?.detail,
  ).toContain(
    "still has Sign in with Apple and Associated Domains, which a Personal Team can't sign",
  );
});

function personalTeam(f: Awaited<ReturnType<typeof fixture>>, personal: boolean) {
  f.dependencies.xcodeTeams = [{ id: "TEAMID1234", name: "Sean Perez", personal }];
}

async function expectRerunChangesNothing(f: Awaited<ReturnType<typeof fixture>>) {
  const project = await readFile(f.path, "utf8");
  const rerun = await init(f);
  expect(rerun.changedFiles).toEqual([]);
  expect(await readFile(f.path, "utf8")).toBe(project);
}

test("a Mac copy setup can't create leaves the shared file without Associated Domains", async () => {
  const f = await fixture({ personal: true });
  const sharedPath = join(f.root, "MyApp/MyApp.entitlements");
  const shared = await readFile(sharedPath, "utf8");
  await writeFile(join(f.root, "MyApp/MyApp-macOS.entitlements"), "<plist/>");
  const result = await init(f);
  expect(await readFile(sharedPath, "utf8")).toBe(shared);
  expect(await readFile(join(f.root, "MyApp/MyApp-macOS.entitlements"), "utf8")).toBe("<plist/>");
  const source = await readFile(f.path, "utf8");
  expect(configurationSettings(source, [MAC_ROUTE])).toEqual([
    { [MAC_ROUTE]: undefined },
    { [MAC_ROUTE]: undefined },
  ]);
  const remaining: { id: string; detail: string }[] = result.handoff.remaining;
  expect(remaining.some((item) => item.detail.includes("left out of the macOS app"))).toBe(false);
  const capabilities = remaining.filter((item) => item.id.startsWith("capabilities:"));
  expect(capabilities.map((item) => /MyApp, (\w+, \w+);/.exec(item.id)?.[1])).toEqual([
    "Debug, iphoneos",
    "Debug, macosx",
    "Release, iphoneos",
    "Release, macosx",
  ]);
  for (const item of capabilities)
    expect(item.detail).toContain(
      "Give macOS its own entitlements file without Associated Domains in Xcode, or choose a paid Apple Developer Program team",
    );
  expect(capabilities[0]!.detail).toContain(
    "MyApp/MyApp.entitlements can't get the Associated Domain",
  );
  expect(capabilities[1]!.detail).toContain("The proposed new entitlement file already exists");
});

test("a Mac build setup can't finish keeps the domain iOS wants out of the file they share", async () => {
  const f = await fixture({ personal: true });
  await editTargetSettings(f.path, {
    CODE_SIGN_ENTITLEMENTS: "MyApp/MyApp.entitlements",
    "ENABLE_OUTGOING_NETWORK_CONNECTIONS[arch=arm64]": "NO",
  });
  const sharedPath = join(f.root, "MyApp/MyApp.entitlements");
  const shared = await readFile(sharedPath, "utf8");
  const result = await init(f);
  expect(await readFile(sharedPath, "utf8")).toBe(shared);
  const remaining: { id: string; detail: string }[] = result.handoff.remaining;
  expect(remaining.some((item) => item.detail.includes("left out of the macOS app"))).toBe(false);
  const iOS = remaining.find((item) => /Debug, iphoneos/.test(item.id));
  expect(iOS?.detail).toContain("MyApp/MyApp.entitlements can't get the Associated Domain");
  expect(remaining.find((item) => /Debug, macosx/.test(item.id))?.detail).toContain(
    "Review conditional network-access settings in Xcode.",
  );
});

test("a Mac build signing a file of its own keeps its warning when the shared file isn't split", async () => {
  const f = await fixture({ personal: true });
  const graph = parse(await readFile(f.path, "utf8"));
  (graph.objects![ids.targetDebug] as any).buildSettings["CODE_SIGN_ENTITLEMENTS[sdk=macosx*]"] =
    "MyApp/Mac.entitlements";
  await writeFile(f.path, build(graph));
  await writeFile(
    join(f.root, "MyApp/Mac.entitlements"),
    '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n\t<key>com.apple.developer.associated-domains</key>\n\t<array>\n\t\t<string>webcredentials:example.com</string>\n\t</array>\n</dict>\n</plist>\n',
  );
  await writeFile(join(f.root, "MyApp/MyApp-macOS.entitlements"), "<plist/>");
  const result = await init(f);
  const remaining: { id: string; detail: string }[] = result.handoff.remaining;
  expect(
    remaining.some((item) =>
      item.detail.includes("MyApp/Mac.entitlements still has Associated Domains"),
    ),
  ).toBe(true);
});

test("switching a Personal Team to a paid team gives the Mac build its own Associated Domains", async () => {
  const f = await fixture({ personal: true, entitlements: false });
  await init(f);
  personalTeam(f, false);
  const result = await init(f);
  expect(result.changedFiles).toEqual([
    "MyApp-macOS.entitlements",
    "MyApp.xcodeproj/project.pbxproj",
  ]);
  expect(await readFile(join(f.root, "MyApp.entitlements"), "utf8")).toContain(DOMAIN);
  expect(await readFile(join(f.root, "MyApp-macOS.entitlements"), "utf8")).toContain(DOMAIN);
  const source = await readFile(f.path, "utf8");
  const routes = {
    "CODE_SIGN_ENTITLEMENTS[sdk=iphone*]": "MyApp.entitlements",
    [MAC_ROUTE]: "MyApp-macOS.entitlements",
  };
  expect(configurationSettings(source, Object.keys(routes))).toEqual([routes, routes]);
  expect(
    result.handoff.remaining.some((item: { id: string }) => item.id.startsWith("capabilities:")),
  ).toBe(false);
  await expectRerunChangesNothing(f);
});

test("switching a paid team to a Personal Team splits the file both platforms shared", async () => {
  const f = await fixture({ entitlements: false });
  await init(f);
  const shared = await readFile(join(f.root, "MyApp.entitlements"), "utf8");
  expect(shared).toContain(DOMAIN);
  personalTeam(f, true);
  const result = await init(f);
  expect(result.changedFiles).toEqual([
    "MyApp-macOS.entitlements",
    "MyApp.xcodeproj/project.pbxproj",
  ]);
  expect(await readFile(join(f.root, "MyApp.entitlements"), "utf8")).toBe(shared);
  expect(await readFile(join(f.root, "MyApp-macOS.entitlements"), "utf8")).not.toContain(
    "com.apple.developer.associated-domains",
  );
  const source = await readFile(f.path, "utf8");
  const routes = {
    "CODE_SIGN_ENTITLEMENTS[sdk=iphone*]": "MyApp.entitlements",
    [MAC_ROUTE]: "MyApp-macOS.entitlements",
  };
  expect(configurationSettings(source, Object.keys(routes))).toEqual([routes, routes]);
  expect(
    result.handoff.remaining.find((item: { id: string }) => item.id === "associated-domains")
      ?.detail,
  ).toContain("left out of the macOS app");
  await expectRerunChangesNothing(f);
});

test("doctor names Sign in with Apple in a file both platforms share once per configuration", async () => {
  const f = await fixture({ personal: true });
  await writeFile(
    join(f.root, "MyApp/MyApp.entitlements"),
    SHARED_WITH_DOMAIN.replace(
      /\t<key>com.apple.developer.associated-domains<\/key>[\s\S]*?<\/array>\n/,
      "",
    ),
  );
  const checks = (await doctorChecks(f)).filter((check) =>
    check.name.startsWith("Personal Team entitlements:"),
  );
  expect(checks.map((check) => check.name)).toEqual([
    "Personal Team entitlements: Debug (iOS and macOS)",
    "Personal Team entitlements: Release (iOS and macOS)",
  ]);
  expect(checks[0]!.message.match(/still has/g)).toHaveLength(1);
  expect(checks[0]!.message).toContain("MyApp/MyApp.entitlements still has Sign in with Apple,");
});

/** Release iOS signs a file of its own; every other context signs the shared file. */
async function releaseIOSOwnFile(f: Awaited<ReturnType<typeof fixture>>, macDebug?: string) {
  const original = await readFile(join(f.root, "MyApp/MyApp.entitlements"), "utf8");
  await writeFile(join(f.root, "MyApp/Release.entitlements"), original);
  const graph = parse(await readFile(f.path, "utf8"));
  (graph.objects![ids.targetRelease] as any).buildSettings["CODE_SIGN_ENTITLEMENTS[sdk=iphone*]"] =
    "MyApp/Release.entitlements";
  if (macDebug) {
    (graph.objects![ids.targetDebug] as any).buildSettings["CODE_SIGN_ENTITLEMENTS[sdk=macosx*]"] =
      macDebug;
    await writeFile(join(f.root, macDebug), original);
  }
  await writeFile(f.path, build(graph));
}

test("a Personal Team gives a Mac build its own copy when iOS writes the domain to its file in another configuration", async () => {
  const f = await fixture({ personal: true });
  await releaseIOSOwnFile(f);
  const result = await init(f);
  expect(await readFile(join(f.root, "MyApp/MyApp.entitlements"), "utf8")).toContain(DOMAIN);
  expect(await readFile(join(f.root, "MyApp/Release.entitlements"), "utf8")).toContain(DOMAIN);
  expect(await readFile(join(f.root, "MyApp/MyApp-macOS.entitlements"), "utf8")).not.toContain(
    "com.apple.developer.associated-domains",
  );
  const source = await readFile(f.path, "utf8");
  expect(configurationSettings(source, [MAC_ROUTE])).toEqual([
    { [MAC_ROUTE]: "MyApp/MyApp-macOS.entitlements" },
    { [MAC_ROUTE]: "MyApp/MyApp-macOS.entitlements" },
  ]);
  expect(targetSettings(source, ids.targetRelease)["CODE_SIGN_ENTITLEMENTS[sdk=iphone*]"]).toBe(
    "MyApp/Release.entitlements",
  );
  const remaining: { id: string; detail: string }[] = result.handoff.remaining;
  expect(remaining.some((item) => item.id.startsWith("capabilities:"))).toBe(false);
  expect(remaining.find((item) => item.id === "associated-domains")?.detail).toContain(
    "left out of the macOS app",
  );
  await expectRerunChangesNothing(f);
  const checks = await doctorChecks(f);
  expect(
    checks.filter((check) => check.name.startsWith("Capabilities:")).map((check) => check.status),
  ).toEqual(["pass", "pass", "pass", "pass"]);
  expect(
    checks.some(
      (check) =>
        check.name.startsWith("Personal Team entitlements:") &&
        check.message.includes("Associated Domains"),
    ),
  ).toBe(false);
});

test("a Mac copy setup can't create in another configuration keeps the domain out of the file iOS shares", async () => {
  const f = await fixture({ personal: true });
  await releaseIOSOwnFile(f, "MyApp/Mac.entitlements");
  const sharedPath = join(f.root, "MyApp/MyApp.entitlements");
  const shared = await readFile(sharedPath, "utf8");
  await writeFile(join(f.root, "MyApp/MyApp-macOS.entitlements"), "<plist/>");
  const result = await init(f);
  expect(await readFile(sharedPath, "utf8")).toBe(shared);
  expect(await readFile(join(f.root, "MyApp/MyApp-macOS.entitlements"), "utf8")).toBe("<plist/>");
  expect(await readFile(join(f.root, "MyApp/Release.entitlements"), "utf8")).toContain(DOMAIN);
  expect(
    targetSettings(await readFile(f.path, "utf8"), ids.targetRelease)[
      "CODE_SIGN_ENTITLEMENTS[sdk=macosx*]"
    ],
  ).toBeUndefined();
  const remaining: { id: string; detail: string }[] = result.handoff.remaining;
  expect(remaining.some((item) => item.detail.includes("left out of the macOS app"))).toBe(false);
  const detail = (context: string) =>
    remaining.find((item) => item.id.startsWith("capabilities:") && item.id.includes(context))
      ?.detail;
  expect(detail("Debug, iphoneos")).toContain(
    "MyApp/MyApp.entitlements can't get the Associated Domain",
  );
  expect(detail("Release, macosx")).toContain("The proposed new entitlement file already exists");
  expect(detail("Release, macosx")).toContain(
    "Give macOS its own entitlements file without Associated Domains in Xcode",
  );
  const checks = await doctorChecks(f);
  expect(
    checks.find((check) => check.name.startsWith("Capabilities: MyApp, Debug, iphoneos"))?.message,
  ).toContain("MyApp/MyApp.entitlements can't get the Associated Domain");
});

test("a shared file that already has Associated Domains is split for a Mac build iOS shares it with in another configuration", async () => {
  const f = await fixture({ personal: true });
  await releaseIOSOwnFile(f);
  await writeFile(join(f.root, "MyApp/MyApp.entitlements"), SHARED_WITH_DOMAIN);
  const release = (await doctorChecks(f)).find(
    (check) =>
      check.name.startsWith("Personal Team entitlements:") && check.name.includes("Release"),
  );
  expect(release?.message).toContain(
    "MyApp/MyApp.entitlements gives the Mac build Associated Domains, which a Personal Team can't sign for a Mac app. Run clerk init to give macOS its own copy without them",
  );
  const result = await init(f);
  const source = await readFile(f.path, "utf8");
  expect(configurationSettings(source, [MAC_ROUTE])).toEqual([
    { [MAC_ROUTE]: "MyApp/MyApp-macOS.entitlements" },
    { [MAC_ROUTE]: "MyApp/MyApp-macOS.entitlements" },
  ]);
  const remaining: { id: string; detail: string }[] = result.handoff.remaining;
  expect(
    remaining
      .filter((item) => item.id === "personal-team-entitlements")
      .some((item) => item.detail.includes("Associated Domains")),
  ).toBe(false);
  await expectRerunChangesNothing(f);
  const after = await doctorChecks(f);
  expect(
    after.some(
      (check) =>
        check.name.startsWith("Personal Team entitlements:") &&
        check.message.includes("Associated Domains"),
    ),
  ).toBe(false);
});

test("an edit to the shared file between two configurations' reads stops planning", async () => {
  const f = await fixture({ personal: true });
  await writeFile(join(f.root, "MyApp/MyApp.entitlements"), SHARED_WITH_DOMAIN);
  const read = files.snapshotFile;
  let reads = 0;
  const snapshotFile = spyOn(files, "snapshotFile").mockImplementation(async (root, path) => {
    const snapshot = await read(root, path);
    if (path !== "MyApp/MyApp.entitlements" || ++reads === 1) return snapshot;
    return {
      ...snapshot,
      source: snapshot.source.replace("</dict>", "\t<key>x</key>\n\t<true/>\n</dict>"),
    };
  });
  try {
    await expect(
      prepareSetup({ ...f.options, signInWithApple: false, personalTeam: true }, f.dependencies),
    ).rejects.toThrow("The project changed while setup read it");
  } finally {
    snapshotFile.mockRestore();
  }
  expect(reads).toBeGreaterThan(1);
});

test("an edit to the shared file after the preview stops setup before the Mac copy is written", async () => {
  const f = await fixture({ personal: true });
  const sharedPath = join(f.root, "MyApp/MyApp.entitlements");
  await writeFile(sharedPath, SHARED_WITH_DOMAIN);
  const preview = await prepareSetup(
    { ...f.options, signInWithApple: false, personalTeam: true },
    f.dependencies,
  );
  expect(preview.local.actions.map((action) => [action.type, action.path])).toContainEqual([
    "create",
    "MyApp/MyApp-macOS.entitlements",
  ]);
  expect(preview.local.actions.some((action) => action.path === "MyApp/MyApp.entitlements")).toBe(
    false,
  );
  const project = await readFile(f.path, "utf8");
  await writeFile(
    sharedPath,
    SHARED_WITH_DOMAIN.replace(
      "</dict>",
      "\t<key>com.apple.security.device.camera</key>\n\t<true/>\n</dict>",
    ),
  );
  await expect(applySetup(preview, f.dependencies)).rejects.toThrow(
    "The project changed after its preview",
  );
  expect(await Bun.file(join(f.root, "MyApp/MyApp-macOS.entitlements")).exists()).toBe(false);
  expect(await readFile(f.path, "utf8")).toBe(project);
  expect(f.state.events).toEqual([]);
});
