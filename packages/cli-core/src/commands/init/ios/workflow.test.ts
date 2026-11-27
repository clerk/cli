import { createServer, type AddressInfo } from "node:net";
import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import { Cause, Deferred, type Duration, Effect, Exit, Fiber, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import { toFailure } from "../../../lib/errors.ts";
import { CommandFailure } from "../../../startup/failure.ts";
import { HostCapability } from "../../../lib/host-execution.ts";
import { Log } from "../../../lib/log.ts";
import { failureOf, type SpawnedCommand } from "../../../test/lib/platform.ts";
import { createIOSFixture } from "./test-helpers.ts";
import { nativeProject } from "./native-project-test-helpers.ts";
import type { IOSApplication } from "../../../lib/plapi.ts";
import { applySetup, describePreview, prepareSetup, type SetupOptions } from "./workflow.ts";
import { doctor } from "./doctor.ts";
import type { RemoteInput } from "./remote.ts";
import { resolvePackages, Xcode } from "./xcode.ts";
import {
  ApiAnswer,
  nativeProcesses,
  runNative,
  runNativeExit,
  XcodeFailure,
  type CommandRunner,
  type NativeAPI,
} from "./native-platform-test-helpers.ts";

const identity: RemoteInput = {
  applicationId: "app_test",
  instanceId: "ins_test",
  bundleIdentifier: "com.example.FinalIdentity",
  appIdPrefix: "FINAL12345",
};
const key = `pk_test_${btoa("fixture.clerk.accounts.dev$")}`;

function server() {
  const state = {
    enabled: false,
    applications: [] as IOSApplication[],
    events: [] as string[],
    keys: [] as string[],
    failCreate: false,
    createError: undefined as unknown,
    failListAfterCreate: false,
    listFails: false,
    failAfterCreate: false,
    failEnable: false,
    wrongCreated: false,
    production: false,
    wrongApp: false,
    changedKey: false,
  };
  const api: NativeAPI = {
    async listApplications() {
      return [];
    },
    async fetchApplication(id, options) {
      expect(options).toEqual({ includeSecretKeys: false });
      return {
        application_id: state.wrongApp ? "app_wrong" : id,
        instances: [
          {
            instance_id: "ins_test",
            environment_type: state.production ? "production" : "development",
            publishable_key: state.changedKey
              ? `pk_test_${btoa("changed.clerk.accounts.dev$")}`
              : key,
          },
        ],
      };
    },
    async getNativeSettings() {
      return { object: "native_settings", api_enabled: state.enabled };
    },
    async listIOSApplications() {
      if (state.listFails) throw new Error("Registrations unavailable");
      return [...state.applications];
    },
    async createIOSApplication(_app, _instance, params, idempotencyKey) {
      state.events.push("register");
      state.keys.push(idempotencyKey);
      if (state.failCreate) throw new Error("Ambiguous connection failure");
      if (state.createError) {
        state.listFails = state.failListAfterCreate;
        throw state.createError;
      }
      const created: IOSApplication = {
        object: "ios_application",
        id: "ios_test",
        app_id_prefix: params.app_id_prefix,
        bundle_id: state.wrongCreated ? "com.wrong.App" : params.bundle_id,
      };
      state.applications.push(created);
      if (state.failAfterCreate) throw new TypeError("fetch failed");
      return created;
    },
    async enableNativeApi() {
      state.events.push("enable");
      if (state.failEnable) throw new Error("Server unavailable");
      state.enabled = true;
      return { object: "native_settings", api_enabled: true };
    },
  };
  return { api, state };
}

async function fixture(platform: "ios" | "macos" = "ios") {
  const project = nativeProject();
  const { root } = project;
  await createIOSFixture(
    root,
    { platform, clerkSDK: false, includeKey: false, secondTarget: true, xcconfig: true },
    project,
  );
  const options: SetupOptions = {
    root,
    target: "MyApp",
    products: "ui",
    minimumVersion: "1.0.0",
    resolvePackages: false,
    remote: identity,
  };
  const path = join(root, "MyApp.xcodeproj/project.pbxproj");
  const remote = server();
  // Explicitly synthetic process output. The separate probe exercises actual Xcode.
  const run: CommandRunner = async (command) =>
    JSON.stringify([
      {
        target: "MyApp",
        buildSettings: {
          TARGET_NAME: "MyApp",
          CONFIGURATION: command[command.indexOf("-configuration") + 1],
          PLATFORM_NAME: platform === "ios" ? "iphoneos" : "macosx",
          PROJECT_FILE_PATH: join(root, "MyApp.xcodeproj"),
          PRODUCT_TYPE: "com.apple.product-type.application",
          PRODUCT_BUNDLE_IDENTIFIER: "com.example.NotFinalIdentity",
          DEVELOPMENT_TEAM: "TEAMID1234",
          IPHONEOS_DEPLOYMENT_TARGET: "17.0",
          MACOSX_DEPLOYMENT_TARGET: "14.0",
          ENABLE_APP_SANDBOX: "YES",
        },
      },
    ]);
  return {
    root,
    path,
    project,
    options,
    ...remote,
    dependencies: {
      project,
      api: remote.api,
      run,
      appleAPI: {
        async fetchInstanceConfig() {
          return {
            connection_oauth_apple: { enabled: false, authenticatable: true },
            config_version: "v1_1234abcd",
          };
        },
        async fetchInstanceConfigSchema() {
          return { properties: {} };
        },
        async patchInstanceConfig() {
          throw new Error("Doctor must not write");
        },
      },
    },
  };
}

for (const platform of ["ios", "macos"] as const) {
  test(`${platform}: full preview, single-file apply, remote registration, rerun, and Doctor`, async () => {
    const f = await fixture(platform);
    const source = await f.project.read(f.path);
    await f.project.chmod(f.path, 0o640);
    const before = await f.project.digest();
    const preview = await runNative(prepareSetup(f.options), f.dependencies);
    expect(await f.project.digest()).toEqual(before);
    expect(f.state.events).toEqual([]);
    expect(JSON.stringify(describePreview(preview))).not.toContain(key);
    expect(JSON.stringify(describePreview(preview))).not.toContain("TEAMID1234");
    const result = await runNative(applySetup(preview), f.dependencies);
    expect(result).toMatchObject({ local: "updated", remote: "verified" });
    expect(result.identity).toEqual({
      bundleIdentifier: identity.bundleIdentifier,
      appIdPrefix: identity.appIdPrefix,
      prefixSource: "explicit",
      warnings: [],
    });
    expect(await f.project.read(join(f.root, result.backups.at(-1)!))).toBe(source);
    expect((await f.project.stat(f.path)).mode & 0o777).toBe(0o640);
    expect(f.state.events).toEqual(["register", "enable"]);
    expect(f.state.applications[0]).toMatchObject({
      bundle_id: identity.bundleIdentifier,
      app_id_prefix: identity.appIdPrefix,
    });
    expect(result.handoff.publishableKey).toBe(key);
    expect(result.instructions.join("\n")).not.toContain("ClerkProvider");
    const after = await f.project.digest();
    const rerun = await runNative(prepareSetup(f.options), f.dependencies);
    expect((await runNative(applySetup(rerun), f.dependencies)).local).toBe("unchanged");
    expect(await f.project.digest()).toEqual(after);
    const report = await runNative(doctor(f.options), f.dependencies);
    expect(report.checks.find((check) => check.name === "SDK project linkage")?.status).toBe(
      "pass",
    );
    expect(report.appIntegrationComplete).toBe(false);
    expect(f.state.events).toEqual(["register", "enable"]);
    expect(await f.project.digest()).toEqual(after);
    expect(JSON.stringify(report)).not.toContain(key);
    const changedOriginals = before.filter(
      (entry) =>
        entry.startsWith("f:") && !entry.includes("project.pbxproj") && !after.includes(entry),
    );
    expect(changedOriginals).toEqual([]);
  });
}

test("ambiguous project or target requires explicit selection, including macOS inference", async () => {
  const f = await fixture("macos");
  await expect(
    runNative(prepareSetup({ ...f.options, target: undefined }), f.dependencies),
  ).rejects.toThrow("--xcode-target");
  await f.project.mkdir(join(f.root, "Other.xcodeproj"));
  await expect(runNative(prepareSetup(f.options), f.dependencies)).rejects.toThrow(
    "--xcode-project",
  );
  const preview = await runNative(
    prepareSetup({ ...f.options, project: join(f.root, "MyApp.xcodeproj") }),
    f.dependencies,
  );
  expect(preview.inspection.input.selection.sdk).toBe("macosx");
});

test("stale bytes, replacement inode, and symlink edits never reach the remote writer", async () => {
  for (const mutation of ["bytes", "inode", "symlink"]) {
    const f = await fixture();
    const preview = await runNative(prepareSetup(f.options), f.dependencies);
    if (mutation === "bytes") await f.project.write(f.path, "user edits");
    else {
      await f.project.rename(f.path, `${f.path}.saved`);
      if (mutation === "inode") {
        await f.project.copyFile(`${f.path}.saved`, f.path);
        expect((await f.project.stat(f.path)).ino).not.toBe(preview.inspection.document.inode);
      } else await f.project.symlink(`${f.path}.saved`, f.path);
    }
    await expect(runNative(applySetup(preview), f.dependencies)).rejects.toThrow();
    expect(f.state.events).toEqual([]);
    expect(await f.project.readdir(join(f.root, ".clerk/backups")).catch(() => [])).toEqual([]);
  }
});

test("dirty project changes are visible in the preview and backed up without an extra question", async () => {
  const f = await fixture();
  f.project.gitInit();
  const preview = await runNative(prepareSetup(f.options), f.dependencies);
  expect(describePreview(preview).existingGitChanges).toContain("MyApp.xcodeproj/project.pbxproj");
  const { backups } = await runNative(applySetup(preview), f.dependencies);
  expect(backups).not.toHaveLength(0);
  // Kept out of the app's folders, which Xcode 16+ would copy into the app bundle.
  for (const backup of backups) expect(backup).toStartWith(".clerk/backups/");
});

test("clean committed files leave no backups behind, since Git can restore them", async () => {
  const f = await fixture();
  f.project.gitInit();
  f.project.gitCommit();
  const result = await runNative(
    applySetup(await runNative(prepareSetup(f.options), f.dependencies)),
    f.dependencies,
  );
  expect(result.local).toBe("updated");
  expect(result.backups).toEqual([]);
  expect(await f.project.readdir(f.root)).not.toContain(".clerk");
});

test("an ignored file keeps its backup, since Git can't restore it", async () => {
  const f = await fixture();
  await f.project.write(join(f.root, ".gitignore"), "MyApp.xcodeproj/project.pbxproj\n");
  f.project.gitInit();
  f.project.gitCommit();
  const result = await runNative(
    applySetup(await runNative(prepareSetup(f.options), f.dependencies)),
    f.dependencies,
  );
  expect(result.local).toBe("updated");
  expect(result.backups).toEqual([expect.stringContaining("project.pbxproj.clerk-backup-")]);
});

test("a file whose Git status can't be read keeps its backup", async () => {
  const f = await fixture();
  f.project.gitInit();
  f.project.gitCommit();
  // A config git status rejects but git ls-files ignores: the file is tracked, yet whether it
  // was clean is unknown, so its backup must survive.
  const scenario = {
    processes: async (spawned: SpawnedCommand) =>
      spawned.command === "git" && spawned.args.includes("status")
        ? { exitCode: 128, stderr: "fatal: bad config value for 'status.showuntrackedfiles'" }
        : nativeProcesses(f.dependencies)(spawned),
  };
  const preview = await runNative(prepareSetup(f.options), f.dependencies, scenario);
  expect(preview.dirtyFiles).toEqual([]);
  expect(preview.cleanGitFiles).toEqual([]);
  const result = await runNative(applySetup(preview), f.dependencies, scenario);
  expect(result.local).toBe("updated");
  expect(result.backups).toEqual([expect.stringContaining("project.pbxproj.clerk-backup-")]);
});

test("generator-managed projects receive instructions and no project write", async () => {
  const f = await fixture();
  await f.project.write(join(f.root, "project.yml"), "name: MyApp\n");
  const preview = await runNative(prepareSetup(f.options), f.dependencies);
  const result = await runNative(applySetup(preview), f.dependencies);
  expect(result.local).toBe("unchanged");
  expect(result.remote).toBe("verified");
  expect(result.instructions.join("\n")).toContain("xcodegen specification");
});

test("production, wrong application, missing identity, and conflicting registrations block before local writes", async () => {
  for (const failure of ["production", "wrongApp", "missingPrefix", "conflict", "duplicate"]) {
    const f = await fixture();
    if (failure === "production") f.state.production = true;
    if (failure === "wrongApp") f.state.wrongApp = true;
    if (failure === "missingPrefix") {
      f.options.remote = { ...identity, appIdPrefix: "" };
      const original = f.dependencies.run;
      f.dependencies.run = async (command, root) =>
        (await original(command, root)).replace("TEAMID1234", "");
    }
    if (failure === "conflict" || failure === "duplicate") {
      const app: IOSApplication = {
        object: "ios_application",
        id: "existing",
        bundle_id: identity.bundleIdentifier,
        app_id_prefix: failure === "conflict" ? "WRONG12345" : identity.appIdPrefix,
      };
      f.state.applications = failure === "duplicate" ? [app, app] : [app];
    }
    const before = await f.project.digest();
    await expect(runNative(prepareSetup(f.options), f.dependencies)).rejects.toThrow();
    expect(await f.project.digest()).toEqual(before);
    expect(f.state.events).toEqual([]);
  }
});

test("changed remote key or newly required action needs a new preview", async () => {
  const f = await fixture();
  f.state.enabled = true;
  const preview = await runNative(prepareSetup(f.options), f.dependencies);
  f.state.enabled = false;
  await expect(runNative(applySetup(preview), f.dependencies)).rejects.toThrow("additional action");
  f.state.enabled = true;
  f.state.changedKey = true;
  await expect(runNative(applySetup(preview), f.dependencies)).rejects.toThrow("key changed");
  expect(f.state.events).toEqual([]);
});

test("ambiguous registration failure preserves SDK work and stable retry identity across fresh plans", async () => {
  const f = await fixture();
  f.state.failCreate = true;
  const first = await runNative(
    applySetup(await runNative(prepareSetup(f.options), f.dependencies)),
    f.dependencies,
  );
  expect(first).toMatchObject({ local: "updated", remote: "incomplete" });
  f.state.failCreate = false;
  const second = await runNative(
    applySetup(await runNative(prepareSetup(f.options), f.dependencies)),
    f.dependencies,
  );
  expect(second).toMatchObject({ local: "unchanged", remote: "verified" });
  expect(f.state.keys).toHaveLength(2);
  expect(f.state.keys[0]).toBe(f.state.keys[1]);
  expect(f.state.events).toEqual(["register", "register", "enable"]);
});

test("a create rejection is reported even when the reconcile read also fails", async () => {
  const f = await fixture();
  f.state.createError = new ApiAnswer(422, '{"errors":[{"message":"bundle_id is invalid"}]}');
  f.state.failListAfterCreate = true;
  const result = await runNative(
    applySetup(await runNative(prepareSetup(f.options), f.dependencies)),
    f.dependencies,
  );
  expect(result.remote).toBe("incomplete");
  expect(result.message).toContain("bundle_id is invalid");
  expect(result.message).not.toContain("Registrations unavailable");
});

test("enable failure reconciles without duplicate registrations", async () => {
  const f = await fixture();
  f.state.failEnable = true;
  const first = await runNative(
    applySetup(await runNative(prepareSetup(f.options), f.dependencies)),
    f.dependencies,
  );
  expect(first.remote).toBe("incomplete");
  expect(f.state.applications).toHaveLength(1);
  f.state.failEnable = false;
  expect(
    (
      await runNative(
        applySetup(await runNative(prepareSetup(f.options), f.dependencies)),
        f.dependencies,
      )
    ).remote,
  ).toBe("verified");
  expect(f.state.events).toEqual(["register", "enable", "enable"]);
});

test("a lost successful create response reconciles by reading the registration", async () => {
  const f = await fixture();
  f.state.failAfterCreate = true;
  expect(
    (
      await runNative(
        applySetup(await runNative(prepareSetup(f.options), f.dependencies)),
        f.dependencies,
      )
    ).remote,
  ).toBe("verified");
  expect(f.state.applications).toHaveLength(1);
  expect(f.state.events).toEqual(["register", "enable"]);
});

test("a connection dropped after Clerk creates the registration reconciles it", async () => {
  // A real dropped connection: Bun reports it as an Error with code ECONNRESET, not a TypeError.
  const server = createServer((socket) => socket.once("data", () => socket.resetAndDestroy()));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    const f = await fixture();
    const api = f.dependencies.api!;
    const create = api.createIOSApplication.bind(api);
    api.createIOSApplication = async (...args) => {
      await create(...args);
      const { port } = server.address() as AddressInfo;
      await fetch(`http://127.0.0.1:${port}/`, { method: "POST", body: "{}" });
      throw new Error("The dropped connection should have thrown");
    };
    expect(
      (
        await runNative(
          applySetup(await runNative(prepareSetup(f.options), f.dependencies)),
          f.dependencies,
        )
      ).remote,
    ).toBe("verified");
    expect(f.state.applications).toHaveLength(1);
    expect(f.state.events).toEqual(["register", "enable"]);
  } finally {
    server.close();
  }
});

