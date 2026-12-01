import { expect, it } from "@effect/vitest";
import { join } from "node:path";
import { Effect, Exit } from "effect";
import { ERROR_CODE, EXIT_CODE } from "../../../startup/errors.ts";
import type { Application } from "../../../lib/plapi.ts";
import { failureOf } from "../../../test/lib/platform.ts";
import { captureLog, captureUi } from "../../../test/lib/effect.ts";
import { capabilityFixture } from "./capability-test-helpers.ts";
import {
  ApiAnswer,
  runNativeExitEffect,
  type NativeScenario,
} from "./native-platform-test-helpers.ts";
import { useStarterSources } from "./setup-test-helpers.ts";
import { appleInit, type AppleInitOptions } from "./coordinator.ts";

const LINKED_DEV = `pk_test_${btoa("fixture.clerk.accounts.dev$")}`;
const literal = (key: string) => JSON.stringify(key);
const LINKED_LIVE = `pk_live_${btoa("clerk.example.com$")}`;
const OTHER_DEV = `pk_test_${btoa("other-app-42.clerk.accounts.dev$")}`;
const OTHER_LIVE = `pk_live_${btoa("clerk.other.example$")}`;

/** An existing app whose Clerk.configure is passed `argument`, a Swift expression. */
const fixture = (argument?: string, { starter = false } = {}) =>
  Effect.gen(function* () {
    const f = yield* Effect.promise(() => capabilityFixture());
    if (starter) yield* Effect.promise(() => useStarterSources(f.root, f.project));
    f.state.apps.push({
      object: "ios_application",
      id: "ios_existing",
      bundle_id: "com.example.MyApp",
      app_id_prefix: "TEST123456",
    });
    const fetchApplication = f.dependencies.api.fetchApplication;
    // The linked application also has a production instance.
    f.dependencies.api.fetchApplication = async (id, options) => {
      const application = await fetchApplication(id, options);
      return {
        ...application,
        name: "Linked",
        instances: [
          ...application.instances,
          { instance_id: "ins_live", environment_type: "production", publishable_key: LINKED_LIVE },
        ],
      };
    };
    if (argument)
      f.project.write(
        join(f.root, "MyApp/MyAppApp.swift"),
        `import ClerkKit
import SwiftUI

@main
struct MyApp: App {
  init() { Clerk.configure(publishableKey: ${argument}) }
  var body: some Scene { WindowGroup { Text("Hello") } }
}
`,
      );
    return f;
  });

type Fixture = Awaited<ReturnType<typeof capabilityFixture>>;

