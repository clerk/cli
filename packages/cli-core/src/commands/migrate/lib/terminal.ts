import fs from "node:fs";
import { Effect } from "effect";
import { Mode } from "../../../lib/mode.ts";
import { Prompts } from "../../../lib/prompts.ts";

/**
 * Whether a prompt has a terminal to read: stdin, or `/dev/tty` behind a piped
 * stdin. `CLERK_MODE=human` forces human mode without one, and a prompt with
 * no terminal fails to open it and spins. An object so tests can swap it.
 */
export const terminal = {
  available(stdinIsTerminal: boolean): boolean {
    if (stdinIsTerminal) return true;
    try {
      fs.closeSync(fs.openSync(process.platform === "win32" ? "CONIN$" : "/dev/tty", "r"));
      return true;
    } catch {
      return false;
    }
  },
};

/** Whether someone can answer a prompt: not an agent, a non-TTY run, or `--json`. */
export const canPrompt = Effect.fn("migrate.canPrompt")(function* (options: { json?: boolean }) {
  if (options.json) return false;
  // A mode is human or agent, so isHuman alone rules an agent out.
  if (!(yield* Mode).isHuman) return false;
  return terminal.available((yield* Prompts).stdinIsTerminal);
});
