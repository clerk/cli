import { join, resolve } from "node:path";
import { Effect, FileSystem, Option } from "effect";
import { filterChoices } from "../../startup/listage.ts";
import {
  type CliFailure,
  InitError,
  InitStepError,
  UsageError,
  UserAbortError,
} from "../../lib/errors.ts";
import { HostCapability } from "../../lib/host-execution.ts";
import type { FrameworkInfo } from "../../startup/framework.ts";
import { Log } from "../../lib/log.ts";
import { PackageManagers, spawnFailureMessage } from "../../lib/package-manager.ts";
import type { PackageManager } from "../../startup/package-manager.ts";
import { answeredByYes, Prompts } from "../../lib/prompts.ts";
import type { MainServices } from "../../lib/runtime.ts";
import { hasPackageJson } from "./context.ts";
import {
  BOOTSTRAP_REGISTRY,
  PM_INSTALL_COMMANDS,
  type BootstrapEntry,
} from "./bootstrap-registry.ts";
import {
  ANDROID_STARTER,
  promptAndroidStarter,
  type AndroidStarter,
} from "./android/starter-bootstrap.ts";
import { APPLE_STARTERS, promptAppleStarter, type AppleStarter } from "./ios/starter-bootstrap.ts";
import type { ApplePlatform } from "./ios/starter-project.ts";

/**
 * Run `args` in `cwd` with its output on the terminal, succeeding with its
 * exit code. A generator that can't be spawned fails with what the spawn
 * failed with, or main's `Executable not found in $PATH` when it isn't
 * installed.
 */
const spawnInherited = (args: ReadonlyArray<string>, cwd: string) =>
  Effect.flatMap(PackageManagers, (pms) =>
    pms.run(args, { cwd, stdin: "ignore" }).pipe(
      Effect.mapError(
        (cause) =>
          new InitStepError({
            cause:
              cause.reason._tag === "NotFound"
                ? new Error(spawnFailureMessage(args[0]!, cause))
                : cause,
          }),
      ),
    ),
  );

const dirExists = (path: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.stat(path).pipe(
      Effect.map((info) => info.type === "Directory"),
      Effect.orElseSucceed(() => false),
    ),
  );

/** The names of the folders directly in `cwd`; none when it can't be listed. */
const existingFolders = (cwd: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.readDirectory(cwd).pipe(
      Effect.orElseSucceed((): string[] => []),
      Effect.flatMap((names) => Effect.filter(names, (name) => dirExists(join(cwd, name)))),
      Effect.map((folders) => new Set(folders)),
    ),
  );

const projectDirExists = (name: string) =>
  new InitError({
    message: `Directory '${name}' already exists. Pick a different name or remove it first.`,
    code: "project_dir_exists",
  });

function findEntry(dep: string) {
  return BOOTSTRAP_REGISTRY.find((entry) => entry.dep === dep);
}

const FRAMEWORK_CHOICES = BOOTSTRAP_REGISTRY.map((entry) => ({
  name: entry.label,
  value: entry.dep,
}));

type StarterChoice =
  | { kind: "npm"; entry: BootstrapEntry }
  | { kind: "apple"; platform: ApplePlatform }
  | { kind: "android" };

// Apple starters write an Xcode project, so they're offered only where native setup can run; the
// Android starter is plain files, built later with the embedded Gradle wrapper, so it's always on.
export const starterChoices = Effect.gen(function* () {
  const xcode = yield* (yield* HostCapability).xcode;
  return [
    ...FRAMEWORK_CHOICES,
    ...(xcode
      ? APPLE_STARTERS.map((starter) => ({ name: starter.label, value: starter.platform }))
      : []),
    { name: ANDROID_STARTER.label, value: ANDROID_STARTER.value },
  ];
});

const PM_CHOICES: Array<{ name: string; value: PackageManager }> = [
  { name: "bun", value: "bun" },
  { name: "pnpm", value: "pnpm" },
  { name: "yarn", value: "yarn" },
  { name: "npm", value: "npm" },
];

