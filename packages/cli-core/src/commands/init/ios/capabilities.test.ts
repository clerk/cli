import { Effect, Exit, Fiber } from "effect";
import {
  runNativeEffect,
  runNativeExitEffect,
  type CommandRunner,
} from "./native-platform-test-helpers.ts";
import { capabilityFixture } from "./capability-test-helpers.ts";
import type { NativeProject } from "./native-project-test-helpers.ts";
import { expect, it } from "@effect/vitest";
import { build, parse } from "@bacons/xcode/json";
import { captureLog } from "../../../test/lib/effect.ts";
import { dirname, join } from "node:path";
import { IOS_FIXTURE_IDS as ids } from "./test-helpers.ts";
import { capabilityXML } from "./capabilities.ts";
import { applySetup, describePreview, prepareSetup } from "./workflow.ts";
import { doctor } from "./doctor.ts";
import { useStarterSources, useSynchronizedFolder } from "./setup-test-helpers.ts";
import { integrationHandoff } from "./handoff.ts";

const key = `pk_test_${btoa("fixture.clerk.accounts.dev$")}`;
/** {@link runNativeEffect} with `log.*` output captured, so the runs stay quiet. */
const runNative = <A, E>(...args: Parameters<typeof runNativeEffect<A, E>>) =>
  Effect.andThen(captureLog, runNativeEffect(...args));
/** {@link runNativeExitEffect} with `log.*` output captured. */
const runNativeExit = <A, E>(...args: Parameters<typeof runNativeExitEffect<A, E>>) =>
  Effect.andThen(captureLog, runNativeExitEffect(...args));
type Fixture = Awaited<ReturnType<typeof capabilityFixture>>;
/** Adds another target to the fake `xcodebuild -alltargets` output, as Xcode resolves it. */
function reportOtherTarget(
  f: Fixture,
  settings: Record<string, string>,
  configuration?: string,
): void {
  const run = f.dependencies.run;
  f.dependencies.run = async (command, root) => {
    const rows = JSON.parse(await run(command, root));
    if (!configuration || command[command.indexOf("-configuration") + 1] === configuration)
      rows.push({ target: "AdminApp", buildSettings: { SRCROOT: f.root, ...settings } });
    return JSON.stringify(rows);
  };
}

const fixture = (platform: "ios" | "macos" = "ios", secondTarget = false) =>
  Effect.promise(() => capabilityFixture(platform, secondTarget));

for (const platform of ["ios", "macos"] as const)
  it.effect(`${platform}: capability edits, Apple activation, preservation, and rerun`, () =>
    Effect.gen(function* () {
      const f = yield* fixture(platform);
      const before = f.project.digest();
      const projectBefore = parse(f.project.read(f.path)).objects as Record<string, any>;
      const preview = yield* runNative(prepareSetup(f.options), f.dependencies);
      expect(preview.capabilities?.status).toBe("planned");
      expect(preview.apple?.status).toBe("ready");
      expect(f.project.digest()).toEqual(before);
      expect(JSON.stringify(describePreview(preview))).not.toContain("SYNTHETIC_PRESERVED_SECRET");
      const result = yield* runNative(applySetup(preview), f.dependencies);
      expect(result).toMatchObject({ local: "updated", remote: "verified", apple: "verified" });
      expect(result.backups).toHaveLength(2);
      expect(f.state.events).toEqual(["register", "enable-native", "apple-dry-run", "apple-apply"]);
      expect(f.state.apple).toMatchObject({
        enabled: true,
        authenticatable: true,
        bundle_id: "com.example.MyApp",
        client_secret: "SYNTHETIC_PRESERVED_SECRET",
      });
      const entitlements = f.project.read(join(f.root, "MyApp/MyApp.entitlements"));
      expect(entitlements).toContain("com.apple.developer.applesignin");
      expect(entitlements).toContain("webcredentials:fixture.clerk.accounts.dev");
      const projectAfter = parse(f.project.read(f.path)).objects as Record<string, any>;
      if (platform === "ios")
        expect(projectAfter[ids.targetRelease]).toEqual(projectBefore[ids.targetRelease]);
      else
        expect(
          projectAfter[ids.targetRelease].buildSettings[
            "ENABLE_OUTGOING_NETWORK_CONNECTIONS[sdk=macosx*]"
          ],
        ).toBe("YES");
      if (platform === "macos")
        expect(
          projectAfter[ids.targetDebug].buildSettings[
            "ENABLE_OUTGOING_NETWORK_CONNECTIONS[sdk=macosx*]"
          ],
        ).toBe("YES");
      const next = yield* runNative(prepareSetup(f.options), f.dependencies);
      expect(next.capabilities?.status).toBe("satisfied");
      expect(next.apple?.status).toBe("satisfied");
      const after = f.project.digest();
      expect((yield* runNative(applySetup(next), f.dependencies)).local).toBe("unchanged");
      expect(f.project.digest()).toEqual(after);
      const report = yield* runNative(doctor(f.options), f.dependencies);
      expect(
        report.checks
          .filter((item) => item.name.startsWith("Capabilities:"))
          .map((item) => item.status),
      ).toEqual(["pass", "pass"]);
      expect(result.handoff.cliStatus).toBe("complete");
      expect(result.handoff.appIntegrationComplete).toBe(false);
      expect(result.handoff.configurations).toEqual(["Debug", "Release"]);
      expect(result.handoff.tasks.some((item) => item.id === "initialize-clerk")).toBe(true);
      expect(
        result.handoff.tasks.find((item) => item.id === "optional-sign-in-ui")?.requiresUserIntent,
      ).toBe(true);
    }),
  );