/** Debug and Release read the key from Info.plist, set by a build setting that differs per configuration. */
function keyPerConfiguration(f: Fixture, keys: Record<string, string>) {
  const run = f.dependencies.run;
  f.dependencies.run = async (command, root) => {
    const output = await run(command, root);
    if (!command.includes("-showBuildSettings")) return output;
    const configuration = command[command.indexOf("-configuration") + 1]!;
    const rows = JSON.parse(output);
    Object.assign(rows[0].buildSettings, {
      INFOPLIST_FILE: "MyApp/Info.plist",
      CLERK_PUBLISHABLE_KEY: keys[configuration],
    });
    return JSON.stringify(rows);
  };
  return f.project.write(
    join(f.root, "MyApp/Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>ClerkPublishableKey</key><string>$(CLERK_PUBLISHABLE_KEY)</string></dict></plist>\n`,
  );
}

const PLIST_ARGUMENT = 'Bundle.main.object(forInfoDictionaryKey: "ClerkPublishableKey") as! String';

const otherApplication: Application = {
  application_id: "app_other",
  name: "Other",
  instances: [
    { instance_id: "ins_other", environment_type: "development", publishable_key: OTHER_DEV },
  ],
};

const link = {
  appName: "Linked",
  scope: "/repo",
  relinkEffect: "this switches the link for every project in /repo",
};
const retryCommand = (appId?: string) => `clerk init --app ${appId ?? "<app_id>"} --json --relink`;

/** `appleInit` for `app_test` in `f`'s project, with what the CLI would report. */
const run = (
  f: Fixture,
  options: Omit<AppleInitOptions, "root" | "agent"> & { agent?: boolean },
  scenario?: NativeScenario,
) =>
  runNativeExitEffect(
    appleInit({ root: f.root, agent: true, ...options }, "app_test"),
    f.dependencies,
    scenario ?? { mode: options.agent === false ? "human" : "agent" },
  ).pipe(
    Effect.map((result) => ({
      ...result,
      tagged: failureOf(result.exit) as { _tag?: string } | undefined,
    })),
  );

it.effect(
  "an agent stops before any change when the app's key belongs to another application, and is told which",
  () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const f = yield* fixture(literal(OTHER_DEV));
      const before = f.project.digest();
      f.dependencies.api.listApplications = async () => [otherApplication];
      const { tagged, error } = yield* run(f, { json: true, link, retryCommand });
      expect(tagged?._tag).toBe("IOSPublishableKeyMismatchError");
      expect(error).toMatchObject({ code: ERROR_CODE.USAGE_ERROR, exitCode: EXIT_CODE.USAGE });
      const status = JSON.parse(captured.out);
      expect(status).toMatchObject({
        status: "input-required",
        appIntegrationComplete: false,
        link: {
          flag: "--relink",
          current: { appId: "app_test", appName: "Linked" },
          requested: "app_other",
          scope: "/repo",
          // One literal serves both configurations.
          publishableKeys: ["Debug", "Release"].map((configuration) => ({
            configuration,
            source: "a string literal in MyApp/MyAppApp.swift",
            frontendApiHost: "other-app-42.clerk.accounts.dev",
            application: { appId: "app_other", appName: "Other" },
          })),
        },
      });
      expect(status.link.issue).toContain("Other (app_other)");
      // One literal read by both configurations is described once.
      expect(status.link.issue).toContain(
        "in Debug and Release (from a string literal in MyApp/MyAppApp.swift) belongs to Other (app_other).",
      );
      expect(status.next[1]).toContain(
        "change the key for Debug and Release to Linked (app_test)'s development publishable key",
      );
      expect(status.next[0]).toContain("clerk init --app app_other --json --relink");
      // The stop prints as compact JSON.
      expect(captured.out.trim()).not.toContain("\n");
      // Nothing registered, enabled, or written, and the key itself is never printed.
      expect(f.state.events).toEqual([]);
      expect(f.state.apps.map((app) => app.id)).toEqual(["ios_existing"]);
      expect(f.project.digest()).toEqual(before);
      expect(captured.out + captured.err).not.toContain(OTHER_DEV);
    }),
);

it.effect(
  "in human mode the stop names the key's Frontend API when its application isn't one the account can see",
  () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const f = yield* fixture(literal(OTHER_DEV));
      const { tagged, error, prompted } = yield* run(f, { agent: false, link });
      expect(tagged?._tag).toBe("IOSPublishableKeyMismatchError");
      expect(prompted).toEqual([]);
      const message = error!.message;
      expect(message).toContain("/repo is linked to Linked (app_test)");
      expect(message).toContain("other-app-42.clerk.accounts.dev");
      expect(message).toContain("clerk init --app <app_id> --relink");
      expect(message).toContain("this switches the link for every project in /repo");
      expect(message).toContain("so no setup was applied");
      expect(captured.out).toBe("");
      expect(f.state.events).toEqual([]);
    }),
);

it.effect("a failed application lookup still stops, without naming the key's application", () =>
  Effect.gen(function* () {
    const captured = yield* captureLog;
    const f = yield* fixture(literal(OTHER_DEV));
    f.dependencies.api.listApplications = async () => {
      throw new Error("offline");
    };
    const { tagged } = yield* run(f, { json: true, link, retryCommand });
    expect(tagged?._tag).toBe("IOSPublishableKeyMismatchError");
    const status = JSON.parse(captured.out);
    expect(status.link.requested).toBeUndefined();
    expect(status.link.flag).toBe("--relink");
    expect(status.link.publishableKeys[0].application).toBeUndefined();
    expect(f.state.events).toEqual([]);
  }),
);

it.effect.each([
  [LINKED_DEV, "development"],
  [LINKED_LIVE, "production"],
] as const)(
  "a key from one of the linked application's instances doesn't stop setup (%#)",
  ([key, instance]) =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const f = yield* fixture(literal(key));
      f.dependencies.api.listApplications = async (): Promise<Application[]> => {
        throw new Error("No owner lookup expected");
      };
      const { exit } = yield* run(f, { json: true, link });
      expect(exit).toStrictEqual(Exit.succeed(undefined));
      const result = JSON.parse(captured.out);
      expect(result.status).toBe("requires-source-integration");
      expect(result.configuredKeys).toEqual(
        ["Debug", "Release"].map((configuration) => ({
          status: "verified",
          configuration,
          instance,
          source: "a string literal in MyApp/MyAppApp.swift",
        })),
      );
      expect(f.state.events).toEqual(["enable-native"]);
    }),
);

