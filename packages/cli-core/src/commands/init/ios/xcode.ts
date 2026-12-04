import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  Context,
  type Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  type PlatformError,
  Ref,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { optionalEnv } from "../../../lib/environment.ts";
import { ERROR_CODE } from "../../../startup/errors.ts";
import { IOSSetupError, failureMessage, XcodeCommandError } from "../../../lib/errors.ts";
import { HostCapability } from "../../../lib/host-execution.ts";
import { Log } from "../../../lib/log.ts";
import { SafeFiles } from "../../../lib/safe-files.ts";
import { selectApplication, type ChooseApp } from "./discovery.ts";
import { configurationNames } from "./project.ts";
import { safeFilesAsInitStepError, type FileSnapshot, type FileStepError } from "./files.ts";
import { selectedSettings, settingsCommand, type Selection, type SetupInput } from "./plan.ts";
import { loadXcodeDefaults, type XcodeDefaults } from "./teams.ts";
import { parse, setupError } from "./types.ts";

const MAX_OUTPUT_BYTES = 8_000_000;

type Probe = { version: number[]; error: string };

/**
 * Runs Xcode's command-line tools for native setup, picking a compatible
 * Xcode without changing xcode-select. A lookup that found an Xcode is kept
 * for the rest of the run.
 */
export class Xcode extends Context.Service<Xcode>()("clerk-cli/commands/init/ios/Xcode", {
  make: Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fs = yield* FileSystem.FileSystem;
    const log = yield* Log;
    const host = yield* HostCapability;
    const selections = new Map<number, string | undefined>();
    let note: string | undefined;
    let defaults: XcodeDefaults | undefined;

    const developerEnv = (developerDir: string | undefined) =>
      developerDir ? { env: { DEVELOPER_DIR: developerDir }, extendEnv: true } : {};

    // The version, or why xcodebuild failed (an unaccepted license, say).
    const probe = (developerDir?: string): Effect.Effect<Probe> =>
      Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(
            ChildProcess.make("xcodebuild", ["-version"], {
              stdin: "ignore",
              ...developerEnv(developerDir),
            }),
          );
          const [output, error, exitCode] = yield* Effect.all(
            [
              Stream.mkString(Stream.decodeText(handle.stdout)),
              Stream.mkString(Stream.decodeText(handle.stderr)),
              handle.exitCode,
            ],
            { concurrency: "unbounded" },
          );
          if (exitCode !== 0) return { version: [], error };
          return {
            version:
              /Xcode (\d+)(?:\.(\d+))?/
                .exec(output)
                ?.slice(1)
                .map((n) => Number(n ?? 0)) ?? [],
            error: "",
          };
        }),
      ).pipe(
        Effect.timeoutOrElse({
          duration: "10 seconds",
          orElse: () => Effect.succeed({ version: [], error: "" }),
        }),
        Effect.orElseSucceed((): Probe => ({ version: [], error: "" })),
      );

    const selectXcode = Effect.fnUntraced(function* (minimumMajor: number) {
      const { version: current, error } = yield* probe();
      if ((current[0] ?? 0) >= minimumMajor) return undefined;
      // Only the Command Line Tools mean "no full Xcode here". Any other failure (an
      // unaccepted license, say) is best explained by xcodebuild itself, so let it run.
      if (!current.length && error && !/command line tools/i.test(error)) return undefined;
      let candidates: ({ path: string } & Probe)[] = [];
      if (Option.isNone(yield* optionalEnv("DEVELOPER_DIR"))) {
        const applications = yield* fs
          .readDirectory("/Applications")
          .pipe(Effect.orElseSucceed(() => [] as string[]));
        candidates = yield* Effect.forEach(
          applications.filter((name) => /^Xcode.*\.app$/.test(name)),
          (name) => {
            const path = join("/Applications", name, "Contents/Developer");
            return Effect.map(probe(path), (result) => ({ path, ...result }));
          },
          { concurrency: "unbounded" },
        );
        candidates.sort(
          (a, b) =>
            (b.version[0] ?? 0) - (a.version[0] ?? 0) || (b.version[1] ?? 0) - (a.version[1] ?? 0),
        );
        const chosen = candidates[0];
        if (chosen && (chosen.version[0] ?? 0) >= minimumMajor) {
          const reason = !current.length
            ? "the selected developer directory isn't a full Xcode"
            : `the default Xcode ${current.join(".")} can't open project.xcproj projects`;
          note = `Using Xcode ${chosen.version.join(".")} (${dirname(dirname(chosen.path))}): ${reason}.`;
          return chosen.path;
        }
      }
      const unlicensed = candidates.find((candidate) => /license/i.test(candidate.error));
      if (unlicensed)
        return yield* new IOSSetupError({
          message: `${dirname(dirname(unlicensed.path))} needs its license accepted. Open it once, or run \`sudo DEVELOPER_DIR="${unlicensed.path}" xcodebuild -license accept\`, then rerun clerk init.`,
          code: ERROR_CODE.IOS_SETUP_BLOCKED,
        });
      return yield* new IOSSetupError({
        message:
          minimumMajor > 1
            ? "This .xcproj project requires Xcode 27 or newer. Select a compatible Xcode in Xcode Settings > Locations, then rerun clerk init."
            : "Setup needs Xcode, and the selected developer directory isn't a full Xcode. Install Xcode, or select it with `sudo xcode-select -s /Applications/Xcode.app`, then rerun clerk init.",
        code: ERROR_CODE.IOS_SETUP_BLOCKED,
      });
    });

    /**
     * An installed Xcode of at least `minimumMajor`: Xcode 27 for JSON projects,
     * or any full Xcode when xcode-select points at the Command Line Tools.
     * Undefined means the default developer directory is fine.
     */
    const compatibleXcode = Effect.fnUntraced(function* (minimumMajor: number) {
      if (selections.has(minimumMajor)) return selections.get(minimumMajor);
      const selection = yield* selectXcode(minimumMajor);
      selections.set(minimumMajor, selection);
      return selection;
    });

    const decode = (chunks: ReadonlyArray<Uint8Array>) => Buffer.concat(chunks).toString("utf8");

    // `gathered` keeps what was read so far, for a command stopped before its output ends.
    const readCapped = (
      stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>,
      gathered: Ref.Ref<ReadonlyArray<Uint8Array>>,
    ) =>
      Stream.runFoldEffect(
        stream,
        () => 0,
        (size, chunk) => {
          const next = size + chunk.byteLength;
          if (next > MAX_OUTPUT_BYTES)
            return Effect.fail(
              XcodeCommandError.fromOutput(
                "Xcode returned more output than this setup can inspect.",
              ),
            );
          return Ref.update(gathered, (chunks) => [...chunks, chunk]).pipe(Effect.as(next));
        },
      ).pipe(Effect.andThen(Ref.get(gathered)), Effect.map(decode));

    const run = Effect.fn("Xcode.run")(function* (command: string[], root: string) {
      const project = command[command.indexOf("-project") + 1];
      // JSON projects need Xcode 27; any project needs a full Xcode, not the Command Line Tools.
      const developerDir =
        command[0] === "xcodebuild" && project
          ? yield* compatibleXcode(
              (yield* fs
                .exists(join(root, project, "project.xcproj"))
                .pipe(Effect.orElseSucceed(() => false)))
                ? 27
                : 1,
            )
          : undefined;
      const line = command.join(" ");
      yield* log.debug(`xcode: ${line} (cwd=${root})`);
      const stdoutRead = yield* Ref.make<ReadonlyArray<Uint8Array>>([]);
      const stderrRead = yield* Ref.make<ReadonlyArray<Uint8Array>>([]);
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner
            .spawn(
              ChildProcess.make(command[0]!, command.slice(1), {
                cwd: root,
                stdin: "ignore",
                ...developerEnv(developerDir),
              }),
            )
            .pipe(
              Effect.mapError((error) =>
                XcodeCommandError.fromOutput(
                  `Xcode could not start (${failureMessage(error)}). Install Xcode and select it with xcode-select, or use the manual setup instructions.`,
                ),
              ),
            );
          const [output, stderr, exitCode] = yield* Effect.all(
            [
              readCapped(handle.stdout, stdoutRead),
              readCapped(handle.stderr, stderrRead),
              handle.exitCode,
            ],
            { concurrency: "unbounded" },
          ).pipe(
            Effect.mapError((error) =>
              error instanceof XcodeCommandError
                ? error
                : XcodeCommandError.fromOutput(`\`${line}\` failed: ${failureMessage(error)}`),
            ),
          );
          if (exitCode !== 0) {
            yield* log.debug(`xcode: ${line} exited with code ${exitCode}`);
            return yield* XcodeCommandError.fromOutput(
              `\`${line}\` exited with code ${exitCode}.`,
              stderr,
            );
          }
          return output;
        }),
      ).pipe(
        Effect.timeoutOrElse({
          duration: command.includes("-resolvePackageDependencies") ? "10 minutes" : "30 seconds",
          // What Xcode printed before it was stopped says what it was stuck on.
          orElse: () =>
            Ref.get(stderrRead).pipe(
              Effect.flatMap((chunks) =>
                Effect.fail(
                  XcodeCommandError.fromOutput(
                    `\`${line}\` was stopped or timed out.`,
                    decode(chunks),
                  ),
                ),
              ),
            ),
        }),
      );
    });

    // Why the selected Xcode can't run `xcodebuild` (an unaccepted license, say).
    const selectedFailure = Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make("xcodebuild", ["-version"], { stdin: "ignore", stdout: "ignore" }),
        );
        const [error, exitCode] = yield* Effect.all(
          [Stream.mkString(Stream.decodeText(handle.stderr)), handle.exitCode],
          { concurrency: "unbounded" },
        );
        return exitCode === 0 ? undefined : error.trim() || "`xcodebuild -version` failed.";
      }),
    ).pipe(
      Effect.timeoutOrElse({
        duration: "10 seconds",
        orElse: () => Effect.succeed("`xcodebuild -version` failed."),
      }),
      Effect.orElseSucceed(() => "`xcodebuild` couldn't run."),
    );

    return {
      /**
       * Run an Xcode command in `root`, answering its stdout. A failure carries
       * the end of Xcode's own explanation.
       */
      run,
      /**
       * The `DEVELOPER_DIR` for an Xcode of at least `minimumMajor`, or
       * undefined when the xcode-select default is fine.
       */
      developerDirectory: compatibleXcode,
      /**
       * Why setup used an Xcode other than the xcode-select default, if it did.
       */
      nonDefaultNote: Effect.sync(() => note),
      /**
       * Why the selected Xcode can't run `xcodebuild` (an unaccepted license,
       * say), or undefined when it runs.
       */
      selectedFailure,
      /**
       * The teams and Organization Identifier from Xcode's settings, read
       * once per run.
       */
      defaults: Effect.suspend(() =>
        defaults
          ? Effect.succeed(defaults)
          : Effect.tap(
              loadXcodeDefaults().pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                Effect.provideService(HostCapability, host),
                Effect.provideService(Log, log),
              ),
              (loaded) => Effect.sync(() => (defaults = loaded)),
            ),
      ),
    } as const;
  }),
}) {
  static readonly layer: Layer.Layer<
    Xcode,
    never,
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | HostCapability | Log
  > = Layer.effect(this, this.make);
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export interface InspectOptions {
  root: string;
  project?: string;
  target?: string;
  chooseApp?: ChooseApp;
  resolvePackages?: boolean;
  progress?: (message: string) => Effect.Effect<void>;
  configuration?: string;
  sdk?: Selection["sdk"];
  products: "core" | "ui";
  minimumVersion: string;
}

export interface Inspection {
  input: SetupInput;
  document: FileSnapshot;
  settings: Record<string, string>;
  contexts: { selection: Selection; settingsJSON: string; settings: Record<string, string> }[];
  uncheckedConfigurations: string[];
  /** Every target's resolved settings in the unchecked configurations, for ownership checks; undefined when Xcode couldn't report them. */
  uncheckedSettingsJSON: string[] | undefined;
}

const generator = Effect.fn("ios.generator")(function* (
  root: string,
  project: string,
): Effect.fn.Return<SetupInput["managedBy"], FileStepError, SafeFiles> {
  const files = yield* SafeFiles;
  const paths = relative(root, join(root, project)).split(/[\\/]/).slice(0, -1);
  for (let depth = paths.length; depth >= 0; depth--) {
    const directory = join(root, ...paths.slice(0, depth));
    const names = new Set(
      (yield* safeFilesAsInitStepError(files.readDirectory(directory))).map((entry) => entry.name),
    );
    if (names.has("project.yml")) return "xcodegen";
    if (names.has("Project.swift") || names.has("Workspace.swift") || names.has("Tuist"))
      return "tuist";
  }
  return "xcode";
});

// Xcode may spell /private/var as /var on macOS; compare filesystem identity,
// for every target, since ownership checks compare their paths too.
const canonicalRows = Effect.fn("ios.canonicalRows")(function* (output: string) {
  const files = yield* SafeFiles;
  const rows = yield* Effect.try({
    try: (): unknown => JSON.parse(output),
    catch: () => setupError("Xcode did not return valid settings JSON."),
  });
  for (const item of Array.isArray(rows) ? rows : []) {
    const settings = object(item) && object(item.buildSettings) ? item.buildSettings : undefined;
    for (const key of ["PROJECT_FILE_PATH", "SRCROOT"])
      if (typeof settings?.[key] === "string")
        settings[key] = yield* safeFilesAsInitStepError(files.realPath(settings[key]));
  }
  return rows;
});

export const inspectSelectedProject = Effect.fn("ios.inspectSelectedProject")(function* (
  options: InspectOptions,
) {
  const xcode = yield* Xcode;
  const files = yield* SafeFiles;
  const root = yield* safeFilesAsInitStepError(files.realPath(options.root));
  const supplied =
    options.project && isAbsolute(options.project)
      ? relative(resolve(options.root), options.project)
      : options.project;
  const chosen = yield* selectApplication(root, supplied, options.target, options.chooseApp);
  const { project, document, format: projectFormat } = chosen;
  const target = { id: chosen.targetId, name: chosen.targetName };
  const declared = yield* parse(() =>
    configurationNames(document.source, projectFormat, target.id),
  );
  if (!declared.length || new Set(declared).size !== declared.length)
    return yield* setupError("The selected target must declare unambiguous build configurations.");
  const configurations = options.configuration
    ? [options.configuration]
    : ["Debug", "Release"].filter((name) => declared.includes(name));
  if (!configurations.length || configurations.some((name) => !declared.includes(name)))
    return yield* setupError("Choose a declared --xcode-configuration explicitly.");
  const contexts: Inspection["contexts"] = [];
  let resolved = false;
  for (const configuration of configurations) {
    const selection: Selection = {
      root,
      project,
      targetId: target.id,
      targetName: target.name,
      configuration,
      sdk: options.sdk ?? "iphoneos",
    };
    const command = settingsCommand(selection);
    if (!options.sdk) command.splice(command.indexOf("-sdk"), 2);
    const output = yield* xcode.run(command, root).pipe(
      Effect.catch((error) => {
        // Only a missing package checkout is fixed by resolving packages; anything
        // else (license, Command Line Tools, a broken project) would just retry.
        const needsPackages = error instanceof XcodeCommandError && /package/i.test(error.stderr);
        if (!options.resolvePackages || resolved || !needsPackages) return Effect.fail(error);
        resolved = true;
        return Effect.andThen(
          resolvePackages(root, project, options.progress),
          xcode.run(command, root),
        );
      }),
    );
    const rows = yield* canonicalRows(output);
    const row = Array.isArray(rows)
      ? rows.find((item) => object(item) && item.target === target.name)
      : undefined;
    const reported = object(row) && object(row.buildSettings) ? row.buildSettings : undefined;
    const settingsJSON = JSON.stringify(rows);
    if (!options.sdk) {
      const sdk = reported?.PLATFORM_NAME;
      if (sdk !== "iphoneos" && sdk !== "iphonesimulator" && sdk !== "macosx")
        return yield* setupError(
          "Select an iOS or macOS build context; this platform needs manual setup.",
        );
      selection.sdk = sdk;
    }
    const settings = yield* parse(() => selectedSettings(selection, settingsJSON));
    contexts.push({ selection, settingsJSON, settings });
  }
  if (new Set(contexts.map((context) => context.selection.sdk)).size !== 1)
    return yield* setupError(
      "Configurations resolve to different platforms; inspect them separately with --xcode-configuration.",
    );
  const { selection, settingsJSON, settings } = contexts[0]!;
  const uncheckedConfigurations = declared.filter((name) => !configurations.includes(name));
  // Another target may use the app's entitlements only in a configuration that wasn't selected.
  let uncheckedSettingsJSON: string[] | undefined = [];
  for (const configuration of uncheckedConfigurations) {
    // No -sdk: each target resolves for its own platform, so SDK-conditional entitlements stay visible.
    const command = settingsCommand({ ...selection, configuration });
    command.splice(command.indexOf("-sdk"), 2);
    const output = yield* xcode.run(command, root).pipe(
      Effect.tap((text) => parse(() => JSON.parse(text) as unknown)),
      Effect.option,
    );
    if (Option.isNone(output)) {
      uncheckedSettingsJSON = undefined;
      break;
    }
    uncheckedSettingsJSON.push(output.value);
  }
  return {
    document,
    settings,
    contexts,
    uncheckedConfigurations,
    uncheckedSettingsJSON,
    input: {
      selection,
      settingsJSON,
      projectSource: document.source,
      managedBy: yield* generator(root, project),
      projectFormat,
      products: options.products,
      minimumVersion: options.minimumVersion,
    },
  } satisfies Inspection;
});

// An open Xcode starts resolving the packages as soon as setup adds one, in the same
// DerivedData checkout folder, so xcodebuild can read a checkout Xcode hasn't finished writing.
const XCODE_RESOLVING = /SourcePackages\/checkouts\/[^']*Package\.swift' cannot be accessed/;
const XCODE_RESOLVING_RETRY_DELAYS: ReadonlyArray<Duration.Input> = [
  "5 seconds",
  "10 seconds",
  "15 seconds",
];

/** Whether package resolution failed because an open Xcode was resolving the same packages. */
export const xcodeWasResolving = (error: unknown): boolean =>
  error instanceof XcodeCommandError && XCODE_RESOLVING.test(error.stderr);

export const resolvePackages = Effect.fn("ios.resolvePackages")(function* (
  root: string,
  project: string,
  progress?: (message: string) => Effect.Effect<void>,
  retryDelays: ReadonlyArray<Duration.Input> = XCODE_RESOLVING_RETRY_DELAYS,
) {
  const xcode = yield* Xcode;
  const message = "Resolving Swift packages with Xcode (downloads may take a few minutes)...";
  const report = progress ?? (() => Effect.void);
  const resolve = xcode.run(
    ["xcodebuild", "-resolvePackageDependencies", "-project", project],
    root,
  );
  // Retry while an open Xcode is resolving the same packages, waiting longer each time.
  const attempt = (index: number): typeof resolve =>
    resolve.pipe(
      Effect.catch((error) => {
        const delay = retryDelays[index];
        if (!xcodeWasResolving(error) || delay === undefined) return Effect.fail(error);
        return report(
          "Xcode is resolving this project's packages too; waiting for it to finish...",
        ).pipe(Effect.andThen(Effect.sleep(delay)), Effect.andThen(attempt(index + 1)));
      }),
    );
  yield* report(message);
  yield* Effect.scoped(
    Effect.gen(function* () {
      // The download can run for minutes, so repeat the message while it does.
      if (progress)
        yield* Effect.forkScoped(Effect.forever(Effect.delay(report(message), "15 seconds")));
      yield* attempt(0);
    }),
  ).pipe(
    Effect.mapError((error) => {
      const stderr = error instanceof XcodeCommandError ? error.stderr : failureMessage(error);
      return XcodeCommandError.fromOutput(
        XCODE_RESOLVING.test(stderr)
          ? "Swift package resolution didn't finish because Xcode is resolving this project's packages itself. Let Xcode finish (its activity bar shows package resolution), then run clerk init again."
          : "Swift package resolution failed. Check network access and private-package credentials in Xcode, then retry. Project edits and downloaded packages may remain.",
        stderr,
      );
    }),
  );
  yield* report("Swift packages resolved.");
});