it.effect("a capability-only project change doesn't claim SDK linkage", () =>
  Effect.gen(function* () {
    const f = yield* fixture("macos");
    yield* runNative(
      applySetup(yield* runNative(prepareSetup(f.options), f.dependencies)),
      f.dependencies,
    );
    // The SDK is now linked; drop the network setting so only capabilities change the project.
    const document = parse(f.project.read(f.path));
    for (const id of [ids.targetDebug, ids.targetRelease])
      delete (document.objects![id] as any).buildSettings[
        "ENABLE_OUTGOING_NETWORK_CONNECTIONS[sdk=macosx*]"
      ];
    f.project.write(f.path, build(document));
    const preview = yield* runNative(prepareSetup(f.options), f.dependencies);
    expect(preview.sdk.type).toBe("skip");
    expect(preview.local.actions[0]).toMatchObject({ description: "Update capability settings" });
  }),
);

it.effect(
  "macOS sandbox declared only in entitlements gets network access without Apple opt-in",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture("macos");
      f.options.signInWithApple = false;
      const run = f.dependencies.run;
      f.dependencies.run = async (...args) => {
        const output = JSON.parse(await run(...args));
        output[0].buildSettings.ENABLE_APP_SANDBOX = "NO";
        return JSON.stringify(output);
      };
      const path = join(f.root, "MyApp/MyApp.entitlements");
      f.project.write(
        path,
        "<plist><dict><key>com.apple.security.app-sandbox</key><true/><!--keep--></dict></plist>",
      );
      const checks = (report: Effect.Success<ReturnType<typeof doctor>>) =>
        report.checks
          .filter((item) => item.name.startsWith("Capabilities:"))
          .map((item) => item.status);
      // Debug and Release share this file, so both report the pending change.
      expect(checks(yield* runNative(doctor(f.options), f.dependencies))).toEqual(["warn", "warn"]);
      const preview = yield* runNative(prepareSetup(f.options), f.dependencies);
      expect(preview.capabilities?.actions).toHaveLength(1);
      expect((yield* runNative(applySetup(preview), f.dependencies)).capabilities.status).toBe(
        "configured",
      );
      const source = f.project.read(path);
      expect(source).toContain("<key>com.apple.security.network.client</key><true/>");
      expect(source).toContain("<!--keep-->");
      expect(source).not.toContain("com.apple.developer.applesignin");
      expect((yield* runNative(prepareSetup(f.options), f.dependencies)).capabilities?.status).toBe(
        "satisfied",
      );
      expect(checks(yield* runNative(doctor(f.options), f.dependencies))).toEqual(["pass", "pass"]);
    }),
);

it.each([
  { sandbox: "<true/>", network: "<false/>", enabled: true },
  { sandbox: "<true/>", network: "<true/>", enabled: false },
  { sandbox: "<false/>", network: "<false/>", enabled: false },
])(
  "macOS networking respects existing entitlements: $sandbox / $network",
  ({ sandbox, network, enabled }) => {
    const source = `<plist><dict><key>com.apple.security.app-sandbox</key>${sandbox}<key>com.apple.security.network.client</key>${network}</dict></plist>`;
    const result = capabilityXML(source, undefined, false, true);
    expect(result).toBe(enabled ? source.replace("<false/>", "<true/>") : source);
    expect(capabilityXML(result, undefined, false, true)).toBe(result);
    expect(capabilityXML(source)).toBe(source);
  },
);

it("entitlement edits follow Xcode's tab-indented layout", () => {
  const plist = (body: string) =>
    `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n${body}</dict>\n</plist>\n`;
  expect(
    capabilityXML(
      plist(
        "\t<key>com.apple.developer.associated-domains</key>\n\t<array>\n\t\t<string>applinks:example.com</string>\n\t</array>\n",
      ),
      "webcredentials:fixture.clerk.accounts.dev",
      true,
    ),
  ).toBe(
    plist(
      "\t<key>com.apple.developer.associated-domains</key>\n\t<array>\n\t\t<string>applinks:example.com</string>\n\t\t<string>webcredentials:fixture.clerk.accounts.dev</string>\n\t</array>\n" +
        "\t<key>com.apple.developer.applesignin</key>\n\t<array>\n\t\t<string>Default</string>\n\t</array>\n",
    ),
  );
});

