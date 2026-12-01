import { join } from "node:path";
import { Effect, FileSystem, Option } from "effect";
import { ERROR_CODE } from "../../../startup/errors.ts";
import { InitError } from "../../../lib/errors.ts";
import { Log } from "../../../lib/log.ts";
import { Prompts } from "../../../lib/prompts.ts";
import { starterInputRequired } from "../native/starter-input.ts";
import { PACKAGE_NAME } from "./gradle.ts";
import { ANDROID_APP_NAME, writeAndroidStarter } from "./starter-project.ts";

export const ANDROID_STARTER = { label: "Android (Jetpack Compose)", value: "android" } as const;

/** What the new Gradle project was created with, for the native setup that follows. */
export interface AndroidStarter {
  applicationId: string;
}

export interface AndroidStarterOptions<E = never, R = never> {
  /** Non-interactive: take every answer from flags or defaults. */
  skipConfirm: boolean;
  /** `--json`: the user names the app, so a missing `--name` is asked for instead of defaulted. */
  requireName?: boolean;
  name?: string;
  /** `--android-package`: the applicationId, which is also the namespace and Kotlin package. */
  applicationId?: string;
  /** Runs once every answer is settled, right before the app is written; a failure writes nothing. */
  beforeWrite?: (projectDir: string) => Effect.Effect<void, E, R>;
}

const DEFAULT_NAME = "MyClerkApp";
// Kotlin hard keywords can't be package segments; the lowercased name is the default's last one.
const KOTLIN_KEYWORDS = new Set([
  "as",
  "break",
  "class",
  "continue",
  "do",
  "else",
  "false",
  "for",
  "fun",
  "if",
  "in",
  "interface",
  "is",
  "null",
  "object",
  "package",
  "return",
  "super",
  "this",
  "throw",
  "true",
  "try",
  "typealias",
  "typeof",
  "val",
  "var",
  "when",
  "while",
]);

function nameProblem(name: string): string | undefined {
  if (!ANDROID_APP_NAME.test(name))
    return "App name must start with a letter and use only letters, numbers, and underscores, like MyApp.";
  if (KOTLIN_KEYWORDS.has(name.toLowerCase()))
    return `${name} is a Kotlin keyword, so it can't name the app's package. Pick a different name, like MyApp.`;
  return undefined;
}

const dirExists = (path: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.stat(path).pipe(
      Effect.map((info) => info.type === "Directory"),
      Effect.orElseSucceed(() => false),
    ),
  );

