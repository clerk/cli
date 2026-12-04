import { describe, expect, test } from "bun:test";
import { CLERK_ANDROID_MINIMUM_VERSION } from "./sdk.ts";
import { inspectAndroidProject } from "./project.ts";
import { generatedApplication, kotlinPackage, planAndroidSetup } from "./plan.ts";
import {
  createAndroidFixture,
  FIXTURE_KEY,
  readProjectFile,
  runAndroid,
  writeProjectFile,
} from "./test-helpers.ts";

/** Inspect the in-memory project at `root`, as `clerk init` does before planning. */
const inspect = (root: string, sdk: "core" | "ui" = "core") =>
  runAndroid(inspectAndroidProject({ root, sdk, minimumVersion: CLERK_ANDROID_MINIMUM_VERSION }), {
    root,
  });
async function plan(
  options: Parameters<typeof createAndroidFixture>[0] = {},
  key: string | null = FIXTURE_KEY,
  sdk: "core" | "ui" = "core",
) {
  const root = await createAndroidFixture(options);
  const inspection = await inspect(root, sdk);
  return { root, inspection, plan: planAndroidSetup(inspection, key ?? undefined) };
}
const content = (actions: ReturnType<typeof planAndroidSetup>["actions"], path: string) => {
  const action = actions.find((item) => item.path === path);
  return action && action.type !== "skip" ? action.content : undefined;
};