test("a wrong create response cannot enable Native API", async () => {
  const f = await fixture();
  f.state.wrongCreated = true;
  const result = await runNative(
    applySetup(await runNative(prepareSetup(f.options), f.dependencies)),
    f.dependencies,
  );
  expect(result.remote).toBe("incomplete");
  expect(f.state.enabled).toBe(false);
  expect(f.state.events).toEqual(["register"]);
});

test("cancelled setup, invalid Xcode output, and failed processes are bounded and explain themselves", async () => {
  const f = await fixture();
  const preview = await runNative(prepareSetup(f.options), f.dependencies);
  const cancelled = await runNativeExit(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(applySetup(preview));
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(fiber);
      return yield* Fiber.await(fiber);
    }),
    f.dependencies,
  );
  expect(Exit.isSuccess(cancelled.exit) && Exit.hasInterrupts(cancelled.exit.value)).toBe(true);
  expect(f.state.events).toEqual([]);
  await expect(
    runNative(prepareSetup(f.options), { ...f.dependencies, run: async () => "[]" }),
  ).rejects.toThrow();
  await expect(
    runReal([
      process.execPath,
      "-e",
      "console.error('You have not agreed to the Xcode license.');process.exit(1)",
    ]),
  ).rejects.toThrow(/exited with code 1[\s\S]*You have not agreed to the Xcode license/);
  await expect(
    runReal([process.execPath, "-e", "console.log('x'.repeat(8_000_001))"]),
  ).rejects.toThrow("Xcode returned more output");
  const started = Date.now();
  expect(
    await runReal([process.execPath, "-e", "setInterval(()=>{},1000)"], "50 millis"),
  ).toBeUndefined();
  expect(Date.now() - started).toBeLessThan(5_000);
});

