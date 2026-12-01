import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { join } from "node:path";
import { createIOSFixture } from "./test-helpers.ts";
import { applyXCProjValue, parseXCProjSource, xcprojTargets } from "./xcproj.ts";
import { convertFixtureToXCProj } from "./setup-test-helpers.ts";
import { applySetup, prepareSetup } from "./workflow.ts";
import { sdkHealth } from "./sdk-health.ts";
import { scaffoldSDK } from "./sdk.ts";
import { runNativeEffect, type CommandRunner } from "./native-platform-test-helpers.ts";
import { nativeProject } from "./native-project-test-helpers.ts";
import { inspectSelectedProject } from "./xcode.ts";
import { planAllCapabilities } from "./capabilities.ts";

const fixture = Effect.fnUntraced(function* (platform: "ios" | "macos") {
  const project = nativeProject();
  const { root } = project;
  yield* Effect.promise(() =>
    createIOSFixture(root, { platform, clerkSDK: false, includeKey: false }, project),
  );
  yield* Effect.promise(() => convertFixtureToXCProj(root, platform, project));
  const path = join(root, "MyApp.xcodeproj/project.xcproj");
  // Deliberately synthetic settings; verify-capabilities.ts exercises real Xcode.
  const run: CommandRunner = async (command) =>
    JSON.stringify([
      {
        target: "MyApp",
        buildSettings: {
          TARGET_NAME: "MyApp",
          CONFIGURATION: command[command.indexOf("-configuration") + 1],
          PROJECT_FILE_PATH: join(root, "MyApp.xcodeproj"),
          PRODUCT_TYPE: "com.apple.product-type.application",
          PLATFORM_NAME: platform === "ios" ? "iphoneos" : "macosx",
          IPHONEOS_DEPLOYMENT_TARGET: "17.0",
          MACOSX_DEPLOYMENT_TARGET: "14.0",
          ENABLE_APP_SANDBOX: platform === "macos" ? "YES" : "NO",
          CODE_SIGN_ENTITLEMENTS: "MyApp/MyApp.entitlements",
        },
      },
    ]);
  const options = {
    root,
    products: "ui" as const,
    minimumVersion: "1.0.0",
    resolvePackages: false,
  };
  return { root, path, options, run, project };
});

for (const platform of ["ios", "macos"] as const)
  it.effect(
    `${platform}: .xcproj SDK linkage preserves comments, pins, other targets, and rerun bytes`,
    () =>
      Effect.gen(function* () {
        const f = yield* fixture(platform);
        let source = f.project.read(f.path);
        const original = parseXCProjSource(source).root;
        const other = structuredClone((original.targets as any[])[0]);
        other.id = "OTHER";
        other.name = "Other";
        source = applyXCProjValue(source, ["targets", 1], other).replace(
          '"default-configuration"',
          '// keep this comment\n"default-configuration"',
        );
        f.project.write(f.path, source);
        const preview = yield* runNativeEffect(prepareSetup({ ...f.options, target: "MyApp" }), {
          project: f.project,
          run: f.run,
        });
        const result = yield* runNativeEffect(applySetup(preview), { project: f.project });
        expect(result.local).toBe("updated");
        expect(result.handoff.appIntegrationComplete).toBe(false);
        const next = f.project.read(f.path);
        expect(next).toContain("// keep this comment");
        const root = parseXCProjSource(next).root;
        expect((root.targets as any[])[1]).toEqual(other);
        expect(root.files).toEqual(original.files);
        expect(
          xcprojTargets(root)[0]!.packageProductMembers.map((member) => member["product-name"]),
        ).toEqual(["ClerkKit", "ClerkKitUI"]);
        const pinned = applyXCProjValue(next, ["packages", 0, "version"], { version: "1.2.0" });
        f.project.write(f.path, pinned);
        const rerun = yield* runNativeEffect(prepareSetup({ ...f.options, target: "MyApp" }), {
          project: f.project,
          run: f.run,
        });
        expect(rerun.sdk.type).toBe("skip");
        expect(rerun.sdkCheck.status).toBe("pass");
        expect((yield* runNativeEffect(applySetup(rerun), { project: f.project })).local).toBe(
          "unchanged",
        );
        expect(f.project.read(f.path)).toBe(pinned);
      }),
  );

