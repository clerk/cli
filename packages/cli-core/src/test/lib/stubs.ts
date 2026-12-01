import { type CapturedLogs, setActiveCapture } from "../../startup/log.ts";
import type { TelemetryCommand } from "../../startup/telemetry.ts";

export function captureLog() {
  const captured: CapturedLogs = { stdout: [], stderr: [] };
  return {
    ...captured,
    get out(): string {
      return captured.stdout.join("\n");
    },
    get err(): string {
      return captured.stderr.join("\n");
    },
    async run<T>(fn: () => T | Promise<T>): Promise<T> {
      setActiveCapture(captured);
      try {
        return await fn();
      } finally {
        setActiveCapture(null);
      }
    },
    teardown(): void {
      setActiveCapture(null);
    },
  };
}

/**
 * What closed the last frame in captured UI output: the text after its `└`
 * ("Done", "Next steps", "Paused"), or `undefined` when the frame was left
 * open.
 */
export function frameClose(out: string): string | undefined {
  return Array.from(Bun.stripANSI(out).matchAll(/^└ {2}(.*)$/gm)).at(-1)?.[1];
}

/**
 * A stand-in for the Commander command telemetry reads, built from a space
 * separated command path as it appears in the payload: `"deploy status"`
 * yields a `status` command whose parent is `deploy`, whose parent is the
 * root `clerk`. No flags are reported as set.
 *
 * The root is synthesized rather than taken from `path` because telemetry
 * walks parents and stops at the one with no parent — it excludes the root
 * `clerk` from what it records. Without a root to discard, the leftmost
 * segment was discarded instead, so `"deploy status"` recorded `status` and
 * a single-segment `"deploy"` recorded the empty string.
 */
export function fakeTelemetryCommand(path: string): TelemetryCommand {
  const noOptions = { options: [] as never[], getOptionValueSource: () => undefined };
  return ["clerk", ...path.split(" ")].reduce<TelemetryCommand | null>(
    (parent, segment) => ({ name: () => segment, ...noOptions, parent }),
    null,
  ) as TelemetryCommand;
}
