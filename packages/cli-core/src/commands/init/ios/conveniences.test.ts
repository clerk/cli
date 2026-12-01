import { expect, it } from "@effect/vitest";
import { join } from "node:path";
import { createIOSFixture } from "./test-helpers.ts";
import { Effect } from "effect";
import { selectApplication } from "./discovery.ts";
import { runNativeEffect } from "./native-platform-test-helpers.ts";
import { nativeProject } from "./native-project-test-helpers.ts";
import { discoverBundleIdentifier } from "./identity.ts";
import { inspectSelectedProject } from "./xcode.ts";
import { planStarter } from "./starter.ts";
import { convertFixtureToXCProj, useStarterSources } from "./setup-test-helpers.ts";

/** A fresh in-memory project, with the programs the tests run against it. */
const setup = Effect.sync(() => {
  const project = nativeProject();
  /** The project's root, or another folder beside it. */
  const root = (name = "project") => join(project.root, "..", name);
  const inspection = (format: "pbxproj" | "xcproj" = "pbxproj") =>
    Effect.gen(function* () {
      const path = root();
      yield* Effect.promise(() =>
        createIOSFixture(path, { clerkSDK: false, includeKey: false }, project),
      );
      yield* Effect.promise(() => useStarterSources(path, project));
      if (format === "xcproj")
        yield* Effect.promise(() => convertFixtureToXCProj(path, "ios", project));
      return yield* runNativeEffect(
        inspectSelectedProject({ root: path, products: "ui", minimumVersion: "1.0.0" }),
        {
          project,
          run: async (command) =>
            JSON.stringify([
              {
                target: "MyApp",
                buildSettings: {
                  TARGET_NAME: "MyApp",
                  PROJECT_FILE_PATH: join(path, "MyApp.xcodeproj"),
                  CONFIGURATION: command[command.indexOf("-configuration") + 1],
                  PLATFORM_NAME: "iphoneos",
                  PRODUCT_TYPE: "com.apple.product-type.application",
                  IPHONEOS_DEPLOYMENT_TARGET: "17.0",
                  PRODUCT_BUNDLE_IDENTIFIER: "com.example.App",
                  GENERATE_INFOPLIST_FILE: "YES",
                },
              },
            ]),
        },
      );
    });
  return {
    project,
    root,
    inspection,
    select: (...args: Parameters<typeof selectApplication>) =>
      runNativeEffect(selectApplication(...args), { project }),
    bundleIdentifier: (...args: Parameters<typeof discoverBundleIdentifier>) =>
      runNativeEffect(discoverBundleIdentifier(...args), { project }),
    starter: (...args: Parameters<typeof planStarter>) =>
      runNativeEffect(planStarter(...args), { project }),
  };
});

it.effect(
  "workspace discovery selects the sole nested app and presents one picker when apps are ambiguous",
  () =>
    Effect.gen(function* () {
      const { project, root, select } = yield* setup;
      const path = root();
      project.mkdir(join(path, "Apps"));
      yield* Effect.promise(() =>
        createIOSFixture(join(path, "Apps/First"), { clerkSDK: false }, project),
      );
      project.mkdir(join(path, "App.xcworkspace"));
      const workspace = join(path, "App.xcworkspace/contents.xcworkspacedata");
      project.write(
        workspace,
        '<Workspace><Group name="Logical group"><Group location="group:Apps"><FileRef location="group:First/MyApp.xcodeproj"/></Group></Group></Workspace>',
      );
      const selected = yield* select(path, undefined, undefined, () =>
        Effect.die(new Error("Unnecessary picker")),
      );
      expect(selected.project).toBe("Apps/First/MyApp.xcodeproj");
      yield* Effect.promise(() =>
        createIOSFixture(join(path, "Apps/Second"), { clerkSDK: false }, project),
      );
      yield* Effect.promise(() =>
        convertFixtureToXCProj(join(path, "Apps/Second"), "ios", project),
      );
      project.write(
        workspace,
        '<Workspace><Group location="group:Apps"><FileRef location="group:First/MyApp.xcodeproj"/><FileRef location="group:Second/MyApp.xcodeproj"/></Group></Workspace>',
      );
      expect(yield* Effect.flip(select(path))).toMatchObject({
        code: "usage_error",
        message: expect.stringContaining("Choose an app with --xcode-project / --xcode-target"),
      });
      let calls = 0;
      const picked = yield* select(path, "App.xcworkspace", undefined, (choices) =>
        Effect.sync(() => {
          calls++;
          expect(choices).toHaveLength(2);
          return choices[1]!;
        }),
      );
      expect(calls).toBe(1);
      expect(picked.format).toBe("xcproj");
      expect(picked.project).toBe("Apps/Second/MyApp.xcodeproj");
    }),
);