const pickFramework = Effect.fn("init.bootstrap.pickFramework")(function* (
  frameworkOverride?: FrameworkInfo,
  applePlatform: ApplePlatform = "ios",
) {
  // Only a prompt lists the choices, so Xcode is looked for only then.
  const choices = yield* Effect.cached(starterChoices);
  const chosen = yield* (yield* Prompts).search({
    message: "Which framework?",
    source: (term) => Effect.map(choices, (all) => filterChoices(all, term)),
    answeredBy: { flag: "--framework", value: Option.fromNullishOr(frameworkOverride?.dep) },
  });

  // `--framework ios` creates the Apple starter `applePlatform` names.
  if (chosen === "ios") return { kind: "apple", platform: applePlatform } satisfies StarterChoice;
  if (chosen === ANDROID_STARTER.value) return { kind: "android" } satisfies StarterChoice;
  const apple = APPLE_STARTERS.find((starter) => starter.platform === chosen);
  if (apple) return { kind: "apple", platform: apple.platform } satisfies StarterChoice;
  const entry = findEntry(chosen);
  if (entry) return { kind: "npm", entry } satisfies StarterChoice;

  const supported = [
    ...BOOTSTRAP_REGISTRY.map((e) => e.label),
    ...APPLE_STARTERS.map((s) => s.label),
    ANDROID_STARTER.label,
  ].join(", ");
  return yield* new InitError({
    message: `Bootstrap is not supported for ${frameworkOverride?.name ?? chosen}. Supported: ${supported}`,
    code: "bootstrap_unsupported",
  });
});

const pickPackageManager = (pmOverride: PackageManager | undefined) =>
  Effect.flatMap(Prompts, (prompts) =>
    prompts.search<PackageManager>({
      message: "Which package manager?",
      source: (term) => filterChoices(PM_CHOICES, term),
      answeredBy: { flag: "--pm", value: Option.fromNullishOr(pmOverride) },
    }),
  );

const PM_PRIORITY = ["bun", "pnpm", "yarn", "npm"] as const satisfies readonly PackageManager[];

// Exhaustiveness guard: breaks the build if a PackageManager variant is
// missing from PM_PRIORITY (the `satisfies` above only ensures each entry
// is a valid PackageManager, not that every variant is present).
type _AllPackageManagersCovered =
  Exclude<PackageManager, (typeof PM_PRIORITY)[number]> extends never
    ? true
    : ["PM_PRIORITY missing:", Exclude<PackageManager, (typeof PM_PRIORITY)[number]>];
const _pmPriorityExhaustive: _AllPackageManagersCovered = true;
void _pmPriorityExhaustive;

/**
 * Auto-select the first available package manager by priority: bun → pnpm → yarn → npm.
 * Used when running non-interactively (-y / agent mode) and no explicit --pm was given.
 */
export const resolvePackageManager = Effect.gen(function* () {
  const pms = yield* PackageManagers;
  for (const pm of PM_PRIORITY) {
    if (yield* pms.onPath(pm)) return pm;
  }
  return "npm" as PackageManager;
});

function validateProjectName(value: string): string | true {
  if (!value.trim()) return "Project name is required";
  if (/[A-Z]/.test(value)) return "Project name must be lowercase";
  if (/\s/.test(value)) return "Project name cannot contain spaces";
  if (value.includes("/") || value.includes(".."))
    return "Project name cannot contain path separators";
  return true;
}

/**
 * Find an unused project name by appending -2, -3, … until the directory does not exist.
 * Returns the original name when nothing collides.
 */
export const findAvailableProjectName = Effect.fn("init.bootstrap.findAvailableProjectName")(
  function* (cwd: string, base: string) {
    if (!(yield* dirExists(join(cwd, base)))) return base;
    for (let i = 2; i < 1000; i++) {
      const candidate = `${base}-${i}`;
      if (!(yield* dirExists(join(cwd, candidate)))) return candidate;
    }
    return yield* new InitError({
      message: `Could not find an available project name based on '${base}'.`,
      code: "project_dir_exists",
    });
  },
);

/**
 * Ask for the project's name, answered by `--name` when given.
 */
const askProjectName = Effect.fn("init.bootstrap.askProjectName")(function* (
  entry: BootstrapEntry,
  cwd: string,
  nameOverride: string | undefined,
) {
  // An explicit `--name` that is taken keeps its own code, `project_dir_exists`,
  // rather than the usage error the prompt's validation would give it. The
  // path itself is checked, so `.` and a name that differs only in case on a
  // case-insensitive disk count as taken.
  // A blank name is left to the validation below: joined to `cwd` it is `cwd`.
  if (nameOverride?.trim() && (yield* dirExists(join(cwd, nameOverride)))) {
    return yield* projectDirExists(nameOverride);
  }
  const defaultName =
    nameOverride === undefined
      ? yield* findAvailableProjectName(cwd, entry.defaultProjectName)
      : undefined;
  // Validation runs synchronously while the prompt is on screen, so the
  // folders a name could collide with are listed up front.
  const taken = yield* existingFolders(cwd);
  const name = yield* (yield* Prompts).text({
    message: "Project name:",
    default: defaultName,
    answeredBy: { flag: "--name", value: Option.fromNullishOr(nameOverride) },
    validate: (value) => {
      const trimmed = value?.trim() ?? "";
      const valid = validateProjectName(trimmed);
      if (valid !== true) return valid;
      // `.` names the working directory itself, which the listing never holds.
      if (taken.has(trimmed) || resolve(cwd, trimmed) === resolve(cwd)) {
        return `Directory '${trimmed}' already exists. Pick a different name.`;
      }
      return undefined;
    },
  });
  const trimmed = name.trim();
  // The listing can miss a folder the path still finds, such as one that
  // differs only in case on a case-insensitive disk.
  if (yield* dirExists(join(cwd, trimmed))) return yield* projectDirExists(trimmed);
  return trimmed;
});

