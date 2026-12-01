import { join } from "node:path";
import { Effect, FileSystem, Option } from "effect";
import { ERROR_CODE } from "../../../startup/errors.ts";
import { InitError, type NativeStarterInputError } from "../../../lib/errors.ts";
import { HostCapability } from "../../../lib/host-execution.ts";
import { quoteArg } from "../../../lib/json-body.ts";
import { Log } from "../../../lib/log.ts";
import { type FlagAnswer, Prompts } from "../../../lib/prompts.ts";
import { starterInputRequired } from "../native/starter-input.ts";
import { validBundle } from "./identity.ts";
import {
  SWIFT_TARGET_NAME,
  TEAM_ID,
  writeStarterProject,
  type ApplePlatform,
} from "./starter-project.ts";
import type { AppleTeam, XcodeDefaults } from "./teams.ts";
import { Xcode } from "./xcode.ts";

export const APPLE_STARTERS: { label: string; platform: ApplePlatform }[] = [
  { label: "iOS (SwiftUI)", platform: "ios" },
  { label: "macOS (SwiftUI)", platform: "macos" },
];

/** What the new Xcode project was created with, for the native setup that follows. */
export interface AppleStarter {
  platform: ApplePlatform;
  bundleIdentifier: string;
  teamId: string;
  personalTeam: boolean;
}

export interface AppleStarterOptions<E = never, R = never> {
  /** Non-interactive: take every answer from flags or Xcode's settings. */
  skipConfirm: boolean;
  /** `--json`: the user names the app, so a missing `--name` is asked for instead of defaulted. */
  requireName?: boolean;
  name?: string;
  bundleId?: string;
  teamId?: string;
  signInWithApple?: boolean;
  /** Runs once every answer is settled, right before the app is written; a failure writes nothing. */
  beforeWrite?: (projectDir: string) => Effect.Effect<void, E, R>;
}

const DEFAULT_NAME = "MyClerkApp";
const PERSONAL_TEAM_NOTE: Record<ApplePlatform, string> = {
  ios: "A Personal Team runs the app in the simulator. A real device, Associated Domains, and Sign in with Apple need a paid Apple Developer Program team.",
  // A Mac app has no simulator, so it's signed for real; setup leaves Associated Domains out.
  macos:
    "A Personal Team runs the app on this Mac without Associated Domains, so passkeys and password AutoFill stay off. They and Sign in with Apple need a paid Apple Developer Program team.",
};

// The target name becomes the app's module name, so it can't be one the app imports.
const IMPORTED_MODULES = new Set(["Swift", "SwiftUI", "Foundation", "ClerkKit", "ClerkKitUI"]);

function nameProblem(name: string): string | undefined {
  if (!SWIFT_TARGET_NAME.test(name))
    return "App name must start with a letter and use only letters, numbers, and underscores, like MyApp.";
  if (IMPORTED_MODULES.has(name))
    return `${name} is a module the app imports. Pick a different name, like MyApp.`;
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
 * as given and typed text once trimmed. The prompt validates as the user types, so it checks
 * against `existing`, what's there now.
 */
const askName = (
  name: string | undefined,
  suggested?: string,
  existing: ReadonlySet<string> = new Set(),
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
          (existing.has(candidate)
            ? `Directory '${candidate}' already exists. Pick a different name.`
            : undefined)
        );
      },
    }),
  ).pipe(Effect.map((answer) => answer.trim()));

const chooseName = Effect.fnUntraced(function* (
  cwd: string,
  options: AppleStarterOptions<unknown, unknown>,
) {
  // A `--name` that is taken is left to the caller, which keeps its `project_dir_exists` code.
  if (options.name) return yield* askName(options.name);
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
  const existing = new Set(
    yield* Effect.flatMap(FileSystem.FileSystem, (fs) =>
      fs.readDirectory(cwd).pipe(Effect.orElseSucceed((): string[] => [])),
    ),
  );
  for (;;) {
    const name = yield* askName(undefined, suggested, existing);
    if (!(yield* dirExists(join(cwd, name)))) return name;
    yield* (yield* Log).warn(`Directory '${name}' already exists. Pick a different name.`);
  }
});

function bundleProblem(value: string): string | undefined {
  return validBundle(value)
    ? undefined
    : "Enter a reverse-DNS Bundle ID of up to 255 characters, like com.example.MyApp.";
}

