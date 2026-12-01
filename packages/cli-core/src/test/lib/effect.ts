/**
 * Scoped test fixtures for `@effect/vitest`. The Effect-free startup modules
 * (`startup/log.ts`, `startup/ui.ts`, `startup/mode.ts`) keep the output
 * sink, the log level and the forced mode in module state, because they run
 * before Effect loads. Each fixture here sets one of them for the scope it runs
 * in and puts it back in a finalizer, so a test never resets global state by
 * hand. `it.effect` and `it.live` run every test in its own scope:
 *
 * ```ts
 * it.effect("prints the email", () =>
 *   Effect.gen(function* () {
 *     const output = yield* captureLog;
 *     const exit = yield* runCommand(whoamiProgram({}), fakePlatform().layer);
 *     expect(output.out).toBe("alice@example.com");
 *   }),
 * );
 * ```
 */
import { Writable } from "node:stream";
import { Effect, Exit, Layer, Option, type Scope } from "effect";
import { toFailure } from "../../lib/errors.ts";
import { makeMainLayer, type MainServices, type PlatformServices } from "../../lib/runtime.ts";
import { markTelemetryNoticeShown } from "../../startup/config.ts";
import { EXIT_CODE } from "../../startup/errors.ts";
import { CommandFailure, type Failure } from "../../startup/failure.ts";
import {
  type CapturedLogs,
  getLogLevel,
  isInsideGutter,
  type LogLevel,
  popPrefix,
  setActiveCapture,
  setLogLevel,
} from "../../startup/log.ts";
import { _forcedMode, _resetMode, type Mode, setMode } from "../../startup/mode.ts";
import {
  finalizeAndSendTelemetry,
  startCommandTelemetry,
  type TelemetryResult,
  telemetryResultForError,
  telemetryResultForSoftExit,
} from "../../startup/telemetry.ts";
import { setUiOutput } from "../../startup/ui.ts";
import { fakeTelemetryCommand } from "./stubs.ts";

/** What `log.*` wrote while {@link captureLog} was active. */
export interface CapturedOutput {
  readonly stdout: string[];
  readonly stderr: string[];
  /** Joined stdout (`log.data`). */
  readonly out: string;
  /** Joined stderr (everything else). */
  readonly err: string;
  /** Drops what was captured so far, e.g. setup noise. */
  clear(): void;
}

/**
 * Captures `log.*` output until the scope closes. Starts with no frame open,
 * as a new process does: a failed human run leaves its frame open for the
 * error that follows.
 */
export const captureLog: Effect.Effect<CapturedOutput, never, Scope.Scope> = Effect.acquireRelease(
  Effect.sync(() => {
    const buf: CapturedLogs = { stdout: [], stderr: [] };
    setActiveCapture(buf);
    while (isInsideGutter()) popPrefix();
    return {
      stdout: buf.stdout,
      stderr: buf.stderr,
      get out() {
        return buf.stdout.join("\n");
      },
      get err() {
        return buf.stderr.join("\n");
      },
      clear() {
        buf.stdout.length = 0;
        buf.stderr.length = 0;
      },
    } satisfies CapturedOutput;
  }),
  () => Effect.sync(() => setActiveCapture(null)),
);

class BufferedStream extends Writable {
  readonly chunks: string[] = [];
  isTTY = false;
  columns = 80;
  rows = 20;

  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.chunks.push(typeof chunk === "string" ? chunk : chunk.toString());
    callback();
  }
}

/** What the clack-backed `ui.*` helpers wrote while {@link captureUi} was active. */
export interface CapturedUi {
  readonly stream: Writable;
  readonly out: string;
}

/** Routes `ui.*` output into a buffer until the scope closes. */
export const captureUi: Effect.Effect<CapturedUi, never, Scope.Scope> = Effect.acquireRelease(
  Effect.sync(() => {
    const stream = new BufferedStream();
    setUiOutput(stream);
    return {
      stream,
      get out() {
        return stream.chunks.join("");
      },
    } satisfies CapturedUi;
  }),
  () => Effect.sync(() => setUiOutput(undefined)),
);

/** Sets the log level until the scope closes. */
export const withLogLevel = (level: LogLevel): Effect.Effect<void, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const previous = getLogLevel();
      setLogLevel(level);
      return previous;
    }),
    (previous) => Effect.sync(() => setLogLevel(previous)),
  ).pipe(Effect.asVoid);

/**
 * Forces the interaction mode until the scope closes, as `--mode` does, then
 * puts back whatever was forced before (or nothing). The startup renderers read
 * it from module state, and `Mode.layer` reads it when it is built.
 */
export const forceMode = (mode: Mode): Effect.Effect<void, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const previous = _forcedMode();
      setMode(mode);
      return previous;
    }),
    (previous) => Effect.sync(() => (previous === undefined ? _resetMode() : setMode(previous))),
  ).pipe(Effect.asVoid);

/**
 * Every service a command program can depend on, over `platform` (usually a
 * `fakePlatform().layer`), with the mode forced to `mode` while it is in use.
 */
export const testMainLayer = (
  platform: Layer.Layer<PlatformServices>,
  mode: Mode = "human",
): Layer.Layer<MainServices> =>
  makeMainLayer(platform).pipe(Layer.provide(Layer.effectDiscard(forceMode(mode))));

/**
 * Runs a command program over {@link testMainLayer} and returns how it ended.
 */
export const runCommand = <A, E>(
  program: Effect.Effect<A, E, MainServices>,
  platform: Layer.Layer<PlatformServices>,
  mode: Mode = "human",
) => Effect.exit(program).pipe(Effect.provide(testMainLayer(platform, mode)));

