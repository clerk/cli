/**
 * Runs migrate programs over the real service graph with a fake platform,
 * moving the fake platform's `TestClock` until the program settles, so rate
 * pacing and 429 backoffs pass without waiting in real time.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { Effect, Exit, Fiber, FileSystem, Layer, type Scope } from "effect";
import { TestClock } from "effect/testing";
import { toFailure } from "../../lib/errors.ts";
import type { UserSettingsJSON } from "../../lib/fapi.ts";
import type { MainServices, PlatformServices } from "../../lib/runtime.ts";
import { Telemetry } from "../../lib/telemetry.ts";
import type { Failure } from "../../startup/failure.ts";
import type { SoftExitOutcome, TelemetryStage } from "../../startup/telemetry.ts";
import { captureTelemetry, runCommand } from "../../test/lib/effect.ts";
import { failureOf, type RecordedRequest, reportedFailureOf } from "../../test/lib/platform.ts";
import type { FieldAnalysis } from "./lib/analysis.ts";
import { setAssumeYes } from "./lib/assume-yes.ts";
import type { RunRecord, UserLine } from "./lib/run-store.ts";
import { terminal } from "./lib/terminal.ts";
import type { MigrateRunOptions } from "./run.ts";
import { __resetCustomSourcesForTesting } from "./sources/registry.ts";

export interface DriveOptions {
  readonly mode?: "human" | "agent";
  /** How far the clock moves per step. */
  readonly stepMs?: number;
  /** The clock time after which the program is left to finish on its own. */
  readonly maxMs?: number;
  /** Runs alongside the program once it has started, e.g. to interrupt it. */
  readonly during?: (
    fiber: Fiber.Fiber<unknown, unknown>,
  ) => Effect.Effect<void, never, MainServices>;
}

/** Steps the platform's `TestClock` until `program` exits, then joins it. */
const stepClock = <A, E>(
  program: Effect.Effect<A, E, MainServices>,
  { stepMs = 10, maxMs = 600_000, during }: DriveOptions,
) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(program);
    if (during) yield* Effect.forkChild(during(fiber));
    for (let elapsed = 0; elapsed < maxMs && !fiber.pollUnsafe(); elapsed += stepMs) {
      yield* Effect.yieldNow;
      yield* TestClock.adjust(stepMs);
    }
    return yield* Fiber.join(fiber);
  });

/**
 * Runs `program` over the full service graph on `platform`, advancing the fake
 * platform's clock a step at a time (yielding between steps, so requests the
 * fake platform answers from promises resolve) until it exits. Returns the
 * `Exit`; `yield*` it inside `it.effect`.
 */
export const drive = <A, E>(
  program: Effect.Effect<A, E, MainServices>,
  platform: Layer.Layer<PlatformServices>,
  options: DriveOptions = {},
) => runCommand(stepClock(program, options), platform, options.mode);

/** The real disk, as the platform `FileSystem`, for tests that work in a temp dir. */
export const realFileSystem = (): FileSystem.FileSystem =>
  Effect.runSync(
    Effect.gen(function* () {
      return yield* FileSystem.FileSystem;
    }).pipe(Effect.provide(BunFileSystem.layer)),
  );

/** A new directory on the real disk (its real path), removed when the scope closes. */
export const tempDir = (prefix?: string): Effect.Effect<string, never, Scope.Scope> =>
  realFileSystem()
    .makeTempDirectoryScoped(prefix === undefined ? undefined : { prefix })
    .pipe(
      Effect.map((dir) => fs.realpathSync(dir)),
      Effect.orDie,
    );

/**
 * Takes the terminal away until the scope closes, as `CLERK_MODE=human` with
 * no TTY and no `/dev/tty` would.
 */
export const withoutTerminal: Effect.Effect<void, never, Scope.Scope> = Effect.acquireRelease(
  Effect.sync(() => {
    const real = terminal.available;
    terminal.available = () => false;
    return real;
  }),
  (real) =>
    Effect.sync(() => {
      terminal.available = real;
    }),
).pipe(Effect.asVoid);

/**
 * Forgets the sources `--source <path>` registered when the scope closes, so
 * one test's custom source is never another's.
 */
export const customSources: Effect.Effect<void, never, Scope.Scope> = Effect.addFinalizer(() =>
  Effect.sync(__resetCustomSourcesForTesting),
);

/**
 * Runs `run` inside the telemetry context `captureTelemetry` opens for
 * `command`, and returns the payload sent. A failed exit is classified as the
 * global handler's failure; with `softExit`, a run that succeeded with an exit
 * code sets it, as the command's adapter does.
 */
export const telemetryOf = <A, E, R>(
  command: string,
  run: Effect.Effect<Exit.Exit<A, E>, never, R>,
  { softExit = false }: { readonly softExit?: boolean } = {},
) =>
  Effect.gen(function* () {
    const telemetry = yield* captureTelemetry(command);
    const exit = yield* run;
    const failure = failureOf(exit);
    const code = Exit.isSuccess(exit)
      ? (exit.value as { exitCode?: number } | undefined)?.exitCode
      : undefined;
    if (softExit && code) process.exitCode = code;
    return yield* telemetry.payload({
      failure: failure === undefined ? undefined : toFailure(failure),
    });
  });

/** Records `-y` as `value` until the scope closes, as the `migrate` group's hook does. */
export const assumeYes = (value = true): Effect.Effect<void, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() => setAssumeYes(value)),
    () => Effect.sync(() => setAssumeYes(false)),
  );

