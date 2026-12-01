/**
 * `runProgram` ends a failed run with `process.exit` unless it is given an
 * `exit`, which the integration harness passes so a run's exit code is the
 * test's to read. This runs the CLI in a real child process to pin the default:
 * the failure's exit code is the process's.
 */

import { expect, test } from "vitest";

const CLI = `${import.meta.dirname}/../../cli.ts`;

test("a failed run exits the process with the failure's exit code", async () => {
  const proc = Bun.spawn(["bun", CLI, "--mode", "banana", "webhooks", "token", "--json"], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      // Never emit a real event from a test run.
      CLERK_TELEMETRY_DISABLED: "1",
    },
  });

  const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);

  expect(exitCode).toBe(2);
  expect(JSON.parse(stderr).error.code).toBe("usage_error");
});