it.effect("external and symlinked workspace projects are skipped without hiding the root app", () =>
  Effect.gen(function* () {
    const { project, root, select } = yield* setup;
    const path = root(),
      outside = root("outside");
    yield* Effect.promise(() => createIOSFixture(outside, { clerkSDK: false }, project));
    project.mkdir(join(path, "App.xcworkspace"));
    const workspace = join(path, "App.xcworkspace/contents.xcworkspacedata");
    project.write(
      workspace,
      `<Workspace><FileRef location="absolute:${outside}/MyApp.xcodeproj"/></Workspace>`,
    );
    expect(yield* Effect.flip(select(path))).toMatchObject({
      message: expect.stringContaining("none found"),
    });
    project.symlink(join(outside, "MyApp.xcodeproj"), join(path, "Linked.xcodeproj"));
    project.write(workspace, '<Workspace><FileRef location="group:Linked.xcodeproj"/></Workspace>');
    expect(yield* Effect.flip(select(path))).toMatchObject({
      message: expect.stringContaining("none found"),
    });
    yield* Effect.promise(() => createIOSFixture(path, { clerkSDK: false }, project));
    expect((yield* select(path)).project).toBe("MyApp.xcodeproj");
  }),
);

it.effect(
  "workspace discovery skips missing projects even when their parent folder is absent",
  () =>
    Effect.gen(function* () {
      const { project, root, select } = yield* setup;
      const path = root();
      yield* Effect.promise(() => createIOSFixture(path, { clerkSDK: false }, project));
      project.mkdir(join(path, "App.xcworkspace"));
      project.write(
        join(path, "App.xcworkspace/contents.xcworkspacedata"),
        '<Workspace><FileRef location="group:MyApp.xcodeproj"/><FileRef location="group:Missing.xcodeproj"/><FileRef location="group:Pods/Pods.xcodeproj"/></Workspace>',
      );
      expect((yield* select(path)).project).toBe("MyApp.xcodeproj");
      expect((yield* select(path, "App.xcworkspace")).project).toBe("MyApp.xcodeproj");
      // A project below a symlink is never edited, but it doesn't hide the root app either.
      project.mkdir(root("pods"));
      project.symlink(root("pods"), join(path, "Pods"));
      expect((yield* select(path)).project).toBe("MyApp.xcodeproj");
    }),
);

it.effect(
  "Bundle ID discovery handles ordinary generated and explicit plists, but not conflicting configurations",
  () =>
    Effect.gen(function* () {
      const { project, inspection, bundleIdentifier } = yield* setup;
      const found = yield* inspection();
      expect(yield* bundleIdentifier(found)).toBe("com.example.App");
      found.contexts[1]!.settings.PRODUCT_BUNDLE_IDENTIFIER = "com.example.Release";
      expect(yield* bundleIdentifier(found)).toBeUndefined();
      found.contexts[1]!.settings.PRODUCT_BUNDLE_IDENTIFIER = "com.example.App";
      project.write(
        join(found.input.selection.root, "MyApp/Info.plist"),
        '<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>$(PRODUCT_BUNDLE_IDENTIFIER)</string></dict></plist>',
      );
      for (const context of found.contexts) {
        context.settings.GENERATE_INFOPLIST_FILE = "NO";
        context.settings.INFOPLIST_FILE = "MyApp/Info.plist";
      }
      expect(yield* bundleIdentifier(found)).toBe("com.example.App");
      found.contexts[1]!.settings.INFOPLIST_PREPROCESS = "YES";
      expect(yield* bundleIdentifier(found)).toBeUndefined();
    }),
);

it.effect(
  "a partial Info.plist merged into a generated one uses the build setting's Bundle ID",
  () =>
    Effect.gen(function* () {
      const { project, inspection, bundleIdentifier } = yield* setup;
      const found = yield* inspection();
      project.write(
        join(found.input.selection.root, "MyApp/Info.plist"),
        '<plist version="1.0"><dict><key>CFBundleURLTypes</key><array/></dict></plist>',
      );
      for (const context of found.contexts) {
        context.settings.GENERATE_INFOPLIST_FILE = "YES";
        context.settings.INFOPLIST_FILE = "MyApp/Info.plist";
      }
      expect(yield* bundleIdentifier(found)).toBe("com.example.App");
      for (const context of found.contexts) context.settings.GENERATE_INFOPLIST_FILE = "NO";
      expect(yield* bundleIdentifier(found)).toBeUndefined();
    }),
);

for (const format of ["pbxproj", "xcproj"] as const)
  it.effect(
    `${format}: starter recipe is limited to unchanged templates and explicit UI intent`,
    () =>
      Effect.gen(function* () {
        const { project, inspection, starter } = yield* setup;
        const found = yield* inspection(format);
        const header = "// Created for the important release\n// import notes\n";
        for (const file of ["MyAppApp.swift", "ContentView.swift"]) {
          const path = join(found.input.selection.root, "MyApp", file);
          project.write(path, header + project.read(path));
        }
        const key = `pk_test_${btoa("fixture.clerk.accounts.dev$")}`;
        const plan = yield* starter(found, key, true);
        expect(plan.actions).toHaveLength(2);
        for (const action of plan.actions) {
          expect("content" in action && action.content?.startsWith(header)).toBe(true);
          expect("content" in action && action.content).toContain("\nimport SwiftUI\n");
        }
        expect(plan.tasks).toEqual([
          "initialize-clerk",
          "swiftui-environment",
          "optional-sign-in-ui",
        ]);
        expect((yield* starter(found, key, false)).actions).toHaveLength(1);
        const path = join(found.input.selection.root, "MyApp/ContentView.swift");
        project.write(path, project.read(path).replace('"Hello, world!"', '"My custom app"'));
        expect((yield* starter(found, key, true)).actions).toEqual([]);
        expect((yield* starter(found, undefined, true)).actions).toEqual([]);
      }),
  );
