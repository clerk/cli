/**
 * Runs native Apple setup programs over the real service graph for their
 * tests. Projects live in memory ({@link NativeProject}) on the fake
 * platform's FileSystem and SafeFiles, `git` answers from the project's fake
 * repository, `xcodebuild` from a scripted runner, and the Platform API from
 * handler objects shaped like the endpoints it calls. Only {@link runOnHost}
 * touches the disk.
 */

import { Effect } from "effect";
import { toFailure } from "../../../lib/errors.ts";
import type {
  Application,
  InstanceConfigSchema,
  IOSApplication,
  NativeSettings,
} from "../../../lib/plapi.ts";
import type { MainServices } from "../../../lib/runtime.ts";
import { runCommand } from "../../../test/lib/effect.ts";
import { liveSafeFiles } from "../../../lib/safe-files.ts";
import { realFileSystem } from "../../../test/lib/init-platform.ts";
import {
  failureOf,
  fakePlatform,
  type FakePlatformOptions,
  inMemoryFileSystem,
  jsonResponse,
  type ProcessResult,
  type RecordedRequest,
  type SpawnedCommand,
} from "../../../test/lib/platform.ts";
import { Xcode } from "./xcode.ts";
import { canSetUpXcode } from "../../../lib/xcode-tools.ts";
import { nativeProject, type NativeProject } from "./native-project-test-helpers.ts";

const PLAPI_URL = "https://plapi.clerk.test";

/** A scripted `xcodebuild`: its stdout, or a thrown {@link XcodeFailure}. */
export type CommandRunner = (command: string[], root: string) => Promise<string>;

/** What a scripted command fails with: `stderr` and a non-zero exit. */
export class XcodeFailure extends Error {
  constructor(
    readonly stderr: string,
    readonly exitCode = 65,
  ) {
    super(stderr);
  }
}

/** An error response a fake endpoint answers with, by throwing it. */
export class ApiAnswer extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`API answered ${status}`);
  }
}

/** The Platform API's native endpoints. A thrown {@link ApiAnswer} answers with its status. */
export interface NativeAPI {
  listApplications(): Promise<Application[]>;
  fetchApplication(
    applicationId: string,
    options: { includeSecretKeys: boolean },
  ): Promise<Application>;
  getNativeSettings(applicationId: string, instanceId: string): Promise<NativeSettings>;
  listIOSApplications(applicationId: string, instanceId: string): Promise<IOSApplication[]>;
  createIOSApplication(
    applicationId: string,
    instanceId: string,
    params: { app_id_prefix: string; bundle_id: string },
    idempotencyKey: string,
  ): Promise<IOSApplication>;
  enableNativeApi(applicationId: string, instanceId: string): Promise<NativeSettings>;
}

/** The Platform API's instance config endpoints, as native Apple sign-in uses them. */
export interface IOSNativeAppleAPI {
  fetchInstanceConfig(
    applicationId: string,
    instanceId: string,
    keys?: string[],
  ): Promise<Record<string, unknown>>;
  fetchInstanceConfigSchema(
    applicationId: string,
    instanceId: string,
    keys?: string[],
  ): Promise<InstanceConfigSchema>;
  patchInstanceConfig(
    applicationId: string,
    instanceId: string,
    config: Record<string, unknown>,
    options: { dryRun: boolean; ifMatch: string },
  ): Promise<Record<string, unknown>>;
}

/** The fakes a native setup program runs against. */
export interface NativeDependencies {
  /** The project the program reads and writes; an empty one when unset. */
  project?: NativeProject;
  run?: CommandRunner;
  api?: Partial<NativeAPI>;
  appleAPI?: Partial<IOSNativeAppleAPI>;
}

/** The rest of the world: the mode and the answers to prompts. */
export type NativeScenario = Pick<
  FakePlatformOptions,
  "confirms" | "confirm" | "selects" | "select" | "texts" | "text" | "xcode"
