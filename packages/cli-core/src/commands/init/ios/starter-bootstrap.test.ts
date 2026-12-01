import { describe, expect, it } from "@effect/vitest";
import { basename, dirname, join } from "node:path";
import { Effect } from "effect";
import { ERROR_CODE } from "../../../startup/errors.ts";
import { NativeStarterInputError, UsageError } from "../../../lib/errors.ts";
import { failureOf, type ProcessResult, type SpawnedCommand } from "../../../test/lib/platform.ts";
import { captureLog } from "../../../test/lib/effect.ts";
import { describeStarterInput } from "../native/starter-input.ts";
import {
  runNativeEffect,
  runNativeExitEffect,
  type NativeScenario,
} from "./native-platform-test-helpers.ts";
import { nativeProject } from "./native-project-test-helpers.ts";
import { promptAppleStarter, type AppleStarterOptions } from "./starter-bootstrap.ts";
import type { AppleTeam } from "./teams.ts";

const PAID = { id: "COMPANY001", name: "Acme", personal: false };
const OTHER_PAID = { id: "COMPANY002", name: "Globex", personal: false };
const PERSONAL = { id: "PERSONAL01", name: "Sean Perez", personal: true };

/** What Xcode answers: its settings, and `xcodebuild -version` per developer directory. */
interface XcodeState {
  teams: AppleTeam[];
  bundleIdentifierPrefix?: string;
  /** The selected Xcode's `xcodebuild -version`. */
  selected: ProcessResult;
  /** What the first `xcodebuild -version`, the starter's runnability check, answers instead. */
  selectedFailure?: string;
  /** Other installed Xcodes, by developer directory. */
  installed: Record<string, ProcessResult>;
}

/**
 * A fresh project in the working directory, an Xcode that runs and is new enough, and the
 * helpers that script Xcode, run the starter there, and read what it wrote.
 */
function makeWorld() {
  const project = nativeProject();
  const cwd = project.root;
  const xcode: XcodeState = {
    teams: [],
    selected: { stdout: "Xcode 27.0\nBuild version 27A1\n" },
    installed: {},
  };
  // The fake FileSystem's makeDirectory records nothing, so the folder the starter creates
  // appears to SafeFiles when the starter first resolves it to write its files.
  project.onCall = (call) => {
    if (call.method === "realPath" && dirname(call.path) === cwd && !written(basename(call.path)))
      project.mkdir(call.path);
  };

  function xcodeDefaults(state: Pick<XcodeState, "teams" | "bundleIdentifierPrefix">) {
    Object.assign(xcode, state);
  }

  /** Installs an Xcode at `developerDir` answering `version`, listed under /Applications. */
  function install(developerDir: string, version: ProcessResult) {
    xcode.installed[developerDir] = version;
    project.files[join(developerDir, "usr/bin/xcodebuild")] = "";
  }

  /** `xcodebuild -version` per developer directory, and Xcode's settings through `defaults` and `plutil`. */
  async function processes({ command, args, env }: SpawnedCommand): Promise<ProcessResult> {
    if (command === "xcodebuild" && args[0] === "-version") {
      const developerDir = env?.DEVELOPER_DIR;
      if (developerDir)
        return xcode.installed[developerDir] ?? { exitCode: 1, stderr: "no Xcode here" };
      const failure = xcode.selectedFailure;
      xcode.selectedFailure = undefined;
      return failure === undefined ? xcode.selected : { exitCode: 1, stderr: failure };
    }
    if (command === "defaults") return { stdout: "<plist/>" };
    if (command === "plutil") {
      const key = args[1];
      if (key === "IDEProvisioningTeamByIdentifier")
        return {
          stdout: JSON.stringify({
            account: xcode.teams.map((team) => ({
              teamID: team.id,
              teamName: team.name,
              isFreeProvisioningTeam: team.personal,
            })),
          }),
        };
      if (key === "IDETemplateOptions.bundleIdentifierPrefix" && xcode.bundleIdentifierPrefix)
        return { stdout: xcode.bundleIdentifierPrefix };
      return { exitCode: 1, stderr: `Could not extract value for ${key}` };
    }
    return { exitCode: 1, stderr: `${command} is not scripted` };
  }

  const starter = <E = never>(
    options: Partial<AppleStarterOptions<E>>,
    platform: "ios" | "macos" = "ios",
  ) => promptAppleStarter(cwd, platform, { skipConfirm: true, ...options });

  const run = <E = never>(
    options: Partial<AppleStarterOptions<E>>,
    platform: "ios" | "macos" = "ios",
    scenario: NativeScenario = {},
  ) => runNativeEffect(starter(options, platform), { project }, { processes, ...scenario });

  /** The run's failure, and what the CLI reports for it. */
  const failure = Effect.fnUntraced(function* <E = never>(
    options: Partial<AppleStarterOptions<E>>,
    platform: "ios" | "macos" = "ios",
    scenario: NativeScenario = {},
  ) {
    const { exit, error } = yield* runNativeExitEffect(
      starter(options, platform),
      { project },
      { processes, ...scenario },
    );
    expect(exit._tag).toBe("Failure");
    return { error: failureOf(exit), reported: error! };
  });

  /** Whether anything was written under `directory` in the working directory. */
  const written = (directory: string) =>
    Object.keys(project.files).some((path) => path.startsWith(`${join(cwd, directory)}/`));

  const read = (path: string) => project.files[join(cwd, path)] ?? "";

  /** Make `directory` exist in the working directory. */
  function makeDirectory(directory: string) {
    project.files[join(cwd, directory, "keep.txt")] = "mine";
  }

  return {
    cwd,
    xcode,
    xcodeDefaults,
    install,
    starter,
    run,
    failure,
    written,
    read,
    makeDirectory,
  };
}