it.effect(
  "a production key in the configuration being set up is called out in the human preview",
  () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const f = yield* fixture(literal(LINKED_LIVE));
      yield* captureUi;
      yield* run(f, { agent: false, yes: true, link });
      expect(captured.err).toContain(
        "Debug passes Clerk.configure Linked (app_test)'s production publishable key",
      );
      expect(captured.err).not.toContain("Release passes Clerk.configure");
    }),
);

it.effect("a key the CLI can't read doesn't block setup and is reported as unverified", () =>
  Effect.gen(function* () {
    const captured = yield* captureLog;
    const f = yield* fixture("Env.clerkPublishableKey");
    yield* run(f, { json: true, link });
    const result = JSON.parse(captured.out);
    expect(result.status).toBe("requires-source-integration");
    expect(
      result.configuredKeys.map((check: { configuration: string }) => check.configuration),
    ).toEqual(["Debug", "Release"]);
    expect(result.configuredKeys[0]).toMatchObject({ status: "unverified" });
    expect(result.configuredKeys[0].reason).toContain(
      "gets its key from code the CLI doesn't read",
    );
    expect(f.state.events).toEqual(["enable-native"]);

    captured.clear();
    yield* captureUi;
    yield* run(f, { agent: false, yes: true, link });
    // Debug and Release share the unreadable call, so the note prints once.
    expect(captured.err.match(/Publishable key not checked/g)).toEqual([
      "Publishable key not checked",
    ]);
    expect(captured.err).toContain(
      "Publishable key not checked against Linked (app_test) (Debug, Release):",
    );
  }),
);

it.effect(
  "an unchanged starter has no key of its own to check, so it gets no unverified note",
  () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const f = yield* fixture(undefined, { starter: true });
      yield* run(f, { json: true, link });
      expect(JSON.parse(captured.out).configuredKeys).toBeUndefined();
    }),
);

it.effect(
  "Debug on the linked application and Release on another stops without offering a relink that would only move the problem",
  () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const f = yield* fixture(PLIST_ARGUMENT);
      keyPerConfiguration(f, { Debug: LINKED_DEV, Release: OTHER_LIVE });
      const before = f.project.digest();
      const { tagged } = yield* run(f, { json: true, link, retryCommand });
      expect(tagged?._tag).toBe("IOSPublishableKeyMismatchError");
      const status = JSON.parse(captured.out);
      expect(status.link.flag).toBeUndefined();
      expect(status.link).toMatchObject({
        publishableKeys: [
          {
            configuration: "Release",
            source:
              "the Info.plist entry ClerkPublishableKey, set by the CLERK_PUBLISHABLE_KEY build setting",
            frontendApiHost: "clerk.other.example",
          },
        ],
      });
      expect(status.link.requested).toBeUndefined();
      expect(status.link.issue).toContain("Debug uses Linked (app_test)'s key");
      expect(status.link.issue).not.toContain("--relink");
      // Keeping the link keeps Release on production.
      expect(status.next[1]).toContain(
        "the key for Release to Linked (app_test)'s production publishable key",
      );
      // Setting up Debug alone could still edit entitlements Release signs with, so it isn't offered.
      expect(status.next).toHaveLength(2);
      expect(status.link.issue).not.toContain("--xcode-configuration");
      expect(f.state.events).toEqual([]);
      expect(f.project.digest()).toEqual(before);
    }),
);

it.effect("Debug and Release on two different known applications offer no relink", () =>
  Effect.gen(function* () {
    const captured = yield* captureLog;
    const f = yield* fixture(PLIST_ARGUMENT);
    keyPerConfiguration(f, { Debug: OTHER_DEV, Release: OTHER_LIVE });
    f.dependencies.api.listApplications = async () => [
      otherApplication,
      {
        application_id: "app_third",
        instances: [
          { instance_id: "ins_third", environment_type: "production", publishable_key: OTHER_LIVE },
        ],
      },
    ];
    yield* run(f, { json: true, link, retryCommand });
    const status = JSON.parse(captured.out);
    expect(status.link.flag).toBeUndefined();
    expect(
      status.link.publishableKeys.map((key: { configuration: string }) => key.configuration),
    ).toEqual(["Debug", "Release"]);
    expect(status.next.join(" ")).not.toContain("--relink");
  }),
);

