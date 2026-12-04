import { beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Effect } from "effect";
import { CLERK_ANDROID_MINIMUM_VERSION } from "./sdk.ts";
import { inspectAndroidProject } from "./project.ts";
import { planAndroidSetup } from "./plan.ts";
import {
  ANDROID_APP_NAME,
  STARTER_VERSIONS,
  signInMainActivity,
  starterMainActivity,
  starterProjectFiles,
  writeAndroidStarter,
} from "./starter-project.ts";
import { isUnchangedStarter, planStarter } from "./starter.ts";
import {
  androidProject,
  projectEntries,
  readProjectFile,
  runAndroid,
  runAndroidExit,
  writeProjectFile,
  type AndroidScenario,
} from "./test-helpers.ts";

const project = { name: "MyApp", applicationId: "com.example.myapp" };

describe("starterProjectFiles", () => {
  const files = starterProjectFiles(project);

  test("pins a toolchain the Clerk SDK can be consumed by", () => {
    const catalog = files["gradle/libs.versions.toml"]!;
    expect(catalog).toContain(`agp = "${STARTER_VERSIONS.agp}"`);
    expect(catalog).toContain(`kotlin = "${STARTER_VERSIONS.kotlin}"`);
    expect(catalog).toContain('kotlin-compose = { id = "org.jetbrains.kotlin.plugin.compose"');
    expect(files["app/build.gradle.kts"]).toContain("minSdk = 24");
    expect(files["app/build.gradle.kts"]).toContain("alias(libs.plugins.kotlin.compose)");
    expect(files["gradle/wrapper/gradle-wrapper.properties"]).toContain(
      `gradle-${STARTER_VERSIONS.gradle}-bin.zip`,
    );
    expect(files["gradle/wrapper/gradle-wrapper.properties"]).toContain(
      `distributionSha256Sum=${STARTER_VERSIONS.gradleSha256}`,
    );
  });

  test("names the app, package, and theme consistently", () => {
    expect(files["settings.gradle.kts"]).toContain('rootProject.name = "MyApp"');
    expect(files["app/build.gradle.kts"]).toContain('namespace = "com.example.myapp"');
    expect(files["app/build.gradle.kts"]).toContain('applicationId = "com.example.myapp"');
    expect(files["app/src/main/AndroidManifest.xml"]).toContain(
      'android:theme="@style/Theme.MyApp"',
    );
    expect(files["app/src/main/res/values/themes.xml"]).toContain('<style name="Theme.MyApp"');
    expect(files["app/src/main/java/com/example/myapp/MainActivity.kt"]).toContain("MyAppTheme {");
    expect(files["app/src/main/java/com/example/myapp/ui/theme/Theme.kt"]).toContain(
      "fun MyAppTheme(",
    );
  });

  test("starts without Clerk, so setup has everything to add", () => {
    const manifest = files["app/src/main/AndroidManifest.xml"]!;
    expect(manifest).not.toContain('android:name=".ClerkApplication"');
    expect(manifest).not.toContain("INTERNET");
    expect(files["gradle/libs.versions.toml"]).not.toContain("clerk");
  });

  test("accepts only Kotlin-identifier names", () => {
    expect(ANDROID_APP_NAME.test("MyApp")).toBe(true);
    expect(ANDROID_APP_NAME.test("my_app2")).toBe(true);
    expect(ANDROID_APP_NAME.test("2app")).toBe(false);
    expect(ANDROID_APP_NAME.test("my-app")).toBe(false);
  });
});