/**
 * Runs `effect` inside the telemetry context `captureTelemetry` opens for
 * `command`, and returns that payload with `effect`'s value. The context is
 * opened before `effect` starts and finalized after it ends, as `runProgram`
 * does around a command.
 */
export const underTelemetry = <A, E, R>(command: string, effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const telemetry = yield* captureTelemetry(command);
    const value = yield* effect;
    const payload = yield* telemetry.payload();
    return { payload, value };
  });

type Stage = TelemetryStage | null;
type SoftExit = [outcome: SoftExitOutcome, errorCode?: string];

/**
 * A `Telemetry` that records what a migrate program reports about its run, in
 * call order: the stages it reached, where the users came from, the app and
 * instance it acted on, and how a nonzero exit that did not fail is recorded.
 * Provide `layer` to the program; any other `Telemetry` call is a defect.
 */
export const recordingTelemetry = () => {
  const stages: Stage[] = [];
  const sources: string[] = [];
  const targets: { appId?: string; instanceId?: string }[] = [];
  const softExits: SoftExit[] = [];
  const layer = Layer.mock(Telemetry, {
    setStage: (stage: Stage) => Effect.sync(() => void stages.push(stage)),
    setMigrateSource: (source: string) => Effect.sync(() => void sources.push(source)),
    setTarget: (target: { appId?: string; instanceId?: string }) =>
      Effect.sync(() => void targets.push(target)),
    declareSoftExitOutcome: (...outcome: SoftExit) =>
      Effect.sync(() => void softExits.push(outcome)),
  });
  return { stages, sources, targets, softExits, layer };
};

/** A real-shaped bcrypt digest: the checks reject anything that is not. */
export const BCRYPT = "$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy";

export const export2 = [
  {
    id: "u1",
    primary_email_address: "a@x.dev",
    password_digest: BCRYPT,
    password_hasher: "bcrypt",
  },
  { id: "u2", primary_email_address: "b@x.dev" },
];

export const baseOptions: MigrateRunOptions = {
  source: "clerk",
  input: "export.json",
  yes: true,
  secretKey: "sk_test_x",
};

/** A reported failure, with the fields any kind may carry readable without narrowing. */
export type ReportedFailure = Failure & {
  code?: string | null;
  exitCode?: number;
  examples?: ReadonlyArray<{ command: string; description: string }>;
};

/** What a failed run reports to the global handler. */
export const errorOf = <A, E>(exit: Exit.Exit<A, E>) => reportedFailureOf(exit) as ReportedFailure;

/** The exit code a run that succeeded leaves the process with. */
export const exitCodeOf = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isFailure(exit)) return errorOf(exit).exitCode;
  return (exit.value as { exitCode?: number } | undefined)?.exitCode ?? 0;
};

export const sha256 = (contents: string) => createHash("sha256").update(contents).digest("hex");

/** Reads what import runs left on a fake platform, with runs under `runsDir` by default. */
export const runReaders = (
  platform: { readonly files: Record<string, string>; readonly requests: RecordedRequest[] },
  runsDir: string,
) => {
  /** The source IDs each `POST /v1/users` carried, in order. */
  const created = () =>
    platform.requests
      .filter((r) => r.method === "POST" && new URL(r.url).pathname === "/v1/users")
      .map((r) => (JSON.parse(r.body) as { external_id: string }).external_id);

  /** The runs in `dir`, newest first. */
  const runsIn = (dir = runsDir): RunRecord[] =>
    Object.entries(platform.files)
      .filter(([file]) => file.startsWith(`${dir}/`) && file.endsWith("/run.json"))
      .map(([, contents]) => JSON.parse(contents) as RunRecord)
      .sort((a, b) => b.id.localeCompare(a.id));

  /** Each source ID's latest line in a run. */
  const latestLines = (id: string, dir = runsDir) => {
    const latest = new Map<string, UserLine>();
    for (const line of (platform.files[`${dir}/${id}/users.ndjson`] ?? "").split("\n")) {
      if (!line) continue;
      const parsed = JSON.parse(line) as UserLine;
      latest.set(parsed.sourceId, parsed);
    }
    return latest;
  };

  return { created, runsIn, latestLines };
};

/** Instance settings carrying only the attributes and providers a test names. */
export function settings(config: {
  attributes?: Record<string, { enabled: boolean; required?: boolean }>;
  social?: Record<string, { enabled: boolean }>;
}): UserSettingsJSON {
  return {
    attributes: Object.fromEntries(
      Object.entries(config.attributes ?? {}).map(([name, value]) => [
        name,
        { enabled: value.enabled, required: value.required ?? false },
      ]),
    ),
    social: config.social ?? {},
  } as unknown as UserSettingsJSON;
}

/** Field analysis with everything absent unless the test says otherwise. */
export function analysis(
  overrides: Partial<FieldAnalysis> & { totalUsers: number },
): FieldAnalysis {
  const identifiers = {
    verifiedEmails: 0,
    unverifiedEmails: 0,
    verifiedPhones: 0,
    unverifiedPhones: 0,
    username: 0,
    hasAnyIdentifier: overrides.totalUsers,
    ...overrides.identifiers,
  };
  return {
    identifiers: {
      // Hand-built rows have no user overlap, so "any" is the sum.
      anyEmail: identifiers.verifiedEmails + identifiers.unverifiedEmails,
      anyPhone: identifiers.verifiedPhones + identifiers.unverifiedPhones,
      ...identifiers,
    },
    fieldCounts: overrides.fieldCounts ?? {},
    totalUsers: overrides.totalUsers,
  };
}