type World = ReturnType<typeof makeWorld>;

/** {@link makeWorld}, with the run's log captured. */
const setup = Effect.gen(function* () {
  const captured = yield* captureLog;
  return { captured, ...makeWorld() };
});

describe("promptAppleStarter", () => {
  it.effect("writes the project with the flags' identity", () =>
    Effect.gen(function* () {
      const { cwd, xcodeDefaults, run, read } = yield* setup;
      xcodeDefaults({ teams: [PAID] });
      const result = yield* run({
        name: "MyApp",
        bundleId: "com.example.MyApp",
        teamId: "COMPANY001",
      });
      expect(result).toEqual({
        projectDir: join(cwd, "MyApp"),
        projectName: "MyApp",
        apple: {
          platform: "ios",
          bundleIdentifier: "com.example.MyApp",
          teamId: "COMPANY001",
          personalTeam: false,
        },
      });
      const pbxproj = read("MyApp/MyApp.xcodeproj/project.pbxproj");
      expect(pbxproj).toContain("DEVELOPMENT_TEAM = COMPANY001;");
      expect(pbxproj).toContain("PRODUCT_BUNDLE_IDENTIFIER = com.example.MyApp;");
    }),
  );

  it.effect("defaults the name and the Bundle ID from Xcode's Organization Identifier", () =>
    Effect.gen(function* () {
      const { xcodeDefaults, run } = yield* setup;
      xcodeDefaults({ teams: [PAID], bundleIdentifierPrefix: "com.acme" });
      const result = yield* run({});
      expect(result.projectName).toBe("MyClerkApp");
      expect(result.apple.bundleIdentifier).toBe("com.acme.MyClerkApp");
    }),
  );

  it.effect("turns underscores in --name into hyphens for the default Bundle ID", () =>
    Effect.gen(function* () {
      const { xcodeDefaults, run, read } = yield* setup;
      xcodeDefaults({ teams: [PAID], bundleIdentifierPrefix: "com.acme" });
      const result = yield* run({ name: "My_App" });
      expect(result.apple.bundleIdentifier).toBe("com.acme.My-App");
      expect(read("My_App/My_App.xcodeproj/project.pbxproj")).toContain(
        'PRODUCT_BUNDLE_IDENTIFIER = "com.acme.My-App";',
      );
    }),
  );

  it.effect("asks for --bundle-id when Xcode's Organization Identifier isn't a valid prefix", () =>
    Effect.gen(function* () {
      const { xcodeDefaults, failure, written } = yield* setup;
      xcodeDefaults({ teams: [PAID], bundleIdentifierPrefix: "com.acme." });
      const { reported } = yield* failure({ name: "MyApp" });
      expect(reported).toMatchObject({
        exitCode: 2,
        message: expect.stringContaining("--bundle-id is required"),
      });
      expect(written("MyApp")).toBe(false);
    }),
  );

  it.effect.each([
    ["ios", "runs the app in the simulator"],
    ["macos", "runs the app on this Mac without Associated Domains"],
  ] as const)("explains what a Personal Team allows on %s", ([platform, note]) =>
    Effect.gen(function* () {
      const { captured, xcodeDefaults, run } = yield* setup;
      xcodeDefaults({ teams: [PERSONAL] });
      yield* run({ bundleId: "com.example.MyApp" }, platform);
      expect(captured.err).toContain(note);
    }),
  );

  it.effect("skips a default name that's taken", () =>
    Effect.gen(function* () {
      const { xcodeDefaults, run, makeDirectory } = yield* setup;
      xcodeDefaults({ teams: [PAID], bundleIdentifierPrefix: "com.acme" });
      makeDirectory("MyClerkApp");
      expect((yield* run({})).projectName).toBe("MyClerkApp2");
    }),
  );

  it.effect(
    "asks again for a typed name whose folder exists, which the prompt's listing missed",
    () =>
      Effect.gen(function* () {
        const { xcodeDefaults, run, read, makeDirectory } = yield* setup;
        xcodeDefaults({ teams: [PAID], bundleIdentifierPrefix: "com.acme" });
        makeDirectory("Taken");
        // The stand-in terminal skips the prompt's own check, as a listing that misses a folder
        // (a case-only match on a case-insensitive disk) would.
        const names = ["Taken", "Demo"];
        const asked: string[] = [];
        const result = yield* run({ skipConfirm: false, teamId: "COMPANY001" }, "ios", {
          mode: "human",
          text: async ({ message, default: suggested }) => {
            asked.push(message);
            return message === "App name:" ? names.shift()! : (suggested ?? "");
          },
        });

        expect(asked).toEqual(["App name:", "App name:", "Bundle ID:"]);
        expect(result.projectName).toBe("Demo");
        expect(read("Taken/Taken.xcodeproj/project.pbxproj")).toBe("");
      }),
  );

  it.effect("uses the only paid team when it isn't asked", () =>
    Effect.gen(function* () {
      const { xcodeDefaults, run } = yield* setup;
      xcodeDefaults({ teams: [PAID, PERSONAL] });
      expect((yield* run({ bundleId: "com.example.MyApp" })).apple.teamId).toBe("COMPANY001");
    }),
  );

  it.effect("uses a Personal Team when it's the only team", () =>
    Effect.gen(function* () {
      const { xcodeDefaults, run } = yield* setup;
      xcodeDefaults({ teams: [PERSONAL] });
      const { apple } = yield* run({ bundleId: "com.example.MyApp" });
      expect(apple).toMatchObject({ teamId: "PERSONAL01", personalTeam: true });
    }),
  );

  it.effect("marks a --team-id that Xcode lists as a Personal Team", () =>
    Effect.gen(function* () {
      const { xcodeDefaults, run } = yield* setup;
      xcodeDefaults({ teams: [PAID, PERSONAL] });
      const { apple } = yield* run({ bundleId: "com.example.MyApp", teamId: "PERSONAL01" });
      expect(apple.personalTeam).toBe(true);
    }),
  );

  it.effect("accepts a --team-id Xcode doesn't list", () =>
    Effect.gen(function* () {
      const { xcodeDefaults, run } = yield* setup;
      xcodeDefaults({ teams: [] });
      const { apple } = yield* run({ bundleId: "com.example.MyApp", teamId: "UNLISTED01" });
      expect(apple).toMatchObject({ teamId: "UNLISTED01", personalTeam: false });
    }),
  );

  it.effect("creates a macOS app", () =>
    Effect.gen(function* () {
      const { xcodeDefaults, run, read } = yield* setup;
      xcodeDefaults({ teams: [PAID] });
      const result = yield* run({ bundleId: "com.example.MyApp" }, "macos");
      expect(result.apple.platform).toBe("macos");
      expect(read("MyClerkApp/MyClerkApp.xcodeproj/project.pbxproj")).toContain(
        "SDKROOT = macosx;",
      );
    }),
  );

  it.effect.each([
    ["two paid teams", [PAID, OTHER_PAID], "Choose the Apple Developer team with --team-id"],
    ["no team", [], "No Apple Developer team found in Xcode"],
  ] as const)("asks for --team-id with %s", ([, list, message]) =>
    Effect.gen(function* () {
      const { xcodeDefaults, failure, written } = yield* setup;
      xcodeDefaults({ teams: [...list] });
      const { reported } = yield* failure({ bundleId: "com.example.MyApp" });
      expect(reported).toMatchObject({ exitCode: 2, message: expect.stringContaining(message) });
      expect(written("MyClerkApp")).toBe(false);
    }),
  );

  it.effect("asks for --bundle-id when Xcode has no Organization Identifier", () =>
    Effect.gen(function* () {
      const { xcodeDefaults, failure } = yield* setup;
      xcodeDefaults({ teams: [PAID] });
      const { reported } = yield* failure({});
      expect(reported).toMatchObject({
        exitCode: 2,
        message: expect.stringContaining("--bundle-id is required"),
      });
    }),
  );

  it.effect.each([
    ["name", { name: "my-app" }, 'Invalid --name "my-app"'],
    ["name starting with an underscore", { name: "_App" }, 'Invalid --name "_App"'],
    ["name of an imported module", { name: "ClerkKit" }, "ClerkKit is a module the app imports"],
    [
      "Bundle ID over 255 characters",
      { bundleId: `com.example.${"a".repeat(250)}` },
      "Invalid --bundle-id",
    ],
    ["Bundle ID", { bundleId: "myapp" }, 'Invalid --bundle-id "myapp"'],
    ["Team ID", { bundleId: "com.example.MyApp", teamId: "abc" }, 'Invalid --team-id "abc"'],
  ] as const)("rejects an invalid %s before writing anything", ([, options, message]) =>
    Effect.gen(function* () {
      const { xcodeDefaults, failure, written } = yield* setup;
      xcodeDefaults({ teams: [PAID] });
      const { reported } = yield* failure(options);
      expect(reported).toMatchObject({ exitCode: 2, message: expect.stringContaining(message) });
      expect(written("my-app")).toBe(false);
      expect(written("ClerkKit")).toBe(false);
      expect(written("MyClerkApp")).toBe(false);
    }),
  );

  it.effect("rejects Sign in with Apple on a Personal Team before writing anything", () =>
    Effect.gen(function* () {
      const { xcodeDefaults, failure, written } = yield* setup;
      xcodeDefaults({ teams: [PERSONAL] });
      const { reported } = yield* failure({ bundleId: "com.example.MyApp", signInWithApple: true });
      expect(reported).toMatchObject({
        exitCode: 2,
        message: expect.stringContaining(
          "Sign in with Apple needs a paid Apple Developer Program team",
        ),
      });
      expect(written("MyClerkApp")).toBe(false);
    }),
  );

  it.effect("refuses a name whose directory exists", () =>
    Effect.gen(function* () {
      const { xcodeDefaults, failure, makeDirectory } = yield* setup;
      xcodeDefaults({ teams: [PAID] });
      makeDirectory("MyApp");
      const { reported } = yield* failure({ name: "MyApp", bundleId: "com.example.MyApp" });
      expect(reported.message).toContain("already exists");
    }),
  );

  describe("beforeWrite", () => {
    it.effect("runs once the answers are valid, before the app is written", () =>
      Effect.gen(function* () {
        const { cwd, xcodeDefaults, run, written, read } = yield* setup;
        xcodeDefaults({ teams: [PAID] });
        let wroteFirst: boolean | undefined;
        let checked: string | undefined;
        yield* run({
          name: "MyApp",
          bundleId: "com.example.MyApp",
          beforeWrite: (projectDir) =>
            Effect.sync(() => {
              checked = projectDir;
              wroteFirst = written("MyApp");
            }),
        });
        expect(checked).toBe(join(cwd, "MyApp"));
        expect(wroteFirst).toBe(false);
        expect(read("MyApp/MyApp.xcodeproj/project.pbxproj")).not.toBe("");
      }),
    );

    it.effect("a failure from it writes nothing", () =>
      Effect.gen(function* () {
        const { xcodeDefaults, failure, written } = yield* setup;
        xcodeDefaults({ teams: [PAID] });
        const refused = new UsageError({ message: "link decision required" });
        const { error } = yield* failure({
          name: "MyApp",
          bundleId: "com.example.MyApp",
          beforeWrite: () => Effect.fail(refused),
        });
        expect(error).toBe(refused);
        expect(written("MyApp")).toBe(false);
      }),
    );

    it.effect.each([
      { name: "an invalid name", options: { name: "Swift" }, field: "name" },
      { name: "an existing folder", options: { name: "Taken" }, field: "name" },
      { name: "a missing name with --json", options: { requireName: true }, field: "name" },
      {
        name: "Sign in with Apple on a Personal Team",
        options: { name: "MyApp", signInWithApple: true, teams: [PERSONAL] },
        field: "teamId",
      },
    ])("doesn't run for $name", ({ options: { teams: listed, ...options }, field }) =>
      Effect.gen(function* () {
        const { xcodeDefaults, failure, makeDirectory } = yield* setup;
        xcodeDefaults({ teams: listed ? [...listed] : [PAID] });
        makeDirectory("Taken");
        let ran = false;
        const { error } = yield* failure({
          bundleId: "com.example.MyApp",
          ...options,
          beforeWrite: () =>
            Effect.sync(() => {
              ran = true;
            }),
        });
        expect(error).toBeInstanceOf(NativeStarterInputError);
        expect(describeStarterInput(error as NativeStarterInputError).field).toBe(field);
        expect(ran).toBe(false);
      }),
    );
  });

  // Xcode's settings list paid teams first, so the Personal Team comes last.
  it.effect("labels each team once, marking a Personal Team simulator-only", () =>
    Effect.gen(function* () {
      const { xcodeDefaults, run } = yield* setup;
      xcodeDefaults({
        teams: [PAID, { ...PERSONAL, name: "Sean Perez (Personal Team)" }, OTHER_PAID],
      });
      let labels: string[] = [];
      yield* run({ skipConfirm: false, name: "MyApp", bundleId: "com.example.MyApp" }, "ios", {
        mode: "human",
        select: async (config) => {
          labels = config.choices.map((choice) => choice.name);
          return config.choices.find((choice) => choice.name.startsWith("Acme"))!.value;
        },
      });

      expect(labels).toEqual([
        "Acme · COMPANY001",
        "Globex · COMPANY002",
        "Sean Perez (Personal Team) · PERSONAL01 · simulator only",
        "Enter a Team ID",
      ]);
    }),
  );

  it.effect.each([
    {
      name: "no Xcode 26 is installed",
      installed: undefined,
      message: "needs Xcode 26 or later. Install it",
    },
    {
      name: "an older Xcode is selected",
      installed: "/Applications/Xcode-26.app/Contents/Developer",
      message: "sudo xcode-select -s /Applications/Xcode-26.app/Contents/Developer",
    },
    {
      name: "the newer Xcode's path has a space",
      installed: "/Applications/Xcode 26.app/Contents/Developer",
      message: "sudo xcode-select -s '/Applications/Xcode 26.app/Contents/Developer'`",
    },
  ])("stops before writing when $name", ({ installed, message }) =>
    Effect.gen(function* () {
      const { xcode, xcodeDefaults, install, failure, written } = yield* setup;
      xcodeDefaults({ teams: [PAID] });
      xcode.selected = { stdout: "Xcode 25.0\nBuild version 25A1\n" };
      if (installed) install(installed, { stdout: "Xcode 26.0\nBuild version 26A1\n" });
      const { reported } = yield* failure({ name: "MyApp", bundleId: "com.example.MyApp" });
      expect(reported.message).toContain(message);
      expect(written("MyApp")).toBe(false);
    }),
  );

  it.effect("stops before writing when the selected Xcode can't run", () =>
    Effect.gen(function* () {
      const { xcode, xcodeDefaults, failure, written } = yield* setup;
      xcodeDefaults({ teams: [PAID] });
      xcode.selectedFailure = "You have not agreed to the Xcode license agreements.";
      const { reported } = yield* failure({ name: "MyApp", bundleId: "com.example.MyApp" });
      expect(reported.message).toContain("You have not agreed to the Xcode license agreements.");
      expect(written("MyApp")).toBe(false);
    }),
  );

  it.effect("leaves the Command Line Tools to the Xcode search", () =>
    Effect.gen(function* () {
      const { xcode, xcodeDefaults, run } = yield* setup;
      xcodeDefaults({ teams: [PAID] });
      xcode.selectedFailure =
        "xcode-select: error: tool 'xcodebuild' requires Xcode, but active developer directory '/Library/Developer/CommandLineTools' is a command line tools instance";
      const result = yield* run({ name: "MyApp", bundleId: "com.example.MyApp" });
      expect(result.projectName).toBe("MyApp");
    }),
  );

  it.effect("keeps the license fix for an installed Xcode", () =>
    Effect.gen(function* () {
      const { xcode, xcodeDefaults, install, failure, written } = yield* setup;
      xcodeDefaults({ teams: [PAID] });
      xcode.selected = { stdout: "Xcode 25.0\nBuild version 25A1\n" };
      install("/Applications/Xcode.app/Contents/Developer", {
        exitCode: 69,
        stderr: "You have not agreed to the Xcode license agreements.",
      });
      const { reported } = yield* failure({ name: "MyApp", bundleId: "com.example.MyApp" });
      expect(reported).toMatchObject({
        code: ERROR_CODE.IOS_SETUP_BLOCKED,
        message: expect.stringContaining("/Applications/Xcode.app needs its license accepted."),
      });
      expect(written("MyApp")).toBe(false);
    }),
  );

  it.effect("needs Xcode", () =>
    Effect.gen(function* () {
      const { failure } = yield* setup;
      const { reported } = yield* failure({ name: "MyApp" }, "ios", { xcode: false });
      expect(reported.message).toContain("needs Xcode on macOS");
    }),
  );

  describe("answers only the user can give", () => {
    /** What the starter asks for when `failure`, a world's runner, can't answer it. */
    const inputRequired = Effect.fnUntraced(function* (
      failure: World["failure"],
      options: Partial<AppleStarterOptions>,
    ) {
      const { error } = yield* failure(options);
      expect(error).toBeInstanceOf(NativeStarterInputError);
      return describeStarterInput(error as NativeStarterInputError);
    });

    it.effect("with --json, asks for the name instead of defaulting it", () =>
      Effect.gen(function* () {
        const { xcodeDefaults, failure, written } = yield* setup;
        xcodeDefaults({ teams: [PAID], bundleIdentifierPrefix: "com.acme" });

        expect(yield* inputRequired(failure, { requireName: true })).toEqual({
          field: "name",
          flag: "--name",
          question: "What would you like to name your app?",
          issue: "--name is required for a new app with --json.",
          suggestion: "MyClerkApp",
        });
        expect(written("MyClerkApp")).toBe(false);
      }),
    );

    it.effect("names the --name rule a name breaks", () =>
      Effect.gen(function* () {
        const { xcodeDefaults, failure } = yield* setup;
        xcodeDefaults({ teams: [PAID] });

        expect(yield* inputRequired(failure, { name: "SwiftUI" })).toMatchObject({
          field: "name",
          issue: expect.stringContaining("SwiftUI is a module the app imports"),
        });
      }),
    );

    it.effect("an existing folder asks for another name and keeps its error code", () =>
      Effect.gen(function* () {
        const { xcodeDefaults, failure, makeDirectory } = yield* setup;
        xcodeDefaults({ teams: [PAID] });
        makeDirectory("MyApp");

        const { error, reported } = yield* failure({
          name: "MyApp",
          bundleId: "com.example.MyApp",
        });
        expect(reported).toMatchObject({ code: ERROR_CODE.PROJECT_DIR_EXISTS, exitCode: 1 });
        expect(describeStarterInput(error as NativeStarterInputError)).toMatchObject({
          field: "name",
          flag: "--name",
        });
      }),
    );

    it.effect("offers the paid teams when more than one could sign the app", () =>
      Effect.gen(function* () {
        const { xcodeDefaults, failure } = yield* setup;
        xcodeDefaults({ teams: [PAID, OTHER_PAID, PERSONAL], bundleIdentifierPrefix: "com.acme" });

        expect(yield* inputRequired(failure, { name: "MyApp" })).toMatchObject({
          field: "teamId",
          flag: "--team-id",
          question: "Which Apple Developer team should sign your app?",
          choices: [PAID, OTHER_PAID],
        });
      }),
    );

    it.effect.each([
      {
        label: "Sign in with Apple on a Personal Team",
        teamId: PERSONAL.id,
        signInWithApple: true,
        listed: [PAID, PERSONAL],
        choices: [PAID],
      },
      {
        label: "an invalid --team-id",
        teamId: "nope",
        signInWithApple: false,
        listed: [PAID, PERSONAL],
        choices: [PAID, PERSONAL],
      },
      {
        label: "an invalid --team-id with Sign in with Apple",
        teamId: "nope",
        signInWithApple: true,
        listed: [PAID, PERSONAL],
        choices: [PAID],
      },
    ])(
      "$label offers the teams that could sign it",
      ({ label: _label, listed, choices, ...options }) =>
        Effect.gen(function* () {
          const { xcodeDefaults, failure } = yield* setup;
          xcodeDefaults({ teams: [...listed] });

          expect(
            yield* inputRequired(failure, {
              name: "MyApp",
              bundleId: "com.example.MyApp",
              ...options,
            }),
          ).toMatchObject({ field: "teamId", choices });
        }),
    );

    it.effect.each([
      {
        label: "Sign in with Apple on a Personal Team",
        teamId: PERSONAL.id,
        signInWithApple: true,
        listed: [PERSONAL],
      },
      {
        label: "an invalid --team-id with Sign in with Apple",
        teamId: "nope",
        signInWithApple: true,
        listed: [PERSONAL],
      },
      { label: "no team in Xcode", teamId: undefined, signInWithApple: false, listed: [] },
    ])("$label with no team to offer leaves choices out", ({ label: _label, listed, ...options }) =>
      Effect.gen(function* () {
        const { xcodeDefaults, failure } = yield* setup;
        xcodeDefaults({ teams: [...listed] });

        const input = yield* inputRequired(failure, {
          name: "MyApp",
          bundleId: "com.example.MyApp",
          ...options,
        });
        expect(input.field).toBe("teamId");
        expect(input).not.toHaveProperty("choices");
      }),
    );

    it.effect("asks for a Bundle ID when Xcode can't suggest one", () =>
      Effect.gen(function* () {
        const { xcodeDefaults, failure } = yield* setup;
        xcodeDefaults({ teams: [PAID] });

        expect(yield* inputRequired(failure, { name: "MyApp" })).toMatchObject({
          field: "bundleId",
          flag: "--bundle-id",
        });
      }),
    );
  });
});