const chooseBundleIdentifier = Effect.fnUntraced(function* (
  name: string,
  options: AppleStarterOptions<unknown, unknown>,
  defaults: XcodeDefaults,
) {
  const flag = options.bundleId || undefined;
  // A Bundle ID allows letters, digits, hyphens, and periods; like Xcode, turn a name's underscores into hyphens.
  const component = name.replace(/_/g, "-");
  const prefixed = defaults.bundleIdentifierPrefix
    ? `${defaults.bundleIdentifierPrefix}.${component}`
    : undefined;
  const suggested = prefixed && !bundleProblem(prefixed) ? prefixed : undefined;
  if (flag === undefined && options.skipConfirm) {
    if (suggested) return suggested;
    return yield* starterInputRequired(
      `--bundle-id is required for a new app when Xcode has no usable Organization Identifier. Example: --bundle-id com.example.${component}`,
      "bundleId",
    );
  }
  const value = yield* (yield* Prompts).text({
    message: "Bundle ID:",
    default: suggested,
    placeholder: suggested ? undefined : `com.example.${component}`,
    answeredBy: {
      flag: "--bundle-id",
      value: Option.fromNullishOr(flag),
      invalid: (problem) =>
        starterInputRequired(`Invalid --bundle-id "${flag}": ${problem}`, "bundleId"),
    },
    // The flag's value is checked as given, typed text once trimmed.
    validate: (input) => bundleProblem(flag ?? input?.trim() ?? ""),
  });
  return value.trim();
});

function teamLabel(team: AppleTeam, platform: ApplePlatform): string {
  // Xcode already names a free team like "Sean Perez (Personal Team)".
  const name =
    team.personal && !/personal team/i.test(team.name) ? `${team.name} (Personal Team)` : team.name;
  const limit = platform === "ios" ? " · simulator only" : " · no passkeys or AutoFill";
  return `${name} · ${team.id}${team.personal ? limit : ""}`;
}

/**
 * The "Apple Developer Team ID:" prompt, answered by `answeredBy` (`--team-id`) when it has a
 * value.
 */
const enterTeamId = Effect.fnUntraced(function* (
  answeredBy: FlagAnswer<string, NativeStarterInputError>,
) {
  const value = yield* (yield* Prompts).text({
    message: "Apple Developer Team ID:",
    placeholder: "10 characters, from Xcode › Settings › Accounts",
    answeredBy,
    validate: (input) =>
      TEAM_ID.test(input?.trim() ?? "")
        ? undefined
        : "Enter the 10-character Team ID from Xcode › Settings › Accounts.",
  });
  return value.trim();
});

const NO_TEAM =
  "No Apple Developer team found in Xcode. Sign in to Xcode with your Apple Account (Xcode › Settings › Accounts), or pass --team-id.";

const chooseTeam = Effect.fnUntraced(function* (
  options: AppleStarterOptions<unknown, unknown>,
  teams: AppleTeam[],
  platform: ApplePlatform,
) {
  const flag = options.teamId || undefined;
  const answeredBy: FlagAnswer<string, NativeStarterInputError> = {
    flag: "--team-id",
    value: Option.fromNullishOr(flag),
    invalid: () =>
      starterInputRequired(
        `Invalid --team-id "${flag}": use the 10-character Team ID from Xcode › Settings › Accounts.`,
        "teamId",
        // Sign in with Apple can't use a Personal Team, so only teams that could sign it are offered.
        { choices: options.signInWithApple ? teams.filter((team) => !team.personal) : teams },
      ),
  };
  if (flag !== undefined) {
    const id = yield* enterTeamId(answeredBy);
    return teams.find((team) => team.id === id) ?? { id, name: id, personal: false };
  }
  if (options.skipConfirm) {
    const paid = teams.filter((team) => !team.personal);
    const candidates = paid.length ? paid : teams;
    if (candidates.length === 1) return candidates[0]!;
    return yield* starterInputRequired(
      candidates.length
        ? `Choose the Apple Developer team with --team-id: ${candidates.map((team) => teamLabel(team, platform)).join(", ")}.`
        : NO_TEAM,
      "teamId",
      { choices: candidates },
    );
  }
  if (!teams.length) {
    yield* Log.use((log) => log.info(NO_TEAM));
    const id = yield* enterTeamId(answeredBy);
    return { id, name: id, personal: false };
  }
  const choice = yield* (yield* Prompts).select<AppleTeam | "enter">({
    message: "Apple Developer team:",
    choices: [
      ...teams.map((team) => ({ name: teamLabel(team, platform), value: team })),
      { name: "Enter a Team ID", value: "enter" as const },
    ],
    answeredBy: { flag: "--team-id", value: Option.none() },
  });
  if (choice !== "enter") return choice;
  const id = yield* enterTeamId(answeredBy);
  return teams.find((team) => team.id === id) ?? { id, name: id, personal: false };
});