const availableName = Effect.fnUntraced(function* (cwd: string) {
  if (!(yield* dirExists(join(cwd, DEFAULT_NAME)))) return DEFAULT_NAME;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${DEFAULT_NAME}${i}`;
    if (!(yield* dirExists(join(cwd, candidate)))) return candidate;
  }
  return yield* new InitError({
    message: `Could not find an available app name based on '${DEFAULT_NAME}'.`,
    code: ERROR_CODE.PROJECT_DIR_EXISTS,
  });
});

/**
 * The "App name:" prompt, answered by `name` (`--name`) when given. The flag's value is checked
 * as given and typed text once trimmed. Validation runs synchronously while the prompt is on
 * screen, so it checks against `taken`, the folders listed up front.
 */
const askName = (
  name: string | undefined,
  suggested?: string,
  taken: ReadonlySet<string> = new Set(),
) =>
  Effect.flatMap(Prompts, (prompts) =>
    prompts.text({
      message: "App name:",
      default: suggested,
      answeredBy: {
        flag: "--name",
        value: Option.fromNullishOr(name),
        invalid: (problem) => starterInputRequired(`Invalid --name "${name}": ${problem}`, "name"),
      },
      validate: (value) => {
        const candidate = name ?? value?.trim() ?? "";
        return (
          nameProblem(candidate) ??
          (taken.has(candidate)
            ? `Directory '${candidate}' already exists. Pick a different name.`
            : undefined)
        );
      },
    }),
  ).pipe(Effect.map((answer) => answer.trim()));

const chooseName = Effect.fnUntraced(function* (
  cwd: string,
  options: AndroidStarterOptions<unknown, unknown>,
) {
  // A `--name` that is taken is left to the caller, which keeps its `project_dir_exists` code.
  if (options.name !== undefined) return yield* askName(options.name);
  const suggested = yield* availableName(cwd);
  if (options.requireName)
    return yield* starterInputRequired("--name is required for a new app with --json.", "name", {
      suggestion: suggested,
    });
  if (options.skipConfirm) return suggested;
  return yield* askFreeName(cwd, suggested);
});

/**
 * The "App name:" prompt without `--name`, asked until the name's folder doesn't exist. The
 * listing gives the prompt's own check; the path, checked as `--name`'s is, is the authority,
 * so a name that differs only in case from a folder on a case-insensitive disk is asked again too.
 */
const askFreeName = Effect.fnUntraced(function* (cwd: string, suggested: string) {
  const taken = new Set(
    yield* (yield* FileSystem.FileSystem)
      .readDirectory(cwd)
      .pipe(Effect.orElseSucceed((): string[] => [])),
  );
  for (;;) {
    const name = yield* askName(undefined, suggested, taken);
    if (!(yield* dirExists(join(cwd, name)))) return name;
    yield* (yield* Log).warn(`Directory '${name}' already exists. Pick a different name.`);
  }
});

function packageProblem(value: string): string | undefined {
  if (!PACKAGE_NAME.test(value))
    return "Enter a reverse-DNS applicationId with at least two segments, like com.example.myapp.";
  if (value.split(".").some((segment) => KOTLIN_KEYWORDS.has(segment)))
    return "An applicationId segment can't be a Kotlin keyword, since it's also the Kotlin package.";
  return undefined;
}

/** Android Studio's default: `com.example.` plus the lowercased app name. */
export const defaultApplicationId = (name: string) => `com.example.${name.toLowerCase()}`;

const chooseApplicationId = Effect.fnUntraced(function* (
  name: string,
  options: AndroidStarterOptions<unknown, unknown>,
) {
  const flag = options.applicationId;
  const suggested = defaultApplicationId(name);
  if (flag === undefined && options.skipConfirm) return suggested;
  const value = yield* (yield* Prompts).text({
    message: "Application ID (package name):",
    default: suggested,
    answeredBy: {
      flag: "--android-package",
      value: Option.fromNullishOr(flag),
      invalid: (problem) =>
        starterInputRequired(`Invalid --android-package "${flag}": ${problem}`, "androidPackage"),
    },
    // The flag's value is checked as given, typed text once trimmed.
    validate: (input) => packageProblem(flag ?? input?.trim() ?? ""),
  });
  return value.trim();
});

/**
 * Asks for the new app's name and applicationId, then writes a Jetpack Compose starter that native
 * setup recognizes. Every answer is settled before anything is written. No toolchain is needed to
 * write it; the Android SDK and a JDK are needed to build it.
 */
export const promptAndroidStarter = Effect.fn("android.promptAndroidStarter")(function* <
  E = never,
  R = never,
>(cwd: string, options: AndroidStarterOptions<E, R>) {
  const name = yield* chooseName(cwd, options);
  const projectDir = join(cwd, name);
  if (yield* dirExists(projectDir))
    return yield* starterInputRequired(
      `Directory '${name}' already exists. Pick a different name or remove it first.`,
      "name",
      {},
      ERROR_CODE.PROJECT_DIR_EXISTS,
    );
  const applicationId = yield* chooseApplicationId(name, options);
  if (options.beforeWrite) yield* options.beforeWrite(projectDir);

  const log = yield* Log;
  yield* log.blank;
  yield* log.info(`Creating \`${name}\` Android app...`);
  yield* writeAndroidStarter(projectDir, { name, applicationId });
  return { projectDir, projectName: name, android: { applicationId } satisfies AndroidStarter };
});
