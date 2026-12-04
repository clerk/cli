import { describe, expect, it } from "@effect/vitest";
import { dirname, join } from "node:path";
import { parse as parsePbxproj } from "@bacons/xcode/json";
import { Effect, Exit, PlatformError } from "effect";
import { ERROR_CODE } from "../../startup/errors.ts";
import {
  APP,
  commandLines,
  type InitScenario,
  type InitWorld,
  LINKED_PROFILE,
  requestLines,
  runInit,
} from "../../test/lib/init-platform.ts";
import type { ProcessResult, SpawnedCommand } from "../../test/lib/platform.ts";
import { PROJECT } from "../../test/lib/scaffold-platform.ts";
import { captureLog } from "../../test/lib/effect.ts";
import { capabilityFixture } from "./ios/capability-test-helpers.ts";
import {
  type CommandRunner,
  nativeProcesses,
  nativeResponses,
} from "./ios/native-platform-test-helpers.ts";
import { nativeInitWorld, nativeProject } from "./ios/native-project-test-helpers.ts";
import type { InitOptions } from "./init.ts";

/**
 * A native Apple project in an init world, the helpers that script Xcode for
 * it, and the run's log.
 */
const setup = Effect.gen(function* () {
  const captured = yield* captureLog;
  const project = nativeProject();
  const world = nativeInitWorld(project);

  /**
   * An Xcode project in the world's project directory, with `xcodebuild` and
   * the Platform API's native endpoints scripted for it.
   */
  const xcodeProject = Effect.fnUntraced(function* (platform: "ios" | "macos" = "ios") {
    const f = yield* Effect.promise(() => capabilityFixture(platform, false, project));
    // Already registered, so the App ID Prefix comes from Clerk.
    f.state.apps.push({
      object: "ios_application",
      id: "ios_existing",
      bundle_id: "com.example.MyApp",
      app_id_prefix: "TEST123456",
    });
    // The account's applications, as the app picker and the publishable key check list them.
    f.dependencies.api.listApplications = async () => [APP];
    const native = (scenario: InitScenario = {}): InitScenario => ({
      ...scenario,
      spawn: async (command, files) =>
        (await scenario.spawn?.(command, files)) ?? nativeProcesses(f.dependencies)(command),
      respond: async (request) =>
        (await scenario.respond?.(request)) ?? nativeResponses(f.dependencies)(request),
    });
    return { ...f, native };
  });

  const read = (path: string) => world.read(path);

  return { captured, project, world, xcodeProject, read };
});

type World = Effect.Success<typeof setup>;

/** {@link runInit} on a Mac with Xcode installed. */
const runInitWithXcode: typeof runInit = (world, options, scenario) =>
  runInit(world, options, { xcode: true, ...scenario });

