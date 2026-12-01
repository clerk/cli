/**
 * What the global handler prints, which exit code it picks, and what telemetry
 * records, for every way a command program can fail. The expected values in
 * `failure-report.expected.json` were recorded from the CLI before the handler
 * moved off the legacy error classes, so a change here is a user-visible one.
 *
 * Set `CLERK_RECORD_FAILURE_REPORT=1` to rewrite the recording.
 */

import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { reportError } from "../cli-program.ts";
import { FAILURE_FIXTURES } from "../test/lib/failure-fixtures.ts";
import { captureLog, forceMode } from "../test/lib/effect.ts";
import { runCliEffect } from "./runtime.ts";
import { telemetryResultForError } from "../startup/telemetry.ts";
import expected from "./failure-report.expected.json";

// A known failure without a code renders as plain text even in agent mode.
test("every failure that prints in agent mode prints the JSON envelope", () => {
  const uncoded = Object.entries(expected as Record<string, { agent: string }>)
    .filter(([, row]) => row.agent !== "" && !row.agent.startsWith('{"error":{"code":"'))
    .map(([name]) => name);

  expect(uncoded).toEqual([]);
});

const RENDERINGS = [
  ["human", "human", false],
  ["verbose", "human", true],
  ["agent", "agent", false],
] as const;

type Report = { exit: number; telemetry: unknown } & Record<(typeof RENDERINGS)[number][0], string>;

const report = Effect.fn("report")(function* (program: (typeof FAILURE_FIXTURES)[number][1]) {
  const row: Partial<Report> = {};
  for (const [label, mode, verbose] of RENDERINGS) {
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* forceMode(mode);
        // The rejection is what the global handler receives from a command.
        const error = yield* Effect.promise(async () =>
          runCliEffect(program(), Layer.empty).then(
            () => new Error("the program succeeded"),
            (rejection: unknown) => rejection,
          ),
        );
        const captured = yield* captureLog;
        row.exit = reportError(error, verbose);
        row[label] = captured.err;
        if (label === "human") row.telemetry = telemetryResultForError(error);
      }),
    );
  }
  return row as Report;
});

describe("a failed command program", () => {
  if (process.env.CLERK_RECORD_FAILURE_REPORT === "1") {
    it.effect("records the reports", () =>
      Effect.gen(function* () {
        const recorded: Record<string, Report> = {};
        for (const [name, program] of FAILURE_FIXTURES) recorded[name] = yield* report(program);
        yield* Effect.promise(async () =>
          Bun.write(
            new URL("./failure-report.expected.json", import.meta.url),
            `${JSON.stringify(recorded, null, 2)}\n`,
          ),
        );
      }),
    );
    return;
  }

  it("has a recording for every fixture", () => {
    expect(Object.keys(expected).sort()).toEqual(FAILURE_FIXTURES.map(([name]) => name).sort());
  });

  it.effect.each(FAILURE_FIXTURES)("%s reports as recorded", ([name, program]) =>
    Effect.gen(function* () {
      expect(yield* report(program)).toEqual(expected[name as keyof typeof expected] as Report);
    }),
  );
});
