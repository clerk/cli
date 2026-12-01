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
import { Effect, Layer, type Scope } from "effect";
import { makeMainLayer, type MainServices, type PlatformServices } from "../../lib/runtime.ts";
import {
  type CapturedLogs,
  getLogLevel,
  isInsideGutter,
  type LogLevel,
  popPrefix,
  setActiveCapture,
  setLogLevel,
} from "../../startup/log.ts";
import { _resetMode, type Mode, setMode } from "../../startup/mode.ts";
import { setUiOutput } from "../../startup/ui.ts";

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
 * Forces the interaction mode until the scope closes, as `--mode` does. The
 * startup renderers read it from module state, and `Mode.layer` reads it when
 * it is built.
 */
export const forceMode = (mode: Mode): Effect.Effect<void, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() => setMode(mode)),
    () => Effect.sync(_resetMode),
  );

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