// The Clerk SDK needs Swift 6.2, and setup builds the starter with the selected Xcode, so check
// it before writing anything a too-old Xcode couldn't open.
const MINIMUM_XCODE = 26;

const unsupported = (message: string) =>
  new InitError({ message, code: ERROR_CODE.BOOTSTRAP_UNSUPPORTED });

const assertStarterXcode = Effect.gen(function* () {
  const xcode = yield* Xcode;
  // The Xcode lookup leaves a selected Xcode that can't run for setup's xcodebuild to explain,
  // which would come after the starter is written. Only the Command Line Tools are its to handle.
  const failure = yield* xcode.selectedFailure;
  if (failure && !/command line tools/i.test(failure))
    return yield* unsupported(
      `The selected Xcode can't run yet: ${failure}\nFix that, then run clerk init --starter again.`,
    );
  const developerDir = yield* xcode.developerDirectory(MINIMUM_XCODE).pipe(
    Effect.mapError((error) =>
      // Keep the license fix it names for an installed Xcode; its other messages are about existing projects.
      /license/i.test(error.message)
        ? error
        : unsupported(
            `A new iOS or macOS app needs Xcode ${MINIMUM_XCODE} or later. Install it, then run clerk init --starter again.`,
          ),
    ),
  );
  if (developerDir)
    return yield* unsupported(
      `A new iOS or macOS app needs Xcode ${MINIMUM_XCODE} or later as the selected Xcode. Select it with \`sudo xcode-select -s ${quoteArg(developerDir)}\`, then run clerk init --starter again.`,
    );
});

const writeAppleStarter = Effect.fnUntraced(function* <E, R>(
  cwd: string,
  platform: ApplePlatform,
  options: AppleStarterOptions<E, R>,
) {
  const log = yield* Log;
  if (!(yield* (yield* HostCapability).xcode))
    return yield* unsupported(
      "A new iOS or macOS app needs Xcode on macOS. Install Xcode, then run clerk init --starter again.",
    );
  yield* assertStarterXcode;
  const defaults = yield* (yield* Xcode).defaults;
  const name = yield* chooseName(cwd, options);
  const projectDir = join(cwd, name);
  if (yield* dirExists(projectDir))
    return yield* starterInputRequired(
      `Directory '${name}' already exists. Pick a different name or remove it first.`,
      "name",
      {},
      ERROR_CODE.PROJECT_DIR_EXISTS,
    );
  const bundleIdentifier = yield* chooseBundleIdentifier(name, options, defaults);
  const team = yield* chooseTeam(options, defaults.teams, platform);
  if (team.personal) {
    if (options.signInWithApple)
      return yield* starterInputRequired(
        "Sign in with Apple needs a paid Apple Developer Program team. Choose a paid team with --team-id, or drop --sign-in-with-apple.",
        "teamId",
        { choices: defaults.teams.filter((candidate) => !candidate.personal) },
      );
    yield* log.info(PERSONAL_TEAM_NOTE[platform]);
  }
  if (options.beforeWrite) yield* options.beforeWrite(projectDir);

  yield* log.blank;
  yield* log.info(`Creating \`${name}\` ${platform === "ios" ? "iOS" : "macOS"} app...`);
  yield* writeStarterProject(projectDir, {
    name,
    bundleIdentifier,
    teamId: team.id,
    platform,
  });
  return {
    projectDir,
    projectName: name,
    apple: {
      platform,
      bundleIdentifier,
      teamId: team.id,
      personalTeam: team.personal,
    } satisfies AppleStarter,
  };
});

/**
 * Asks for the new app's name, Bundle ID, and Apple Developer team, then writes a SwiftUI
 * starter that native setup recognizes. Every answer is settled before anything is written.
 */
export const promptAppleStarter = <E = never, R = never>(
  cwd: string,
  platform: ApplePlatform,
  options: AppleStarterOptions<E, R>,
) => writeAppleStarter(cwd, platform, options).pipe(Effect.provide(Xcode.layer));
