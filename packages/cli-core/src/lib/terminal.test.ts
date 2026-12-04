import { PassThrough } from "node:stream";
import { openSync } from "node:fs";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Queue } from "effect";
import { onTestFinished, vi } from "vitest";
import { type KeyInput, makeTtyTerminal, openKeyInput } from "./terminal.ts";

const TTY_PATH = process.platform === "win32" ? "CONIN$" : "/dev/tty";

// An ESM export can only be replaced by mocking its module.
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, openSync: vi.fn(fs.openSync) };
});

/** A stream that records its raw-mode changes. */
const fakeStream = (isTTY: boolean) => {
  const rawModes: boolean[] = [];
  const stream = Object.assign(new PassThrough(), {
    isTTY,
    setRawMode: (mode: boolean) => rawModes.push(mode),
  });
  return { stream, rawModes };
};

/** A live terminal reading from `stdin`, with `tty` as the controlling terminal. */
const terminalOver = (stdin: KeyInput["stream"], tty: KeyInput["stream"]) => {
  const opened: string[] = [];
  const terminal = makeTtyTerminal(() =>
    openKeyInput(stdin, (path) => {
      opened.push(path);
      return tty;
    }),
  );
  return { terminal, opened };
};

/** Puts `stream` in place of `process.stdin` until the test ends. */
const replaceStdin = (stream: KeyInput["stream"]) => {
  const stdin = vi.spyOn(process, "stdin", "get").mockReturnValue(stream as typeof process.stdin);
  onTestFinished(() => stdin.mockRestore());
};

describe("the live terminal's defaults", () => {
  it.effect("reads the process's stdin", () =>
    Effect.gen(function* () {
      const stdin = fakeStream(true);
      replaceStdin(stdin.stream);

      expect(openKeyInput().stream).toBe(stdin.stream);
      yield* Effect.scoped(makeTtyTerminal().readInput);

      expect(stdin.rawModes).toEqual([true, false]);
    }),
  );

  it.effect("opens the controlling terminal read-only", () =>
    Effect.sync(() => {
      vi.mocked(openSync).mockImplementationOnce(() => {
        throw new Error("ENXIO");
      });

      openKeyInput(fakeStream(false).stream);

      expect(openSync).toHaveBeenCalledWith(TTY_PATH, "r");
    }),
  );
});

describe("the live terminal's keys", () => {
  it.effect("reads a TTY stdin in raw mode for the reader's scope only", () =>
    Effect.gen(function* () {
      const stdin = fakeStream(true);
      const { terminal, opened } = terminalOver(stdin.stream, fakeStream(true).stream);

      yield* Effect.scoped(
        Effect.gen(function* () {
          const keys = yield* terminal.readInput;
          expect(stdin.rawModes).toEqual([true]);
          stdin.stream.write("a");
          expect((yield* Queue.take(keys)).key.name).toBe("a");
        }),
      );

      expect(stdin.rawModes).toEqual([true, false]);
      expect(stdin.stream.listenerCount("keypress")).toBe(0);
      expect(stdin.stream.destroyed).toBe(false);
      expect(opened).toEqual([]);
    }),
  );

  it.effect("opens the controlling terminal when stdin is not a TTY, and closes it", () =>
    Effect.gen(function* () {
      const tty = fakeStream(true);
      const { terminal, opened } = terminalOver(fakeStream(false).stream, tty.stream);

      yield* Effect.scoped(
        Effect.gen(function* () {
          const keys = yield* terminal.readInput;
          tty.stream.write("y");
          expect((yield* Queue.take(keys)).key.name).toBe("y");
        }),
      );

      expect(opened).toEqual([TTY_PATH]);
      expect(tty.rawModes).toEqual([true, false]);
      expect(tty.stream.destroyed).toBe(true);
    }),
  );

  it.effect("reads stdin when there is no controlling terminal to open", () =>
    Effect.sync(() => {
      const stdin = fakeStream(false);
      const input = openKeyInput(stdin.stream, () => {
        throw new Error("ENXIO");
      });
      expect(input.stream).toBe(stdin.stream);
    }),
  );

  // Esc is reported only once readline has waited out an escape sequence.
  it.live.each([
    { name: "Ctrl-C", bytes: "\x03" },
    { name: "Ctrl-D", bytes: "\x04" },
    { name: "Esc", bytes: "\x1b" },
  ])("$name ends the input", ({ bytes }) =>
    Effect.gen(function* () {
      const stdin = fakeStream(true);
      const { terminal } = terminalOver(stdin.stream, fakeStream(true).stream);
      const keys = yield* terminal.readInput;

      stdin.stream.write(bytes);

      yield* Queue.take(keys);
      const next = yield* Effect.exit(Queue.take(keys));
      expect(next._tag).toBe("Failure");
    }).pipe(Effect.scoped, Effect.timeout("2 seconds")),
  );
});