/** Runs `command` as a real process through `Xcode.run`, giving up after `limit` if set. */
async function runReal(command: string[], limit?: Duration.Input) {
  const run = Effect.gen(function* () {
    return yield* (yield* Xcode).run(command, tmpdir());
  });
  const exit = await Effect.runPromiseExit(
    (limit ? Effect.map(Effect.timeoutOption(run, limit), Option.getOrUndefined) : run).pipe(
      Effect.provide(Xcode.layer),
      Effect.provide(
        Layer.mergeAll(
          BunChildProcessSpawner.layer.pipe(
            Layer.provide(Layer.mergeAll(BunFileSystem.layer, BunPath.layer)),
          ),
          BunFileSystem.layer,
          HostCapability.layer,
          Log.layer,
        ),
      ),
    ),
  );
  if (exit._tag === "Failure") throw new CommandFailure(toFailure(Cause.squash(exit.cause)));
  return exit.value;
}

async function discoveredFixture(platform: "ios" | "macos" = "ios") {
  const f = await fixture(platform);
  const original = f.dependencies.run;
  f.dependencies.run = async (command, root) => {
    const rows = JSON.parse(await original(command, root));
    Object.assign(rows[0].buildSettings, {
      GENERATE_INFOPLIST_FILE: "YES",
      PRODUCT_BUNDLE_IDENTIFIER: identity.bundleIdentifier,
    });
    return JSON.stringify(rows);
  };
  return f;
}

