/**
 * Terminal output for the Effect code path: messages, JSON, and the spinner
 * and intro/outro frame.
 *
 * The frame combinators close based on how the wrapped effect ended — success,
 * interruption, or failure — so commands no longer track a close status by
 * hand. Rendering delegates to the legacy helpers in `spinner.ts` and `ui.ts`.
 */

import { Writable } from "node:stream";
import { spinner as clackSpinner } from "@clack/prompts";
import { Cause, Clock, Context, Effect, Exit, Layer, Option } from "effect";
import { Mode } from "./mode.ts";
import { UserAbortError } from "./errors.ts";
import { bold, dim } from "../startup/color.ts";
import { animateHeader } from "../startup/gradient.ts";
import { applyPrefix, isInsideGutter, log, markDrawn } from "../startup/log.ts";
import { Log } from "./log.ts";
import { printNextSteps } from "./next-steps.ts";
import { bar, createSpinner, INTERRUPTED, intro, outro, pausedOutro } from "../startup/spinner.ts";
import { getUiOutput, ui } from "../startup/ui.ts";

// Close the open frame, animating its "Next steps" header when given steps.
const closeFrame = (messageOrSteps?: string | ReadonlyArray<string>) =>
  Effect.promise(async () => outro(messageOrSteps));

// Spinner frames go through `log.ui` when no UI output has been installed.
const logUiOutput = new Writable({
  write(chunk, _encoding, callback) {
    log.ui(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    callback();
  },
});

const isUserAbort = (cause: Cause.Cause<unknown>) =>
  Option.exists(Cause.findErrorOption(cause), (error) => error instanceof UserAbortError);

const stripEllipsis = (message: string) => message.replace(/\.{3}$/, "");

/**
 * Options controlling machine-readable output. `json` also skips the frame,
 * as `--json` output has no UI chrome. The spinner still draws (see
 * {@link SpinnerOptions}).
 */
export type JsonOptions = {
  readonly json?: boolean | undefined;
};

/**
 * Options for {@link Output} `withGutter`.
 */
export type GutterOptions<A> = JsonOptions & {
  /**
   * Next steps to close with, built from the effect's result; `undefined`
   * closes with "Done".
   */
  readonly nextSteps?: (result: A) => ReadonlyArray<string> | undefined;
  /**
   * The closing message, built from the effect's result; used when there
   * are no next steps.
   */
  readonly outro?: (result: A) => string;
  /**
   * What the paused close tells the user to do, on interruption or
   * `UserAbortError`, instead of running the command again.
   */
  readonly paused?: string;
  /**
   * The closing message for a failure, built from its error; `undefined`
   * closes with "Failed".
   */
  readonly failed?: (error: unknown) => string | undefined;
  /**
   * Leave the frame open when the effect fails, is interrupted or aborts, as
   * a frame opened and closed by hand does: nothing closes it, and the error
   * that follows prints inside the gutter. `paused` and `failed` don't apply.
   */
  readonly leaveOpen?: boolean;
  /**
   * Draw the frame even inside one an enclosing command already opened,
   * nested in it. If nothing follows it, its "Done" closes the enclosing
   * frame too.
   */
  readonly nested?: boolean;
};

/**
 * Options for {@link Output} `withSpinner`. It draws whenever the mode is
 * human, `--json` included: the spinner writes to stderr, so stdout stays
 * pure JSON.
 */
export type SpinnerOptions = {
  /**
   * What the spinner stops with on success, instead of its message.
   */
  readonly doneMessage?: string;
  /**
   * Draw only once the effect has run for a moment, and clear the line
   * rather than keep a done line, so fast steps never touch the terminal.
   * `doneMessage` doesn't apply.
   */
  readonly transient?: boolean;
};

/**
 * A spinner from {@link Output} `spinner`, which its owner ends explicitly.
 * Ending it a second time does nothing.
 */
export interface SpinnerHandle {
  /** Stop it: cleared when transient, else kept as a done line. */
  readonly stop: Effect.Effect<void>;
  /** Stop it as "Failed". */
  readonly fail: Effect.Effect<void>;
  /** Stop it with its message, as a cancelled step does, even when transient. */
  readonly cancel: Effect.Effect<void>;
}

const noSpinner: SpinnerHandle = { stop: Effect.void, fail: Effect.void, cancel: Effect.void };

/**
 * A live display for {@link Output} `withProgress`: lines redrawn in place
 * from a state the wrapped effect reports.
 */
export interface ProgressDisplay<S> {
  /** The state drawn before the first report. */
  readonly initial: S;
  /**
   * The lines for `state`. `columns` is the terminal's width when stderr is
   * one; `tty` is false for a log file or CI, where only the last line prints.
   */
  readonly render: (
    state: S,
    context: { readonly elapsedMs: number; readonly columns?: number; readonly tty: boolean },
  ) => ReadonlyArray<string>;
  /**
   * Without a terminal, the last line prints again only when this changes,
   * so a log gets a line per step (each tenth, say) rather than per report.
   */
  readonly milestone: (state: S) => number;
}

/** At most one redraw per this many ms: a report can arrive 100 times a second. */
const REDRAW_MS = 100;

/**
 * The stream {@link Output} `withProgress` draws on: whether it is a
 * terminal, and its width. Read on each draw.
 */
export interface ProgressStream {
  readonly isTTY?: boolean;
  readonly columns?: number;
}

const makeOutput = (stderr: ProgressStream) =>
  Effect.gen(function* () {
    const mode = yield* Mode;
    const logger = yield* Log;

    // A transient spinner delays and clears itself, as the legacy
    // `createSpinner(message, null)` does.
    const spinner = (message: string, options?: Pick<SpinnerOptions, "transient">) =>
      mode.isHuman
        ? Effect.sync((): SpinnerHandle => {
            const s = createSpinner(message, options?.transient ? null : undefined);
            return {
              stop: Effect.sync(() => s.stop()),
              fail: Effect.sync(() => s.fail(undefined)),
              cancel: Effect.sync(() => s.cancel()),
            };
          })
        : Effect.succeed(noSpinner);

    const withUpdatingSpinner = <A, E, R>(
      message: string,
      use: (update: (message: string) => Effect.Effect<void>) => Effect.Effect<A, E, R>,
      options?: SpinnerOptions,
    ) => {
      if (!mode.isHuman) return use(() => Effect.void);
      // Ctrl-C and an aborted prompt stop a step; they do not fail it. Ctrl-C
      // ends it as clack's own SIGINT handler does, with "Canceled", and an
      // aborted prompt keeps the step's message.
      if (options?.transient)
        return Effect.acquireUseRelease(
          Effect.sync(() => createSpinner(message, null)),
          () => use(() => Effect.void),
          (s, exit) =>
            Effect.sync(() => {
              if (Exit.isSuccess(exit)) s.stop();
              else if (Cause.hasInterrupts(exit.cause)) s.interrupt();
              else if (isUserAbort(exit.cause)) s.cancel();
              else s.fail(undefined);
            }),
        );
      return Effect.acquireUseRelease(
        Effect.sync(() => {
          markDrawn();
          const s = clackSpinner({ output: getUiOutput() ?? logUiOutput });
          s.start(message);
          return s;
        }),
        (s) => use((next) => Effect.sync(() => s.message(next))),
        (s, exit) =>
          Effect.sync(() => {
            if (Exit.isSuccess(exit)) s.stop(options?.doneMessage ?? stripEllipsis(message));
            else if (Cause.hasInterrupts(exit.cause)) s.cancel(INTERRUPTED);
            else if (isUserAbort(exit.cause)) s.stop(stripEllipsis(message));
            else s.error("Failed");
          }),
      );
    };

    const withSpinner = <A, E, R>(
      message: string,
      effect: Effect.Effect<A, E, R>,
      options?: SpinnerOptions,
    ) => withUpdatingSpinner(message, () => effect, options);

    const withGutter = <A, E, R>(
      title: string,
      effect: Effect.Effect<A, E, R>,
      options?: GutterOptions<A>,
    ) => {
      if (!mode.isHuman || options?.json) return effect;
      return Effect.suspend(() => {
        // A frame opened by an enclosing command already draws the gutter.
        if (isInsideGutter() && !options?.nested) return effect;
        return Effect.acquireUseRelease(
          Effect.sync(() => intro(title)),
          () => effect,
          (_, exit) => {
            if (Exit.isSuccess(exit)) {
              const result = exit.value;
              return closeFrame(options?.nextSteps?.(result) ?? options?.outro?.(result));
            }
            if (options?.leaveOpen) return Effect.void;
            // A cancelled run is not a failed one: Ctrl-C and an aborted
            // prompt both close the frame as paused.
            if (Cause.hasInterrupts(exit.cause) || isUserAbort(exit.cause)) {
              return Effect.sync(() => pausedOutro(options?.paused));
            }
            const error = Cause.findErrorOption(exit.cause);
            const closing = Option.isSome(error) ? options?.failed?.(error.value) : undefined;
            // An enclosing frame still closes itself after a failed one.
            return Effect.andThen(closeFrame(closing ?? "Failed"), Effect.sync(markDrawn));
          },
        );
      });
    };

    const withProgress = Effect.fn("Output.withProgress")(function* <S, A, E, R>(
      display: ProgressDisplay<S>,
      f: (update: (state: S) => Effect.Effect<void>) => Effect.Effect<A, E, R>,
    ) {
      if (!mode.isHuman) return yield* f(() => Effect.void);
      // Read once: a progress display does not move between streams.
      const tty = Boolean(stderr.isTTY);
      let state = display.initial;
      let drawnLines = 0;
      let lastDraw = Number.NEGATIVE_INFINITY;
      let lastMilestone: number | undefined;
      const started = yield* Clock.currentTimeMillis;

      const draw = (force: boolean) =>
        Effect.flatMap(Clock.currentTimeMillis, (now) => {
          const lines = display.render(state, {
            elapsedMs: now - started,
            ...(stderr.columns ? { columns: stderr.columns } : {}),
            tty,
          });
          if (!tty) {
            const milestone = display.milestone(state);
            if (!force && milestone === lastMilestone) return Effect.void;
            lastMilestone = milestone;
            return Effect.sync(() => log.ui(`${lines.at(-1) ?? ""}\n`));
          }
          if (!force && now - lastDraw < REDRAW_MS) return Effect.void;
          lastDraw = now;
          // Up over the lines drawn last time, then clear and rewrite each.
          const up = drawnLines > 0 ? `\x1b[${drawnLines}A` : "";
          const body = lines.map((line) => `\x1b[2K${line}\n`).join("");
          drawnLines = lines.length;
          return Effect.sync(() => log.ui(`${up}\r${body}`));
        });

      yield* draw(true);
      const result = yield* f((next) =>
        Effect.suspend(() => {
          state = next;
          return draw(false);
        }),
      );
      yield* draw(true);
      return result;
    });

    return {
      message: (message: string | string[]) => Effect.sync(() => ui.message(message)),
      warn: (message: string) => Effect.sync(() => ui.warn(message)),
      /**
       * An informational line on stderr, gutter-prefixed inside a frame.
       */
      info: logger.info,
      /**
       * A completion confirmation on stderr (green), gutter-prefixed inside a frame.
       */
      success: logger.success,
      /**
       * A blank line on stderr, gutter-prefixed inside a frame.
       */
      blank: logger.blank,
      /**
       * A gutter bar separator line (human mode only).
       */
      bar: Effect.sync(() => bar()),
      /**
       * Open an intro frame by hand (human mode only). For a command whose
       * frame a hand-off may close, so {@link withGutter} can't own it;
       * close it with {@link outro}.
       */
      intro: (title: string) => Effect.sync(() => intro(title)),
      /**
       * Close a frame opened with {@link intro} (human mode only).
       */
      outro: (message: string) => closeFrame(message),
      /**
       * The animated "Next steps" outro on stderr for a command that opens no
       * frame (human mode only). {@link nextSteps} lists them without the header.
       */
      nextStepsOutro: (steps: ReadonlyArray<string>) => closeFrame(steps),
      /**
       * The animated "Next steps" header over a preformatted `body`, inside
       * the open frame rather than closing it (human mode only).
       */
      nextStepsHeader: (body: string) =>
        mode.isHuman
          ? Effect.promise(async () =>
              animateHeader({
                prefix: isInsideGutter() ? `${dim("│")}  ` : "",
                label: "Next steps",
                fallback: bold,
                body: `${applyPrefix(body)}\n`,
              }),
            )
          : Effect.void,
      /**
       * Print `data` as JSON to stdout when `--json` is set or the run is in
       * agent mode. Returns whether it printed.
       */
      printJson: (data: unknown, options: JsonOptions) => {
        if (!options.json && !mode.isAgent) return Effect.succeed(false);
        return Effect.as(logger.data(JSON.stringify(data, null, 2)), true);
      },
      /**
       * Write a newline-terminated document, such as a shell script, to
       * stdout byte for byte.
       */
      printDocument: (document: string) => logger.data(document.replace(/\n$/, "")),
      /**
       * Next-step suggestions on stderr (human mode only), for a command that
       * prints them without a frame.
       */
      nextSteps: (steps: ReadonlyArray<string>) =>
        mode.isHuman ? Effect.sync(() => printNextSteps(steps)) : Effect.void,
      /**
       * Run `effect` under a spinner (human mode only, and not with `json`).
       * Stops with `doneMessage` (or the message) on success, the message on
       * interruption, and shows "Failed" on failure.
       */
      withSpinner,
      /**
       * {@link withSpinner}, handing `use` a function that replaces the
       * spinner's message, such as a retry countdown. Updates are no-ops when
       * no spinner is drawn.
       */
      withUpdatingSpinner,
      /**
       * Start a spinner its owner ends, for one indicator shared across
       * several effects (human mode only). With `transient`, it draws only
       * once it has been up for a moment and clears when stopped.
       */
      spinner,
      /**
       * Run `f` with a live display it updates through the function it is
       * handed (human mode only). At a terminal the lines redraw in place, at
       * most every 100ms; otherwise the last line prints at each milestone.
       * The display is drawn first and once more when `f` succeeds.
       *
       * Unlike a spinner, this leaves stdin alone, so Ctrl-C reaches the CLI's
       * interrupt handler instead of clack's.
       */
      withProgress,
      /**
       * Run `effect` inside an intro/outro frame (human mode only, not with
       * `json`, and only when no frame is already open unless `nested`). Closes with the outro on success,
       * paused on interruption or `UserAbortError`, and "Failed" on any other
       * failure, or not at all with `leaveOpen`. With `nextSteps`, a successful run closes with those steps
       * instead of "Done"; with `outro`, it closes with that message.
       */
      withGutter,
    } as const;
  });

/**
 * User-facing terminal output.
 */
export class Output extends Context.Service<Output>()("clerk-cli/lib/Output", {
  make: makeOutput(process.stderr),
}) {
  static readonly layer: Layer.Layer<Output, never, Mode | Log> = Layer.effect(this, this.make);

  /**
   * Output whose progress displays draw on `stderr` rather than `process.stderr`.
   */
  static layerFrom(stderr: ProgressStream): Layer.Layer<Output, never, Mode | Log> {
    return Layer.effect(this, makeOutput(stderr));
  }
}
