/**
 * What the global handler prints, which exit code it picks, and what telemetry
 * records, for every way a command program can fail. The expected values in
 * `failure-report.expected.json` were recorded from the CLI before the handler
 * moved off the legacy error classes, so a change here is a user-visible one.
 *
 * Set `CLERK_RECORD_FAILURE_REPORT=1` to rewrite the recording.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { Layer } from "effect";
import { reportError } from "../cli-program.ts";
import { FAILURE_FIXTURES } from "../test/lib/failure-fixtures.ts";
import { type CapturedLogs, setActiveCapture } from "../startup/log.ts";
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

const originalMode = process.env.CLERK_MODE;

async function report(program: (typeof FAILURE_FIXTURES)[number][1]): Promise<Report> {
  const row: Partial<Report> = {};
  for (const [label, mode, verbose] of RENDERINGS) {
    process.env.CLERK_MODE = mode;
    const error = await runCliEffect(program(), Layer.empty).then(
      () => new Error("the program succeeded"),
      (rejection: unknown) => rejection,
    );
    const captured: CapturedLogs = { stdout: [], stderr: [] };
    setActiveCapture(captured);
    try {
      row.exit = reportError(error, verbose);
    } finally {
      setActiveCapture(null);
    }
    row[label] = captured.stderr.join("\n");
    if (label === "human") row.telemetry = telemetryResultForError(error);
  }
  return row as Report;
}

describe("a failed command program", () => {
  afterEach(() => {
    if (originalMode === undefined) delete process.env.CLERK_MODE;
    else process.env.CLERK_MODE = originalMode;
  });

  if (process.env.CLERK_RECORD_FAILURE_REPORT === "1") {
    test("records the reports", async () => {
      const recorded: Record<string, Report> = {};
      for (const [name, program] of FAILURE_FIXTURES) recorded[name] = await report(program);
      await Bun.write(
        new URL("./failure-report.expected.json", import.meta.url),
        `${JSON.stringify(recorded, null, 2)}\n`,
      );
    });
    return;
  }

  test("has a recording for every fixture", () => {
    expect(Object.keys(expected).sort()).toEqual(FAILURE_FIXTURES.map(([name]) => name).sort());
  });

  test.each(FAILURE_FIXTURES)("%s reports as recorded", async (name, program) => {
    expect(await report(program)).toEqual(expected[name as keyof typeof expected] as Report);
  });
});