test("ordinary Bundle ID and existing Clerk prefix are discovered without questions", async () => {
  const f = await discoveredFixture();
  await runNative(
    applySetup(await runNative(prepareSetup(f.options), f.dependencies)),
    f.dependencies,
  );
  const options = { ...f.options, remote: { applicationId: identity.applicationId } };
  const preview = await runNative(
    prepareSetup({
      ...options,
      promptIdentity: () => Effect.die(new Error("Unnecessary question")),
    }),
    f.dependencies,
  );
  expect(describePreview(preview).identity).toMatchObject({
    bundleIdentifier: identity.bundleIdentifier,
    appIdPrefix: identity.appIdPrefix,
    bundleSource: "xcode",
    prefixSource: "clerk-registration",
  });
  expect(preview.remote?.actions).toEqual([]);
});

// A registration made while the app was signed by another team (for example a Personal Team).
function registeredByEarlierTeam(): IOSApplication {
  return {
    object: "ios_application",
    id: "existing",
    bundle_id: identity.bundleIdentifier!,
    app_id_prefix: "OLDTEAM123",
  };
}

test("a registration whose prefix differs from the signing team keeps precedence but warns", async () => {
  const f = await discoveredFixture();
  f.state.applications = [registeredByEarlierTeam()];
  f.state.enabled = true;
  const options = { ...f.options, remote: { applicationId: identity.applicationId } };
  const preview = await runNative(prepareSetup(options), f.dependencies);
  const described = describePreview(preview).identity;
  expect(described).toMatchObject({
    appIdPrefix: "OLDTEAM123",
    prefixSource: "clerk-registration",
  });
  expect(described?.warnings).toEqual([
    expect.stringContaining(
      "uses App ID Prefix OLDTEAM123, but the app is signed by team TEAMID1234",
    ),
  ]);
  expect(described?.warnings[0]).toContain(
    "Look up com.example.FinalIdentity under Identifiers in Apple Developer. If it belongs to another team, select that team in Xcode. Then compare its App ID Prefix with OLDTEAM123: if it differs (usually it's TEAMID1234), edit that registration's App ID Prefix to match",
  );
  expect(described?.warnings[0]).toContain(
    "Only if team TEAMID1234 owns it and its prefix is still OLDTEAM123, a legacy prefix, rerun with --app-id-prefix OLDTEAM123 to confirm it.",
  );
  // Nothing is re-registered or changed in Clerk.
  expect(preview.remote?.context.appIdPrefix).toBe("OLDTEAM123");
  expect(preview.remote?.actions).toEqual([]);

  const result = await runNative(applySetup(preview), f.dependencies);
  expect(result.status).toBe("manual-steps-required");
  expect(result.identity?.warnings).toEqual(described?.warnings);
  expect(result.handoff.remaining).toContainEqual({
    id: "app-id-prefix-review",
    detail: described!.warnings[0]!,
  });
  expect(f.state.events).toEqual([]);

  const report = await runNative(doctor(options), f.dependencies);
  const check = report.checks.find(({ name }) => name === "App ID Prefix");
  expect(check?.status).toBe("warn");
  expect(check?.message).toContain("signed by team TEAMID1234");
  expect(check?.remedy).toContain("rerun with --app-id-prefix OLDTEAM123");
  expect(`${check?.message} ${check?.remedy}`).toBe(described!.warnings[0]!);
  expect(report.identity?.warnings).toEqual(described?.warnings);
  // Doctor takes the same confirmation.
  const confirmedReport = await runNative(
    doctor({ ...options, remote: { ...options.remote, appIdPrefix: "OLDTEAM123" } }),
    f.dependencies,
  );
  expect(confirmedReport.checks.some(({ name }) => name === "App ID Prefix")).toBe(false);

  // Passing the registered prefix confirms a legacy prefix and silences the warning.
  const confirmed = await runNative(
    prepareSetup({ ...options, remote: { ...options.remote, appIdPrefix: "OLDTEAM123" } }),
    f.dependencies,
  );
  expect(describePreview(confirmed).identity).toMatchObject({
    prefixSource: "explicit",
    warnings: [],
  });
});