it("malformed macOS sandbox entitlements require manual review", () => {
  expect(() =>
    capabilityXML(
      "<plist><dict><key>com.apple.security.app-sandbox</key><string>true</string></dict></plist>",
      undefined,
      false,
      true,
    ),
  ).toThrow("sandbox entitlement");
});

it.effect("create and attach entitlements for a target without a file, then rerun", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const document = parse(f.project.read(f.path));
    delete (document.objects![ids.targetDebug] as any).buildSettings.CODE_SIGN_ENTITLEMENTS;
    f.project.write(f.path, build(document));
    const preview = yield* runNative(prepareSetup(f.options), f.dependencies);
    const created = preview.local.actions.find((action) => action.type === "create")!;
    expect(created).toBeDefined();
    const result = yield* runNative(applySetup(preview), f.dependencies);
    expect(result.apple).toBe("verified");
    expect(f.project.read(join(f.root, created.path))).toContain(
      "webcredentials:fixture.clerk.accounts.dev",
    );
    expect(
      (yield* runNative(
        applySetup(yield* runNative(prepareSetup(f.options), f.dependencies)),
        f.dependencies,
      )).local,
    ).toBe("unchanged");
  }),
);

it.effect("shared or inherited entitlement ownership is manual and cannot activate Apple", () =>
  Effect.gen(function* () {
    for (const ownership of ["shared", "inherited", "alias"]) {
      const f = yield* fixture("ios", true);
      const document = parse(f.project.read(f.path));
      const objects = document.objects as Record<string, any>;
      if (ownership === "inherited")
        // As Xcode reports a target that gets the app's entitlements from an xcconfig.
        reportOtherTarget(f, { CODE_SIGN_ENTITLEMENTS: "MyApp/MyApp.entitlements" });
      else if (ownership === "alias") {
        f.project.symlink(
          join(f.root, "MyApp/MyApp.entitlements"),
          join(f.root, "Other.entitlements"),
        );
        objects[ids.secondDebug].buildSettings.CODE_SIGN_ENTITLEMENTS = "Other.entitlements";
        // xcodebuild -alltargets reports the other target's setting too.
        reportOtherTarget(f, { CODE_SIGN_ENTITLEMENTS: "Other.entitlements" }, "Debug");
      } else {
        objects[ids.secondDebug].buildSettings.CODE_SIGN_ENTITLEMENTS = "MyApp/MyApp.entitlements";
        reportOtherTarget(f, { CODE_SIGN_ENTITLEMENTS: "MyApp/MyApp.entitlements" }, "Debug");
      }
      f.project.write(f.path, build(document));
      const source = f.project.read(join(f.root, "MyApp/MyApp.entitlements"));
      const preview = yield* runNative(prepareSetup(f.options), f.dependencies);
      expect(preview.capabilities?.status).toBe("manual");
      expect(preview.apple).toBeUndefined();
      expect((yield* runNative(applySetup(preview), f.dependencies)).apple).toBe("manual");
      expect(f.project.read(join(f.root, "MyApp/MyApp.entitlements"))).toBe(source);
      expect(f.state.events).toEqual(["register", "enable-native"]);
    }
  }),
);

it.effect.each([
  { name: "no entitlements", settings: {} as Record<string, string>, manual: false },
  {
    name: "the app's entitlements",
    settings: { CODE_SIGN_ENTITLEMENTS: "MyApp/MyApp.entitlements" },
    manual: true,
  },
])(
  "another target that Xcode resolves to $name decides whether entitlements are edited",
  ({ settings, manual }) =>
    Effect.gen(function* () {
      // However the other target's value is set (directly, an xcconfig, CocoaPods), Xcode's answer decides.
      const f = yield* fixture("ios", true);
      reportOtherTarget(f, settings);
      const preview = yield* runNative(prepareSetup(f.options), f.dependencies);
      expect(preview.capabilities?.status === "manual").toBe(manual);
    }),
);

it.effect.each([undefined, "Debug"])(
  "a file another target uses only in another configuration still counts as shared (--xcode-configuration %j)",
  (configuration) =>
    Effect.gen(function* () {
      // App: Debug uses MyApp.entitlements, Release uses Release.entitlements.
      // Another target uses MyApp.entitlements only in Release, even when only Debug is selected.
      const f = yield* fixture("ios", true);
      f.options.configuration = configuration;
      const document = parse(f.project.read(f.path));
      (document.objects![ids.targetRelease] as any).buildSettings.CODE_SIGN_ENTITLEMENTS =
        "MyApp/Release.entitlements";
      f.project.write(f.path, build(document));
      f.project.write(
        join(f.root, "MyApp/Release.entitlements"),
        f.project.read(join(f.root, "MyApp/MyApp.entitlements")),
      );
      reportOtherTarget(f, { CODE_SIGN_ENTITLEMENTS: "MyApp/MyApp.entitlements" }, "Release");

      const preview = yield* runNative(prepareSetup(f.options), f.dependencies);
      expect(preview.capabilities?.status).toBe("manual");
      expect(preview.capabilities?.reason).toContain("shared with another target");
    }),
);

