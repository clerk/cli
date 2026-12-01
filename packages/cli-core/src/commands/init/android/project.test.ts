import { describe, expect, it } from "@effect/vitest";
import { join } from "node:path";
import { Effect } from "effect";
import {
  AndroidSelectionRequiredError,
  AndroidUnsupportedLayoutError,
} from "../../../lib/errors.ts";
import { CLERK_ANDROID_MINIMUM_VERSION } from "./sdk.ts";
import { findApplicationModules } from "./discovery.ts";
import { keyResourceSource } from "./plan.ts";
import { inspectAndroidProject, type InspectOptions } from "./project.ts";
import {
  createAndroidFixture,
  FIXTURE_KEY,
  projectAt,
  readProjectFile,
  runAndroidEffect,
  writeProjectFile,
  failureMessage,
} from "./test-helpers.ts";

/** The error `effect` fails with. */
const failure = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.flip(effect);

const fixture = (options: Parameters<typeof createAndroidFixture>[0] = {}) =>
  createAndroidFixture(options);
const inspect = (root: string, extra: Partial<InspectOptions> = {}) =>
  runAndroidEffect(
    inspectAndroidProject({
      root,
      sdk: "core",
      minimumVersion: CLERK_ANDROID_MINIMUM_VERSION,
      ...extra,
    }),
    { root },
  );
const removeProjectFile = (root: string, path: string) => projectAt(root).remove(join(root, path));

