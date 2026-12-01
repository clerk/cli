import { type Cause, Effect, FileSystem, Layer, Option, Queue, Terminal } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { Log } from "../../lib/log.ts";
import { isQuit } from "../../lib/terminal.ts";

/**
 * A key for a {@link scriptedTerminal}: text typed a character at a time, or a
 * named key such as `key("down")` or `key("c", { ctrl: true })`.
 */
export type KeyPress = string | Terminal.UserInput;

export const key = (name: string, modifiers: { ctrl?: boolean; meta?: boolean } = {}) =>
  ({
    input: Option.none(),
    key: { name, ctrl: modifiers.ctrl ?? false, meta: modifiers.meta ?? false, shift: false },
  }) satisfies Terminal.UserInput;

const typed = (character: string): Terminal.UserInput => ({
  input: Option.some(character),
  key: {
    name: character === " " ? "space" : character.toLowerCase(),
    ctrl: false,
    meta: false,
    shift: character !== character.toLowerCase(),
  },
});

const toInputs = (press: KeyPress): ReadonlyArray<Terminal.UserInput> =>
  typeof press === "string" ? [...press].map(typed) : [press];

/** What prompts need besides a terminal when no test opens the editor. */
export const unusedEditorPlatform = Layer.mergeAll(
  Log.layer,
  Layer.succeed(FileSystem.FileSystem, FileSystem.makeNoop({})),
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() => Effect.die("unexpected spawn")),
  ),
);

export interface ScriptedTerminal {
  readonly layer: Layer.Layer<Terminal.Terminal>;
  /** Everything drawn, escapes and all. */
  readonly output: () => string;
  /** What is drawn, without color escapes. */
  readonly plain: () => string;
  /** How many times a prompt opened the keyboard. */
  readonly reads: () => number;
  /** Press keys on the open keyboard, waiting for a prompt to open it. */
  readonly press: (...keys: ReadonlyArray<KeyPress>) => Effect.Effect<void>;
  /** Wait, a bounded number of turns, until the drawn output satisfies `check`. */
  readonly until: (check: (plain: string) => boolean) => Effect.Effect<void>;
}

const SGR = new RegExp(String.raw`\x1b\[[0-9:;]*m`, "g");

/**
 * A terminal 80 columns wide whose keyboard plays `keys` to each prompt that
 * opens it, then whatever {@link ScriptedTerminal.press} sends, and which
 * records what is drawn.
 */
export const scriptedTerminal = (keys: ReadonlyArray<KeyPress> = []): ScriptedTerminal => {
  const chunks: Array<string> = [];
  let reads = 0;
  let current: Queue.Queue<Terminal.UserInput, Cause.Done> | undefined;

  const offer = (queue: Queue.Queue<Terminal.UserInput, Cause.Done>, press: KeyPress) => {
    for (const input of toInputs(press)) {
      Queue.offerUnsafe(queue, input);
      if (isQuit(input)) Queue.endUnsafe(queue);
    }
  };

  const terminal = Terminal.make({
    columns: Effect.succeed(80),
    rows: Effect.succeed(24),
    size: Effect.gen(function* () {
      const queue = yield* Queue.sliding<Terminal.Size, Cause.Done>(1);
      Queue.offerUnsafe(queue, { columns: 80, rows: 24 });
      return queue;
    }),
    readInput: Effect.gen(function* () {
      const queue = yield* Queue.make<Terminal.UserInput, Cause.Done>();
      reads++;
      current = queue;
      for (const press of keys) offer(queue, press);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (current === queue) current = undefined;
        }),
      );
      return queue;
    }),
    readLine: Effect.die("readLine is not scripted"),
    display: (text) => Effect.sync(() => void chunks.push(text)),
  });

  const output = () => chunks.join("");
  const plain = () => output().replace(SGR, "");

  const waitFor = (check: () => boolean, what: string) =>
    Effect.gen(function* () {
      for (let turn = 0; turn < 1000; turn++) {
        if (check()) return;
        yield* Effect.yieldNow;
      }
      return yield* Effect.die(new Error(`scripted terminal: gave up waiting for ${what}`));
    });

  return {
    layer: Layer.succeed(Terminal.Terminal, terminal),
    output,
    plain,
    reads: () => reads,
    press: (...presses) =>
      Effect.andThen(
        waitFor(() => current !== undefined, "a prompt to read keys"),
        Effect.sync(() => {
          for (const press of presses) offer(current!, press);
        }),
      ),
    until: (check) => waitFor(() => check(plain()), "the expected output"),
  };
};