it.effect("ownership lookups for unselected configurations let each target use its own SDK", () =>
  Effect.gen(function* () {
    const f = yield* fixture("ios", true);
    f.options.configuration = "Debug";
    const commands: string[][] = [];
    const run = f.dependencies.run;
    f.dependencies.run = async (command, root) => {
      commands.push(command);
      return run(command, root);
    };
    yield* runNative(prepareSetup(f.options), f.dependencies);
    const release = commands.filter((command) => command.includes("Release"));
    expect(release.length).toBeGreaterThan(0);
    for (const command of release) expect(command).not.toContain("-sdk");
  }),
);

it.effect(
  "a selected configuration falls back to manual setup when Xcode can't report the others",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture("ios", true);
      f.options.configuration = "Debug";
      const run = f.dependencies.run;
      f.dependencies.run = async (command, root) => {
        if (command.includes("Release")) throw new Error("xcodebuild failed");
        return run(command, root);
      };
      const preview = yield* runNative(prepareSetup(f.options), f.dependencies);
      expect(preview.capabilities?.status).toBe("manual");
      expect(preview.capabilities?.reason).toContain("couldn't report every configuration");
    }),
);

it.effect(
  "another target's variable entitlements path doesn't block setup when Xcode resolves it elsewhere",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture("ios", true);
      const document = parse(f.project.read(f.path));
      for (const id of [ids.secondDebug, ids.secondRelease])
        (document.objects![id] as any).buildSettings.CODE_SIGN_ENTITLEMENTS =
          "$(SRCROOT)/AdminApp/AdminApp.entitlements";
      f.project.write(f.path, build(document));
      reportOtherTarget(f, { CODE_SIGN_ENTITLEMENTS: "AdminApp/AdminApp.entitlements" });

      const preview = yield* runNative(prepareSetup(f.options), f.dependencies);
      expect(preview.capabilities?.status).toBe("planned");
    }),
);

it.effect("stale entitlements and new-file collisions stop before any writes", () =>
  Effect.gen(function* () {
    for (const fresh of [false, true]) {
      const f = yield* fixture();
      if (fresh) {
        const graph = parse(f.project.read(f.path));
        delete (graph.objects![ids.targetDebug] as any).buildSettings.CODE_SIGN_ENTITLEMENTS;
        f.project.write(f.path, build(graph));
      }
      const preview = yield* runNative(prepareSetup(f.options), f.dependencies);
      const file = preview.capabilities!.actions[0]!;
      f.project.write(join(f.root, file.path), "user edit");
      const source = f.project.read(f.path);
      expect(yield* Effect.flip(runNative(applySetup(preview), f.dependencies))).toBeDefined();
      expect(f.state.events).toEqual([]);
      expect(f.project.read(f.path)).toBe(source);
    }
  }),
);

it.effect("registration casing conflicts block before local edits or Apple activation", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    f.options.remote = { applicationId: "app_test" };
    f.state.apps.push({
      object: "ios_application",
      id: "ios_existing",
      bundle_id: "com.example.myapp",
      app_id_prefix: "TEST123456",
    });
    const before = f.project.digest();
    expect(yield* Effect.flip(runNative(prepareSetup(f.options), f.dependencies))).toMatchObject({
      message: expect.stringContaining(
        'Bundle ID "com.example.MyApp" differs in capitalization from Clerk registration "com.example.myapp"',
      ),
    });
    expect(f.project.digest()).toEqual(before);
    expect(f.state.events).toEqual([]);
  }),
);

it.effect(
  "an existing conflicting Apple identity blocks planning; interrupted Apple activation recovers",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      f.state.apple.bundle_id = "com.other.App";
      expect(yield* Effect.flip(runNative(prepareSetup(f.options), f.dependencies))).toMatchObject({
        message: expect.stringContaining("Apple connection"),
      });
      delete f.state.apple.bundle_id;
      f.state.failApple = true;
      expect(
        (yield* runNative(
          applySetup(yield* runNative(prepareSetup(f.options), f.dependencies)),
          f.dependencies,
        )).apple,
      ).toBe("incomplete");
      f.state.failApple = false;
      expect(
        (yield* runNative(
          applySetup(yield* runNative(prepareSetup(f.options), f.dependencies)),
          f.dependencies,
        )).apple,
      ).toBe("verified");
      expect(f.state.events.filter((event) => event === "register")).toHaveLength(1);
    }),
);