it.effect("different keys whose application the CLI can't list offer no relink", () =>
  Effect.gen(function* () {
    const captured = yield* captureLog;
    const f = yield* fixture(PLIST_ARGUMENT);
    keyPerConfiguration(f, { Debug: OTHER_DEV, Release: OTHER_LIVE });
    f.dependencies.api.listApplications = async () => {
      throw new Error("offline");
    };
    yield* run(f, { json: true, link, retryCommand });
    const status = JSON.parse(captured.out);
    expect(status.link.flag).toBeUndefined();
    expect(status.next.join(" ")).not.toContain("--relink");
  }),
);

it.effect("a listed application's key and an unlisted one offer no relink", () =>
  Effect.gen(function* () {
    const captured = yield* captureLog;
    const f = yield* fixture(PLIST_ARGUMENT);
    keyPerConfiguration(f, { Debug: OTHER_DEV, Release: OTHER_LIVE });
    f.dependencies.api.listApplications = async () => [otherApplication];
    yield* run(f, { json: true, link, retryCommand });
    const status = JSON.parse(captured.out);
    expect(status.link.flag).toBeUndefined();
    expect(status.link.requested).toBeUndefined();
  }),
);

it.effect("Debug and Release on the same other application offer the relink", () =>
  Effect.gen(function* () {
    const captured = yield* captureLog;
    const f = yield* fixture(PLIST_ARGUMENT);
    keyPerConfiguration(f, { Debug: OTHER_DEV, Release: OTHER_LIVE });
    f.dependencies.api.listApplications = async () => [
      {
        ...otherApplication,
        instances: [
          ...otherApplication.instances,
          {
            instance_id: "ins_other_live",
            environment_type: "production",
            publishable_key: OTHER_LIVE,
          },
        ],
      },
    ];
    yield* run(f, { json: true, link, retryCommand });
    const status = JSON.parse(captured.out);
    expect(status.link).toMatchObject({ flag: "--relink", requested: "app_other" });
    expect(status.next[1]).toContain(
      "the key for Debug to Linked (app_test)'s development publishable key, and the key for Release to Linked (app_test)'s production publishable key",
    );
  }),
);

it.effect("a failed read of the linked application stops setup instead of skipping the check", () =>
  Effect.gen(function* () {
    yield* captureLog;
    const f = yield* fixture(literal(OTHER_DEV));
    f.dependencies.api.fetchApplication = async () => {
      throw new ApiAnswer(503, JSON.stringify({ errors: [{ message: "Service unavailable" }] }));
    };
    const { tagged, error } = yield* run(f, { json: true, link });
    expect(tagged?._tag).toBe("PlapiRequestError");
    expect(error?.message).toContain("Service unavailable");
    expect(f.state.events).toEqual([]);
  }),
);

it.effect("rerunning a set-up starter to add the sign-in view keeps the key results", () =>
  Effect.gen(function* () {
    const captured = yield* captureLog;
    const f = yield* fixture(undefined, { starter: true });
    yield* run(f, { json: true, link });
    captured.clear();
    yield* run(f, { json: true, link, prebuiltAuthUi: true });
    const result = JSON.parse(captured.out);
    expect(result.changedFiles).toEqual(["MyApp/ContentView.swift"]);
    expect(result.configuredKeys?.[0]).toMatchObject({
      status: "verified",
      instance: "development",
    });
  }),
);

it.effect("a relink isn't offered while another configuration's key couldn't be checked", () =>
  Effect.gen(function* () {
    const captured = yield* captureLog;
    const f = yield* fixture(PLIST_ARGUMENT);
    keyPerConfiguration(f, { Debug: OTHER_DEV, Release: "not-a-publishable-key" });
    f.dependencies.api.listApplications = async () => [otherApplication];
    yield* run(f, { json: true, link, retryCommand });
    const status = JSON.parse(captured.out);
    expect(status.link.flag).toBeUndefined();
    expect(status.link.requested).toBeUndefined();
    expect(status.link.issue).toContain("Release's key couldn't be checked");
    expect(status.link.question).toContain("Release's key couldn't be checked");
    expect(status.link.question).not.toContain("different applications");
  }),
);