> & {
  readonly mode?: "human" | "agent";
  /** Runs every spawned process instead of the scripted ones. */
  readonly processes?: FakePlatformOptions["spawn"];
  /** Reads and writes the real disk instead of the project, for {@link runOnHost}. */
  readonly onHost?: boolean;
};

const applicationPath = /^\/v1\/platform\/applications\/([^/]+)(?:\/instances\/([^/]+)\/(.+))?$/;

/** Answer `request` from the handlers, or `undefined` for a route they don't cover. */
async function answer(
  request: RecordedRequest,
  api: Partial<NativeAPI>,
  appleAPI: Partial<IOSNativeAppleAPI>,
): Promise<unknown> {
  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === "/v1/platform/applications")
    return api.listApplications?.();
  const match = applicationPath.exec(url.pathname);
  if (!match) return undefined;
  const [, app, instance, rest] = match.map((part) => part && decodeURIComponent(part));
  const keys = url.searchParams.getAll("keys");
  const body = request.body ? JSON.parse(request.body) : undefined;
  const route = `${request.method} ${rest ?? ""}`;
  switch (route) {
    case "GET ":
      return api.fetchApplication?.(app!, {
        includeSecretKeys: url.searchParams.get("include_secret_keys") === "true",
      });
    case "GET native_settings":
      return api.getNativeSettings?.(app!, instance!);
    case "PATCH native_settings":
      return api.enableNativeApi?.(app!, instance!);
    case "GET native_applications/ios":
      return api.listIOSApplications?.(app!, instance!);
    case "POST native_applications/ios":
      return api.createIOSApplication?.(
        app!,
        instance!,
        body,
        request.headers["idempotency-key"] ?? "",
      );
    case "GET config":
      return appleAPI.fetchInstanceConfig?.(app!, instance!, keys);
    case "GET config/schema":
      return appleAPI.fetchInstanceConfigSchema?.(app!, instance!, keys);
    case "PATCH config":
      return appleAPI.patchInstanceConfig?.(app!, instance!, body, {
        dryRun: url.searchParams.get("dry_run") === "true",
        ifMatch: request.headers["if-match"] ?? "",
      });
    default:
      return undefined;
  }
}