it.effect("capabilities alone never opt into Apple and handoff alone performs no work", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    f.options.signInWithApple = false;
    const preview = yield* runNative(prepareSetup(f.options), f.dependencies);
    expect(preview.apple).toBeUndefined();
    const before = f.project.digest();
    const handoff = integrationHandoff(preview.inspection.input.selection, "core", key);
    expect(handoff.publishableKey).toBe(key);
    expect(handoff.tasks.map((task) => task.status)).toEqual([
      "pending",
      "pending",
      "pending",
      "pending",
      "unverified",
    ]);
    expect(JSON.stringify(handoff)).not.toContain("AuthView()");
    expect(f.project.digest()).toEqual(before);
    expect(f.state.events).toEqual([]);
  }),
);

it.effect.each([
  { answer: undefined, entitlement: true, warned: false },
  { answer: false, entitlement: false, warned: true },
])(
  "Apple enabled in Clerk adds the entitlement only when the user wasn't asked (answer: $answer)",
  ({ answer, entitlement, warned }) =>
    Effect.gen(function* () {
      const f = yield* fixture();
      f.state.apple.enabled = true;
      f.options.signInWithApple = answer;
      f.options.checkAppleConnection = true;
      const preview = yield* runNative(prepareSetup(f.options), f.dependencies);
      expect(preview.capabilities?.appleEntitlement).toBe(entitlement);
      expect(preview.appleWarning?.includes("capability was not added") ?? false).toBe(warned);
    }),
);

it.effect(
  "a later project-write failure restores earlier entitlement edits and attempts no remote mutation",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* Effect.promise(() => useStarterSources(f.root, f.project));
      const preview = yield* runNative(
        prepareSetup({ ...f.options, signInUI: true }),
        f.dependencies,
      );
      const originalApp = f.project.read(join(f.root, "MyApp/MyAppApp.swift"));
      const originalView = f.project.read(join(f.root, "MyApp/ContentView.swift"));
      const originalProject = f.project.read(f.path);
      const originalEntitlements = f.project.read(join(f.root, "MyApp/MyApp.entitlements"));
      // A read-only project folder: its replacement can't be written.
      const directory = join(f.root, "MyApp.xcodeproj");
      f.project.failure = (call) =>
        call.method === "writeExclusive" && dirname(call.path) === directory ? "EACCES" : undefined;
      const result = yield* runNative(applySetup(preview), f.dependencies);
      expect(result.local).toBe("incomplete");
      expect(result.handoff.cliStatus).toBe("incomplete");
      expect(result.handoff.completed).toEqual([]);
      expect(result.handoff.changedFiles).toEqual(result.changedFiles);
      expect(result.changedFiles).toEqual([]);
      expect(result.recovery).toEqual({
        restored: ["MyApp/ContentView.swift", "MyApp/MyAppApp.swift", "MyApp/MyApp.entitlements"],
        needsReview: [],
      });
      expect(f.project.read(join(f.root, "MyApp/MyApp.entitlements"))).toBe(originalEntitlements);
      expect(result.backups).toHaveLength(3);
      expect(f.project.read(join(f.root, "MyApp/MyAppApp.swift"))).toBe(originalApp);
      expect(f.project.read(join(f.root, "MyApp/ContentView.swift"))).toBe(originalView);
      expect(f.state.events).toEqual([]);
      expect(f.project.read(f.path)).toBe(originalProject);
    }),
);

it.effect("Ctrl-C between writes restores earlier edits and attempts no remote mutation", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    yield* Effect.promise(() => useStarterSources(f.root, f.project));
    const preview = yield* runNative(
      prepareSetup({ ...f.options, signInUI: true }),
      f.dependencies,
    );
    const paths = [
      "MyApp/MyAppApp.swift",
      "MyApp/ContentView.swift",
      "MyApp/MyApp.entitlements",
      "MyApp.xcodeproj/project.pbxproj",
    ].map((path) => join(f.root, path));
    const originals = paths.map((path) => f.project.read(path));
    // The first file has been replaced; the interrupt lands before the next write.
    let replaced = false;
    f.project.onCall = (call) => {
      if (call.method === "rename") replaced = true;
    };
    const { exit } = yield* runNativeExit(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(applySetup(preview));
        while (!replaced) yield* Effect.yieldNow;
        yield* Fiber.interrupt(fiber);
        return yield* Fiber.await(fiber);
      }),
      f.dependencies,
    );
    expect(Exit.isSuccess(exit) && Exit.hasInterrupts(exit.value)).toBe(true);
    expect(paths.map((path) => f.project.read(path))).toEqual(originals);
    expect(f.state.events).toEqual([]);
  }),
);