test("a registration that matches the signing team, or no single signing team, doesn't warn", async () => {
  const f = await discoveredFixture();
  f.state.applications = [{ ...registeredByEarlierTeam(), app_id_prefix: "TEAMID1234" }];
  const options = { ...f.options, remote: { applicationId: identity.applicationId } };
  expect(
    describePreview(await runNative(prepareSetup(options), f.dependencies)).identity,
  ).toMatchObject({
    appIdPrefix: "TEAMID1234",
    prefixSource: "clerk-registration",
    warnings: [],
  });

  f.state.applications = [registeredByEarlierTeam()];
  const original = f.dependencies.run;
  f.dependencies.run = async (command, root) => {
    const output = await original(command, root);
    return command.includes("Release") ? output.replace("TEAMID1234", "OTHERTEAM1") : output;
  };
  expect(
    describePreview(await runNative(prepareSetup(options), f.dependencies)).identity,
  ).toMatchObject({
    appIdPrefix: "OLDTEAM123",
    prefixSource: "clerk-registration",
    warnings: [],
  });
});

test("on macOS, a registration whose prefix differs from the signing team warns more firmly", async () => {
  const f = await discoveredFixture("macos");
  f.state.applications = [registeredByEarlierTeam()];
  const preview = await runNative(
    prepareSetup({ ...f.options, remote: { applicationId: identity.applicationId } }),
    f.dependencies,
  );
  const [warning] = describePreview(preview).identity!.warnings;
  expect(describePreview(preview).identity?.appIdPrefix).toBe("OLDTEAM123");
  expect(warning).toContain("Mac App IDs always use the Team ID as their prefix");
  expect(warning).toContain(
    "If it belongs to team TEAMID1234, edit that registration's App ID Prefix to TEAMID1234",
  );
  expect(warning).toContain("If it belongs to another team, select that team in Xcode.");
  expect(warning).not.toContain("legacy");
  expect(warning).toContain("passkeys and password AutoFill");
  expect(warning).not.toContain("Sign in with Apple");

  // A Mac App ID never has a legacy prefix, so passing the registered prefix doesn't clear it.
  const explicit = await runNative(
    prepareSetup({
      ...f.options,
      remote: { applicationId: identity.applicationId, appIdPrefix: "OLDTEAM123" },
    }),
    f.dependencies,
  );
  expect(describePreview(explicit).identity).toMatchObject({
    prefixSource: "explicit",
    warnings: [warning],
  });
  const report = await runNative(
    doctor({
      ...f.options,
      remote: { applicationId: identity.applicationId, appIdPrefix: "OLDTEAM123" },
    }),
    f.dependencies,
  );
  expect(report.checks.find(({ name }) => name === "App ID Prefix")?.status).toBe("warn");
});