/** Where {@link captureTelemetry} points telemetry; nothing else may answer on it. */
const TELEMETRY_CAPTURE_URL = "https://capture.invalid/v1/event";

/**
 * How a command ended, as `runProgram` classifies it for telemetry:
 * - nothing: a normal return, recorded from `process.exitCode` (a soft exit)
 * - an `Exit`: a failure is recorded as the global handler reports it, a
 *   success as a normal return
 * - `{ failure }`: the failure the handler reports, or a normal return when
 *   `undefined`
 * - `{ result }`: recorded as given, skipping classification
 */
export type TelemetryEnding =
  | Exit.Exit<unknown, unknown>
  | { readonly failure: Failure | undefined }
  | { readonly result: TelemetryResult };

/** The telemetry event {@link captureTelemetry} collects. */
export interface TelemetryCapture {
  /**
   * Finalizes the command's telemetry as `runProgram` does after it ended
   * `ending`, and returns the payload of the one event it posted.
   */
  readonly payload: (ending?: TelemetryEnding) => Effect.Effect<Record<string, unknown>>;
}

const softExit = (): TelemetryResult =>
  telemetryResultForSoftExit(Number(process.exitCode ?? EXIT_CODE.SUCCESS));

const telemetryResultOf = (ending: TelemetryEnding | undefined): TelemetryResult => {
  if (ending === undefined) return softExit();
  if ("result" in ending) return ending.result;
  if (Exit.isExit(ending)) {
    if (Exit.isSuccess(ending)) return softExit();
    const failure = toFailure(Exit.findErrorOption(ending).pipe(Option.getOrUndefined));
    return telemetryResultForError(new CommandFailure(failure));
  }
  return ending.failure === undefined
    ? softExit()
    : telemetryResultForError(new CommandFailure(ending.failure));
};

/**
 * Opens a telemetry context for `command` (a space separated path, see
 * `fakeTelemetryCommand`) and captures the event finalizing it posts: yield the
 * command's program, then `payload(ending)`.
 *
 * Models the two `runProgram` branches that send an event: a failure is
 * classified by `telemetryResultForError`, a normal return by
 * `telemetryResultForSoftExit` reading `process.exitCode` back. It does not
 * model the third, a latched Ctrl-C, on which `runProgram` sends nothing, so a
 * test of a real interrupt must not expect a payload.
 *
 * Exactly one POST carrying exactly one event is required, which is the
 * one-terminal-event-per-run rule asserted rather than assumed. Only requests
 * to the capture URL count; anything else is passed to the `fetch` installed
 * before.
 *
 * The send path is Effect-free startup code that reads `process.env` and the
 * global `fetch`, so the capture sets them until the scope closes. CI sets
 * `CLERK_TELEMETRY_DISABLED` for every job, and that opt-out beats the capture
 * URL, so the opt-outs are cleared; `process.exitCode` starts at 0 so the
 * soft-exit classification never reads a value an earlier run left.
 */
export const captureTelemetry = (
  command: string,
): Effect.Effect<TelemetryCapture, never, Scope.Scope> =>
  Effect.gen(function* () {
    const posted: string[] = [];
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const saved = {
          env: {
            CLERK_TELEMETRY_URL: process.env.CLERK_TELEMETRY_URL,
            CLERK_TELEMETRY_DISABLED: process.env.CLERK_TELEMETRY_DISABLED,
            DO_NOT_TRACK: process.env.DO_NOT_TRACK,
          },
          fetch: globalThis.fetch,
          exitCode: process.exitCode,
        };
        process.env.CLERK_TELEMETRY_URL = TELEMETRY_CAPTURE_URL;
        delete process.env.CLERK_TELEMETRY_DISABLED;
        delete process.env.DO_NOT_TRACK;
        // Not `undefined`: Bun ignores that assignment and keeps the previous
        // number. 0 classifies exactly as unset does.
        process.exitCode = EXIT_CODE.SUCCESS;
        globalThis.fetch = (async (url: unknown, init?: { body?: string }) => {
          if (String(url) !== TELEMETRY_CAPTURE_URL) {
            return saved.fetch(url as Parameters<typeof fetch>[0], init as RequestInit);
          }
          posted.push(init?.body ?? "");
          return new Response("{}");
        }) as unknown as typeof fetch;
        return saved;
      }),
      (saved) =>
        Effect.sync(() => {
          globalThis.fetch = saved.fetch;
          process.exitCode = saved.exitCode ?? EXIT_CODE.SUCCESS;
          for (const [key, value] of Object.entries(saved.env)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
          }
        }),
    );
    // Past the grace run, which sends nothing.
    yield* Effect.promise(() => markTelemetryNoticeShown());
    startCommandTelemetry(fakeTelemetryCommand(command));

    return {
      payload: (ending?: TelemetryEnding) =>
        Effect.gen(function* () {
          const result = telemetryResultOf(ending);
          yield* Effect.promise(() => finalizeAndSendTelemetry(result));
          if (posted.length !== 1) {
            return yield* Effect.die(
              new Error(`captureTelemetry: expected 1 telemetry POST, got ${posted.length}`),
            );
          }
          const parsed = JSON.parse(posted[0]!) as {
            events: { payload: Record<string, unknown> }[];
          };
          if (parsed.events.length !== 1) {
            return yield* Effect.die(
              new Error(
                `captureTelemetry: expected 1 event in the POST, got ${parsed.events.length}`,
              ),
            );
          }
          return parsed.events[0]!.payload;
        }),
    } satisfies TelemetryCapture;
  });