it("entitlement editing preserves unrelated XML and rejects malformed or conflicting values", () => {
  const source =
    '<plist version="1.0"><dict><!--keep--><key>custom</key><data>YWJj</data><key>com.apple.developer.associated-domains</key><array><string>applinks:example.com</string></array></dict></plist>';
  const next = capabilityXML(source, "webcredentials:fixture.clerk.accounts.dev", true);
  expect(next).toContain("<!--keep-->");
  expect(next).toContain("<data>YWJj</data>");
  expect(next).toContain("applinks:example.com");
  expect(capabilityXML(next, "webcredentials:fixture.clerk.accounts.dev", true)).toBe(next);
  for (const body of [
    "<key>x</key><true/>unexpected text",
    "<key>x</key><true/><key>x</key><false/>",
    "<key>com.apple.developer.associated-domains</key><string>wrong type</string>",
    "<key>com.apple.developer.applesignin</key><array><string>Unknown</string></array>",
  ])
    expect(() =>
      capabilityXML(`<plist><dict>${body}</dict></plist>`, "webcredentials:example.com", true),
    ).toThrow();
});

it.effect(
  "Doctor checks an already-enabled Apple provider without mutation opt-in and identifies Release-only gaps",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* runNative(
        applySetup(yield* runNative(prepareSetup(f.options), f.dependencies)),
        f.dependencies,
      );
      const document = parse(f.project.read(f.path));
      (document.objects![ids.targetRelease] as any).buildSettings.CODE_SIGN_ENTITLEMENTS =
        "MyApp/Release.entitlements";
      f.project.write(
        join(f.root, "MyApp/Release.entitlements"),
        '<plist version="1.0"><dict/></plist>',
      );
      f.project.write(f.path, build(document));
      const before = f.project.digest();
      const events = [...f.state.events];
      const report = yield* runNative(
        doctor({ ...f.options, capabilities: false, signInWithApple: false }),
        f.dependencies,
      );
      expect(report.checks.find((item) => item.name === "Apple entitlement: Debug")?.status).toBe(
        "pass",
      );
      expect(
        report.checks.find((item) => item.name === "Apple entitlement: Release"),
      ).toMatchObject({
        status: "fail",
        message: expect.stringContaining("Release has no Apple entitlement"),
      });
      expect(report.status).toBe("failed");
      expect(f.state.events).toEqual(events);
      expect(f.project.digest()).toEqual(before);
    }),
);

it.effect(
  "explicit configuration selection reports remaining coverage and Release inspection failure never writes",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const preview = yield* runNative(
        prepareSetup({ ...f.options, configuration: "Debug" }),
        f.dependencies,
      );
      expect(describePreview(preview).coverage.uncheckedConfigurations).toEqual(["Release"]);
      const before = f.project.digest();
      const run: CommandRunner = async (command, root) => {
        if (command.includes("Release")) throw new Error("Synthetic Release failure");
        return f.dependencies.run(command, root);
      };
      expect(
        yield* Effect.flip(runNative(prepareSetup(f.options), { ...f.dependencies, run })),
      ).toMatchObject({ message: expect.stringContaining("Release failure") });
      expect(f.project.digest()).toEqual(before);
      expect(f.state.events).toEqual([]);
      const result = yield* runNative(applySetup(preview), f.dependencies);
      expect(result.handoff.cliStatus).toBe("manual-steps-required");
      expect(result.handoff.remaining.some((item) => item.id === "configuration: Release")).toBe(
        true,
      );
    }),
);

for (const platform of ["ios", "macos"] as const)
  it.effect(
    `${platform}: new matching configurations share a readable entitlement file and rerun without changes`,
    () =>
      Effect.gen(function* () {
        const f = yield* fixture(platform);
        const document = parse(f.project.read(f.path));
        for (const id of [ids.targetDebug, ids.targetRelease])
          delete (document.objects![id] as any).buildSettings.CODE_SIGN_ENTITLEMENTS;
        f.project.write(f.path, build(document));
        const preview = yield* runNative(prepareSetup(f.options), f.dependencies);
        const created = preview.local.actions.filter((action) => action.type === "create");
        expect(created).toHaveLength(1);
        expect(created[0]!.path).toBe(
          platform === "ios" ? "MyApp.entitlements" : "MyApp-macOS.entitlements",
        );
        const result = yield* runNative(applySetup(preview), f.dependencies);
        expect(new Set(result.changedFiles).size).toBe(2);
        expect(result.handoff.cliStatus).toBe("complete");
        expect(
          (yield* runNative(prepareSetup(f.options), f.dependencies)).capabilities?.status,
        ).toBe("satisfied");
      }),
  );

it.effect(
  "readable entitlement names do not adopt existing files or another target's missing file",
  () =>
    Effect.gen(function* () {
      for (const existingFile of [true, false]) {
        const f = yield* fixture("ios", true);
        const document = parse(f.project.read(f.path));
        const objects = document.objects as Record<string, any>;
        for (const id of [ids.targetDebug, ids.targetRelease])
          delete objects[id].buildSettings.CODE_SIGN_ENTITLEMENTS;
        if (existingFile) f.project.write(join(f.root, "MyApp.entitlements"), "existing user file");
        else objects[ids.secondDebug].buildSettings.CODE_SIGN_ENTITLEMENTS = "MyApp.entitlements";
        f.project.write(f.path, build(document));
        const before = f.project.digest();
        const preview = yield* runNative(prepareSetup(f.options), f.dependencies);
        expect(preview.capabilities?.status).toBe("manual");
        expect(preview.capabilities?.actions).toEqual([]);
        expect(f.project.digest()).toEqual(before);
      }
    }),
);