describe("Android project inspection", () => {
  it.effect("reads the module, identity, toolchain, and manifest", () =>
    Effect.gen(function* () {
      const root = fixture({ catalog: true });
      const inspection = yield* inspect(root);
      expect(inspection.selection).toEqual({
        root,
        module: "app",
        gradlePath: ":app",
        namespace: "com.example.myapp",
        applicationId: "com.example.myapp",
        applicationIdSource: "gradle",
        debugSigning: "default",
      });
      expect(inspection.minSdk).toMatchObject({ value: 24, source: "literal" });
      expect(inspection.kotlin).toMatchObject({ version: "2.3.21", applied: "yes" });
      expect(inspection.agp.version).toBe("9.2.1");
      expect(inspection.internetPermission).toBe(false);
      expect(inspection.application).toMatchObject({
        className: "com.example.myapp.ClerkApplication",
        registered: false,
        initialized: "none",
        editable: true,
        path: "app/src/main/java/com/example/myapp/ClerkApplication.kt",
      });
      expect(inspection.dependencies).toEqual([]);
    }),
  );

  it.effect("reads a literal Kotlin plugin version and Groovy scripts", () =>
    Effect.gen(function* () {
      const root = fixture({ groovy: true, kotlin: "2.4.0", minSdk: 21 });
      const inspection = yield* inspect(root);
      expect(inspection.build.path).toBe("app/build.gradle");
      expect(inspection.kotlin).toMatchObject({
        version: "2.4.0",
        source: "plugin version in app/build.gradle",
      });
      expect(inspection.minSdk.value).toBe(21);
    }),
  );

  it.effect("uses the debug applicationIdSuffix for the development identity", () =>
    Effect.gen(function* () {
      const root = fixture({ debugSuffix: ".debug" });
      const inspection = yield* inspect(root);
      expect(inspection.selection.applicationId).toBe("com.example.myapp.debug");
      expect(inspection.selection.applicationIdSource).toBe("gradle-debug");
    }),
  );

  it.effect("refuses a computed applicationId unless --android-package names it", () =>
    Effect.gen(function* () {
      const root = fixture({ applicationId: false });
      expect(yield* failureMessage(inspect(root))).toContain("--android-package");
      expect(
        (yield* inspect(root, { applicationId: "com.example.final" })).selection,
      ).toMatchObject({
        applicationId: "com.example.final",
        applicationIdSource: "explicit",
      });
      expect(yield* failureMessage(inspect(root, { applicationId: "not a package" }))).toContain(
        "--android-package must be",
      );
    }),
  );

  it.effect("refuses flavors and suffixes outside the debug build type", () =>
    Effect.gen(function* () {
      const root = fixture();
      const path = "app/build.gradle.kts";
      const source = readProjectFile(root, path)!;
      writeProjectFile(
        root,
        path,
        source.replace("android {", 'android {\n    productFlavors { create("free") {} }'),
      );
      expect(yield* failureMessage(inspect(root))).toContain("product flavors");
      writeProjectFile(
        root,
        path,
        source.replace(
          "android {",
          'android {\n    buildTypes { release { applicationIdSuffix = ".r" } }',
        ),
      );
      expect(yield* failureMessage(inspect(root))).toContain("outside the debug build type");
    }),
  );

  it.effect("does not mistake comments for configuration", () =>
    Effect.gen(function* () {
      const root = fixture();
      const path = "app/build.gradle.kts";
      writeProjectFile(
        root,
        path,
        `// applicationIdSuffix = ".fake"\n// namespace = "com.bad"\n${readProjectFile(root, path)!}`,
      );
      expect((yield* inspect(root)).selection.applicationId).toBe("com.example.myapp");
    }),
  );

  it.effect("requires a literal namespace", () =>
    Effect.gen(function* () {
      const root = fixture();
      const path = "app/build.gradle.kts";
      writeProjectFile(
        root,
        path,
        readProjectFile(root, path)!.replace(
          'namespace = "com.example.myapp"',
          "namespace = project.name",
        ),
      );
      expect(yield* failureMessage(inspect(root))).toContain("android.namespace");
    }),
  );

  it.effect(
    "AGP 9's built-in Kotlin counts as its bundled 2.2.10 when no plugin declares a version",
    () =>
      Effect.gen(function* () {
        const root = fixture({ catalog: true, kotlin: false });
        expect((yield* inspect(root)).kotlin).toEqual({
          version: "2.2.10",
          source: "AGP 9.2.1's built-in Kotlin",
          applied: "yes",
        });
      }),
  );

  it.effect("reads plugin versions from settings.gradle pluginManagement", () =>
    Effect.gen(function* () {
      const root = fixture({ kotlin: false, agp: "9.2.1" });
      const path = "app/build.gradle.kts";
      writeProjectFile(
        root,
        path,
        readProjectFile(root, path)!.replace(
          'id("com.android.application")',
          'id("com.android.application")\n    id("org.jetbrains.kotlin.android")',
        ),
      );
      writeProjectFile(
        root,
        "build.gradle.kts",
        'plugins {\n    id("com.android.application") apply false\n}\n',
      );
      writeProjectFile(
        root,
        "settings.gradle.kts",
        'pluginManagement {\n    plugins {\n        id("com.android.application") version "9.2.1"\n        id("org.jetbrains.kotlin.android") version "2.3.21"\n    }\n}\ninclude(":app")\n',
      );
      const inspection = yield* inspect(root);
      expect(inspection.kotlin).toEqual({
        version: "2.3.21",
        source: "plugin version in settings.gradle.kts",
        applied: "yes",
      });
      expect(inspection.agp.version).toBe("9.2.1");
    }),
  );

  it.effect("convention plugins leave Kotlin unknown instead of absent", () =>
    Effect.gen(function* () {
      const root = fixture({ kotlin: false });
      writeProjectFile(
        root,
        "build-logic/settings.gradle.kts",
        'rootProject.name = "build-logic"\n',
      );
      writeProjectFile(
        root,
        "settings.gradle.kts",
        'pluginManagement { includeBuild("build-logic") }\ninclude(":app")\n',
      );
      const path = "app/build.gradle.kts";
      writeProjectFile(
        root,
        path,
        readProjectFile(root, path)!.replace(
          'id("com.android.application")',
          'id("com.android.application")\n    id("myapp.android.application")',
        ),
      );
      // AGP 9's built-in Kotlin is applied, but a convention plugin may pick the version.
      const inspection = yield* inspect(root);
      expect(inspection.kotlin).toMatchObject({ version: undefined, applied: "yes" });
      expect(inspection.kotlin.source).toContain("convention plugin");
      // Below AGP 9 nothing known applies Kotlin, so whether it compiles at all is unknown.
      const agp8 = fixture({ kotlin: false, agp: "8.13.0" });
      writeProjectFile(
        agp8,
        "settings.gradle.kts",
        'pluginManagement { includeBuild("build-logic") }\ninclude(":app")\n',
      );
      expect((yield* inspect(agp8)).kotlin).toMatchObject({
        version: undefined,
        applied: "unknown",
      });
    }),
  );

  it.effect.each([
    [
      "buildSrc",
      (root: string) => {
        writeProjectFile(root, "buildSrc/build.gradle.kts", "plugins { `kotlin-dsl` }\n");
      },
    ],
    [
      "an unrecognized plugin id",
      (root: string) => {
        const path = "app/build.gradle.kts";
        writeProjectFile(
          root,
          path,
          readProjectFile(root, path)!.replace(
            'id("com.android.application")',
            'id("com.android.application")\n    id("com.example.conventions")',
          ),
        );
      },
    ],
  ] satisfies [string, (root: string) => void][])(
    "%s alone makes Kotlin unknown, unless a version is declared",
    ([_label, arrange]) =>
      Effect.gen(function* () {
        const root = fixture({ kotlin: false, agp: "8.13.0" });
        arrange(root);
        expect((yield* inspect(root)).kotlin.applied).toBe("unknown");
        const declared = fixture({ catalog: true });
        arrange(declared);
        expect((yield* inspect(declared)).kotlin).toMatchObject({
          version: "2.3.21",
          applied: "yes",
        });
      }),
  );

  it.effect.each([
    [
      "a projectDir remap",
      'include(":mobile:phone")\nproject(":mobile:phone").projectDir = file("app")\n',
      "settings.gradle.kts",
      ":mobile:phone",
    ],
    ["a Groovy include list", "include ':app', ':lib'\n", "settings.gradle", ":app"],
    ["an unreadable include", 'include(projectsFrom("modules"))\n', "settings.gradle.kts", ":app"],
  ] satisfies [string, string, string, string][])(
    "takes the Gradle project path from settings.gradle with %s",
    ([_label, settings, file, expected]) =>
      Effect.gen(function* () {
        const root = fixture();
        writeProjectFile(root, file, settings);
        expect((yield* inspect(root)).selection.gradlePath).toBe(expected);
      }),
  );

  it.effect.each([
    [
      "a signingConfigs entry for debug",
      'android {\n    signingConfigs {\n        getByName("debug") {\n            storeFile = file("../keystores/debug.keystore")\n        }\n    }',
    ],
    [
      "a Groovy signingConfigs debug block",
      "android {\n    signingConfigs {\n        debug {\n            storeFile file('../keystores/debug.keystore')\n        }\n    }",
    ],
    [
      "a signingConfig in the debug build type",
      'android {\n    buildTypes {\n        debug {\n            signingConfig = signingConfigs.getByName("release")\n        }\n    }',
    ],
  ] satisfies [string, string][])(
    "reports debug builds signed by %s as custom",
    ([_label, androidPrefix]) =>
      Effect.gen(function* () {
        const root = fixture();
        const path = "app/build.gradle.kts";
        writeProjectFile(
          root,
          path,
          readProjectFile(root, path)!.replace("android {", androidPrefix),
        );
        expect((yield* inspect(root)).selection.debugSigning).toBe("custom");
      }),
  );

  it.effect("a release signing config leaves debug signing default", () =>
    Effect.gen(function* () {
      const root = fixture();
      const path = "app/build.gradle.kts";
      writeProjectFile(
        root,
        path,
        readProjectFile(root, path)!.replace(
          "android {",
          'android {\n    signingConfigs {\n        create("release") {\n            storeFile = file("release.keystore")\n        }\n    }\n    buildTypes {\n        release {\n            signingConfig = signingConfigs.getByName("release")\n        }\n    }',
        ),
      );
      expect((yield* inspect(root)).selection.debugSigning).toBe("default");
    }),
  );

  it.effect("a minSdk assigned twice is unknown, since Gradle keeps the later one", () =>
    Effect.gen(function* () {
      const root = fixture();
      const path = "app/build.gradle.kts";
      writeProjectFile(
        root,
        path,
        readProjectFile(root, path)!.replace(
          "minSdk = 24",
          'minSdk = 21\n        minSdk = rootProject.extra["minSdk"] as Int',
        ),
      );
      expect((yield* inspect(root)).minSdk).toEqual({ source: "unknown" });
    }),
  );

  it.effect("an unreadable minSdk is reported, not refused", () =>
    Effect.gen(function* () {
      const root = fixture();
      const path = "app/build.gradle.kts";
      writeProjectFile(
        root,
        path,
        readProjectFile(root, path)!.replace(
          "minSdk = 24",
          "minSdk = libs.versions.minSdk.get().toInt()",
        ),
      );
      expect((yield* inspect(root)).minSdk).toEqual({ source: "unknown" });
    }),
  );

  it.effect("reads minSdk from the version catalog, naming its key", () =>
    Effect.gen(function* () {
      const root = fixture({ catalog: true, minSdk: "catalog" });
      const catalog = readProjectFile(root, "gradle/libs.versions.toml")!;
      const minSdk = (yield* inspect(root)).minSdk;
      expect(minSdk).toMatchObject({ value: 23, source: "catalog", catalogKey: "minSdk" });
      expect(catalog.slice(minSdk.catalogEdit!.start, minSdk.catalogEdit!.end)).toBe("23");
    }),
  );

  it.effect("finds modules by their application plugin and asks when there are several", () =>
    Effect.gen(function* () {
      const root = fixture({ catalog: true });
      createAndroidFixture({ catalog: true }, root);
      writeProjectFile(
        root,
        "wear/src/main/AndroidManifest.xml",
        readProjectFile(root, "app/src/main/AndroidManifest.xml")!,
      );
      writeProjectFile(
        root,
        "wear/build.gradle.kts",
        readProjectFile(root, "app/build.gradle.kts")!,
      );
      writeProjectFile(root, "lib/src/main/AndroidManifest.xml", "<manifest />");
      writeProjectFile(root, "lib/build.gradle.kts", 'plugins { id("com.android.library") }');
      expect(
        (yield* runAndroidEffect(findApplicationModules(root), { root })).map(
          (item) => item.module,
        ),
      ).toEqual(["app", "wear"]);
      expect(yield* failure(inspect(root))).toBeInstanceOf(AndroidSelectionRequiredError);
      expect((yield* inspect(root, { module: "wear" })).selection.module).toBe("wear");
      expect(
        (yield* inspect(root, { chooseModule: (choices) => Effect.succeed(choices[1]!) })).selection
          .module,
      ).toBe("wear");
      expect(yield* failureMessage(inspect(root, { module: "lib" }))).toContain(
        "com.android.application",
      );
    }),
  );

  it.effect(
    "a module whose application plugin comes from a convention plugin is an unsupported layout",
    () =>
      Effect.gen(function* () {
        const root = fixture();
        const build = readProjectFile(root, "app/build.gradle.kts")!;
        writeProjectFile(
          root,
          "app/build.gradle.kts",
          `plugins {\n    id("myapp.android.application")\n}\n${build.slice(build.indexOf("android {"))}`,
        );
        expect(yield* runAndroidEffect(findApplicationModules(root), { root })).toEqual([]);
        // Not a selection: there is nothing to choose, and --android-module is refused the same way.
        const error = yield* failure(inspect(root));
        expect(error).toBeInstanceOf(AndroidUnsupportedLayoutError);
        expect((error as AndroidUnsupportedLayoutError).reason).toContain("convention plugin");
        expect(yield* failure(inspect(root, { module: "app" }))).toBeInstanceOf(
          AndroidUnsupportedLayoutError,
        );
      }),
  );

  it.effect("supports a root module", () =>
    Effect.gen(function* () {
      const root = fixture({ rootModule: true });
      const inspection = yield* inspect(root);
      expect(inspection.selection.module).toBe(".");
      expect(inspection.build.path).toBe("build.gradle.kts");
      expect(inspection.application.path).toBe(
        "src/main/java/com/example/myapp/ClerkApplication.kt",
      );
    }),
  );

  it.effect("refuses symlinked modules and paths outside the root", () =>
    Effect.gen(function* () {
      const root = fixture();
      projectAt(root).symlink(join(root, "app"), join(root, "linked"));
      expect(yield* failureMessage(inspect(root, { module: "linked" }))).toContain(
        "Symbolic links",
      );
      expect(yield* failureMessage(inspect(root, { module: "../outside" }))).toContain("outside");
    }),
  );

  it.effect("recognizes a custom Application it can edit", () =>
    Effect.gen(function* () {
      const root = fixture({ application: "custom", internetPermission: true });
      const inspection = yield* inspect(root);
      expect(inspection.application).toMatchObject({
        className: "com.example.myapp.CustomApp",
        registered: true,
        initialized: "none",
        editable: true,
        path: "app/src/main/java/com/example/myapp/CustomApp.kt",
      });
      expect(inspection.internetPermission).toBe(true);
    }),
  );

  it.effect("recognizes an Application that already initializes Clerk with its own key", () =>
    Effect.gen(function* () {
      const root = fixture({ application: "custom-initialized" });
      expect((yield* inspect(root)).application).toMatchObject({
        initialized: "custom",
        editable: false,
      });
    }),
  );

  it.effect("reads the key passed to Clerk.initialize, not every key literal in the file", () =>
    Effect.gen(function* () {
      const root = fixture({ application: "custom-initialized" });
      expect((yield* inspect(root)).application.customKey).toBe(FIXTURE_KEY);
      const path = "app/src/main/java/com/example/myapp/CustomApp.kt";
      const source = readProjectFile(root, path)!;
      // Another instance's key elsewhere in the file doesn't make the call's key ambiguous.
      writeProjectFile(
        root,
        path,
        source.replace(
          "class CustomApp",
          'const val OTHER = "pk_test_b3RoZXIk"\n\nclass CustomApp',
        ),
      );
      expect((yield* inspect(root)).application.customKey).toBe(FIXTURE_KEY);
      // A computed argument leaves the key unknown, whatever literals the file holds.
      writeProjectFile(
        root,
        path,
        source
          .replace(`publishableKey = "${FIXTURE_KEY}"`, "publishableKey = BuildConfig.CLERK_KEY")
          .replace("class CustomApp", `const val OTHER = "${FIXTURE_KEY}"\n\nclass CustomApp`),
      );
      expect((yield* inspect(root)).application).toMatchObject({
        initialized: "custom",
        customKey: undefined,
      });
    }),
  );

  it.effect.each([
    ['android:name=".DebugApp" tools:replace="android:name"', "sets"],
    ['tools:node="replace"', "replaces"],
    ['tools:remove="android:label,android:name"', "removes"],
  ])("refuses a debug manifest whose application %s the Application class (%s)", (attributes) =>
    Effect.gen(function* () {
      const root = fixture();
      writeProjectFile(
        root,
        "app/src/debug/AndroidManifest.xml",
        `<manifest xmlns:android="http://schemas.android.com/apk/res/android" xmlns:tools="http://schemas.android.com/tools">\n    <application ${attributes} />\n</manifest>\n`,
      );
      expect(yield* failureMessage(inspect(root))).toContain(
        "src/debug/AndroidManifest.xml sets, replaces, or removes android:name",
      );
    }),
  );

  it.effect("accepts a debug manifest that only adds to the application element", () =>
    Effect.gen(function* () {
      const root = fixture();
      writeProjectFile(
        root,
        "app/src/debug/AndroidManifest.xml",
        '<manifest xmlns:android="http://schemas.android.com/apk/res/android" xmlns:tools="http://schemas.android.com/tools">\n    <application android:usesCleartextTraffic="true" tools:remove="android:label" />\n</manifest>\n',
      );
      expect((yield* inspect(root)).selection.module).toBe("app");
    }),
  );

  it.effect("leaves an onCreate with an expression body to the handoff", () =>
    Effect.gen(function* () {
      const root = fixture({ application: "custom" });
      writeProjectFile(
        root,
        "app/src/main/java/com/example/myapp/CustomApp.kt",
        "package com.example.myapp\n\nimport android.app.Application\n\nclass CustomApp : Application() {\n    override fun onCreate() = super.onCreate()\n}\n",
      );
      expect((yield* inspect(root)).application).toMatchObject({
        editable: false,
        reason: expect.stringContaining("no block body"),
      });
    }),
  );

  it.effect("leaves an Application it can't edit safely to the handoff", () =>
    Effect.gen(function* () {
      const root = fixture({ application: "unsupported" });
      expect((yield* inspect(root)).application).toMatchObject({
        editable: false,
        reason: expect.stringContaining("one onCreate override"),
      });
      const java = fixture({ application: "java" });
      expect((yield* inspect(java)).application).toMatchObject({
        editable: false,
        reason: expect.stringContaining("Java class"),
      });
    }),
  );

  it.effect("reports a registered Application whose source is missing", () =>
    Effect.gen(function* () {
      const root = fixture({ application: "custom" });
      removeProjectFile(root, "app/src/main/java/com/example/myapp/CustomApp.kt");
      expect((yield* inspect(root)).application).toMatchObject({
        editable: false,
        reason: expect.stringContaining("was not found"),
      });
    }),
  );

  it.effect("refuses an unregistered class with the generated name that it didn't write", () =>
    Effect.gen(function* () {
      const root = fixture();
      writeProjectFile(
        root,
        "app/src/main/java/com/example/myapp/ClerkApplication.kt",
        "package com.example.myapp\nclass ClerkApplication",
      );
      expect(yield* failureMessage(inspect(root))).toContain("doesn't register it");
    }),
  );

  it.effect(
    "refuses a foreign unregistered class with the generated name even when it initializes Clerk",
    () =>
      Effect.gen(function* () {
        const root = fixture();
        writeProjectFile(
          root,
          "app/src/main/java/com/example/myapp/ClerkApplication.kt",
          'package com.example.myapp\nclass ClerkApplication : android.app.Application() {\n    override fun onCreate() {\n        super.onCreate()\n        com.clerk.api.Clerk.initialize(this, publishableKey = "pk_test_x")\n    }\n}\n',
        );
        expect(yield* failureMessage(inspect(root))).toContain("doesn't register it");
      }),
  );

  it.effect("reads a managed key resource and refuses foreign ones", () =>
    Effect.gen(function* () {
      const root = fixture({ keyResource: FIXTURE_KEY });
      expect((yield* inspect(root)).keyResource).toMatchObject({ managed: true, key: FIXTURE_KEY });
      writeProjectFile(root, "app/src/main/res/values/clerk.xml", "<resources />");
      expect(yield* failureMessage(inspect(root))).toContain("wasn't written by clerk init");
      writeProjectFile(
        root,
        "app/src/main/res/values/clerk.xml",
        keyResourceSource(FIXTURE_KEY).replace(
          "</resources>",
          '    <color name="brand">#FF0000</color>\n</resources>',
        ),
      );
      expect(yield* failureMessage(inspect(root))).toContain("wasn't written by clerk init");
      removeProjectFile(root, "app/src/main/res/values/clerk.xml");
      writeProjectFile(
        root,
        "app/src/debug/res/values/strings.xml",
        '<resources><string name="clerk_publishable_key">old</string></resources>',
      );
      expect(yield* failureMessage(inspect(root))).toContain(
        "already defines a clerk_publishable_key",
      );
    }),
  );

  it.effect("finds declared SDK dependencies", () =>
    Effect.gen(function* () {
      const literal = fixture({ clerk: { product: "ui", version: "1.3.0" } });
      expect((yield* inspect(literal)).dependencies).toEqual([
        { product: "ui", version: "1.3.0", via: "literal" },
      ]);
      const catalog = fixture({ catalog: true, clerk: { product: "core", version: "1.2.0" } });
      expect((yield* inspect(catalog)).dependencies).toEqual([
        { product: "core", version: "1.2.0", via: "catalog", alias: "clerk-android-api" },
      ]);
    }),
  );

  it.effect("requires a standard manifest", () =>
    Effect.gen(function* () {
      const root = fixture();
      const path = "app/src/main/AndroidManifest.xml";
      writeProjectFile(
        root,
        path,
        '<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application /><application /></manifest>',
      );
      expect(yield* failureMessage(inspect(root))).toContain("exactly one application element");
      writeProjectFile(root, path, "<!DOCTYPE x><manifest />");
      expect(yield* failureMessage(inspect(root))).toContain("DOCTYPE");
    }),
  );
});