test("invalid registered prefixes produce actionable identity diagnostics without writes", async () => {
  const f = await discoveredFixture();
  await runNative(
    applySetup(await runNative(prepareSetup(f.options), f.dependencies)),
    f.dependencies,
  );
  f.state.applications[0]!.app_id_prefix = "invalid-prefix";
  f.state.events.length = 0;
  const options = { ...f.options, remote: { applicationId: identity.applicationId } };
  const { exit } = await runNativeExit(prepareSetup(options), f.dependencies);
  expect(failureOf(exit)).toMatchObject({
    _tag: "IOSIdentityRequiredError",
    identity: {
      prefixSource: "clerk-registration",
      issues: [expect.stringContaining("Correct its ten-character prefix in the Clerk Dashboard")],
    },
  });
  const report = await runNative(doctor(options), f.dependencies);
  expect(report.identity?.issues).toEqual([expect.stringContaining("invalid Apple App ID Prefix")]);
  expect(report.identity?.nativeApiEnabled).toBe(true);
  expect(f.state.events).toEqual([]);
  await expect(
    runNative(
      prepareSetup({ ...options, remote: { ...options.remote, appIdPrefix: "invalid-prefix" } }),
      f.dependencies,
    ),
  ).rejects.toThrow("Supply a valid ten-character Apple App ID Prefix");
});

test("Doctor reads Native API and registrations without requiring or prompting for a prefix", async () => {
  const f = await discoveredFixture();
  const report = await runNative(
    doctor({
      ...f.options,
      remote: { applicationId: identity.applicationId },
      promptIdentity: () => Effect.die(new Error("Doctor must not prompt")),
    }),
    f.dependencies,
  );
  expect(report.identity).toMatchObject({
    nativeApiEnabled: false,
    registrations: [],
    bundleIdentifier: identity.bundleIdentifier,
    appIdPrefix: "TEAMID1234",
    prefixSource: "signing-team",
  });
  expect(report.checks.find((check) => check.name === "Native API")?.status).toBe("warn");
  expect(JSON.stringify(report)).not.toContain(key);
  expect(f.state.events).toEqual([]);
  const questions: (string | undefined)[][] = [];
  const preview = await runNative(
    prepareSetup({
      ...f.options,
      remote: { applicationId: identity.applicationId },
      promptIdentity: (field, _message, suggestion) =>
        Effect.sync(() => {
          questions.push([field, suggestion]);
          return identity.appIdPrefix;
        }),
    }),
    f.dependencies,
  );
  expect(questions).toEqual([["appIdPrefix", "TEAMID1234"]]);
  expect(preview.remote?.context).toMatchObject({
    bundleIdentifier: identity.bundleIdentifier,
    appIdPrefix: identity.appIdPrefix,
  });
});

test("macOS uses the signing team as the App ID Prefix without asking", async () => {
  const f = await fixture("macos");
  const original = f.dependencies.run;
  f.dependencies.run = async (command, root) => {
    const rows = JSON.parse(await original(command, root));
    Object.assign(rows[0].buildSettings, {
      GENERATE_INFOPLIST_FILE: "YES",
      PRODUCT_BUNDLE_IDENTIFIER: identity.bundleIdentifier,
    });
    return JSON.stringify(rows);
  };
  const preview = await runNative(
    prepareSetup({
      ...f.options,
      remote: { applicationId: identity.applicationId },
      promptIdentity: () => Effect.die(new Error("macOS must not ask for the App ID Prefix")),
    }),
    f.dependencies,
  );
  expect(describePreview(preview).identity).toMatchObject({
    appIdPrefix: "TEAMID1234",
    prefixSource: "signing-team",
  });
});

