import { beforeEach, describe, expect, test } from "bun:test";
import { basename, dirname, join } from "node:path";
import { Effect } from "effect";
import { ERROR_CODE } from "../../../startup/errors.ts";
import { NativeStarterInputError, UsageError } from "../../../lib/errors.ts";
import { failureOf, type ProcessResult, type SpawnedCommand } from "../../../test/lib/platform.ts";
import { useCaptureLog } from "../../../test/lib/stubs.ts";
import { describeStarterInput } from "../native/starter-input.ts";
import { runNative, runNativeExit, type NativeScenario } from "./native-platform-test-helpers.ts";
import { nativeProject, type NativeProject } from "./native-project-test-helpers.ts";
import { promptAppleStarter, type AppleStarterOptions } from "./starter-bootstrap.ts";
import type { AppleTeam } from "./teams.ts";

const PAID = { id: "COMPANY001", name: "Acme", personal: false };
const OTHER_PAID = { id: "COMPANY002", name: "Globex", personal: false };
const PERSONAL = { id: "PERSONAL01", name: "Sean Perez", personal: true };

const captured = useCaptureLog();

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

let project: NativeProject;
let cwd: string;
let xcode: XcodeState;

beforeEach(() => {
  project = nativeProject();
  cwd = project.root;
  // The fake FileSystem's makeDirectory records nothing, so the folder the starter creates
  // appears to SafeFiles when the starter first resolves it to write its files.
  project.onCall = (call) => {
    if (call.method === "realPath" && dirname(call.path) === cwd && !written(basename(call.path)))
      void project.mkdir(call.path);
  };
  // The selected Xcode runs and is new enough.
  xcode = { teams: [], selected: { stdout: "Xcode 27.0\nBuild version 27A1\n" }, installed: {} };
});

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

const run = async <E = never>(
  options: Partial<AppleStarterOptions<E>>,
  platform: "ios" | "macos" = "ios",
  scenario: NativeScenario = {},
) => runNative(starter(options, platform), { project }, { processes, ...scenario });

/** The run's failure, and what the CLI reports for it. */
async function failure<E = never>(
  options: Partial<AppleStarterOptions<E>>,
  platform: "ios" | "macos" = "ios",
  scenario: NativeScenario = {},
) {
  const { exit, error } = await runNativeExit(
    starter(options, platform),
    { project },
    { processes, ...scenario },
  );
  expect(exit._tag).toBe("Failure");
  return { error: failureOf(exit), reported: error! };
}

/** Whether anything was written under `directory` in the working directory. */
const written = (directory: string) =>
  Object.keys(project.files).some((path) => path.startsWith(`${join(cwd, directory)}/`));

const read = (path: string) => project.files[join(cwd, path)] ?? "";

/** Make `directory` exist in the working directory. */
function makeDirectory(directory: string) {
  project.files[join(cwd, directory, "keep.txt")] = "mine";
}

