import { Effect } from "effect";
import { UsageError } from "../../lib/errors.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Output } from "../../lib/ui.ts";
import { GENERATORS, INSTALL_HINTS, isSupportedShell, SUPPORTED_SHELLS } from "./scripts.ts";

/**
 * `clerk completion` as an Effect program.
 *
 * No frame: the script on stdout is usually captured by `eval "$(…)"`, and
 * the install hints are the only stderr output a human sees.
 */
export const completionProgram = Effect.fn("completion")(function* (shell?: string) {
  if (!shell) {
    return yield* new UsageError({
      message: `Missing required shell argument. Supported shells: ${SUPPORTED_SHELLS.join(", ")}

Usage:
  $ clerk completion <shell>

Examples:
  $ clerk completion bash              Output bash completion script
  $ clerk completion zsh               Output zsh completion script
  $ eval "$(clerk completion bash)"    Enable completions in current session

Run 'clerk completion --help' for full setup instructions.`,
    });
  }
  if (!isSupportedShell(shell)) {
    return yield* new UsageError({
      message: `Unsupported shell: ${shell}. Supported: ${SUPPORTED_SHELLS.join(", ")}`,
    });
  }

  const output = yield* Output;
  yield* output.printDocument(GENERATORS[shell]("clerk"));
  yield* output.nextSteps(INSTALL_HINTS[shell]);
});

/**
 * Commander action for `clerk completion`.
 */
export async function completion(shell?: string): Promise<void> {
  await runCliEffect(completionProgram(shell), MainLayer);
}
