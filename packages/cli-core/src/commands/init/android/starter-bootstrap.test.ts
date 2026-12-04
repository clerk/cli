import { describe, expect, it } from "@effect/vitest";
import { join } from "node:path";
import { Effect } from "effect";
import { NativeStarterInputError, UsageError } from "../../../lib/errors.ts";
import { ERROR_CODE } from "../../../startup/errors.ts";
import { captureLog } from "../../../test/lib/effect.ts";
import type { FakePlatformOptions } from "../../../test/lib/platform.ts";
import { describeStarterInput } from "../native/starter-input.ts";
import {
  defaultApplicationId,
  promptAndroidStarter,
  type AndroidStarterOptions,
} from "./starter-bootstrap.ts";
import {
  androidProject,
  readProjectFile,
  runAndroidEffect,
  runAndroidExitEffect,
  writeProjectFile,
  type AndroidScenario,
  failureMessage,
} from "./test-helpers.ts";

const run = (
  root: string,
  options: Partial<AndroidStarterOptions<UsageError>>,
  scenario?: AndroidScenario,
) =>
  // Captures the "Creating ..." lines so they stay out of the test output.
  captureLog.pipe(
    Effect.andThen(
      runAndroidEffect(
        promptAndroidStarter(root, { skipConfirm: true, ...options }),
        { root },
        scenario,
      ),
    ),
  );
const failure = (root: string, options: Partial<AndroidStarterOptions>) =>
  runAndroidExitEffect(promptAndroidStarter(root, { skipConfirm: true, ...options }), {
    root,
  }).pipe(Effect.map(({ failure }) => failure));