describe("promptAppleStarter", () => {
  test("writes the project with the flags' identity", async () => {
    xcodeDefaults({ teams: [PAID] });
    const result = await run({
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
  });

  test("defaults the name and the Bundle ID from Xcode's Organization Identifier", async () => {
    xcodeDefaults({ teams: [PAID], bundleIdentifierPrefix: "com.acme" });
    const result = await run({});
    expect(result.projectName).toBe("MyClerkApp");
    expect(result.apple.bundleIdentifier).toBe("com.acme.MyClerkApp");
  });

  test("turns underscores in --name into hyphens for the default Bundle ID", async () => {
    xcodeDefaults({ teams: [PAID], bundleIdentifierPrefix: "com.acme" });
    const result = await run({ name: "My_App" });
    expect(result.apple.bundleIdentifier).toBe("com.acme.My-App");
    expect(read("My_App/My_App.xcodeproj/project.pbxproj")).toContain(
      'PRODUCT_BUNDLE_IDENTIFIER = "com.acme.My-App";',
    );
  });

  test("asks for --bundle-id when Xcode's Organization Identifier isn't a valid prefix", async () => {
    xcodeDefaults({ teams: [PAID], bundleIdentifierPrefix: "com.acme." });
    const { reported } = await failure({ name: "MyApp" });
    expect(reported).toMatchObject({
      exitCode: 2,
      message: expect.stringContaining("--bundle-id is required"),
    });
    expect(written("MyApp")).toBe(false);
  });

  test.each([
    ["ios", "runs the app in the simulator"],
    ["macos", "runs the app on this Mac without Associated Domains"],
  ] as const)("explains what a Personal Team allows on %s", async (platform, note) => {
    xcodeDefaults({ teams: [PERSONAL] });
    await run({ bundleId: "com.example.MyApp" }, platform);
    expect(captured.err).toContain(note);
  });

  test("skips a default name that's taken", async () => {
    xcodeDefaults({ teams: [PAID], bundleIdentifierPrefix: "com.acme" });
    makeDirectory("MyClerkApp");
    expect((await run({})).projectName).toBe("MyClerkApp2");
  });

  test("asks again for a typed name whose folder exists, which the prompt's listing missed", async () => {
    xcodeDefaults({ teams: [PAID], bundleIdentifierPrefix: "com.acme" });
    makeDirectory("Taken");
    // The stand-in terminal skips the prompt's own check, as a listing that misses a folder
    // (a case-only match on a case-insensitive disk) would.
    const names = ["Taken", "Demo"];
    const asked: string[] = [];
    const result = await run({ skipConfirm: false, teamId: "COMPANY001" }, "ios", {
      mode: "human",
      text: async ({ message, default: suggested }) => {
        asked.push(message);
        return message === "App name:" ? names.shift()! : (suggested ?? "");
      },
    });

    expect(asked).toEqual(["App name:", "App name:", "Bundle ID:"]);
    expect(result.projectName).toBe("Demo");
    expect(read("Taken/Taken.xcodeproj/project.pbxproj")).toBe("");
  });

  test("uses the only paid team when it isn't asked", async () => {
    xcodeDefaults({ teams: [PAID, PERSONAL] });
    expect((await run({ bundleId: "com.example.MyApp" })).apple.teamId).toBe("COMPANY001");
  });

  test("uses a Personal Team when it's the only team", async () => {
    xcodeDefaults({ teams: [PERSONAL] });
    const { apple } = await run({ bundleId: "com.example.MyApp" });
    expect(apple).toMatchObject({ teamId: "PERSONAL01", personalTeam: true });
  });

  test("marks a --team-id that Xcode lists as a Personal Team", async () => {
    xcodeDefaults({ teams: [PAID, PERSONAL] });
    const { apple } = await run({ bundleId: "com.example.MyApp", teamId: "PERSONAL01" });
    expect(apple.personalTeam).toBe(true);
  });

  test("accepts a --team-id Xcode doesn't list", async () => {
    xcodeDefaults({ teams: [] });
    const { apple } = await run({ bundleId: "com.example.MyApp", teamId: "UNLISTED01" });
    expect(apple).toMatchObject({ teamId: "UNLISTED01", personalTeam: false });
  });

  test("creates a macOS app", async () => {
    xcodeDefaults({ teams: [PAID] });
    const result = await run({ bundleId: "com.example.MyApp" }, "macos");
    expect(result.apple.platform).toBe("macos");
    expect(read("MyClerkApp/MyClerkApp.xcodeproj/project.pbxproj")).toContain("SDKROOT = macosx;");
  });

  test.each([
    ["two paid teams", [PAID, OTHER_PAID], "Choose the Apple Developer team with --team-id"],
    ["no team", [], "No Apple Developer team found in Xcode"],
  ] as const)("asks for --team-id with %s", async (_, list, message) => {
    xcodeDefaults({ teams: [...list] });
    const { reported } = await failure({ bundleId: "com.example.MyApp" });
    expect(reported).toMatchObject({ exitCode: 2, message: expect.stringContaining(message) });
    expect(written("MyClerkApp")).toBe(false);
  });

  test("asks for --bundle-id when Xcode has no Organization Identifier", async () => {
    xcodeDefaults({ teams: [PAID] });
    const { reported } = await failure({});
    expect(reported).toMatchObject({
      exitCode: 2,
      message: expect.stringContaining("--bundle-id is required"),
    });
  });

  test.each([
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
  ] as const)("rejects an invalid %s before writing anything", async (_, options, message) => {
    xcodeDefaults({ teams: [PAID] });
    const { reported } = await failure(options);
    expect(reported).toMatchObject({ exitCode: 2, message: expect.stringContaining(message) });
    expect(written("my-app")).toBe(false);
    expect(written("ClerkKit")).toBe(false);
    expect(written("MyClerkApp")).toBe(false);
  });

  test("rejects Sign in with Apple on a Personal Team before writing anything", async () => {
    xcodeDefaults({ teams: [PERSONAL] });
    const { reported } = await failure({ bundleId: "com.example.MyApp", signInWithApple: true });
    expect(reported).toMatchObject({
      exitCode: 2,
      message: expect.stringContaining(
        "Sign in with Apple needs a paid Apple Developer Program team",
      ),
    });
    expect(written("MyClerkApp")).toBe(false);
  });

  test("refuses a name whose directory exists", async () => {
    xcodeDefaults({ teams: [PAID] });
    makeDirectory("MyApp");
    const { reported } = await failure({ name: "MyApp", bundleId: "com.example.MyApp" });
    expect(reported.message).toContain("already exists");
  });

  describe("beforeWrite", () => {
    test("runs once the answers are valid, before the app is written", async () => {
      xcodeDefaults({ teams: [PAID] });
      let wroteFirst: boolean | undefined;
      let checked: string | undefined;
      await run({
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
    });

    test("a failure from it writes nothing", async () => {
      xcodeDefaults({ teams: [PAID] });
      const refused = new UsageError({ message: "link decision required" });
      const { error } = await failure({
        name: "MyApp",
        bundleId: "com.example.MyApp",
        beforeWrite: () => Effect.fail(refused),
      });
      expect(error).toBe(refused);
      expect(written("MyApp")).toBe(false);
    });

    test.each([
      { name: "an invalid name", options: { name: "Swift" }, field: "name" },
      { name: "an existing folder", options: { name: "Taken" }, field: "name" },
      { name: "a missing name with --json", options: { requireName: true }, field: "name" },
      {
        name: "Sign in with Apple on a Personal Team",
        options: { name: "MyApp", signInWithApple: true, teams: [PERSONAL] },
        field: "teamId",
      },
    ])("doesn't run for $name", async ({ options: { teams: listed, ...options }, field }) => {
      xcodeDefaults({ teams: listed ? [...listed] : [PAID] });
      makeDirectory("Taken");
      let ran = false;
      const { error } = await failure({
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
    });
  });

  // Xcode's settings list paid teams first, so the Personal Team comes last.
  test("labels each team once, marking a Personal Team simulator-only", async () => {
    xcodeDefaults({
      teams: [PAID, { ...PERSONAL, name: "Sean Perez (Personal Team)" }, OTHER_PAID],
    });
    let labels: string[] = [];
    await run({ skipConfirm: false, name: "MyApp", bundleId: "com.example.MyApp" }, "ios", {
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
  });

  test.each([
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
  ])("stops before writing when $name", async ({ installed, message }) => {
    xcodeDefaults({ teams: [PAID] });
    xcode.selected = { stdout: "Xcode 25.0\nBuild version 25A1\n" };
    if (installed) install(installed, { stdout: "Xcode 26.0\nBuild version 26A1\n" });
    const { reported } = await failure({ name: "MyApp", bundleId: "com.example.MyApp" });
    expect(reported.message).toContain(message);
    expect(written("MyApp")).toBe(false);
  });

  test("stops before writing when the selected Xcode can't run", async () => {
    xcodeDefaults({ teams: [PAID] });
    xcode.selectedFailure = "You have not agreed to the Xcode license agreements.";
    const { reported } = await failure({ name: "MyApp", bundleId: "com.example.MyApp" });
    expect(reported.message).toContain("You have not agreed to the Xcode license agreements.");
    expect(written("MyApp")).toBe(false);
  });

  test("leaves the Command Line Tools to the Xcode search", async () => {
    xcodeDefaults({ teams: [PAID] });
    xcode.selectedFailure =
      "xcode-select: error: tool 'xcodebuild' requires Xcode, but active developer directory '/Library/Developer/CommandLineTools' is a command line tools instance";
    const result = await run({ name: "MyApp", bundleId: "com.example.MyApp" });
    expect(result.projectName).toBe("MyApp");
  });

  test("keeps the license fix for an installed Xcode", async () => {
    xcodeDefaults({ teams: [PAID] });
    xcode.selected = { stdout: "Xcode 25.0\nBuild version 25A1\n" };
    install("/Applications/Xcode.app/Contents/Developer", {
      exitCode: 69,
      stderr: "You have not agreed to the Xcode license agreements.",
    });
    const { reported } = await failure({ name: "MyApp", bundleId: "com.example.MyApp" });
    expect(reported).toMatchObject({
      code: ERROR_CODE.IOS_SETUP_BLOCKED,
      message: expect.stringContaining("/Applications/Xcode.app needs its license accepted."),
    });
    expect(written("MyApp")).toBe(false);
  });

  test("needs Xcode", async () => {
    const { reported } = await failure({ name: "MyApp" }, "ios", { xcode: false });
    expect(reported.message).toContain("needs Xcode on macOS");
  });

  describe("answers only the user can give", () => {
    async function inputRequired(options: Partial<AppleStarterOptions>) {
      const { error } = await failure(options);
      expect(error).toBeInstanceOf(NativeStarterInputError);
      return describeStarterInput(error as NativeStarterInputError);
    }

    test("with --json, asks for the name instead of defaulting it", async () => {
      xcodeDefaults({ teams: [PAID], bundleIdentifierPrefix: "com.acme" });

      expect(await inputRequired({ requireName: true })).toEqual({
        field: "name",
        flag: "--name",
        question: "What would you like to name your app?",
        issue: "--name is required for a new app with --json.",
        suggestion: "MyClerkApp",
      });
      expect(written("MyClerkApp")).toBe(false);
    });

    test("names the --name rule a name breaks", async () => {
      xcodeDefaults({ teams: [PAID] });

      expect(await inputRequired({ name: "SwiftUI" })).toMatchObject({
        field: "name",
        issue: expect.stringContaining("SwiftUI is a module the app imports"),
      });
    });

    test("an existing folder asks for another name and keeps its error code", async () => {
      xcodeDefaults({ teams: [PAID] });
      makeDirectory("MyApp");

      const { error, reported } = await failure({ name: "MyApp", bundleId: "com.example.MyApp" });
      expect(reported).toMatchObject({ code: ERROR_CODE.PROJECT_DIR_EXISTS, exitCode: 1 });
      expect(describeStarterInput(error as NativeStarterInputError)).toMatchObject({
        field: "name",
        flag: "--name",
      });
    });

    test("offers the paid teams when more than one could sign the app", async () => {
      xcodeDefaults({ teams: [PAID, OTHER_PAID, PERSONAL], bundleIdentifierPrefix: "com.acme" });

      expect(await inputRequired({ name: "MyApp" })).toMatchObject({
        field: "teamId",
        flag: "--team-id",
        question: "Which Apple Developer team should sign your app?",
        choices: [PAID, OTHER_PAID],
      });
    });

    test.each([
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
      async ({ label: _label, listed, choices, ...options }) => {
        xcodeDefaults({ teams: [...listed] });

        expect(
          await inputRequired({ name: "MyApp", bundleId: "com.example.MyApp", ...options }),
        ).toMatchObject({ field: "teamId", choices });
      },
    );

    test.each([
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
    ])(
      "$label with no team to offer leaves choices out",
      async ({ label: _label, listed, ...options }) => {
        xcodeDefaults({ teams: [...listed] });

        const input = await inputRequired({
          name: "MyApp",
          bundleId: "com.example.MyApp",
          ...options,
        });
        expect(input.field).toBe("teamId");
        expect(input).not.toHaveProperty("choices");
      },
    );

    test("asks for a Bundle ID when Xcode can't suggest one", async () => {
      xcodeDefaults({ teams: [PAID] });

      expect(await inputRequired({ name: "MyApp" })).toMatchObject({
        field: "bundleId",
        flag: "--bundle-id",
      });
    });
  });
});

describe("the starter's flags answer its prompts", () => {
  let asked: string[];
  beforeEach(() => {
    asked = [];
  });
  /** Prompts that record their message and refuse to be answered. */
  const unanswered = (mode: "human" | "agent"): NativeScenario => ({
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

  test.each([
    { flag: "--name", options: {}, message: "App name:" },
    { flag: "--bundle-id", options: { name: "MyApp" }, message: "Bundle ID:" },
    {
      flag: "--team-id",
      options: { name: "MyApp", bundleId: "com.example.MyApp" },
      message: "Apple Developer team:",
    },
  ])("in agent mode without $flag, names the flag", async ({ flag, options, message }) => {
    xcodeDefaults({ teams: [PAID, OTHER_PAID] });

    const { error } = await failure({ skipConfirm: false, ...options }, "ios", unanswered("agent"));

    expect(error).toStrictEqual(
      new UsageError({ message: `Cannot prompt in agent mode: "${message}". Pass ${flag}.` }),
    );
    expect(asked).toEqual([]);
    expect(written("MyApp")).toBe(false);
  });

  test("valid flags answer every prompt without asking", async () => {
    xcodeDefaults({ teams: [PAID, OTHER_PAID] });

    const result = await run(
      { skipConfirm: false, name: "MyApp", bundleId: "com.example.MyApp", teamId: "COMPANY002" },
      "ios",
      unanswered("human"),
    );

    expect(asked).toEqual([]);
    expect(result).toMatchObject({
      projectName: "MyApp",
      apple: { bundleIdentifier: "com.example.MyApp", teamId: "COMPANY002", personalTeam: false },
    });
  });

  test.each<{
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
    async ({ flag, options, input }) => {
      xcodeDefaults({ teams: [PAID, PERSONAL] });

      const { error, reported } = await failure(
        { skipConfirm: false, ...options },
        "ios",
        unanswered("human"),
      );

      expect(error).toBeInstanceOf(NativeStarterInputError);
      const described: object = describeStarterInput(error as NativeStarterInputError);
      expect(described).toEqual({ ...input, flag });
      expect(reported).toMatchObject({ exitCode: 2, message: input.issue });
      expect(asked).toEqual([]);
      expect(written("MyApp")).toBe(false);
    },
  );

  test("a taken --name keeps project_dir_exists at a terminal", async () => {
    xcodeDefaults({ teams: [PAID] });
    makeDirectory("MyApp");

    const { error, reported } = await failure(
      { skipConfirm: false, name: "MyApp" },
      "ios",
      unanswered("human"),
    );

    expect(reported).toMatchObject({ code: ERROR_CODE.PROJECT_DIR_EXISTS, exitCode: 1 });
    expect(describeStarterInput(error as NativeStarterInputError)).toMatchObject({
      field: "name",
      issue: "Directory 'MyApp' already exists. Pick a different name or remove it first.",
    });
    expect(asked).toEqual([]);
  });
});