describe("clerk init for native Apple projects", () => {
  it.effect.each(["ios", "macos"] as const)(
    "%s: sets up the linked app instead of pulling keys into an env file",
    (platform) =>
      Effect.gen(function* () {
        const { captured, world, xcodeProject, read } = yield* setup;
        const f = yield* xcodeProject(platform);

        const result = yield* runInitWithXcode(
          world,
          { yes: true },
          f.native({ session: "valid", profiles: { [world.project]: LINKED_PROFILE } }),
        );

        expect(result.exit).toStrictEqual(Exit.succeed(undefined));
        expect(result.stage).toBe("done");
        expect(f.state.events).toEqual(["enable-native"]);
        expect(read("MyApp/MyApp.entitlements")).toContain(
          platform === "macos"
            ? "com.apple.security.network.client"
            : "webcredentials:fixture.clerk.accounts.dev",
        );
        expect(read("MyApp.xcodeproj/project.pbxproj")).toContain("clerk-ios");
        expect(world.read(".env")).toBeUndefined();
        expect(captured.err).toContain("native registration verified");
      }),
  );

  it.effect("links through the usual flow before native setup", () =>
    Effect.gen(function* () {
      const { captured, world, xcodeProject } = yield* setup;
      const f = yield* xcodeProject();

      const result = yield* runInitWithXcode(
        world,
        { yes: true },
        f.native({ session: "valid", search: async () => APP.application_id }),
      );

      expect(result.exit).toStrictEqual(Exit.succeed(undefined));
      expect(world.profiles()).toEqual({ [world.project]: LINKED_PROFILE });
      expect(f.state.events).toEqual(["enable-native"]);
      // Native setup continues right after linking, so link's advice is left out.
      expect(captured.err).not.toContain("clerk env pull");
    }),
  );

  it.effect("forwards the Apple flags to native setup", () =>
    Effect.gen(function* () {
      const { world, xcodeProject, read } = yield* setup;
      const f = yield* xcodeProject();

      const result = yield* runInitWithXcode(
        world,
        {
          app: APP.application_id,
          signInWithApple: true,
          bundleId: "com.acme.app",
          appIdPrefix: "ACME123456",
          yes: true,
        },
        f.native({ apiKey: "ak_test" }),
      );

      expect(result.exit).toStrictEqual(Exit.succeed(undefined));
      expect(f.state.apps.at(-1)).toMatchObject({
        bundle_id: "com.acme.app",
        app_id_prefix: "ACME123456",
      });
      expect(f.state.events).toEqual(["register", "enable-native", "apple-dry-run", "apple-apply"]);
      expect(read("MyApp/MyApp.entitlements")).toContain("com.apple.developer.applesignin");
    }),
  );

  it.effect("a human is asked which products to install, about Apple sign-in, and to apply", () =>
    Effect.gen(function* () {
      const { captured, world, xcodeProject, read } = yield* setup;
      const f = yield* xcodeProject();
      const prompts: string[] = [];

      const result = yield* runInitWithXcode(
        world,
        {},
        f.native({
          session: "valid",
          profiles: { [world.project]: LINKED_PROFILE },
          select: async ({ message, choices }) => {
            prompts.push(message);
            return choices[1]!.value;
          },
          confirm: async (message) => {
            prompts.push(message);
            return message === "Apply this setup?";
          },
        }),
      );

      expect(result.exit).toStrictEqual(Exit.succeed(undefined));
      expect(prompts).toEqual([
        "Which Clerk SDK products should this app use?",
        "Enable native Sign in with Apple?",
        "Apply this setup?",
      ]);
      const project = read("MyApp.xcodeproj/project.pbxproj");
      expect(project).toContain("ClerkKit");
      expect(project).not.toContain("ClerkKitUI");
      expect(captured.err).toContain("Found iOS app: MyApp");
    }),
  );

  it.effect("an agent with no app or link gets the usual manual guidance, not native setup", () =>
    Effect.gen(function* () {
      const { captured, world, xcodeProject } = yield* setup;
      const f = yield* xcodeProject();

      const result = yield* runInitWithXcode(
        world,
        {},
        f.native({ mode: "agent", session: "valid" }),
      );

      expect(result.exit).toStrictEqual(Exit.succeed(undefined));
      expect(commandLines(result.spawned)).toEqual([]);
      expect(captured.err).toContain("clerk init --app <app_id>");
      expect(captured.err).not.toContain("clerk env pull");
    }),
  );

  it.effect("an agent asking for JSON with no app gets an application-required status", () =>
    Effect.gen(function* () {
      const { captured, world, xcodeProject } = yield* setup;
      const f = yield* xcodeProject();

      const result = yield* runInitWithXcode(
        world,
        { json: true },
        f.native({ mode: "agent", session: "valid" }),
      );

      expect(result.exit).toStrictEqual(Exit.succeed(undefined));
      expect(commandLines(result.spawned)).toEqual([]);
      expect(JSON.parse(captured.out)).toMatchObject({
        status: "application-required",
        next: [
          expect.stringContaining("clerk apps list --json"),
          expect.stringContaining("clerk init --app"),
        ],
      });
      expect(result.stage).toBe("done");
    }),
  );

  it.effect("an agent's JSON continuation keeps its Xcode selection and setup options", () =>
    Effect.gen(function* () {
      const { captured, world, xcodeProject } = yield* setup;
      const f = yield* xcodeProject();

      const result = yield* runInitWithXcode(
        world,
        { json: true, xcodeProject: "MyApp.xcodeproj", appleSdk: "core" },
        f.native({ mode: "agent", session: "valid" }),
      );

      expect(result.exit).toStrictEqual(Exit.succeed(undefined));
      expect(JSON.parse(captured.out).next[1]).toContain(
        "`clerk init --app <app_id> --json --xcode-project MyApp.xcodeproj --apple-sdk core`",
      );
    }),
  );

  it.effect.each([
    [{ accountless: true }, "--accountless"],
    [{ template: "native" }, "--template"],
    [{ fresh: true }, "--fresh"],
  ] as [InitOptions, string][])(
    "%o is rejected for a new iOS app before anything runs",
    ([options, flag]) =>
      Effect.gen(function* () {
        const { world } = yield* setup;
        const result = yield* runInitWithXcode(
          world,
          { starter: true, framework: "ios", ...options },
          { mode: "agent", session: "valid" },
        );

        expect(result.error?.message).toContain(
          `${flag} applies only to accountless web setup; iOS, macOS, and Android apps link a Clerk application instead.`,
        );
        expect(requestLines(result.requests)).toEqual([]);
        expect(world.read("MyApp")).toBeUndefined();
      }),
  );

  it.effect("a dry run inspects without signing in", () =>
    Effect.gen(function* () {
      const { captured, world, xcodeProject } = yield* setup;
      const f = yield* xcodeProject();

      const result = yield* runInitWithXcode(world, { dryRun: true, json: true }, f.native());

      expect(result.exit).toStrictEqual(Exit.succeed(undefined));
      expect(JSON.parse(captured.out)).toMatchObject({
        mode: "read-only",
        context: { project: "MyApp.xcodeproj", targetName: "MyApp" },
      });
      expect(requestLines(result.requests)).toEqual([]);
      expect(result.stage).toBe("ios_inspect");
    }),
  );

  it.effect("--xcode-project selects native Apple setup without a root marker", () =>
    Effect.gen(function* () {
      const { captured, world: root } = yield* setup;
      const project = nativeProject(join(root.project, "ios"));
      const world = nativeInitWorld(project, root.project);
      const f = yield* Effect.promise(() => capabilityFixture("ios", false, project));

      const result = yield* runInitWithXcode(
        world,
        { xcodeProject: "ios/MyApp.xcodeproj", dryRun: true, json: true },
        {
          spawn: nativeProcesses(f.dependencies),
          respond: nativeResponses(f.dependencies),
        },
      );

      expect(result.exit).toStrictEqual(Exit.succeed(undefined));
      expect(commandLines(result.spawned)).toContainEqual(
        expect.stringMatching(/^xcodebuild -project ios\/MyApp\.xcodeproj /),
      );
      expect(JSON.parse(captured.out)).toMatchObject({
        context: { project: "ios/MyApp.xcodeproj" },
      });
    }),
  );

  describe("an existing app built with another application's publishable key", () => {
    const OTHER_KEY = `pk_test_${btoa("other-app-42.clerk.accounts.dev$")}`;

    /** {@link xcodeProject}, its Clerk.configure passed another application's key. */
    const otherAppsKey = Effect.fnUntraced(function* ({
      xcodeProject,
      project,
    }: Pick<World, "xcodeProject" | "project">) {
      const f = yield* xcodeProject();
      project.write(
        join(f.root, "MyApp/MyAppApp.swift"),
        `import ClerkKit\nimport SwiftUI\n\n@main\nstruct MyApp: App {\n  init() { Clerk.configure(publishableKey: ${JSON.stringify(OTHER_KEY)}) }\n  var body: some Scene { WindowGroup { Text("Hello") } }\n}\n`,
      );
      return f;
    });

    /** `git` answering that the project sits in the repository at `/repo`. */
    const inRepository = (command: { command: string; args: ReadonlyArray<string> }) =>
      command.command === "git" && command.args[0] === "rev-parse"
        ? { stdout: "/repo\n/repo/.git\n" }
        : undefined;

    it.effect("names the link's scope and a relink command that keeps the setup options", () =>
      Effect.gen(function* () {
        const { captured, project, world, xcodeProject } = yield* setup;
        const f = yield* otherAppsKey({ xcodeProject, project });

        const result = yield* runInitWithXcode(
          world,
          { json: true, appleSdk: "core" },
          f.native({
            mode: "agent",
            session: "valid",
            profiles: { [world.project]: { ...LINKED_PROFILE, appName: "Linked" } },
            spawn: async (command) => inRepository(command),
          }),
        );

        expect(result.error).toMatchObject({ code: ERROR_CODE.USAGE_ERROR, exitCode: 2 });
        const status = JSON.parse(captured.out);
        expect(status.link).toMatchObject({
          current: { appId: APP.application_id, appName: "Linked" },
          scope: "/repo",
        });
        expect(status.link.issue).toContain("this switches the link for every project in /repo");
        // An unknown application stays a bare placeholder, not a quoted argument.
        expect(status.next[0]).toContain(
          "`clerk init --app <app_id> --json --relink --apple-sdk core`",
        );
        expect(f.state.events).toEqual([]);
      }),
    );

    it.effect("the relink command names the key's application when the account can see it", () =>
      Effect.gen(function* () {
        const { captured, project, world, xcodeProject } = yield* setup;
        const f = yield* otherAppsKey({ xcodeProject, project });
        f.dependencies.api.listApplications = async () => [
          {
            application_id: "app_other",
            name: "Other",
            instances: [
              {
                instance_id: "ins_other",
                environment_type: "development",
                publishable_key: OTHER_KEY,
              },
            ],
          },
        ];

        yield* runInitWithXcode(
          world,
          { json: true, appleSdk: "core" },
          f.native({
            mode: "agent",
            session: "valid",
            profiles: { [world.project]: LINKED_PROFILE },
          }),
        );

        const status = JSON.parse(captured.out);
        expect(status.link).toMatchObject({ flag: "--relink", requested: "app_other" });
        expect(status.next[0]).toContain(
          "`clerk init --app app_other --json --relink --apple-sdk core`",
        );
      }),
    );

    it.effect("the relink command keeps an explicit --framework, which chose the native app", () =>
      Effect.gen(function* () {
        const { captured, project, world, xcodeProject } = yield* setup;
        const f = yield* otherAppsKey({ xcodeProject, project });

        yield* runInitWithXcode(
          world,
          { json: true, framework: "ios" },
          f.native({
            mode: "agent",
            session: "valid",
            profiles: { [world.project]: LINKED_PROFILE },
          }),
        );

        expect(JSON.parse(captured.out).next[0]).toContain(
          "`clerk init --app <app_id> --json --framework ios --relink`",
        );
      }),
    );

    it.effect(
      "outside a repository, relinking under a parent's link is described as a link of its own",
      () =>
        Effect.gen(function* () {
          const { captured, project, world, xcodeProject } = yield* setup;
          const f = yield* otherAppsKey({ xcodeProject, project });
          const parent = dirname(world.project);

          const result = yield* runInitWithXcode(
            world,
            { xcodeProject: "MyApp.xcodeproj" },
            f.native({ session: "valid", profiles: { [parent]: LINKED_PROFILE } }),
          );

          expect(result.error).toMatchObject({ code: ERROR_CODE.USAGE_ERROR });
          expect(result.error?.message).toContain(
            `${parent} is linked to ${APP.name} (${APP.application_id})`,
          );
          expect(result.error?.message).toContain(
            `this gives ${world.project} a link of its own, leaving ${parent}'s`,
          );
          // A person's retry keeps the Xcode selection, without --json or --relink (`clerk link` asks).
          expect(result.error?.message).toContain(
            "`clerk init --app <app_id> --xcode-project MyApp.xcodeproj`",
          );
          expect(captured.out).toBe("");
          expect(f.state.events).toEqual([]);
        }),
    );
  });

  describe("--app naming another application than the repository's", () => {
    const REPOSITORY_PROFILE = { ...LINKED_PROFILE, appId: "app_A", appName: "Web" };

    /** A Git repository at the project, linked to app_A through its Git directory. */
    const inLinkedRepository = (directory: string, scenario: InitScenario): InitScenario => ({
      ...scenario,
      profiles: { [join(directory, ".git")]: REPOSITORY_PROFILE },
      spawn: async ({ command, args }) =>
        command === "git" && args[0] === "rev-parse"
          ? { stdout: `${directory}\n${join(directory, ".git")}\n` }
          : undefined,
    });

    it.effect("an agent with --json is asked to relink as an input-required status", () =>
      Effect.gen(function* () {
        const { captured, world, xcodeProject } = yield* setup;
        const f = yield* xcodeProject();

        const result = yield* runInitWithXcode(
          world,
          { app: APP.application_id, json: true },
          f.native(inLinkedRepository(world.project, { mode: "agent", session: "valid" })),
        );

        expect(result.error?.message).toContain("--relink");
        expect(JSON.parse(captured.out)).toEqual({
          status: "input-required",
          appIntegrationComplete: false,
          link: {
            flag: "--relink",
            question: `Switch the Clerk CLI link for ${world.project} from Web (app_A) to ${APP.application_id}?`,
            issue: expect.stringContaining(`switches every Clerk CLI command in ${world.project}`),
            current: { appId: "app_A", appName: "Web" },
            requested: APP.application_id,
            scope: world.project,
          },
        });
        expect(requestLines(result.requests)).not.toContain(
          `GET /v1/platform/applications/${APP.application_id}`,
        );
        expect(f.state.events).toEqual([]);
      }),
    );

    it.effect("a person is asked by clerk link itself, as before", () =>
      Effect.gen(function* () {
        const { world, xcodeProject } = yield* setup;
        const f = yield* xcodeProject();

        const result = yield* runInitWithXcode(
          world,
          { app: APP.application_id, yes: true },
          f.native(inLinkedRepository(world.project, { session: "valid" })),
        );

        // Not stopped by the agent-only guard: clerk link asks the person instead.
        expect(result.error?.message ?? "").not.toContain("Rerun with --relink");
        expect(result.prompted.map((prompt) => Bun.stripANSI(prompt))).toEqual([
          `Re-link to ${APP.application_id}?`,
        ]);
        expect(requestLines(result.requests)).toContain(
          `GET /v1/platform/applications/${APP.application_id}`,
        );
      }),
    );
  });

  it.effect("native setup's failure reaches the CLI with its code", () =>
    Effect.gen(function* () {
      const { world, xcodeProject } = yield* setup;
      const f = yield* xcodeProject();
      f.state.apps[0]!.bundle_id = "com.example.myapp";

      const result = yield* runInitWithXcode(
        world,
        { app: APP.application_id, yes: true },
        f.native({ apiKey: "ak_test" }),
      );

      expect(result.error).toMatchObject({
        code: ERROR_CODE.IOS_SETUP_BLOCKED,
        message: expect.stringContaining("differs in capitalization"),
      });
      expect(result.stage).toBe("ios_plan");
      expect(f.state.events).toEqual([]);
    }),
  );

  describe("without Xcode", () => {
    it.effect("links and pulls the publishable key like any other project", () =>
      Effect.gen(function* () {
        const { world } = yield* setup;
        world.write({ "MyApp.xcodeproj/project.pbxproj": "// !$*UTF8*$!\n" });

        const result = yield* runInit(
          world,
          { app: APP.application_id, yes: true },
          { apiKey: "ak_test" },
        );

        expect(result.exit).toStrictEqual(Exit.succeed(undefined));
        expect(commandLines(result.spawned)).toEqual([]);
        expect(world.read(".env")).toBe("CLERK_PUBLISHABLE_KEY=pk_test_linked\n");
      }),
    );

    it.effect.each<[InitOptions, string]>([
      [{ dryRun: true }, "--dry-run needs Xcode on macOS."],
      [{ xcodeTarget: "MyApp" }, "--xcode-target needs Xcode on macOS."],
      [{ dryRun: true, json: true }, "--dry-run, --json need Xcode on macOS."],
    ])("%o fails before anything else", ([options, message]) =>
      Effect.gen(function* () {
        const { world } = yield* setup;
        world.write({ "MyApp.xcodeproj/project.pbxproj": "// !$*UTF8*$!\n" });

        const result = yield* runInit(world, options);

        expect(result.error?.message.startsWith(message)).toBe(true);
        expect(commandLines(result.spawned)).toEqual([]);
      }),
    );
  });
});