describe("promptAndroidStarter", () => {
  it.effect("writes the project with the flags' answers", () =>
    Effect.gen(function* () {
      const { root } = androidProject();
      const result = yield* run(root, { name: "MyApp", applicationId: "com.acme.myapp" });
      expect(result).toEqual({
        projectDir: join(root, "MyApp"),
        projectName: "MyApp",
        android: { applicationId: "com.acme.myapp" },
      });
      expect(readProjectFile(root, "MyApp/app/build.gradle.kts")).toContain(
        'applicationId = "com.acme.myapp"',
      );
    }),
  );

  it.effect("defaults the name and Android Studio's applicationId when it isn't asked", () =>
    Effect.gen(function* () {
      const { root } = androidProject();
      const result = yield* run(root, {});
      expect(result.projectName).toBe("MyClerkApp");
      expect(result.android.applicationId).toBe("com.example.myclerkapp");
      expect(defaultApplicationId("My_App")).toBe("com.example.my_app");
    }),
  );

  it.effect("skips a default name that's taken", () =>
    Effect.gen(function* () {
      const { root } = androidProject();
      writeProjectFile(root, "MyClerkApp/README.md", "mine");
      expect((yield* run(root, {})).projectName).toBe("MyClerkApp2");
    }),
  );

  it.effect("asks at a terminal, with the defaults offered", () =>
    Effect.gen(function* () {
      const { root } = androidProject();
      const answers = ["Demo", "org.example.demo"];
      const offered: (string | undefined)[] = [];
      const scenario: AndroidScenario & Pick<FakePlatformOptions, "text"> = {
        mode: "human",
        text: async (question) => {
          offered.push(question.default);
          return answers.shift()!;
        },
      };
      const result = yield* run(root, { skipConfirm: false }, scenario);
      expect(offered).toEqual(["MyClerkApp", "com.example.demo"]);
      expect(result).toMatchObject({
        projectName: "Demo",
        android: { applicationId: "org.example.demo" },
      });
    }),
  );

  it.effect(
    "asks again for a typed name whose folder exists, which the prompt's listing missed",
    () =>
      Effect.gen(function* () {
        const { root } = androidProject();
        writeProjectFile(root, "Taken/README.md", "mine");
        // The stand-in terminal skips the prompt's own check, as a listing that misses a folder
        // (a case-only match on a case-insensitive disk) would.
        const answers = ["Taken", "Demo", "org.example.demo"];
        const asked: string[] = [];
        const scenario: AndroidScenario & Pick<FakePlatformOptions, "text"> = {
          mode: "human",
          text: async ({ message }) => {
            asked.push(message);
            return answers.shift()!;
          },
        };
        const result = yield* run(root, { skipConfirm: false }, scenario);
        expect(asked).toEqual(["App name:", "App name:", "Application ID (package name):"]);
        expect(result.projectName).toBe("Demo");
        expect(readProjectFile(root, "Taken/README.md")).toBe("mine");
      }),
  );

  it.effect.each([
    [{ name: "2fast" }, "name", "start with a letter"],
    [{ name: "class" }, "name", "Kotlin keyword"],
    [{ name: "MyApp", applicationId: "myapp" }, "androidPackage", "reverse-DNS"],
    [{ name: "MyApp", applicationId: "com.example.object" }, "androidPackage", "Kotlin keyword"],
  ] as const)("refuses %j before writing anything", ([options, field, message]) =>
    Effect.gen(function* () {
      const { root } = androidProject();
      const error = yield* failure(root, options);
      expect(error).toBeInstanceOf(NativeStarterInputError);
      const input = describeStarterInput(error as NativeStarterInputError);
      expect(input).toMatchObject({ field, issue: expect.stringContaining(message) });
      expect(input.flag).toBe(field === "name" ? "--name" : "--android-package");
      expect(readProjectFile(root, "MyApp/settings.gradle.kts")).toBeUndefined();
    }),
  );

  it.effect("with --json, a missing --name is asked for with a suggestion", () =>
    Effect.gen(function* () {
      const { root } = androidProject();
      const error = yield* failure(root, { requireName: true });
      expect(describeStarterInput(error as NativeStarterInputError)).toMatchObject({
        field: "name",
        suggestion: "MyClerkApp",
      });
    }),
  );

  it.effect("refuses a name whose directory exists", () =>
    Effect.gen(function* () {
      const { root } = androidProject();
      writeProjectFile(root, "Taken/README.md", "mine");
      const error = yield* failure(root, { name: "Taken" });
      expect(error).toBeInstanceOf(NativeStarterInputError);
      expect((error as NativeStarterInputError).code).toBe(ERROR_CODE.PROJECT_DIR_EXISTS);
    }),
  );

  it.effect("runs beforeWrite once the answers are settled, and writes nothing when it fails", () =>
    Effect.gen(function* () {
      const { root } = androidProject();
      const seen: string[] = [];
      expect(
        yield* failureMessage(
          run(root, {
            name: "MyApp",
            beforeWrite: (dir) =>
              Effect.suspend(() => {
                seen.push(dir);
                return Effect.fail(new UsageError({ message: "linked elsewhere" }));
              }),
          }),
        ),
      ).toContain("linked elsewhere");
      expect(seen).toEqual([join(root, "MyApp")]);
      expect(readProjectFile(root, "MyApp/settings.gradle.kts")).toBeUndefined();
    }),
  );
});

