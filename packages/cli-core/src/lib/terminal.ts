/**
 * The terminal the prompts in `prompt-render.ts` read keys from and draw on.
 *
 * Keys come from stdin when it is a terminal, else from the controlling
 * terminal (`/dev/tty`, `CONIN$` on Windows), so a command whose stdin is
 * piped (`--input-json -`) can still prompt. Frames go to stdout. Each
 * `readInput` opens its input in raw mode for the scope it runs in, so Ctrl-C
 * reaches the prompt as a key, and closes it again afterwards.
 */

import { openSync } from "node:fs";
import * as readline from "node:readline";
import type { Readable } from "node:stream";
import { ReadStream } from "node:tty";
import { type Cause, Effect, Layer, Option, Queue, Terminal } from "effect";
import { badArgument } from "effect/PlatformError";

const TTY_PATH = process.platform === "win32" ? "CONIN$" : "/dev/tty";

export interface KeyInput {
  readonly stream: Readable & { isTTY?: boolean; setRawMode?: (mode: boolean) => unknown };
  readonly close: () => void;
}

const openTty = (path: string): KeyInput["stream"] => new ReadStream(openSync(path, "r"));

/**
 * stdin when it is a terminal, else the controlling terminal; stdin again
 * when there is none to open. The parameters are for tests.
 */
export const openKeyInput = (
  stdin: KeyInput["stream"] = process.stdin,
  open: (path: string) => KeyInput["stream"] = openTty,
): KeyInput => {
  if (stdin.isTTY) return { stream: stdin, close: () => {} };
  try {
    const stream = open(TTY_PATH);
    stream.on("error", () => {});
    return { stream, close: () => stream.destroy() };
  } catch {
    return { stream: stdin, close: () => {} };
  }
};

/**
 * Esc, Ctrl-C and Ctrl-D end the input, which fails the prompt reading it
 * with `QuitError`.
 */
export const isQuit = ({ key }: Terminal.UserInput) =>
  key.name === "escape" || (key.ctrl && (key.name === "c" || key.name === "d"));

const display = (text: string) =>
  Effect.callback<void, ReturnType<typeof badArgument>>((resume) => {
    process.stdout.write(text, (error) =>
      resume(
        error
          ? Effect.fail(
              badArgument({
                module: "Terminal",
                method: "display",
                description: "Failed to write a prompt to stdout",
                cause: error,
              }),
            )
          : Effect.void,
      ),
    );
  }).pipe(Effect.uninterruptible);

/** The dimension fields of a terminal that never resizes. */
export const fixedDimensions = (columns: number, rows: number) => ({
  columns: Effect.succeed(columns),
  rows: Effect.succeed(rows),
  size: Effect.gen(function* () {
    const queue = yield* Queue.sliding<Terminal.Size, Cause.Done>(1);
    Queue.offerUnsafe(queue, { columns, rows });
    return queue;
  }),
});

/** The live terminal over the key input `openInput` opens for each reader. */
export const makeTtyTerminal = (openInput: () => KeyInput = openKeyInput): Terminal.Terminal => {
  /**
   * The input opened for one reader, in raw mode, with a readline interface
   * parsing its key sequences. Released with the reader's scope.
   */
  const acquireKeys = Effect.acquireRelease(
    Effect.sync(() => {
      const input = openInput();
      const rl = readline.createInterface({ input: input.stream, escapeCodeTimeout: 50 });
      readline.emitKeypressEvents(input.stream, rl);
      if (input.stream.isTTY) input.stream.setRawMode?.(true);
      return { input, rl };
    }),
    ({ input, rl }) =>
      Effect.sync(() => {
        if (input.stream.isTTY) input.stream.setRawMode?.(false);
        rl.close();
        input.close();
      }),
  );

  const readInput = Effect.gen(function* () {
    const { input } = yield* acquireKeys;
    const queue = yield* Queue.make<Terminal.UserInput, Cause.Done>();
    const onKeypress = (s: string | undefined, k: readline.Key | undefined) => {
      const userInput: Terminal.UserInput = {
        input: Option.fromUndefinedOr(s),
        key: { name: k?.name ?? "", ctrl: !!k?.ctrl, meta: !!k?.meta, shift: !!k?.shift },
      };
      Queue.offerUnsafe(queue, userInput);
      if (isQuit(userInput)) Queue.endUnsafe(queue);
    };
    const onEnd = () => Queue.endUnsafe(queue);
    input.stream.on("keypress", onKeypress);
    input.stream.once("end", onEnd);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        input.stream.off("keypress", onKeypress);
        input.stream.off("end", onEnd);
      }),
    );
    return queue as Queue.Dequeue<Terminal.UserInput, Cause.Done>;
  });

  const readLine = Effect.scoped(
    Effect.flatMap(acquireKeys, ({ rl }) =>
      Effect.callback<string, Terminal.QuitError>((resume) => {
        const onLine = (line: string) => resume(Effect.succeed(line));
        const onClose = () => resume(Effect.fail(new Terminal.QuitError({})));
        rl.once("line", onLine);
        rl.once("close", onClose);
        return Effect.sync(() => {
          rl.off("line", onLine);
          rl.off("close", onClose);
        });
      }),
    ),
  );

  return Terminal.make({
    columns: Effect.sync(() => process.stdout.columns ?? 0),
    rows: Effect.sync(() => process.stdout.rows ?? 0),
    size: Effect.gen(function* () {
      const queue = yield* Queue.sliding<Terminal.Size, Cause.Done>(1);
      const onResize = () =>
        Queue.offerUnsafe(queue, {
          columns: process.stdout.columns ?? 0,
          rows: process.stdout.rows ?? 0,
        });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          process.stdout.off("resize", onResize);
          Queue.endUnsafe(queue);
        }),
      );
      process.stdout.on("resize", onResize);
      onResize();
      return queue;
    }),
    readInput,
    readLine,
    display,
  });
};

/**
 * The live terminal: keys from stdin or the controlling terminal, frames on
 * stdout.
 */
export const ttyTerminal: Terminal.Terminal = makeTtyTerminal();

/**
 * Provides {@link ttyTerminal}.
 */
export const ttyTerminalLayer: Layer.Layer<Terminal.Terminal> = Layer.succeed(
  Terminal.Terminal,
  ttyTerminal,
);