describe("Android setup plan", () => {
  test("plans the SDK, a generated Application, the manifest, and the key resource", async () => {
    const { plan: result } = await plan({ minSdk: 23 });
    expect(result.actions.map((action) => [action.type, action.path])).toEqual([
      ["modify", "app/build.gradle.kts"],
      ["create", "app/src/main/java/com/example/myapp/ClerkApplication.kt"],
      ["modify", "app/src/main/AndroidManifest.xml"],
      ["create", "app/src/main/res/values/clerk.xml"],
    ]);
    const build = content(result.actions, "app/build.gradle.kts")!;
    expect(build).toContain("minSdk = 24");
    expect(build).toContain('implementation("com.clerk:clerk-android-api:1.3.0")');
    expect(result.sdk).toMatchObject({
      description: "Raise minSdk from 23 to 24; add com.clerk:clerk-android-api:1.3.0",
    });
    const application = content(
      result.actions,
      "app/src/main/java/com/example/myapp/ClerkApplication.kt",
    )!;
    expect(application).toContain("package com.example.myapp\n");
    expect(application).toContain(
      "Clerk.initialize(this, publishableKey = getString(R.string.clerk_publishable_key))",
    );
    const manifest = content(result.actions, "app/src/main/AndroidManifest.xml")!;
    expect(manifest).toContain('<application android:name=".ClerkApplication"');
    expect(manifest).toContain('<uses-permission android:name="android.permission.INTERNET" />');
    expect(manifest).toContain('<!-- android:name=".Commented" -->');
    expect(content(result.actions, "app/src/main/res/values/clerk.xml")).toContain(
      `translatable="false">${FIXTURE_KEY}<`,
    );
    expect(result.initializes).toBe(true);
  });

  test("a dry run leaves the key resource for later", async () => {
    const { plan: result } = await plan({}, null);
    expect(result.actions.at(-1)).toMatchObject({
      type: "skip",
      skipReason: expect.stringContaining("once a Clerk application is chosen"),
    });
  });

  test("a rerun plans nothing", async () => {
    const { root, plan: first } = await plan();
    for (const action of first.actions)
      if (action.type !== "skip") writeProjectFile(root, action.path, action.content);
    const inspection = await inspect(root);
    const rerun = planAndroidSetup(inspection, FIXTURE_KEY);
    expect(rerun.actions.every((action) => action.type === "skip")).toBe(true);
    expect(rerun.sdk).toMatchObject({ skipReason: expect.stringContaining("already declared") });
    expect(rerun.initializes).toBe(true);
  });

  test("registers a generated Application that initializes Clerk but left the manifest", async () => {
    const { root, plan: first } = await plan();
    const path = "app/src/main/java/com/example/myapp/ClerkApplication.kt";
    writeProjectFile(root, path, content(first.actions, path)!);
    const inspection = await inspect(root);
    expect(inspection.application).toMatchObject({ initialized: "managed", registered: false });
    const result = planAndroidSetup(inspection, FIXTURE_KEY);
    expect(result.actions.find((action) => action.path === path)).toMatchObject({ type: "skip" });
    expect(content(result.actions, "app/src/main/AndroidManifest.xml")).toContain(
      '<application android:name=".ClerkApplication"',
    );
    expect(result.initializes).toBe(true);
  });

  test("edits a custom Application after super.onCreate() and keeps its startup work", async () => {
    const { plan: result } = await plan({ application: "custom", internetPermission: true });
    const source = content(result.actions, "app/src/main/java/com/example/myapp/CustomApp.kt")!;
    expect(source).toContain(
      "super.onCreate() // keep\n        com.clerk.api.Clerk.initialize(this, publishableKey = getString(com.example.myapp.R.string.clerk_publishable_key))\n        startExistingService()",
    );
    expect(
      result.actions.find((action) => action.path.endsWith("AndroidManifest.xml")),
    ).toMatchObject({ type: "skip" });
  });

  test("preserves an Application that initializes Clerk with its own key", async () => {
    const { plan: result } = await plan({ application: "custom-initialized" });
    expect(result.actions.find((action) => action.path.endsWith("CustomApp.kt"))).toMatchObject({
      type: "skip",
      skipReason: expect.stringContaining("its own key"),
    });
    expect(result.actions.find((action) => action.path.endsWith("clerk.xml"))).toMatchObject({
      type: "skip",
      skipReason: expect.stringContaining("Not written"),
    });
    expect(result.initializes).toBe(true);
  });

  test("leaves an uneditable Application to the handoff but still writes the rest", async () => {
    const { plan: result } = await plan({ application: "unsupported" });
    expect(result.initializes).toBe(false);
    expect(result.actions.find((action) => action.path.endsWith("CustomApp.kt"))).toMatchObject({
      type: "skip",
    });
    expect(content(result.actions, "app/src/main/res/values/clerk.xml")).toBeDefined();
    expect(
      result.postInstructions.some((line) =>
        line.includes("Initialize Clerk in com.example.myapp.CustomApp"),
      ),
    ).toBe(true);
  });

  test("uses the version catalog and the UI artifact when asked", async () => {
    const { plan: result } = await plan({ catalog: true }, FIXTURE_KEY, "ui");
    expect(result.actions[0]).toMatchObject({ type: "modify", path: "gradle/libs.versions.toml" });
    expect(content(result.actions, "gradle/libs.versions.toml")).toContain('clerk = "1.3.0"');
    expect(content(result.actions, "app/build.gradle.kts")).toContain(
      "implementation(libs.clerk.android.ui)",
    );
  });

  test("raises a catalog minSdk in the catalog, saying other modules move too", async () => {
    const { plan: result } = await plan({ catalog: true, minSdk: "catalog" });
    expect(content(result.actions, "app/build.gradle.kts")).toContain(
      "minSdk = libs.versions.minSdk.get().toInt()",
    );
    expect(content(result.actions, "gradle/libs.versions.toml")).toContain('minSdk = "24"');
    expect(result.actions[0]).toMatchObject({
      path: "gradle/libs.versions.toml",
      description:
        "Raise minSdk from 23 to 24 (every module reading it moves too); add the Clerk SDK",
    });
  });

  test("a catalog minSdk it can't rewrite is noted, not reported as raised", async () => {
    const { inspection } = await plan({ catalog: true, minSdk: "catalog" });
    const result = planAndroidSetup(
      { ...inspection, minSdk: { value: 23, source: "catalog", catalogKey: "minSdk" } },
      FIXTURE_KEY,
    );
    const catalog = result.actions.find((action) => action.path === "gradle/libs.versions.toml");
    expect(catalog).toMatchObject({ type: "modify", description: "Add the Clerk SDK" });
    expect((catalog as { content: string }).content).toContain('minSdk = "23"');
    expect(result.postInstructions.some((line) => line.includes("set minSdk to 24"))).toBe(true);
  });

  test("an unreadable minSdk is noted and everything else is still planned", async () => {
    const root = await createAndroidFixture();
    const path = "app/build.gradle.kts";
    writeProjectFile(
      root,
      path,
      readProjectFile(root, path)!.replace(
        "minSdk = 24",
        "minSdk = libs.versions.minSdk.get().toInt()",
      ),
    );
    const inspection = await inspect(root);
    const result = planAndroidSetup(inspection, FIXTURE_KEY);
    expect(content(result.actions, "app/build.gradle.kts")).toContain("clerk-android-api:1.3.0");
    expect(result.postInstructions.some((line) => line.includes("minSdk could not be read"))).toBe(
      true,
    );
  });

  test("skipping the dependencies keeps the minSdk raise and adds no catalog entries", async () => {
    const root = await createAndroidFixture({
      catalog: true,
      minSdk: 21,
      clerk: { product: "core", version: "1.1.7" },
    });
    const inspection = await inspect(root);
    const result = planAndroidSetup(inspection, FIXTURE_KEY, {
      skipDependencies: "Clerk 1.1.7 is below the baseline.",
    });
    expect(
      result.actions.find((action) => action.path === "gradle/libs.versions.toml"),
    ).toBeUndefined();
    expect(content(result.actions, "app/build.gradle.kts")).toContain("minSdk = 24");
    expect(content(result.actions, "app/build.gradle.kts")).not.toContain(
      "clerk-android-api:1.3.0",
    );
    expect(result.sdk).toMatchObject({ type: "modify", description: "Raise minSdk from 21 to 24" });
    expect(result.postInstructions).toContain("Clerk 1.1.7 is below the baseline.");
  });

  test("skips a commented-out application or manifest element when editing the manifest", async () => {
    const root = await createAndroidFixture();
    const path = "app/src/main/AndroidManifest.xml";
    const source = readProjectFile(root, path)!;
    writeProjectFile(
      root,
      path,
      source.replace(
        "<manifest ",
        '<!-- <manifest xmlns:android="x"> <application android:name=".Old" /> -->\n<manifest ',
      ),
    );
    const inspection = await inspect(root);
    const manifest = content(
      planAndroidSetup(inspection, FIXTURE_KEY).actions,
      "app/src/main/AndroidManifest.xml",
    )!;
    expect(manifest.indexOf("android.permission.INTERNET")).toBeGreaterThan(
      manifest.indexOf("-->"),
    );
    expect(manifest).toContain('<application android:name=".ClerkApplication"');
    expect(manifest).toContain('<application android:name=".Old" /> -->');
  });

  test("spells package segments that are Kotlin keywords with backticks", async () => {
    expect(kotlinPackage("com.example.object")).toBe("com.example.`object`");
    expect(kotlinPackage("com.acme.in.app")).toBe("com.acme.`in`.app");
    expect(kotlinPackage("com.example.myapp")).toBe("com.example.myapp");
    expect(generatedApplication("com.example.object")).toContain("package com.example.`object`\n");
    const root = await createAndroidFixture({ application: "custom", internetPermission: true });
    const build = "app/build.gradle.kts";
    writeProjectFile(
      root,
      build,
      readProjectFile(root, build)!.replace('"com.example.myapp"', '"com.example.object"'),
    );
    writeProjectFile(
      root,
      "app/src/main/java/com/example/object/CustomApp.kt",
      readProjectFile(root, "app/src/main/java/com/example/myapp/CustomApp.kt")!.replace(
        "package com.example.myapp",
        "package com.example.`object`",
      ),
    );
    const inspection = await inspect(root);
    const source = content(
      planAndroidSetup(inspection, FIXTURE_KEY).actions,
      "app/src/main/java/com/example/object/CustomApp.kt",
    )!;
    expect(source).toContain("getString(com.example.`object`.R.string.clerk_publishable_key)");
  });

  test("supports Groovy scripts", async () => {
    const { plan: result } = await plan({ groovy: true, minSdk: 21 });
    const build = content(result.actions, "app/build.gradle")!;
    expect(build).toContain("minSdk 24");
    expect(build).toContain('implementation("com.clerk:clerk-android-api:1.3.0")');
  });

  test("rewrites a managed key resource with a new key", async () => {
    const { plan: result } = await plan({ keyResource: "pk_test_old" });
    expect(result.actions.find((action) => action.path.endsWith("clerk.xml"))).toMatchObject({
      type: "modify",
    });
  });

  test.each(["sk_test_secret", "pk_live_prod", "pk_test_<bad>"])(
    "refuses %s as the publishable key",
    async (bad) => {
      const { inspection } = await plan();
      expect(() => planAndroidSetup(inspection, bad)).toThrow("development publishable key");
    },
  );
});