describe("writeAndroidStarter", () => {
  /** Writes the starter into `MyApp` under a new in-memory project, answering the run. */
  async function write(scenario?: AndroidScenario) {
    const { root } = androidProject();
    const dir = join(root, "MyApp");
    const run = await runAndroidExit(writeAndroidStarter(dir, project), { root }, scenario);
    if (run.exit._tag === "Failure") throw run.failure;
    return { ...run, root, dir };
  }
  const inspect = (root: string) =>
    inspectAndroidProject({
      root: join(root, "MyApp"),
      sdk: "ui",
      minimumVersion: CLERK_ANDROID_MINIMUM_VERSION,
    });
  // Git answers in the new project as if it weren't inside a repository yet.
  const freshGit: AndroidScenario["spawn"] = ({ command, args }) =>
    command !== "git"
      ? undefined
      : args[0] === "rev-parse"
        ? { exitCode: 128, stderr: "not a git repository" }
        : { exitCode: 0 };

  describe("writes every file", () => {
    // Written once for the whole table.
    let root: string;
    beforeAll(async () => {
      ({ root } = await write());
    });

    test.each(Object.keys(starterProjectFiles(project)))("%s", (path) => {
      expect(readProjectFile(root, join("MyApp", path))).toBeDefined();
    });
  });

  test("writes the executable wrapper and an initial commit", async () => {
    const { dir, root, modes, spawned } = await write({ spawn: freshGit });
    expect(modes.get(join(dir, "gradlew"))).toBe(0o755);
    expect(modes.get(join(dir, "gradlew.bat"))).toBe(0o644);
    expect(
      readProjectFile(root, "MyApp/gradle/wrapper/gradle-wrapper.jar")!.length,
    ).toBeGreaterThan(40_000);
    expect(readProjectFile(root, "MyApp/gradlew.bat")).toContain("gradle-wrapper.jar");
    // The repository is created in the new project and gets an initial commit of every file.
    const git = spawned.filter(({ command }) => command === "git");
    expect(git.map(({ args }) => args)).toEqual([
      ["rev-parse", "--is-inside-work-tree"],
      ["init", "-q"],
      ["add", "-A"],
      ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "Initial commit"],
    ]);
    expect(git.every(({ cwd }) => cwd === dir)).toBe(true);
  });

  test("writes the project without Git on PATH, just with no repository", async () => {
    const { root, spawned } = await write({
      spawn: ({ command }) => (command === "git" ? { notFound: true } : undefined),
    });
    expect(projectEntries(root, "MyApp")).toContain("app");
    expect(projectEntries(root, "MyApp")).not.toContain(".git");
    expect(spawned.filter(({ args }) => args[0] === "add" || args.includes("commit"))).toEqual([]);
  });

  test("refuses an existing directory and cleans up after a failure", async () => {
    const { root, dir } = await write();
    const again = await runAndroidExit(writeAndroidStarter(dir, project), { root });
    expect(again.exit._tag).toBe("Failure");
    expect(projectEntries(root, "MyApp")).toContain("app");
  });

  test("is the unchanged starter setup recognizes, and gets the sign-in screen with the UI artifact", async () => {
    const { root } = await write();
    const { inspection, unchanged, plan } = await runAndroid(
      Effect.gen(function* () {
        const inspection = yield* inspect(root);
        return {
          inspection,
          unchanged: yield* isUnchangedStarter(inspection),
          plan: yield* planStarter(inspection, true),
        };
      }),
      { root },
    );
    expect(inspection.selection).toMatchObject({
      module: "app",
      gradlePath: ":app",
      namespace: "com.example.myapp",
      applicationId: "com.example.myapp",
    });
    expect(inspection.kotlin).toMatchObject({ version: STARTER_VERSIONS.kotlin, applied: "yes" });
    expect(unchanged).toBe(true);
    expect(plan.tasks).toEqual(["optional-sign-in-ui"]);
    expect(plan.actions[0]).toMatchObject({
      type: "modify",
      path: "app/src/main/java/com/example/myapp/MainActivity.kt",
    });
    expect((plan.actions[0] as { content: string }).content).toBe(
      signInMainActivity("com.example.myapp", "MyApp"),
    );
    // The whole local plan still adds the SDK, the Application class, the manifest edits, and the key.
    const local = planAndroidSetup(inspection, "pk_test_abc");
    expect(local.actions.filter((a) => a.type !== "skip").map((a) => a.path)).toEqual([
      "gradle/libs.versions.toml",
      "app/build.gradle.kts",
      "app/src/main/java/com/example/myapp/ClerkApplication.kt",
      "app/src/main/AndroidManifest.xml",
      "app/src/main/res/values/clerk.xml",
    ]);
  });

  test("a customized or already converted MainActivity is left alone", async () => {
    const { root } = await write();
    const activity = "MyApp/app/src/main/java/com/example/myapp/MainActivity.kt";
    const look = Effect.gen(function* () {
      const inspection = yield* inspect(root);
      return {
        unchanged: yield* isUnchangedStarter(inspection),
        withUI: yield* planStarter(inspection, true),
        withoutUI: yield* planStarter(inspection, false),
      };
    });
    writeProjectFile(root, activity, signInMainActivity("com.example.myapp", "MyApp"));
    const converted = await runAndroid(look, { root });
    expect(converted.unchanged).toBe(false);
    expect(converted.withUI.actions[0]).toMatchObject({ type: "skip" });
    writeProjectFile(
      root,
      activity,
      starterMainActivity("com.example.myapp", "MyApp").replace("Hello $name!", "Hi $name"),
    );
    const custom = await runAndroid(look, { root });
    expect(custom.unchanged).toBe(false);
    expect(custom.withUI.actions).toEqual([]);
    expect(custom.withUI.reason).toContain("unchanged Compose starter");
    expect(custom.withoutUI.reason).toBeUndefined();
  });
});
