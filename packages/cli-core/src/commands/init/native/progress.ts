import { Context, Effect, Exit } from "effect";
import { getLogLevel } from "../../../startup/log.ts";
import { Output, type SpinnerHandle } from "../../../lib/ui.ts";
import { Mode } from "../../../lib/mode.ts";

interface NativeProgressState {
  readonly message: string;
  spinner?: SpinnerHandle;
}

/** The phase indicator native setup's checks share, while one is open. */
const NativeProgress = Context.Reference<NativeProgressState | undefined>(
  "clerk-cli/commands/init/ios/NativeProgress",
  { defaultValue: () => undefined },
);

const compactNativeOutput = Effect.gen(function* () {
  return (yield* Mode).isHuman && getLogLevel() !== "debug";
});

/** Call before displaying a question, preview, or result. */
export const stopNativeProgress = Effect.gen(function* () {
  const state = yield* NativeProgress;
  if (!state?.spinner) return;
  const { spinner } = state;
  state.spinner = undefined;
  yield* spinner.stop;
});

/** Keep one indicator across sequential checks; always clean up on command exit. */
export const withNativeProgress = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    if (!(yield* compactNativeOutput)) return yield* effect;
    const state: NativeProgressState = { message: "Inspecting your project..." };
    return yield* effect.pipe(
      Effect.onExit((exit) =>
        Exit.isFailure(exit) && !Exit.hasInterrupts(exit) && state.spinner
          ? Effect.andThen(
              state.spinner.fail,
              Effect.sync(() => (state.spinner = undefined)),
            )
          : stopNativeProgress,
      ),
      Effect.provideService(NativeProgress, state),
    );
  });

/** In compact init, individual checks share the phase's stable label and spinner. */
export const withNativeSpinner = <A, E, R>(message: string, effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const output = yield* Output;
    const state = yield* NativeProgress;
    if (state) {
      state.spinner ??= yield* output.spinner(state.message, { transient: true });
      return yield* effect;
    }
    return yield* output.withSpinner(message, effect, { transient: yield* compactNativeOutput });
  });