/** A command run for real, with the environment the spawn added. */
export async function hostProcess({
  command,
  args,
  cwd,
  env,
}: SpawnedCommand): Promise<ProcessResult> {
  const child = Bun.spawn([command, ...args], {
    cwd,
    env: env ? { ...process.env, ...env } : process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
}

/**
 * The processes native setup spawns: `git` from the project's repository,
 * Xcode's version probe as Xcode 27, and everything else from
 * `dependencies.run`.
 */
export const nativeProcesses =
  (dependencies: NativeDependencies) =>
  async (spawned: SpawnedCommand): Promise<ProcessResult> => {
    const { command, args, cwd = "" } = spawned;
    if (command === "git")
      return (
        dependencies.project?.git(spawned) ?? { exitCode: 128, stderr: "not a git repository" }
      );
    if (command === "xcodebuild" && args[0] === "-version")
      return { stdout: "Xcode 27.0\nBuild version 27A1\n" };
    if (!dependencies.run) return { exitCode: 1, stderr: `${command} is not scripted` };
    try {
      return { stdout: await dependencies.run([command, ...args], cwd) };
    } catch (error) {
      return error instanceof XcodeFailure
        ? { exitCode: error.exitCode, stderr: error.stderr }
        : { exitCode: 1, stderr: error instanceof Error ? error.message : String(error) };
    }
  };

/** The Platform API's native endpoints, answered by `dependencies.api` and `appleAPI`. */
export const nativeResponses =
  (dependencies: NativeDependencies) =>
  async (request: RecordedRequest): Promise<Response | undefined> => {
    try {
      const value = await answer(request, dependencies.api ?? {}, dependencies.appleAPI ?? {});
      return value === undefined ? undefined : jsonResponse(value);
    } catch (error) {
      // An API error answers with its status; anything else is a lost connection.
      if (error instanceof ApiAnswer) return new Response(error.body, { status: error.status });
      throw error;
    }
  };

/**
 * Run `program` against `dependencies`, read as it runs, and answer what the
 * CLI would see: its result, or the failure the global handler gets.
 */
export const runNativeExitEffect = Effect.fn("runNativeExit")(function* <A, E>(
  program: Effect.Effect<A, E, MainServices | Xcode>,
  dependencies: NativeDependencies = {},
  { mode = "agent", processes, xcode = true, onHost = false, ...prompts }: NativeScenario = {},
) {
  const project = dependencies.project ?? nativeProject();
  const platform = fakePlatform({
    ...prompts,
    // Native setup runs on a Mac with Xcode unless a test says otherwise.
    xcode,
    ...(onHost
      ? { fileSystem: realFileSystem, safeFiles: liveSafeFiles }
      : { fileSystem: inMemoryFileSystem(project.files), safeFiles: project.safeFiles.service }),
    env: { CLERK_PLATFORM_API_KEY: "ak_test", CLERK_PLATFORM_API_URL: PLAPI_URL },
    spawn: processes ?? nativeProcesses(dependencies),
    respond: nativeResponses(dependencies),
  });
  const exit = yield* runCommand(Effect.provide(program, Xcode.layer), platform.layer, mode);
  const failure = failureOf(exit);
  return {
    exit,
    error: failure === undefined ? undefined : toFailure(failure),
    spawned: platform.spawned,
    requests: platform.requests,
    prompted: platform.prompted,
  };
});

/**
 * {@link runNativeExitEffect}, succeeding with the program's result or failing
 * with the error the CLI would report.
 */
export const runNativeEffect = <A, E>(
  program: Effect.Effect<A, E, MainServices | Xcode>,
  dependencies?: NativeDependencies,
  scenario?: NativeScenario,
): Effect.Effect<A, unknown> =>
  runNativeExitEffect(program, dependencies, scenario).pipe(
    Effect.flatMap(({ exit, error }) =>
      exit._tag === "Success"
        ? Effect.succeed(exit.value)
        : Effect.fail(error ?? new Error("The native setup program was interrupted.")),
    ),
  );

/**
 * {@link runNativeExitEffect} as a promise, for callers outside an Effect
 * test (`scripts/apple-setup`).
 */
export async function runNativeExit<A, E>(
  program: Effect.Effect<A, E, MainServices | Xcode>,
  dependencies?: NativeDependencies,
  scenario?: NativeScenario,
) {
  return Effect.runPromise(runNativeExitEffect(program, dependencies, scenario));
}

/**
 * {@link runNativeEffect} as a promise, rejecting with the error the CLI
 * would report.
 */
export async function runNative<A, E>(
  program: Effect.Effect<A, E, MainServices | Xcode>,
  dependencies?: NativeDependencies,
  scenario?: NativeScenario,
): Promise<A> {
  const { exit, error } = await runNativeExit(program, dependencies, scenario);
  if (exit._tag === "Success") return exit.value;
  throw error ?? new Error("The native setup program was interrupted.");
}

/**
 * {@link runNative} with real processes, for the probes in
 * `scripts/apple-setup` that drive the installed Xcode against disposable
 * fixtures. The Platform API stays fake.
 */
export async function runOnHost<A, E>(
  program: Effect.Effect<A, E, MainServices | Xcode>,
  dependencies?: NativeDependencies,
): Promise<A> {
  return runNative(program, dependencies, {
    processes: hostProcess,
    xcode: canSetUpXcode(),
    onHost: true,
  });
}

/** The command lines a run spawned, without `git` or Xcode's version probe. */
export const xcodeCommands = (spawned: ReadonlyArray<SpawnedCommand>) =>
  spawned
    .filter(({ command, args }) => command !== "git" && args[0] !== "-version")
    .map(({ command, args }) => [command, ...args]);