/** A target whose sources are in a synchronized MyApp folder, with no entitlements yet. */
const synchronizedFixture = (
  platform: "ios" | "macos" = "ios",
  edit: (objects: Record<string, any>) => void = () => {},
) =>
  Effect.gen(function* () {
    const f = yield* fixture(platform, true);
    yield* Effect.promise(() => useSynchronizedFolder(f.root, f.project));
    f.project.remove(join(f.root, "MyApp/MyApp.entitlements"));
    const document = parse(f.project.read(f.path));
    const objects = document.objects as Record<string, any>;
    for (const id of [ids.targetDebug, ids.targetRelease])
      delete objects[id].buildSettings.CODE_SIGN_ENTITLEMENTS;
    edit(objects);
    f.project.write(f.path, build(document));
    return f;
  });

/** Moves every file under `from` to `to`, as renaming the folder would. */
function renameFolder(project: NativeProject, from: string, to: string) {
  for (const path of Object.keys(project.files).filter((path) => path.startsWith(`${from}/`)))
    project.rename(path, to + path.slice(from.length));
}

it.effect.each([
  ["ios", "MyApp/MyApp.entitlements", "CODE_SIGN_ENTITLEMENTS[sdk=iphone*]"],
  ["macos", "MyApp/MyApp-macOS.entitlements", "CODE_SIGN_ENTITLEMENTS[sdk=macosx*]"],
] as const)(
  "%s: new entitlements go in the target's synchronized folder, where Xcode puts them",
  ([platform, path, key]) =>
    Effect.gen(function* () {
      const f = yield* synchronizedFixture(platform);
      const preview = yield* runNative(prepareSetup(f.options), f.dependencies);
      expect(preview.capabilities?.actions.map((action) => [action.type, action.path])).toEqual([
        ["create", path],
      ]);
      yield* runNative(applySetup(preview), f.dependencies);
      expect(f.project.read(join(f.root, path))).toContain(
        "webcredentials:fixture.clerk.accounts.dev",
      );
      const objects = parse(f.project.read(f.path)).objects as Record<string, any>;
      for (const id of [ids.targetDebug, ids.targetRelease])
        expect(objects[id].buildSettings[key]).toBe(path);
      expect((yield* runNative(prepareSetup(f.options), f.dependencies)).capabilities?.status).toBe(
        "satisfied",
      );
    }),
);

const EXTRA_FOLDERS = ["515151515151515151515151", "525252525252525252525252"];
it.effect.each([
  { folders: ["Shared", "MyApp"], expected: "MyApp/MyApp.entitlements" },
  { folders: ["Shared", "Extras"], expected: "Shared/MyApp.entitlements" },
])(
  "with synchronized folders $folders, new entitlements go in $expected",
  ({ folders, expected }) =>
    Effect.gen(function* () {
      const f = yield* synchronizedFixture("ios", (objects) => {
        const groups = folders.map((path, index) => {
          if (path === "MyApp") return ids.appGroup;
          objects[EXTRA_FOLDERS[index]!] = {
            isa: "PBXFileSystemSynchronizedRootGroup",
            path,
            sourceTree: "<group>",
          };
          objects[ids.mainGroup].children.push(EXTRA_FOLDERS[index]);
          return EXTRA_FOLDERS[index];
        });
        objects[ids.appTarget].fileSystemSynchronizedGroups = groups;
      });
      for (const folder of folders) f.project.mkdir(join(f.root, folder));
      const preview = yield* runNative(prepareSetup(f.options), f.dependencies);
      expect(preview.capabilities?.actions.map((action) => action.path)).toEqual([expected]);
    }),
);

it.effect.each(["Café", "App (iOS)", "My+App"])(
  "a synchronized folder named %s still gets the new entitlements",
  (path) =>
    Effect.gen(function* () {
      const f = yield* synchronizedFixture("ios", (objects) => {
        Object.assign(objects[ids.appGroup], { path });
      });
      renameFolder(f.project, join(f.root, "MyApp"), join(f.root, path));
      const preview = yield* runNative(prepareSetup(f.options), f.dependencies);
      expect(preview.capabilities?.actions.map((action) => action.path)).toEqual([
        `${path}/MyApp.entitlements`,
      ]);
    }),
);

it.effect("a synchronized folder that can't be listed still gets the new entitlements", () =>
  Effect.gen(function* () {
    const f = yield* synchronizedFixture();
    const folder = join(f.root, "MyApp");
    f.project.failure = (call) =>
      call.method === "readDirectory" && call.path === folder ? "EACCES" : undefined;
    const preview = yield* runNative(prepareSetup(f.options), f.dependencies);
    expect(preview.capabilities?.actions.map((action) => action.path)).toEqual([
      "MyApp/MyApp.entitlements",
    ]);
  }),
);