it.effect(".xcproj version diagnosis catches obsolete pins and ranges without rewriting them", () =>
  Effect.gen(function* () {
    const f = yield* fixture("ios");
    const preview = yield* runNativeEffect(prepareSetup(f.options), {
      project: f.project,
      run: f.run,
    });
    const action = preview.sdk;
    if (action.type !== "modify") throw new Error("Expected SDK plan");
    for (const [version, expected] of [
      [{ version: "0.9.0" }, "fail"],
      [{ "version-range": "0.8.0..<1.0.0" }, "fail"],
      [{ "version-range-min": "0.9.0", "version-range-max": "2.0.0" }, "warn"],
      [{ branch: "main" }, "warn"],
      [{ "up-to-next-major-version": "1.0.0" }, "pass"],
    ] as const) {
      const source = applyXCProjValue(action.content, ["packages", 0, "version"], version);
      expect(sdkHealth({ ...preview.inspection.input, projectSource: source }).status).toBe(
        expected,
      );
      if (expected === "fail") {
        f.project.write(f.path, source);
        const obsolete = yield* runNativeEffect(prepareSetup(f.options), {
          project: f.project,
          run: f.run,
        });
        expect(obsolete.sdk.type).toBe("skip");
        expect(
          (yield* runNativeEffect(applySetup(obsolete), {
            project: f.project,
          })).handoff.remaining.some((item) => item.id === "sdk-version"),
        ).toBe(true);
        expect(f.project.read(f.path)).toBe(source);
      }
    }
  }),
);

it.effect(".xcproj ambiguous ownership and conditional links receive manual guidance", () =>
  Effect.gen(function* () {
    const f = yield* fixture("ios");
    const preview = yield* runNativeEffect(prepareSetup(f.options), {
      project: f.project,
      run: f.run,
    });
    if (preview.sdk.type !== "modify") throw new Error("Expected SDK plan");
    const input = {
      path: "MyApp.xcodeproj/project.xcproj",
      source: preview.sdk.content,
      targetId: preview.inspection.input.selection.targetId,
      targetName: "MyApp",
      products: "ui" as const,
      minimumVersion: "1.0.0",
      resolvePackages: false,
      managedBy: "xcode" as const,
    };
    for (const source of [
      applyXCProjValue(input.source, ["packages", 0], { kind: "local", path: "../clerk-ios" }),
      applyXCProjValue(
        input.source,
        ["targets", 0, "package-product-members", 0, "build-phase", "platforms"],
        ["ios"],
      ),
      applyXCProjValue(
        input.source,
        ["targets", 0, "package-product-members", 0, "package"],
        undefined,
      ),
    ]) {
      const action = scaffoldSDK({ ...input, source });
      expect(action.type).toBe("skip");
      if (action.type === "skip") expect(action.skipReason).not.toContain("already linked");
    }
  }),
);

it.effect.each([
  ["ios", "MyApp/MyApp.entitlements", "CODE_SIGN_ENTITLEMENTS[config=Debug][sdk=iphone*]"],
  ["macos", "MyApp/MyApp-macOS.entitlements", "CODE_SIGN_ENTITLEMENTS[config=Debug][sdk=macosx*]"],
] as const)(
  "%s: .xcproj puts new entitlements in the target's member folder",
  ([platform, path, key]) =>
    Effect.gen(function* () {
      const f = yield* fixture(platform);
      f.project.write(
        f.path,
        applyXCProjValue(
          f.project.read(f.path),
          ["targets", 0, "build-settings", "CODE_SIGN_ENTITLEMENTS"],
          undefined,
        ),
      );
      f.project.remove(join(f.root, "MyApp/MyApp.entitlements"));
      const run: CommandRunner = async (command, root) =>
        (await f.run(command, root)).replace('"MyApp/MyApp.entitlements"', '""');
      const dependencies = { project: f.project, run };
      const inspection = yield* runNativeEffect(
        inspectSelectedProject({ ...f.options, configuration: "Debug" }),
        dependencies,
      );
      const plan = yield* runNativeEffect(
        planAllCapabilities(inspection, inspection.document.source, "fixture.clerk.accounts.dev"),
        dependencies,
      );
      expect(plan.actions.map((action) => [action.type, action.path])).toEqual([["create", path]]);
      expect(xcprojTargets(parseXCProjSource(plan.projectSource).root)[0]!.buildSettings[key]).toBe(
        path,
      );
    }),
);