describe("the starter's flags answer its prompts", () => {
  /** Prompts that record their message in `asked` and refuse to be answered. */
  const unanswered = (asked: string[], mode: "human" | "agent"): NativeScenario => ({
    mode,
    text: async ({ message }) => {
      asked.push(message);
      throw new Error("unexpected prompt");
    },
    select: async ({ message }) => {
      asked.push(message);
      throw new Error("unexpected prompt");
    },
  });

  it.effect.each([
    { flag: "--name", options: {}, message: "App name:" },
    { flag: "--bundle-id", options: { name: "MyApp" }, message: "Bundle ID:" },
    {
      flag: "--team-id",
      options: { name: "MyApp", bundleId: "com.example.MyApp" },
      message: "Apple Developer team:",
    },
  ])("in agent mode without $flag, names the flag", ({ flag, options, message }) =>
    Effect.gen(function* () {
      const asked: string[] = [];
      const { xcodeDefaults, failure, written } = yield* setup;
      xcodeDefaults({ teams: [PAID, OTHER_PAID] });

      const { error } = yield* failure(
        { skipConfirm: false, ...options },
        "ios",
        unanswered(asked, "agent"),
      );

      expect(error).toStrictEqual(
        new UsageError({ message: `Cannot prompt in agent mode: "${message}". Pass ${flag}.` }),
      );
      expect(asked).toEqual([]);
      expect(written("MyApp")).toBe(false);
    }),
  );

  it.effect("valid flags answer every prompt without asking", () =>
    Effect.gen(function* () {
      const asked: string[] = [];
      const { xcodeDefaults, run } = yield* setup;
      xcodeDefaults({ teams: [PAID, OTHER_PAID] });

      const result = yield* run(
        { skipConfirm: false, name: "MyApp", bundleId: "com.example.MyApp", teamId: "COMPANY002" },
        "ios",
        unanswered(asked, "human"),
      );

      expect(asked).toEqual([]);
      expect(result).toMatchObject({
        projectName: "MyApp",
        apple: { bundleIdentifier: "com.example.MyApp", teamId: "COMPANY002", personalTeam: false },
      });
    }),
  );

  it.effect.each<{
    flag: string;
    options: Partial<AppleStarterOptions>;
    input: Record<string, unknown> & { issue: string };
  }>([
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
      flag: "--name",
      options: { name: " MyApp" },
      input: {
        field: "name",
        question: "What would you like to name your app?",
        issue:
          'Invalid --name " MyApp": App name must start with a letter and use only letters, numbers, and underscores, like MyApp.',
      },
    },
    ...[
      ["--name", "name", "What would you like to name your app?", { name: "" }],
      [
        "--bundle-id",
        "bundleId",
        "What Bundle ID should your app use?",
        { name: "MyApp", bundleId: "" },
      ],
      [
        "--team-id",
        "teamId",
        "Which Apple Developer team should sign your app?",
        { name: "MyApp", bundleId: "com.example.MyApp", teamId: "" },
      ],
    ].map(([flag, field, question, options]) => ({
      flag: flag as string,
      options: options as { name: string },
      input: {
        field,
        question,
        issue: expect.stringContaining(`Invalid ${flag as string} ""`),
        ...(field === "teamId" && { choices: [PAID, PERSONAL] }),
      },
    })),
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
      options: { name: "MyApp", bundleId: "com.example.MyApp", teamId: "nope" },
      input: {
        field: "teamId",
        question: "Which Apple Developer team should sign your app?",
        issue:
          'Invalid --team-id "nope": use the 10-character Team ID from Xcode › Settings › Accounts.',
        choices: [PAID, PERSONAL],
      },
    },
  ])(
    "an invalid $flag ($options.name) is the starter's input error, at a terminal too",
    ({ flag, options, input }) =>
      Effect.gen(function* () {
        const asked: string[] = [];
        const { xcodeDefaults, failure, written } = yield* setup;
        xcodeDefaults({ teams: [PAID, PERSONAL] });

        const { error, reported } = yield* failure(
          { skipConfirm: false, ...options },
          "ios",
          unanswered(asked, "human"),
        );

        expect(error).toBeInstanceOf(NativeStarterInputError);
        const described: object = describeStarterInput(error as NativeStarterInputError);
        expect(described).toEqual({ ...input, flag });
        expect(reported).toMatchObject({ exitCode: 2, message: input.issue });
        expect(asked).toEqual([]);
        expect(written("MyApp")).toBe(false);
      }),
  );

  it.effect("a taken --name keeps project_dir_exists at a terminal", () =>
    Effect.gen(function* () {
      const asked: string[] = [];
      const { xcodeDefaults, failure, makeDirectory } = yield* setup;
      xcodeDefaults({ teams: [PAID] });
      makeDirectory("MyApp");

      const { error, reported } = yield* failure(
        { skipConfirm: false, name: "MyApp" },
        "ios",
        unanswered(asked, "human"),
      );

      expect(reported).toMatchObject({ code: ERROR_CODE.PROJECT_DIR_EXISTS, exitCode: 1 });
      expect(describeStarterInput(error as NativeStarterInputError)).toMatchObject({
        field: "name",
        issue: "Directory 'MyApp' already exists. Pick a different name or remove it first.",
      });
      expect(asked).toEqual([]);
    }),
  );
});