test("without a prompt, one signing team supplies the App ID Prefix; differing teams don't", async () => {
  const f = await discoveredFixture();
  const options = { ...f.options, remote: { applicationId: identity.applicationId } };
  expect(
    describePreview(await runNative(prepareSetup(options), f.dependencies)).identity,
  ).toMatchObject({
    appIdPrefix: "TEAMID1234",
    prefixSource: "signing-team",
  });

  const original = f.dependencies.run;
  f.dependencies.run = async (command, root) => {
    const output = await original(command, root);
    return command.includes("Release") ? output.replace("TEAMID1234", "OTHERTEAM1") : output;
  };
  await expect(runNative(prepareSetup(options), f.dependencies)).rejects.toThrow();
});

test("setup resolves preexisting dependencies only after inspection fails, then resolves the added SDK", async () => {
  const f = await discoveredFixture();
  const events: string[] = [];
  let failed = false;
  const run: CommandRunner = async (command, root) => {
    if (command.includes("-resolvePackageDependencies")) {
      events.push("resolve");
      return "Resolved packages";
    }
    events.push("inspect");
    if (!failed) {
      failed = true;
      throw new XcodeFailure(
        "xcodebuild: error: Could not resolve package dependencies: Missing package product 'ClerkKit'",
        74,
      );
    }
    return f.dependencies.run(command, root);
  };
  const progress: string[] = [];
  const preview = await runNative(
    prepareSetup({
      ...f.options,
      resolvePackages: true,
      progress: (message) => Effect.sync(() => void progress.push(message)),
    }),
    { ...f.dependencies, run },
  );
  expect(events).toEqual(["inspect", "resolve", "inspect", "inspect"]);
  const result = await runNative(applySetup(preview), { ...f.dependencies, run });
  expect(result.packages).toBe("resolved");
  expect(events.at(-1)).toBe("resolve");
  expect(progress.some((message) => message.includes("Swift packages resolved"))).toBe(true);
  expect(result.handoff.completed.some((step) => step.id === "swift-packages")).toBe(true);
});

const XCODE_RESOLVING_STDERR =
  "xcodebuild: error: Could not resolve package dependencies:\n  the package manifest at '/Users/me/Library/Developer/Xcode/DerivedData/App-abc/SourcePackages/checkouts/clerk-ios/Package.swift' cannot be accessed (/Users/me/Library/Developer/Xcode/DerivedData/App-abc/SourcePackages/checkouts/clerk-ios/Package.swift doesn't exist in file system)";

test("package resolution waits for an open Xcode that is resolving the same packages", async () => {
  let attempts = 0;
  const run: CommandRunner = async () => {
    if (++attempts < 3) throw new XcodeFailure(XCODE_RESOLVING_STDERR, 74);
    return "Resolved packages";
  };
  const progress: string[] = [];
  await runNative(
    resolvePackages(
      "/tmp",
      "App.xcodeproj",
      (message) => Effect.sync(() => void progress.push(message)),
      [0, 0, 0],
    ),
    { run },
  );
  expect(attempts).toBe(3);
  expect(progress).toContain(
    "Xcode is resolving this project's packages too; waiting for it to finish...",
  );
  expect(progress.at(-1)).toBe("Swift packages resolved.");
});

test("package resolution says Xcode is still resolving when it never finishes", async () => {
  let attempts = 0;
  const run: CommandRunner = async () => {
    attempts++;
    throw new XcodeFailure(XCODE_RESOLVING_STDERR, 74);
  };
  const message = await runNative(resolvePackages("/tmp", "App.xcodeproj", undefined, [0, 0]), {
    run,
  }).then(
    () => "",
    (error: { message: string }) => error.message,
  );
  expect(attempts).toBe(3);
  expect(message).toContain("Xcode is resolving this project's packages itself");
  expect(message).toContain("then run clerk init again");
  expect(message).not.toContain("Check network access");
});

test("setup's handoff says Xcode is still resolving instead of blaming the network", async () => {
  const f = await discoveredFixture();
  const original = f.dependencies.run;
  const run: CommandRunner = async (command, root) => {
    if (command.includes("-resolvePackageDependencies"))
      throw new XcodeFailure(XCODE_RESOLVING_STDERR, 74);
    return original(command, root);
  };
  const preview = await runNative(prepareSetup({ ...f.options, resolvePackages: true }), {
    ...f.dependencies,
    run,
  });
  // Setup waits on the clock between attempts, so move it along until setup is done.
  const result = await runNative(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(applySetup(preview));
      const clock = yield* Effect.forkChild(
        Effect.forever(
          TestClock.adjust("5 seconds").pipe(
            Effect.andThen(TestClock.withLive(Effect.sleep("1 millis"))),
          ),
        ),
      );
      const value = yield* Fiber.join(fiber);
      yield* Fiber.interrupt(clock);
      return value;
    }),
    { ...f.dependencies, run },
  );
  expect(result.packages).toBe("incomplete");
  expect(result.message).toContain("Xcode is resolving this project's packages itself");
  const step = result.handoff.remaining.find((item) => item.id === "swift-packages");
  expect(step?.detail).toContain("Xcode is still resolving this project's Swift packages");
  expect(step?.detail).toContain("then run clerk init again");
  expect(JSON.stringify(result.handoff)).not.toContain("network");
});