it.effect.each([
  { name: "missing on disk", path: "Missing", sourceTree: "<group>" },
  { name: "outside the project root", path: "../Elsewhere", sourceTree: "<group>" },
  { name: "at an absolute path", path: "/tmp/MyApp", sourceTree: "<absolute>" },
  { name: "named with a build variable", path: "$(TARGET_NAME)", sourceTree: "<group>" },
  { name: "a symbolic link", path: "MyApp", sourceTree: "<group>", link: true },
])("a synchronized folder $name leaves new entitlements at SRCROOT", (folder) =>
  Effect.gen(function* () {
    const f = yield* synchronizedFixture("ios", (objects) => {
      Object.assign(objects[ids.appGroup], { path: folder.path, sourceTree: folder.sourceTree });
    });
    if (folder.link) {
      renameFolder(f.project, join(f.root, "MyApp"), join(f.root, "Real"));
      f.project.symlink(join(f.root, "Real"), join(f.root, "MyApp"));
    }
    const preview = yield* runNative(prepareSetup(f.options), f.dependencies);
    expect(preview.capabilities?.actions.map((action) => action.path)).toEqual([
      "MyApp.entitlements",
    ]);
  }),
);

it.effect.each([
  { name: "a file already there", existingFile: true },
  { name: "another target's setting naming it", existingFile: false },
])("a new entitlement file in the synchronized folder stops for $name", ({ existingFile }) =>
  Effect.gen(function* () {
    const f = yield* synchronizedFixture("ios", (objects) => {
      if (!existingFile)
        objects[ids.secondDebug].buildSettings.CODE_SIGN_ENTITLEMENTS = "MyApp/MyApp.entitlements";
    });
    if (existingFile) f.project.write(join(f.root, "MyApp/MyApp.entitlements"), "existing file");
    const before = f.project.digest();
    const preview = yield* runNative(prepareSetup(f.options), f.dependencies);
    expect(preview.capabilities?.status).toBe("manual");
    expect(preview.capabilities?.actions).toEqual([]);
    expect(f.project.digest()).toEqual(before);
  }),
);

it.effect("existing separate configuration entitlements remain separate", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const document = parse(f.project.read(f.path));
    (document.objects![ids.targetRelease] as any).buildSettings.CODE_SIGN_ENTITLEMENTS =
      "MyApp/Release.entitlements";
    f.project.write(
      join(f.root, "MyApp/Release.entitlements"),
      "<plist><dict><key>custom-release-setting</key><true/></dict></plist>",
    );
    f.project.write(f.path, build(document));
    const preview = yield* runNative(prepareSetup(f.options), f.dependencies);
    expect(preview.capabilities?.actions.map((action) => action.path)).toEqual([
      "MyApp/MyApp.entitlements",
      "MyApp/Release.entitlements",
    ]);
    yield* runNative(applySetup(preview), f.dependencies);
    expect(f.project.read(join(f.root, "MyApp/Release.entitlements"))).toContain(
      "custom-release-setting",
    );
    expect((yield* runNative(prepareSetup(f.options), f.dependencies)).capabilities?.status).toBe(
      "satisfied",
    );
  }),
);

for (const signInUI of [false, true])
  it.effect(`unchanged starter is initialized; optional UI intent=${signInUI}`, () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* Effect.promise(() => useStarterSources(f.root, f.project));
      const viewBefore = f.project.read(join(f.root, "MyApp/ContentView.swift"));
      const preview = yield* runNative(prepareSetup({ ...f.options, signInUI }), f.dependencies);
      expect(preview.starter?.actions).toHaveLength(signInUI ? 2 : 1);
      const result = yield* runNative(applySetup(preview), f.dependencies);
      expect(result.status).toBe("requires-build-and-verification");
      expect(result.handoff.tasks.find((task) => task.id === "initialize-clerk")?.status).toBe(
        "completed",
      );
      const app = f.project.read(join(f.root, "MyApp/MyAppApp.swift"));
      expect(app).toContain("// Preserve the project header");
      expect(app).toContain("Clerk.configure");
      expect(app).toContain(".environment(Clerk.shared)");
      const view = f.project.read(join(f.root, "MyApp/ContentView.swift"));
      if (signInUI) {
        expect(view).toContain('    Button("Sign in") {\n                authIsPresented = true');
        expect(view).toContain(
          "#Preview {\n    ContentView()\n        .environment(Clerk.preview())\n}",
        );
      } else expect(view).toBe(viewBefore);
      expect(
        (yield* runNative(prepareSetup({ ...f.options, signInUI }), f.dependencies)).starter
          ?.actions,
      ).toEqual([]);
    }),
  );
