import { Context, Layer } from "effect";
import { getMode, resolveMode, type Mode as InteractionMode } from "../startup/mode.ts";

/**
 * Inputs to the pure mode decision in `startup/mode.ts`.
 */
export type ModeInput = Parameters<typeof resolveMode>[0];

/**
 * Whether this run is driven by a human or an AI agent. Resolved once when
 * the layer is built, after the pre-action hook has applied `--mode`.
 */
export class Mode extends Context.Service<
  Mode,
  {
    readonly mode: InteractionMode;
    readonly isAgent: boolean;
    readonly isHuman: boolean;
  }
>()("clerk-cli/mode/Mode") {
  /**
   * Resolve the mode from explicit inputs through `resolveMode`.
   */
  static layerFrom(input: ModeInput): Layer.Layer<Mode> {
    return Layer.sync(Mode, () => Mode.fromMode(resolveMode(input)));
  }

  /**
   * The process's mode. `startup/mode.ts` keeps the forced `--mode` value private, so
   * this goes through `getMode()`, which feeds that value, the env, and the
   * TTY state into `resolveMode`.
   */
  static readonly layer: Layer.Layer<Mode> = Layer.sync(Mode, () => Mode.fromMode(getMode()));

  private static fromMode(mode: InteractionMode): Mode["Service"] {
    return Mode.of({ mode, isAgent: mode === "agent", isHuman: mode === "human" });
  }
}