test("package resolution doesn't retry other failures", async () => {
  let attempts = 0;
  const run: CommandRunner = async () => {
    attempts++;
    throw new XcodeFailure(
      "xcodebuild: error: Could not resolve package dependencies: network unavailable",
      74,
    );
  };
  const message = await runNative(resolvePackages("/tmp", "App.xcodeproj", undefined, [0, 0]), {
    run,
  }).then(
    () => "",
    (error: { message: string }) => error.message,
  );
  expect(attempts).toBe(1);
  expect(message).toContain("Check network access");
});

test("package resolution stops waiting when cancelled", async () => {
  const run: CommandRunner = async () => {
    throw new XcodeFailure(XCODE_RESOLVING_STDERR, 74);
  };
  const exit = await runNative(
    Effect.gen(function* () {
      const waiting = yield* Deferred.make<void>();
      const fiber = yield* Effect.forkChild(
        resolvePackages(
          "/tmp",
          "App.xcodeproj",
          (message) =>
            message.includes("waiting for it to finish")
              ? Deferred.succeed(waiting, undefined).pipe(Effect.asVoid)
              : Effect.void,
          ["60 seconds"],
        ),
      );
      yield* Deferred.await(waiting);
      yield* Fiber.interrupt(fiber);
      return yield* Fiber.await(fiber);
    }),
    { run },
  );
  expect(Exit.hasInterrupts(exit)).toBe(true);
});

test("inspection failures unrelated to packages do not trigger package resolution", async () => {
  const f = await fixture();
  const events: string[] = [];
  const run: CommandRunner = async (command) => {
    events.push(command.includes("-resolvePackageDependencies") ? "resolve" : "inspect");
    throw new XcodeFailure("You have not agreed to the Xcode license agreements.", 69);
  };
  await expect(
    runNative(prepareSetup({ ...f.options, resolvePackages: true }), { ...f.dependencies, run }),
  ).rejects.toThrow("Xcode license");
  expect(events).toEqual(["inspect"]);
});

test("package failure keeps SDK edits, still registers the app, and redacts credentials", async () => {
  const f = await fixture();
  const preview = await runNative(
    prepareSetup({ ...f.options, resolvePackages: true }),
    f.dependencies,
  );
  const result = await runNative(applySetup(preview), {
    ...f.dependencies,
    run: async () => {
      throw new XcodeFailure(
        "Failed to clone https://octo:ghp_secret@github.com/acme/private.git",
        74,
      );
    },
  });
  expect(result).toMatchObject({ local: "updated", packages: "incomplete", remote: "verified" });
  expect(result.handoff.remaining.some((step) => step.id === "swift-packages")).toBe(true);
  expect(f.state.events).toEqual(["register", "enable"]);
  expect(result.message).toContain("https://***@github.com/acme/private.git");
  expect(result.message).not.toContain("ghp_secret");
});

test("a Bundle ID read from Xcode still registers when the added package can't resolve", async () => {
  const f = await discoveredFixture();
  const preview = await runNative(
    prepareSetup({
      ...f.options,
      resolvePackages: true,
      remote: { applicationId: identity.applicationId, appIdPrefix: identity.appIdPrefix },
    }),
    f.dependencies,
  );
  // Like real Xcode: once the project references the unresolved package, settings fail too.
  const original = f.dependencies.run;
  const run: CommandRunner = async (command, root) => {
    const packageAdded = (await f.project.read(f.path)).includes("clerk-ios");
    if (command.includes("-resolvePackageDependencies") || packageAdded)
      throw new XcodeFailure(
        "Could not resolve package dependencies: a resolved file is required",
        74,
      );
    return original(command, root);
  };
  const result = await runNative(applySetup(preview), { ...f.dependencies, run });
  expect(result).toMatchObject({ local: "updated", packages: "incomplete", remote: "verified" });
  expect(f.state.events).toEqual(["register", "enable"]);
});

test("a Bundle ID changed after the preview is not registered", async () => {
  const f = await discoveredFixture();
  const preview = await runNative(
    prepareSetup({
      ...f.options,
      remote: { applicationId: identity.applicationId, appIdPrefix: identity.appIdPrefix },
    }),
    f.dependencies,
  );
  // As if an xcconfig changed PRODUCT_BUNDLE_IDENTIFIER while the user reviewed the preview.
  const original = f.dependencies.run;
  const run: CommandRunner = async (command, root) => {
    const rows = JSON.parse(await original(command, root));
    rows[0].buildSettings.PRODUCT_BUNDLE_IDENTIFIER = "com.example.Changed";
    return JSON.stringify(rows);
  };
  const result = await runNative(applySetup(preview), { ...f.dependencies, run });
  expect(result.remote).toBe("incomplete");
  expect(result.message).toContain("Bundle ID changed after the preview");
  expect(f.state.events).toEqual([]);
});

test("inspection-only planning never retries through a package download", async () => {
  const f = await fixture();
  const calls: string[][] = [];
  await expect(
    runNative(prepareSetup({ ...f.options, resolvePackages: true, inspectOnly: true }), {
      ...f.dependencies,
      run: async (command) => {
        calls.push(command);
        throw new Error("Missing checkout");
      },
    }),
  ).rejects.toThrow("Missing checkout");
  expect(calls.some((command) => command.includes("-resolvePackageDependencies"))).toBe(false);
});
