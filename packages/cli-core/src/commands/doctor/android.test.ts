import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import type { ResolvedProfile } from "../../lib/config.ts";
import { captureLog } from "../../test/lib/effect.ts";
import { runAndroidDoctorChecks } from "./android.ts";
import {
  androidProject,
  createAndroidFixture,
  fakeNativeAPI,
  keystore,
  projectAt,
  runAndroidEffect,
  writeProjectFile,
} from "../init/android/test-helpers.ts";

const linked = (root: string): ResolvedProfile => ({
  path: root,
  resolvedVia: "directory",
  availableRemote: undefined,
  profile: { workspaceId: "", appId: "app_test", instances: { development: "ins_test" } },
});

it.effect("several application modules report the selection and the module remedy", () =>
  Effect.gen(function* () {
    yield* captureLog;
    const root = createAndroidFixture();
    // A second module, a copy of app/.
    const { files } = projectAt(root);
    for (const [path, contents] of Object.entries({ ...files }))
      if (path.startsWith(`${root}/app/`))
        files[path.replace(`${root}/app/`, `${root}/tv/`)] = contents;
    const [result] = yield* runAndroidEffect(runAndroidDoctorChecks(undefined, { root }), { root });
    expect(result).toMatchObject({ name: "Android project", status: "fail" });
    expect(result?.message).toContain("could not be inspected");
    expect(result?.message).toContain("app, tv");
    expect(result?.remedy).toContain("--android-module");
  }),
);

it.effect.each([
  [
    "no module that applies the application plugin",
    (_root: string) => {},
    "No Android application module was found",
  ],
  [
    "an unused catalog entry below the baseline",
    (root: string) => {
      writeProjectFile(
        root,
        "gradle/libs.versions.toml",
        '[libraries]\nclerk-api = { module = "com.clerk:clerk-android-api", version = "1.0.0" }\n',
      );
    },
    "below the 1.3.0 baseline",
  ],
] as const)(
  "an unsupported layout (%s) reports its reason, not the module remedy",
  ([, arrange, reason]) =>
    Effect.gen(function* () {
      yield* captureLog;
      let root: string;
      if (reason.startsWith("No Android")) {
        // An empty folder: there is no Gradle module to inspect.
        const project = androidProject();
        project.mkdir(project.root);
        root = project.root;
      } else root = createAndroidFixture();
      arrange(root);
      const results = yield* runAndroidEffect(runAndroidDoctorChecks(undefined, { root }), {
        root,
      });
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({ name: "Android project", status: "fail" });
      expect(results[0]?.message).toContain(reason);
      // Doctor edits nothing, so init's "no files were changed" isn't part of its message.
      expect(results[0]?.message).not.toContain("No Android project files were changed");
      expect(results[0]?.remedy).not.toContain("--android-module");
      expect(results[0]?.remedy).toContain("clerk init");
    }),
);

it.effect(
  "the engine's checks are reported with remedies, keeping local checks when Clerk fails",
  () =>
    Effect.gen(function* () {
      yield* captureLog;
      const root = createAndroidFixture();
      const { api, state } = fakeNativeAPI();
      state.wrongApp = true;
      const results = yield* runAndroidEffect(runAndroidDoctorChecks(linked(root), { root }), {
        root,
        api,
        debugKeystore: keystore(),
      });
      expect(results.map((result) => result.name)).toContain("Clerk initialization");
      expect(results.at(-1)).toMatchObject({ name: "Clerk native settings", status: "warn" });
      expect(results.filter((result) => result.status !== "pass" && !result.remedy)).toEqual([]);
    }),
);
