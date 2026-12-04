import { beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { createIOSFixture } from "./test-helpers.ts";
import { Effect } from "effect";
import { selectApplication } from "./discovery.ts";
import { runNative } from "./native-platform-test-helpers.ts";
import { nativeProject, type NativeProject } from "./native-project-test-helpers.ts";
import { discoverBundleIdentifier } from "./identity.ts";
import { inspectSelectedProject } from "./xcode.ts";
import { planStarter } from "./starter.ts";
import { convertFixtureToXCProj, useStarterSources } from "./setup-test-helpers.ts";

let project: NativeProject;
beforeEach(() => {
  project = nativeProject();
});
/** The project's root, or another folder beside it. */
const root = async (name = "project") => join(project.root, "..", name);
async function inspection(format: "pbxproj" | "xcproj" = "pbxproj") {
  const path = await root();
  await createIOSFixture(path, { clerkSDK: false, includeKey: false }, project);
  await useStarterSources(path, project);
  if (format === "xcproj") await convertFixtureToXCProj(path, "ios", project);
  return runNative(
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
}

const select = (...args: Parameters<typeof selectApplication>) =>
  runNative(selectApplication(...args), { project });
const bundleIdentifier = (...args: Parameters<typeof discoverBundleIdentifier>) =>
  runNative(discoverBundleIdentifier(...args), { project });
const starter = (...args: Parameters<typeof planStarter>) =>
  runNative(planStarter(...args), { project });

test("workspace discovery selects the sole nested app and presents one picker when apps are ambiguous", async () => {
  const path = await root();
  await project.mkdir(join(path, "Apps"));
  await createIOSFixture(join(path, "Apps/First"), { clerkSDK: false }, project);
  await project.mkdir(join(path, "App.xcworkspace"));
  const workspace = join(path, "App.xcworkspace/contents.xcworkspacedata");
  await project.write(
    workspace,
    '<Workspace><Group name="Logical group"><Group location="group:Apps"><FileRef location="group:First/MyApp.xcodeproj"/></Group></Group></Workspace>',
  );
  const selected = await select(path, undefined, undefined, () =>
    Effect.die(new Error("Unnecessary picker")),
  );
  expect(selected.project).toBe("Apps/First/MyApp.xcodeproj");
  await createIOSFixture(join(path, "Apps/Second"), { clerkSDK: false }, project);
  await convertFixtureToXCProj(join(path, "Apps/Second"), "ios", project);
  await project.write(
    workspace,
    '<Workspace><Group location="group:Apps"><FileRef location="group:First/MyApp.xcodeproj"/><FileRef location="group:Second/MyApp.xcodeproj"/></Group></Workspace>',
  );
  await expect(select(path)).rejects.toMatchObject({
    code: "usage_error",
    message: expect.stringContaining("Choose an app with --xcode-project / --xcode-target"),
  });
  let calls = 0;
  const picked = await select(path, "App.xcworkspace", undefined, (choices) =>
    Effect.sync(() => {
      calls++;
      expect(choices).toHaveLength(2);
      return choices[1]!;
    }),
  );
  expect(calls).toBe(1);
  expect(picked.format).toBe("xcproj");
  expect(picked.project).toBe("Apps/Second/MyApp.xcodeproj");
});

test("external and symlinked workspace projects are skipped without hiding the root app", async () => {
  const path = await root(),
    outside = await root("outside");
  await createIOSFixture(outside, { clerkSDK: false }, project);
  await project.mkdir(join(path, "App.xcworkspace"));
  const workspace = join(path, "App.xcworkspace/contents.xcworkspacedata");
  await project.write(
    workspace,
    `<Workspace><FileRef location="absolute:${outside}/MyApp.xcodeproj"/></Workspace>`,
  );
  await expect(select(path)).rejects.toThrow("none found");
  await project.symlink(join(outside, "MyApp.xcodeproj"), join(path, "Linked.xcodeproj"));
  await project.write(
    workspace,
    '<Workspace><FileRef location="group:Linked.xcodeproj"/></Workspace>',
  );
  await expect(select(path)).rejects.toThrow("none found");
  await createIOSFixture(path, { clerkSDK: false }, project);
  expect((await select(path)).project).toBe("MyApp.xcodeproj");
});

test("workspace discovery skips missing projects even when their parent folder is absent", async () => {
  const path = await root();
  await createIOSFixture(path, { clerkSDK: false }, project);
  await project.mkdir(join(path, "App.xcworkspace"));
  await project.write(
    join(path, "App.xcworkspace/contents.xcworkspacedata"),
    '<Workspace><FileRef location="group:MyApp.xcodeproj"/><FileRef location="group:Missing.xcodeproj"/><FileRef location="group:Pods/Pods.xcodeproj"/></Workspace>',
  );
  expect((await select(path)).project).toBe("MyApp.xcodeproj");
  expect((await select(path, "App.xcworkspace")).project).toBe("MyApp.xcodeproj");
  // A project below a symlink is never edited, but it doesn't hide the root app either.
  await project.mkdir(await root("pods"));
  await project.symlink(await root("pods"), join(path, "Pods"));
  expect((await select(path)).project).toBe("MyApp.xcodeproj");
});

test("Bundle ID discovery handles ordinary generated and explicit plists, but not conflicting configurations", async () => {
  const found = await inspection();
  expect(await bundleIdentifier(found)).toBe("com.example.App");
  found.contexts[1]!.settings.PRODUCT_BUNDLE_IDENTIFIER = "com.example.Release";
  expect(await bundleIdentifier(found)).toBeUndefined();
  found.contexts[1]!.settings.PRODUCT_BUNDLE_IDENTIFIER = "com.example.App";
  await project.write(
    join(found.input.selection.root, "MyApp/Info.plist"),
    '<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>$(PRODUCT_BUNDLE_IDENTIFIER)</string></dict></plist>',
  );
  for (const context of found.contexts) {
    context.settings.GENERATE_INFOPLIST_FILE = "NO";
    context.settings.INFOPLIST_FILE = "MyApp/Info.plist";
  }
  expect(await bundleIdentifier(found)).toBe("com.example.App");
  found.contexts[1]!.settings.INFOPLIST_PREPROCESS = "YES";
  expect(await bundleIdentifier(found)).toBeUndefined();
});

test("a partial Info.plist merged into a generated one uses the build setting's Bundle ID", async () => {
  const found = await inspection();
  await project.write(
    join(found.input.selection.root, "MyApp/Info.plist"),
    '<plist version="1.0"><dict><key>CFBundleURLTypes</key><array/></dict></plist>',
  );
  for (const context of found.contexts) {
    context.settings.GENERATE_INFOPLIST_FILE = "YES";
    context.settings.INFOPLIST_FILE = "MyApp/Info.plist";
  }
  expect(await bundleIdentifier(found)).toBe("com.example.App");
  for (const context of found.contexts) context.settings.GENERATE_INFOPLIST_FILE = "NO";
  expect(await bundleIdentifier(found)).toBeUndefined();
});

for (const format of ["pbxproj", "xcproj"] as const)
  test(`${format}: starter recipe is limited to unchanged templates and explicit UI intent`, async () => {
    const found = await inspection(format);
    const header = "// Created for the important release\n// import notes\n";
    for (const file of ["MyAppApp.swift", "ContentView.swift"]) {
      const path = join(found.input.selection.root, "MyApp", file);
      await project.write(path, header + (await project.read(path)));
    }
    const key = `pk_test_${btoa("fixture.clerk.accounts.dev$")}`;
    const plan = await starter(found, key, true);
    expect(plan.actions).toHaveLength(2);
    for (const action of plan.actions) {
      expect("content" in action && action.content?.startsWith(header)).toBe(true);
      expect("content" in action && action.content).toContain("\nimport SwiftUI\n");
    }
    expect(plan.tasks).toEqual(["initialize-clerk", "swiftui-environment", "optional-sign-in-ui"]);
    expect((await starter(found, key, false)).actions).toHaveLength(1);
    const path = join(found.input.selection.root, "MyApp/ContentView.swift");
    await project.write(
      path,
      (await project.read(path)).replace('"Hello, world!"', '"My custom app"'),
    );
    expect((await starter(found, key, true)).actions).toEqual([]);
    expect((await starter(found, undefined, true)).actions).toEqual([]);
  });