const generateProject = Effect.fn("init.bootstrap.generateProject")(function* (
  label: string,
  command: string[],
  cwd: string,
) {
  const log = yield* Log;
  yield* log.blank;
  yield* log.info(`Creating \`${label}\` project...`);
  yield* log.blank;

  const exitCode = yield* spawnInherited(command, cwd);
  if (exitCode !== 0) {
    return yield* new InitError({
      message: `Project generation failed (exit code ${exitCode}).`,
      code: "generator_failed",
    });
  }
});

const installDependencies = Effect.fn("init.bootstrap.installDependencies")(function* (
  pm: PackageManager,
  cwd: string,
) {
  const log = yield* Log;
  yield* log.blank;
  yield* log.info("Installing dependencies...");
  yield* log.blank;

  const exitCode = yield* spawnInherited(PM_INSTALL_COMMANDS[pm], cwd);
  if (exitCode !== 0) {
    yield* log.blank;
    yield* log.warn(
      `Dependency installation failed. Run manually: \`${PM_INSTALL_COMMANDS[pm].join(" ")}\``,
    );
  }
});

/**
 * Warn if a package.json already exists (for --starter in non-blank dirs).
 * `skipConfirm` (`-y` or agent mode) proceeds without asking.
 */
export const confirmOverwrite = Effect.fn("init.bootstrap.confirmOverwrite")(function* (
  cwd: string,
  skipConfirm: boolean,
) {
  if (!(yield* hasPackageJson(cwd))) return;

  const proceed = yield* (yield* Prompts).confirm({
    message: "This directory already has a package.json. Proceed anyway?",
    default: false,
    answeredBy: answeredByYes(skipConfirm),
  });
  if (!proceed) return yield* new UserAbortError();
});

/** Native apps have no accountless setup, so a native starter can't take these flags. */
export const rejectAccountlessNative = (flags: readonly string[]) =>
  new UsageError({
    message: `${flags.join(", ")} ${flags.length === 1 ? "applies" : "apply"} only to accountless web setup; iOS, macOS, and Android apps link a Clerk application instead.`,
  });

/** `flags` only apply to `target`, as a usage error. */
const onlyFor = (flags: readonly string[], target: string) =>
  new UsageError({
    message: `${flags.join(", ")} ${flags.length === 1 ? "applies" : "apply"} only to ${target}.`,
  });

export type BootstrapOverrides = {
  /** Non-interactive mode: require --framework, auto-resolve PM/name, skip all prompts. */
  skipConfirm: boolean;
  /** User already opted into bootstrapping (e.g. via --starter) — skip the "create a new one?" confirm without implying non-interactive mode. Ignored when `skipConfirm` is true (which already implies implicit bootstrap). */
  implicitBootstrap?: boolean;
  pmOverride?: PackageManager;
  nameOverride?: string;
  /** Accountless-only flags that were passed, which a native iOS or macOS starter can't use. */
  accountlessFlags?: readonly string[];
  /** `--json`: a native starter asks for its name instead of defaulting it. */
  json?: boolean;
  /** A native starter runs this once its answers are settled, before writing. */
  beforeWrite?: (projectDir: string) => Effect.Effect<void, CliFailure, MainServices>;
  /** Answers for a native iOS or macOS starter; `flags` names the Apple flags that were passed. */
  apple?: {
    platform?: ApplePlatform;
    bundleId?: string;
    teamId?: string;
    signInWithApple?: boolean;
    flags: readonly string[];
  };
  /** Answers for a native Android starter; `flags` names the Android flags that were passed. */
  android?: {
    applicationId?: string;
    flags: readonly string[];
  };
  /** Flags any native starter takes (`--prebuilt-auth-ui`), which a web starter can't. */
  nativeFlags?: readonly string[];
};