describe("clerk init --starter for a new iOS or macOS app", () => {
  const PAID = { id: "COMPANY001", name: "Acme", personal: false };
  const STARTER_DIR = join(PROJECT, "MyApp");
  const CONTINUATION = "cd MyApp && clerk init --app <app_id> --json --app-id-prefix COMPANY001";
  const REPOSITORY_PROFILE = { ...LINKED_PROFILE, appId: "app_A", appName: "Web" };

  /**
   * {@link setup}, with whether anything was written for the new app, an Apple starter's
   * Mac and Platform API, and the log's stderr without color.
   */
  const setupStarter = Effect.gen(function* () {
    const world = yield* setup;
    const { project, captured } = world;

    /** Whether anything was written for the new app. */
    const written = () =>
      Object.keys(project.files).some((path) => path.startsWith(`${STARTER_DIR}/`));

    /**
     * A Mac with Xcode 27 whose settings list one paid team and the `com.example` Organization
     * Identifier, so the starter writes `MyApp` as com.example.MyApp on COMPANY001. Native setup
     * then runs against the Platform API's native fakes, with `xcodebuild` reporting the build
     * settings the new project declares.
     */
    const appleStarter = Effect.fnUntraced(function* () {
      // The fake FileSystem's makeDirectory records nothing, so the folder the starter creates
      // appears to SafeFiles when the starter first resolves it to write its files.
      project.onCall = (call) => {
        if (call.method === "realPath" && call.path === STARTER_DIR && !written())
          project.mkdir(call.path);
      };
      // The Platform API's native endpoints and their state, from a fixture of their own.
      const f = yield* Effect.promise(() =>
        capabilityFixture("ios", false, nativeProject("/elsewhere")),
      );
      f.dependencies.api.listApplications = async () => [APP];
      const xcodebuild: CommandRunner = async (command, root) => {
        const projectPath = join(root, command[command.indexOf("-project") + 1]!);
        const configuration = command[command.indexOf("-configuration") + 1];
        const objects = parsePbxproj(project.files[join(projectPath, "project.pbxproj")] ?? "")
          .objects as Record<
          string,
          { isa?: string; name?: string; buildSettings?: Record<string, string> }
        >;
        // The project's settings for the configuration, then the app target's over them.
        const settings = Object.assign(
          {},
          ...Object.values(objects)
            .filter(
              (object) => object.isa === "XCBuildConfiguration" && object.name === configuration,
            )
            .sort(
              (a, b) =>
                Number("PRODUCT_BUNDLE_IDENTIFIER" in a.buildSettings!) -
                Number("PRODUCT_BUNDLE_IDENTIFIER" in b.buildSettings!),
            )
            .map((object) => object.buildSettings),
        ) as Record<string, string>;
        return JSON.stringify([
          {
            target: "MyApp",
            buildSettings: {
              ...settings,
              TARGET_NAME: "MyApp",
              SRCROOT: dirname(projectPath),
              CONFIGURATION: configuration,
              PLATFORM_NAME: settings.SDKROOT === "macosx" ? "macosx" : "iphoneos",
              PROJECT_FILE_PATH: projectPath,
              PRODUCT_TYPE: "com.apple.product-type.application",
              CODE_SIGN_ENTITLEMENTS: settings.CODE_SIGN_ENTITLEMENTS ?? "",
            },
          },
        ]);
      };
      const dependencies = { ...f.dependencies, project, run: xcodebuild };
      const xcodeSettings = ({ command, args }: SpawnedCommand): ProcessResult | undefined => {
        if (command === "defaults") return { stdout: "<plist/>" };
        if (command !== "plutil") return undefined;
        if (args[1] === "IDEProvisioningTeamByIdentifier")
          return {
            stdout: JSON.stringify({
              account: [{ teamID: PAID.id, teamName: PAID.name, isFreeProvisioningTeam: false }],
            }),
          };
        if (args[1] === "IDETemplateOptions.bundleIdentifierPrefix")
          return { stdout: "com.example" };
        return { exitCode: 1, stderr: `Could not extract value for ${args[1]}` };
      };
      const native = (scenario: InitScenario = {}): InitScenario => ({
        xcode: true,
        ...scenario,
        spawn: async (command, files) =>
          (await scenario.spawn?.(command, files)) ??
          xcodeSettings(command) ??
          nativeProcesses(dependencies)(command),
        respond: async (request) =>
          (await scenario.respond?.(request)) ?? nativeResponses(dependencies)(request),
      });
      return { ...f, native };
    });

    const err = () => Bun.stripANSI(captured.err);

    return { ...world, written, appleStarter, err };
  });

  const agent = { mode: "agent", session: "valid" } as const;

  /** An agent in a Git repository at the project, linked to app_A through its Git directory. */
  const inLinkedRepository = (): InitScenario => ({
    ...agent,
    profiles: { [join(PROJECT, ".git")]: REPOSITORY_PROFILE },
    spawn: async ({ command, args }) =>
      command === "git" && args[0] === "rev-parse"
        ? { stdout: `${PROJECT}\n${join(PROJECT, ".git")}\n` }
        : undefined,
  });

  it.effect("sets up the new app with its team, reading the Bundle ID back from Xcode", () =>
    Effect.gen(function* () {
      const { world, read, appleStarter } = yield* setupStarter;
      const f = yield* appleStarter();

      const result = yield* runInit(
        world,
        { starter: true, framework: "ios", name: "MyApp", app: APP.application_id, yes: true },
        f.native({ apiKey: "ak_test" }),
      );

      expect(result.exit).toStrictEqual(Exit.succeed(undefined));
      expect(f.state.apps).toMatchObject([
        { bundle_id: "com.example.MyApp", app_id_prefix: "COMPANY001" },
      ]);
      expect(read("MyApp/MyApp.xcodeproj/project.pbxproj")).toContain("clerk-ios");
      // The starter settled the identity, so setup asks nothing more.
      expect(result.prompted).toEqual([]);
    }),
  );

  it.effect("keeps an explicit --app-id-prefix over the team", () =>
    Effect.gen(function* () {
      const { world, appleStarter } = yield* setupStarter;
      const f = yield* appleStarter();

      const result = yield* runInit(
        world,
        {
          starter: true,
          framework: "ios",
          name: "MyApp",
          app: APP.application_id,
          appIdPrefix: "LEGACY0001",
          yes: true,
        },
        f.native({ apiKey: "ak_test" }),
      );

      expect(result.exit).toStrictEqual(Exit.succeed(undefined));
      expect(f.state.apps).toMatchObject([
        { bundle_id: "com.example.MyApp", app_id_prefix: "LEGACY0001" },
      ]);
    }),
  );

  it.effect("passes Apple answers and the macOS platform to the starter", () =>
    Effect.gen(function* () {
      const { world, read, appleStarter } = yield* setupStarter;
      const f = yield* appleStarter();

      const result = yield* runInit(
        world,
        {
          starter: true,
          framework: "macos",
          name: "MyApp",
          bundleId: "com.acme.Mac",
          teamId: "COMPANY001",
        },
        f.native(agent),
      );

      expect(result.exit).toStrictEqual(Exit.succeed(undefined));
      const pbxproj = read("MyApp/MyApp.xcodeproj/project.pbxproj");
      expect(pbxproj).toContain("SDKROOT = macosx;");
      expect(pbxproj).toContain("PRODUCT_BUNDLE_IDENTIFIER = com.acme.Mac;");
      expect(pbxproj).toContain("DEVELOPMENT_TEAM = COMPANY001;");
    }),
  );

  it.effect("an agent without an app is told to finish setup inside the new app", () =>
    Effect.gen(function* () {
      const { world, appleStarter, err } = yield* setupStarter;
      const f = yield* appleStarter();

      const result = yield* runInit(
        world,
        { starter: true, framework: "ios", name: "MyApp" },
        f.native(agent),
      );

      expect(result.exit).toStrictEqual(Exit.succeed(undefined));
      expect(f.state.events).toEqual([]);
      expect(err()).toContain("cd MyApp");
      expect(err()).toContain("clerk init --app <app_id> --json");
    }),
  );

  it.effect.each<{ name: string; options: InitOptions; command: string }>([
    {
      name: "explicit options",
      options: { appleSdk: "core", appIdPrefix: "LEGACY0001", signInWithApple: true },
      command:
        "cd MyApp && clerk init --app <app_id> --json --apple-sdk core --app-id-prefix LEGACY0001 --sign-in-with-apple",
    },
    {
      name: "the starter's team as the App ID Prefix",
      options: { prebuiltAuthUi: true },
      command:
        "cd MyApp && clerk init --app <app_id> --json --app-id-prefix COMPANY001 --prebuilt-auth-ui",
    },
    {
      name: "no Bundle ID or team, which the new project already holds",
      options: { bundleId: "com.example.MyApp", teamId: "COMPANY001" },
      command: CONTINUATION,
    },
  ])("an agent's continuation carries $name", ({ options, command }) =>
    Effect.gen(function* () {
      const { world, appleStarter, err } = yield* setupStarter;
      const f = yield* appleStarter();

      const result = yield* runInit(
        world,
        { starter: true, framework: "ios", name: "MyApp", ...options },
        f.native(agent),
      );

      expect(result.exit).toStrictEqual(Exit.succeed(undefined));
      expect(f.state.events).toEqual([]);
      // Every place that names the next command names the same one, starting in the new app.
      expect(err()).toContain(`Then run \`${command}\``);
      expect(err().match(/(?:cd \S+ && )?clerk init --app <app_id>[^\n`]*/g)).toEqual([
        command,
        command,
        command,
      ]);
    }),
  );

  it.effect.each<[InitOptions, string]>([
    [{ xcodeProject: "Other.xcodeproj" }, "--xcode-project selects an existing Xcode project"],
    [{ xcodeTarget: "Foo" }, "--xcode-target selects an existing Xcode project"],
    [
      { xcodeTarget: "Foo", xcodeConfiguration: "Debug" },
      "--xcode-target, --xcode-configuration select an existing Xcode project",
    ],
  ])("rejects %o with --starter before creating anything", ([options, message]) =>
    Effect.gen(function* () {
      const { world, written, appleStarter } = yield* setupStarter;
      const f = yield* appleStarter();

      const result = yield* runInit(
        world,
        { starter: true, framework: "ios", name: "MyApp", ...options },
        f.native(agent),
      );

      expect(result.error?.message).toContain(message);
      expect(written()).toBe(false);
    }),
  );

  it.effect.each<[InitOptions, string]>([
    [{ accountless: true }, "--accountless"],
    [{ template: "native" }, "--template"],
    [{ fresh: true }, "--fresh"],
  ])("rejects %o for a new iOS app before the link checks", ([options, flag]) =>
    Effect.gen(function* () {
      const { world, written, appleStarter } = yield* setupStarter;
      const f = yield* appleStarter();

      // Linked elsewhere: the link advice (--app, --create-app) would contradict the flag.
      const result = yield* runInit(
        world,
        { starter: true, framework: "ios", name: "MyApp", ...options },
        f.native(inLinkedRepository()),
      );

      expect(result.error?.message).toBe(
        `${flag} applies only to accountless web setup; iOS, macOS, and Android apps link a Clerk application instead.`,
      );
      expect(result.spawned).toEqual([]);
      expect(written()).toBe(false);
    }),
  );

  it.effect("without Xcode, the starter's own error explains it, not the existing-app advice", () =>
    Effect.gen(function* () {
      const { world, written, appleStarter } = yield* setupStarter;
      const f = yield* appleStarter();

      const result = yield* runInit(
        world,
        { starter: true, framework: "ios", name: "MyApp", teamId: "COMPANY001" },
        f.native({ ...agent, xcode: false }),
      );

      expect(result.error?.message).toBe(
        "A new iOS or macOS app needs Xcode on macOS. Install Xcode, then run clerk init --starter again.",
      );
      expect(written()).toBe(false);
    }),
  );

  it.effect("--json passes on to the starter and reports a missing answer as input-required", () =>
    Effect.gen(function* () {
      const { captured, world, written, appleStarter } = yield* setupStarter;
      const f = yield* appleStarter();

      const result = yield* runInit(
        world,
        { starter: true, framework: "ios", json: true },
        f.native(agent),
      );

      expect(result.error?.message).toContain("--name is required");
      expect(JSON.parse(captured.out)).toEqual({
        status: "input-required",
        appIntegrationComplete: false,
        input: {
          field: "name",
          flag: "--name",
          question: "What would you like to name your app?",
          issue: "--name is required for a new app with --json.",
          suggestion: "MyClerkApp",
        },
      });
      expect(written()).toBe(false);
    }),
  );

  it.effect.each<{ flag: string; options: InitOptions; input: Record<string, unknown> }>([
    {
      flag: "--name",
      options: { name: "my-app" },
      input: {
        field: "name",
        question: "What would you like to name your app?",
        issue:
          'Invalid --name "my-app": App name must start with a letter and use only letters, numbers, and underscores, like MyApp.',
      },
    },
    {
      flag: "--bundle-id",
      options: { name: "MyApp", bundleId: "myapp" },
      input: {
        field: "bundleId",
        question: "What Bundle ID should your app use?",
        issue:
          'Invalid --bundle-id "myapp": Enter a reverse-DNS Bundle ID of up to 255 characters, like com.example.MyApp.',
      },
    },
    {
      flag: "--team-id",
      options: { name: "MyApp", teamId: "nope" },
      input: {
        field: "teamId",
        question: "Which Apple Developer team should sign your app?",
        issue:
          'Invalid --team-id "nope": use the 10-character Team ID from Xcode › Settings › Accounts.',
        choices: [PAID],
      },
    },
  ])("--json reports an invalid $flag as input-required", ({ flag, options, input }) =>
    Effect.gen(function* () {
      const { captured, world, written, appleStarter } = yield* setupStarter;
      const f = yield* appleStarter();

      const result = yield* runInit(
        world,
        { starter: true, framework: "ios", json: true, ...options },
        f.native(agent),
      );

      expect(result.error).toMatchObject({ message: input.issue, exitCode: 2 });
      expect(JSON.parse(captured.out)).toEqual({
        status: "input-required",
        appIntegrationComplete: false,
        input: { ...input, flag },
      });
      expect(written()).toBe(false);
    }),
  );

  it.effect("an agent's JSON without an app names the new app and how to finish it", () =>
    Effect.gen(function* () {
      const { captured, world, written, appleStarter } = yield* setupStarter;
      const f = yield* appleStarter();

      const result = yield* runInit(
        world,
        { starter: true, framework: "ios", json: true, name: "MyApp" },
        f.native(agent),
      );

      // With nothing to inherit, the app is written and an application is asked for after.
      expect(result.exit).toStrictEqual(Exit.succeed(undefined));
      expect(written()).toBe(true);
      expect(f.state.events).toEqual([]);
      expect(JSON.parse(captured.out)).toMatchObject({
        status: "application-required",
        starter: {
          projectName: "MyApp",
          platform: "ios",
          projectDir: STARTER_DIR,
          continuation: CONTINUATION,
        },
        next: [expect.any(String), expect.stringContaining(CONTINUATION)],
      });
    }),
  );

  it.effect.each<{ name: string; options: InitOptions; continuation: string }>([
    {
      name: "with --app, native setup gets the continuation for that app",
      options: {},
      continuation: `cd MyApp && clerk init --app ${APP.application_id} --json --app-id-prefix COMPANY001`,
    },
    {
      name: "an agent's continuation keeps --relink",
      options: { relink: true },
      continuation: `cd MyApp && clerk init --app ${APP.application_id} --json --relink --app-id-prefix COMPANY001`,
    },
  ])("$name", ({ options, continuation }) =>
    Effect.gen(function* () {
      const { captured, world, appleStarter } = yield* setupStarter;
      const f = yield* appleStarter();

      const result = yield* runInit(
        world,
        {
          starter: true,
          framework: "ios",
          json: true,
          name: "MyApp",
          app: APP.application_id,
          ...options,
        },
        f.native(agent),
      );

      expect(result.exit).toStrictEqual(Exit.succeed(undefined));
      expect(JSON.parse(captured.out)).toMatchObject({
        starter: { projectName: "MyApp", projectDir: STARTER_DIR, continuation },
      });
    }),
  );

  it.effect("a failed link after writing the app reports where it is and how to finish", () =>
    Effect.gen(function* () {
      const { captured, world, written, appleStarter } = yield* setupStarter;
      const f = yield* appleStarter();

      const result = yield* runInit(
        world,
        { starter: true, framework: "ios", json: true, name: "MyApp", app: "app_new" },
        f.native({
          ...agent,
          // The link's read of the application fails once the new app is on disk.
          respond: async (request) =>
            written() && new URL(request.url).pathname === "/v1/platform/applications/app_new"
              ? new Response("unavailable", { status: 503 })
              : undefined,
        }),
      );

      expect(written()).toBe(true);
      expect(result.error).toBeDefined();
      expect(JSON.parse(captured.out)).toMatchObject({
        status: "setup-interrupted",
        error: result.error!.message,
        starter: {
          projectName: "MyApp",
          continuation: "cd MyApp && clerk init --app app_new --json --app-id-prefix COMPANY001",
        },
        next: [expect.stringContaining("Don't run --starter again")],
      });
    }),
  );

  it.effect("a link that throws after writing the app reports where it is and how to finish", () =>
    Effect.gen(function* () {
      const { captured, world, written, appleStarter } = yield* setupStarter;
      const f = yield* appleStarter();
      const files = world.platformFiles();
      const configPath = join(world.configDir, "config.json");

      const result = yield* runInit(
        {
          ...world,
          platformFiles: () => ({
            ...files,
            fileSystem: {
              ...files.fileSystem!,
              // Saving the link breaks once the new app is on disk.
              rename: (from, to) =>
                to === configPath && written()
                  ? Effect.die(new Error("config unwritable"))
                  : files.fileSystem!.rename(from, to),
            },
          }),
        },
        { starter: true, framework: "ios", json: true, name: "MyApp", app: "app_new" },
        f.native(agent),
      );

      expect(written()).toBe(true);
      expect(Exit.isFailure(result.exit)).toBe(true);
      expect(JSON.parse(captured.out)).toMatchObject({
        status: "setup-interrupted",
        error: "config unwritable",
        starter: {
          projectName: "MyApp",
          continuation: "cd MyApp && clerk init --app app_new --json --app-id-prefix COMPANY001",
        },
        next: [expect.stringContaining("Don't run --starter again")],
      });
    }),
  );

  it.effect("stops before writing a new app that would relink its repository", () =>
    Effect.gen(function* () {
      const { world, written, appleStarter } = yield* setupStarter;
      const f = yield* appleStarter();

      const result = yield* runInit(
        world,
        { starter: true, framework: "ios", name: "MyApp", app: "app_B" },
        f.native(inLinkedRepository()),
      );

      expect(result.error?.message).toBe(
        `${PROJECT} is linked to Web (app_A). Linking a new app here to app_B switches every Clerk CLI command in ${PROJECT} to app_B. Rerun with --relink to switch it, pass --app app_A to share its application, or create the new app outside this repository.`,
      );
      expect(written()).toBe(false);
    }),
  );

  describe("in a folder linked elsewhere, the starter's own answers come first", () => {
    it.effect.each([
      {
        name: "an invalid name",
        starterName: "Swift",
        issue:
          'Invalid --name "Swift": Swift is a module the app imports. Pick a different name, like MyApp.',
      },
      {
        name: "an existing folder",
        starterName: "MyApp",
        issue: "Directory 'MyApp' already exists. Pick a different name or remove it first.",
      },
    ])("$name is asked about, not the link", ({ starterName, issue }) =>
      Effect.gen(function* () {
        const { captured, project, world, appleStarter } = yield* setupStarter;
        const f = yield* appleStarter();
        project.files[join(STARTER_DIR, "keep.txt")] = "mine";

        const result = yield* runInit(
          world,
          { starter: true, framework: "ios", json: true, name: starterName, app: "app_B" },
          f.native(inLinkedRepository()),
        );

        expect(result.error?.message).toBe(issue);
        const status = JSON.parse(captured.out);
        expect(status).toMatchObject({ status: "input-required", input: { field: "name", issue } });
        expect(status.link).toBeUndefined();
      }),
    );

    it.effect.each<{ name: string; options: InitOptions; flag: string }>([
      { name: "with --app", options: { app: "app_B" }, flag: "--relink" },
      { name: "without --app", options: {}, flag: "--app" },
    ])("$name, valid answers still ask about the link before writing", ({ options, flag }) =>
      Effect.gen(function* () {
        const { captured, world, written, appleStarter } = yield* setupStarter;
        const f = yield* appleStarter();

        const result = yield* runInit(
          world,
          { starter: true, framework: "ios", json: true, name: "MyApp", ...options },
          f.native(inLinkedRepository()),
        );

        expect(result.error?.message).toContain(flag);
        expect(JSON.parse(captured.out)).toMatchObject({
          status: "input-required",
          link: { flag },
        });
        expect(written()).toBe(false);
      }),
    );
  });

  describe("an agent's new app with no application chosen", () => {
    it.effect("stops before writing instead of using the link it would inherit", () =>
      Effect.gen(function* () {
        const { captured, world, written, appleStarter } = yield* setupStarter;
        const f = yield* appleStarter();
        const parent = dirname(PROJECT);

        const result = yield* runInit(
          world,
          { starter: true, framework: "ios", json: true, name: "MyApp" },
          f.native({
            ...agent,
            profiles: { [parent]: { ...LINKED_PROFILE, appId: "app_P", appName: "Parent" } },
          }),
        );

        expect(result.error?.message).toBe(
          `${parent} is linked to Parent (app_P), so a new app here would use it too. Choose the new app's application: pass --app app_P to share it, or --app with another application (\`clerk apps create\` makes a new one).`,
        );
        expect(JSON.parse(captured.out)).toMatchObject({
          status: "input-required",
          link: {
            flag: "--app",
            question: "Should the new app use Parent (app_P), or another application?",
            current: { appId: "app_P", appName: "Parent" },
          },
        });
        expect(written()).toBe(false);
      }),
    );

    it.effect("stops for a link left at the new app's own folder", () =>
      Effect.gen(function* () {
        const { captured, world, written, appleStarter } = yield* setupStarter;
        const f = yield* appleStarter();

        const result = yield* runInit(
          world,
          { starter: true, framework: "ios", json: true, name: "MyApp" },
          f.native({
            ...agent,
            profiles: { [STARTER_DIR]: { ...LINKED_PROFILE, appId: "app_OLD", appName: "Old" } },
          }),
        );

        expect(
          result.error?.message.startsWith(
            `${STARTER_DIR} is linked to Old (app_OLD), so a new app here would use it too.`,
          ),
        ).toBe(true);
        expect(JSON.parse(captured.out)).toMatchObject({
          status: "input-required",
          link: { flag: "--app", current: { appId: "app_OLD" }, scope: STARTER_DIR },
        });
        expect(written()).toBe(false);
        // Git isn't asked about a folder that doesn't exist yet.
        expect(result.spawned.filter((c) => c.command === "git" && c.cwd === STARTER_DIR)).toEqual(
          [],
        );
      }),
    );
  });

  describe("detecting the new app fails after it's written", () => {
    /** The world, with listing the new app's folder ending as `fail` says. */
    function listingFails(
      world: InitWorld,
      fail: (path: string) => Effect.Effect<never, PlatformError.PlatformError>,
    ): InitWorld {
      const files = world.platformFiles();
      return {
        ...world,
        platformFiles: () => ({
          ...files,
          fileSystem: {
            ...files.fileSystem!,
            readDirectory: (path, options) =>
              path === STARTER_DIR ? fail(path) : files.fileSystem!.readDirectory(path, options),
          },
        }),
      };
    }

    /** The world, with the new app's folder unlistable, so no framework is detected in it. */
    const unlistable = (world: InitWorld) =>
      listingFails(world, (path) =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "FileSystem",
            method: "readDirectory",
            pathOrDescriptor: path,
          }),
        ),
      );

    it.effect("when it throws, says where the app is and how to finish it", () =>
      Effect.gen(function* () {
        const { captured, world, written, appleStarter } = yield* setupStarter;
        const f = yield* appleStarter();

        const result = yield* runInit(
          listingFails(world, () => Effect.die(new Error("project.pbxproj unreadable"))),
          { starter: true, framework: "ios", json: true, name: "MyApp" },
          f.native(agent),
        );

        expect(written()).toBe(true);
        expect(Exit.isFailure(result.exit)).toBe(true);
        expect(JSON.parse(captured.out)).toMatchObject({
          status: "setup-interrupted",
          error: "project.pbxproj unreadable",
          starter: { projectName: "MyApp", projectDir: STARTER_DIR, continuation: CONTINUATION },
          next: [expect.stringContaining("Don't run --starter again")],
        });
      }),
    );

    it.effect("when it finds no framework, says where the app is and how to finish it", () =>
      Effect.gen(function* () {
        const { captured, world, written, appleStarter } = yield* setupStarter;
        const f = yield* appleStarter();

        const result = yield* runInit(
          unlistable(world),
          { starter: true, framework: "ios", json: true, name: "MyApp" },
          f.native(agent),
        );

        const message = "Project generation did not produce a detectable framework.";
        expect(written()).toBe(true);
        expect(result.error?.message).toBe(message);
        expect(JSON.parse(captured.out)).toMatchObject({
          status: "setup-interrupted",
          error: message,
          starter: { projectName: "MyApp", projectDir: STARTER_DIR, continuation: CONTINUATION },
          next: [expect.stringContaining("Don't run --starter again")],
        });
      }),
    );

    it.effect("without --json, the original error comes through alone", () =>
      Effect.gen(function* () {
        const { captured, world, appleStarter } = yield* setupStarter;
        const f = yield* appleStarter();

        const result = yield* runInit(
          unlistable(world),
          { starter: true, framework: "ios", name: "MyApp" },
          f.native(agent),
        );

        expect(result.error?.message).toBe(
          "Project generation did not produce a detectable framework.",
        );
        expect(captured.out).toBe("");
      }),
    );
  });
});