describe("the starter's flags answer its prompts", () => {
  /** A run that isn't `-y`, whose prompts record their message and refuse to be answered. */
  const unanswered = (options: Partial<AndroidStarterOptions>, mode: "human" | "agent") =>
    Effect.gen(function* () {
      const { root } = androidProject();
      const asked: string[] = [];
      const scenario: AndroidScenario & Pick<FakePlatformOptions, "text"> = {
        mode,
        text: async ({ message }) => {
          asked.push(message);
          throw new Error("unexpected prompt");
        },
      };
      const program = promptAndroidStarter(root, { skipConfirm: false, ...options });
      const { failure: error } = yield* runAndroidExitEffect(program, { root }, scenario);
      return { root, asked, error };
    });

  it.effect.each([
    { flag: "--name", options: {}, message: "App name:" },
    {
      flag: "--android-package",
      options: { name: "MyApp" },
      message: "Application ID (package name):",
    },
  ])("in agent mode without $flag, names the flag", ({ flag, options, message }) =>
    Effect.gen(function* () {
      const { root, asked, error } = yield* unanswered(options, "agent");

      expect(error).toStrictEqual(
        new UsageError({ message: `Cannot prompt in agent mode: "${message}". Pass ${flag}.` }),
      );
      expect(asked).toEqual([]);
      expect(readProjectFile(root, "MyApp/settings.gradle.kts")).toBeUndefined();
    }),
  );

  it.effect("valid flags answer every prompt without asking", () =>
    Effect.gen(function* () {
      const { root } = androidProject();
      const asked: string[] = [];
      const result = yield* run(
        root,
        { skipConfirm: false, name: "MyApp", applicationId: "org.example.myapp" },
        {
          mode: "human",
          text: async ({ message }) => {
            asked.push(message);
            throw new Error("unexpected prompt");
          },
        },
      );

      expect(asked).toEqual([]);
      expect(result).toMatchObject({
        projectName: "MyApp",
        android: { applicationId: "org.example.myapp" },
      });
    }),
  );

  it.effect.each<{
    flag: string;
    options: Partial<AndroidStarterOptions>;
    input: Record<string, unknown> & { issue: string };
  }>([
    {
      flag: "--name",
      options: { name: "2fast" },
      input: {
        field: "name",
        question: "What would you like to name your app?",
        issue:
          'Invalid --name "2fast": App name must start with a letter and use only letters, numbers, and underscores, like MyApp.',
      },
    },
    {
      flag: "--name",
      options: { name: "" },
      input: {
        field: "name",
        question: "What would you like to name your app?",
        issue: expect.stringContaining('Invalid --name ""'),
      },
    },
    {
      flag: "--android-package",
      options: { name: "MyApp", applicationId: "" },
      input: {
        field: "androidPackage",
        question: "What applicationId (package name) should your Android app use?",
        issue: expect.stringContaining('Invalid --android-package ""'),
      },
    },
    {
      flag: "--android-package",
      options: { name: "MyApp", applicationId: " com.example.myapp" },
      input: {
        field: "androidPackage",
        question: "What applicationId (package name) should your Android app use?",
        issue:
          'Invalid --android-package " com.example.myapp": Enter a reverse-DNS applicationId with at least two segments, like com.example.myapp.',
      },
    },
    {
      flag: "--android-package",
      options: { name: "MyApp", applicationId: "com.example.object" },
      input: {
        field: "androidPackage",
        question: "What applicationId (package name) should your Android app use?",
        issue:
          "Invalid --android-package \"com.example.object\": An applicationId segment can't be a Kotlin keyword, since it's also the Kotlin package.",
      },
    },
  ])(
    "an invalid $flag is the starter's input error, at a terminal too",
    ({ flag, options, input }) =>
      Effect.gen(function* () {
        const { root, asked, error } = yield* unanswered(options, "human");

        expect(error).toBeInstanceOf(NativeStarterInputError);
        const described: object = describeStarterInput(error as NativeStarterInputError);
        expect(described).toEqual({ ...input, flag });
        expect(asked).toEqual([]);
        expect(readProjectFile(root, "MyApp/settings.gradle.kts")).toBeUndefined();
      }),
  );

  it.effect("a taken --name keeps project_dir_exists at a terminal", () =>
    Effect.gen(function* () {
      const { root } = androidProject();
      writeProjectFile(root, "Taken/README.md", "mine");
      const program = promptAndroidStarter(root, { skipConfirm: false, name: "Taken" });
      const { failure: error } = yield* runAndroidExitEffect(program, { root }, { mode: "human" });

      expect(error).toBeInstanceOf(NativeStarterInputError);
      expect((error as NativeStarterInputError).code).toBe(ERROR_CODE.PROJECT_DIR_EXISTS);
    }),
  );
});
