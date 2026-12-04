import { Effect } from "effect";
import { Completions } from "effect/cli";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Output } from "../../lib/ui.ts";
import { INSTALL_HINTS, type SupportedShell } from "./scripts.ts";

/**
 * `clerk completion` as an Effect program: prints `script`, the shell's
 * completion script, and how to install it.
 *
 * No frame: the script on stdout is usually captured by `eval "$(…)"`, and
 * the install hints are the only stderr output a human sees.
 */
export const completionProgram = Effect.fn("completion")(function* (
  shell: SupportedShell,
  script: string,
) {
  const output = yield* Output;
  yield* output.printDocument(script);
  yield* output.nextSteps(INSTALL_HINTS[shell]);
});

/** The static completion script `effect/cli` generates for the whole `clerk` tree. */
export async function completionScript(shell: SupportedShell): Promise<string> {
  // Imported here, not at the top: `cli-program.ts` imports this group's index.
  const { rootCommand } = await import("../../cli-program.ts");
  const script = Completions.generate("clerk", shell, Completions.fromCommand(rootCommand));
  // effect/cli's header names its built-in `--completions` flag, which the CLI
  // doesn't enable.
  return script.replace(`clerk --completions ${shell}`, `clerk completion ${shell}`);
}

/**
 * The action for `clerk completion`.
 */
export async function completion(shell: SupportedShell): Promise<void> {
  await runCliEffect(completionProgram(shell, await completionScript(shell)), MainLayer);
}
