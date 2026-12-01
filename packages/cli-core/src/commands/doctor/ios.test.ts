import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import type { ResolvedProfile } from "../../lib/config.ts";
import { captureLog } from "../../test/lib/effect.ts";
import { capabilityFixture } from "../init/ios/capability-test-helpers.ts";
import { runNativeEffect } from "../init/ios/native-platform-test-helpers.ts";
import { nativeProject } from "../init/ios/native-project-test-helpers.ts";
import { runIOSDoctorChecks } from "./ios.ts";

const linked = (root: string): ResolvedProfile => ({
  path: root,
  resolvedVia: "directory",
  availableRemote: undefined,
  profile: { workspaceId: "", appId: "app_test", instances: { development: "ins_test" } },
});

it.effect("without Xcode, the Xcode checks become one warning", () =>
  Effect.gen(function* () {
    yield* captureLog;
    expect(yield* runNativeEffect(runIOSDoctorChecks(undefined, {}), {}, { xcode: false })).toEqual(
      [expect.objectContaining({ name: "Xcode project", status: "warn" })],
    );
  }),
);

it.effect("an inspection failure reports its cause", () =>
  Effect.gen(function* () {
    yield* captureLog;
    // An empty folder: there is no Xcode project to inspect.
    const project = nativeProject();
    project.mkdir(project.root);
    const [result] = yield* runNativeEffect(runIOSDoctorChecks(undefined, { root: project.root }), {
      project,
    });
    expect(result).toMatchObject({ name: "Xcode project", status: "fail" });
    expect(result?.message).toContain("none found");
  }),
);

it.effect("a linked app's project, packages, registration, and capabilities are each checked", () =>
  Effect.gen(function* () {
    yield* captureLog;
    const f = yield* Effect.promise(() => capabilityFixture());
    f.state.enabled = true;
    f.state.apps.push({
      object: "ios_application",
      id: "ios_existing",
      bundle_id: "com.example.MyApp",
      app_id_prefix: "TEST123456",
    });

    const results = yield* runNativeEffect(
      runIOSDoctorChecks(linked(f.root), { root: f.root, xcodeTarget: "MyApp" }),
      f.dependencies,
    );

    expect(results.find((check) => check.name === "Native registration")).toMatchObject({
      status: "pass",
      remedy: undefined,
    });
    expect(results.find((check) => check.name === "Native API")?.status).toBe("pass");
    expect(
      results.find(
        (check) =>
          check.name ===
          "Capabilities: MyApp, Debug, iphoneos; an existing entitlement file also affects every context that uses that file",
      ),
    ).toMatchObject({
      status: "warn",
      remedy: "Run clerk init to complete the remaining setup.",
    });
    expect(f.state.events).toEqual([]);
  }),
);

it.effect("when Clerk can't be read, the local checks still run and say why the rest didn't", () =>
  Effect.gen(function* () {
    yield* captureLog;
    const f = yield* Effect.promise(() => capabilityFixture());

    const results = yield* runNativeEffect(
      runIOSDoctorChecks(linked(f.root), { root: f.root, xcodeTarget: "MyApp" }),
      {
        ...f.dependencies,
        api: {
          ...f.dependencies.api,
          fetchApplication: async () => {
            throw new Error("offline");
          },
        },
      },
    );

    expect(results.find((check) => check.name === "SDK project linkage")).toBeDefined();
    expect(results.at(-1)).toMatchObject({
      name: "Clerk native settings",
      status: "warn",
      message: expect.stringContaining("Clerk settings could not be checked:"),
    });
  }),
);
