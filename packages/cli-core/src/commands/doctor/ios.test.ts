import { expect, test } from "bun:test";
import type { ResolvedProfile } from "../../lib/config.ts";
import { useCaptureLog } from "../../test/lib/stubs.ts";
import { capabilityFixture } from "../init/ios/capability-test-helpers.ts";
import { runNative } from "../init/ios/native-platform-test-helpers.ts";
import { nativeProject } from "../init/ios/native-project-test-helpers.ts";
import { runIOSDoctorChecks } from "./ios.ts";

useCaptureLog();

const linked = (root: string): ResolvedProfile => ({
  path: root,
  resolvedVia: "directory",
  availableRemote: undefined,
  profile: { workspaceId: "", appId: "app_test", instances: { development: "ins_test" } },
});

test("without Xcode, the Xcode checks become one warning", async () => {
  expect(await runNative(runIOSDoctorChecks(undefined, {}), {}, { xcode: false })).toEqual([
    expect.objectContaining({ name: "Xcode project", status: "warn" }),
  ]);
});

test("an inspection failure reports its cause", async () => {
  // An empty folder: there is no Xcode project to inspect.
  const project = nativeProject();
  await project.mkdir(project.root);
  const [result] = await runNative(runIOSDoctorChecks(undefined, { root: project.root }), {
    project,
  });
  expect(result).toMatchObject({ name: "Xcode project", status: "fail" });
  expect(result?.message).toContain("none found");
});

test("a linked app's project, packages, registration, and capabilities are each checked", async () => {
  const f = await capabilityFixture();
  f.state.enabled = true;
  f.state.apps.push({
    object: "ios_application",
    id: "ios_existing",
    bundle_id: "com.example.MyApp",
    app_id_prefix: "TEST123456",
  });

  const results = await runNative(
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
});

test("when Clerk can't be read, the local checks still run and say why the rest didn't", async () => {
  const f = await capabilityFixture();

  const results = await runNative(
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
});