export type BootstrapResult =
  | {
      projectDir: string;
      projectName: string;
      packageManager: PackageManager;
      apple?: undefined;
      android?: undefined;
    }
  | {
      projectDir: string;
      projectName: string;
      apple: AppleStarter;
      packageManager?: undefined;
      android?: undefined;
    }
  | {
      projectDir: string;
      projectName: string;
      android: AndroidStarter;
      packageManager?: undefined;
      apple?: undefined;
    };

/**
 * Interactive bootstrap flow.
 * `skipConfirm` means non-interactive: requires --framework and auto-resolves PM/project name.
 * `implicitBootstrap` only skips the initial "create a new one?" confirm — the rest of the flow stays interactive.
 */
export const promptAndBootstrap = Effect.fn("init.bootstrap")(function* (
  cwd: string,
  frameworkOverride: FrameworkInfo | undefined,
  {
    skipConfirm,
    implicitBootstrap = false,
    pmOverride,
    nameOverride,
    accountlessFlags = [],
    nativeFlags = [],
    json,
    apple,
    android,
    beforeWrite,
  }: BootstrapOverrides,
) {
  const prompts = yield* Prompts;

  // `--yes`, agent mode, or `--starter` already said yes.
  const wantBootstrap = yield* prompts.confirm({
    message: "No project detected. Would you like to create a new one?",
    default: true,
    answeredBy: {
      flag: "--yes",
      value: skipConfirm || implicitBootstrap ? Option.some(true) : Option.none(),
    },
  });
  if (!wantBootstrap) return yield* new UserAbortError();

  if (skipConfirm && !frameworkOverride) {
    return yield* new UsageError({
      message:
        "Non-interactive mode requires --framework for new projects. Example: clerk init --starter --framework next",
    });
  }

  // A Swift app name follows different rules, so a name for a starter that hasn't been
  // chosen yet is checked once the framework is known.
  const validateName = Effect.suspend(() => {
    if (nameOverride === undefined) return Effect.void;
    const valid = validateProjectName(nameOverride);
    return valid === true
      ? Effect.void
      : Effect.fail(new UsageError({ message: `Invalid --name "${nameOverride}": ${valid}` }));
  });
  if (frameworkOverride && frameworkOverride.dep !== "ios" && frameworkOverride.dep !== "android")
    yield* validateName;

  const choice = yield* pickFramework(frameworkOverride, apple?.platform);
  if (choice.kind === "android") {
    if (accountlessFlags.length) return yield* rejectAccountlessNative(accountlessFlags);
    if (apple?.flags.length) return yield* onlyFor(apple.flags, "iOS and macOS apps");
    return (yield* promptAndroidStarter(cwd, {
      skipConfirm,
      requireName: json,
      name: nameOverride,
      applicationId: android?.applicationId,
      beforeWrite,
    })) satisfies BootstrapResult as BootstrapResult;
  }
  if (choice.kind === "apple") {
    if (accountlessFlags.length) return yield* rejectAccountlessNative(accountlessFlags);
    if (android?.flags.length) return yield* onlyFor(android.flags, "Android apps");
    return (yield* promptAppleStarter(cwd, choice.platform, {
      skipConfirm,
      requireName: json,
      name: nameOverride,
      bundleId: apple?.bundleId,
      teamId: apple?.teamId,
      signInWithApple: apple?.signInWithApple,
      beforeWrite,
    })) satisfies BootstrapResult as BootstrapResult;
  }
  if (!frameworkOverride) yield* validateName;
  if (apple?.flags.length) return yield* onlyFor(apple.flags, "iOS and macOS apps");
  if (android?.flags.length) return yield* onlyFor(android.flags, "Android apps");
  if (nativeFlags.length) return yield* onlyFor(nativeFlags, "iOS, macOS, and Android apps");

  const { entry } = choice;
  // `--pm` and `--name` answer their prompts; `-y` and agent mode pick the rest.
  const pm =
    skipConfirm && pmOverride === undefined
      ? yield* resolvePackageManager
      : yield* pickPackageManager(pmOverride);
  // `askProjectName` and `findAvailableProjectName` both guarantee an unused dir.
  const projectName =
    skipConfirm && nameOverride === undefined
      ? yield* findAvailableProjectName(cwd, entry.defaultProjectName)
      : yield* askProjectName(entry, cwd, nameOverride);
  const projectDir = join(cwd, projectName);

  yield* generateProject(entry.label, entry.buildCommand(pm, projectName), cwd);

  if (!(yield* hasPackageJson(projectDir))) {
    return yield* new InitError({
      message: "Generator did not create a package.json.",
      code: "generator_failed",
    });
  }

  yield* installDependencies(pm, projectDir);

  yield* (yield* Log).blank;
  return {
    projectDir,
    projectName,
    packageManager: pm,
  } satisfies BootstrapResult as BootstrapResult;
});
