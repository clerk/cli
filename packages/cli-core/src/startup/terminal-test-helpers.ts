/**
 * Test-only: makes `process.stderr` look like a terminal of a given size for
 * the rest of the running test. The startup renderers read these fields
 * straight off the stream, before any service could stand in for it.
 */
import { onTestFinished } from "vitest";

type TerminalShape = Partial<Pick<typeof process.stderr, "isTTY" | "columns" | "rows">>;

/** Overrides `process.stderr`'s TTY fields until the current test finishes. */
export function stubStderr(shape: TerminalShape): void {
  for (const [key, value] of Object.entries(shape)) {
    const previous = Object.getOwnPropertyDescriptor(process.stderr, key);
    Object.defineProperty(process.stderr, key, { value, configurable: true, writable: true });
    onTestFinished(() => {
      if (previous) Object.defineProperty(process.stderr, key, previous);
      else delete (process.stderr as unknown as Record<string, unknown>)[key];
    });
  }
}
