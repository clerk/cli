/**
 * `clerk mcp run` was removed in 4.0 but stays registered, unlisted, so editors
 * still launching a 3.x bridge entry get an actionable error.
 */

import { describe, expect, test } from "vitest";
import { Completions } from "effect/cli";
import { clerk, useIntegrationTestHarness } from "./lib/harness.ts";
import { rootCommand } from "../../cli-program.ts";

useIntegrationTestHarness();

describe("clerk mcp run (removed)", () => {
  test.each([
    ["no arguments", []],
    ["extra arguments", ["extra", "words"]],
  ])("reaches the removal error with %s", async (_label, args) => {
    const result = await clerk.raw("--mode", "agent", "mcp", "run", ...args);
    expect(result.exitCode).toBe(1);
    const parsed = JSON.parse(result.stderr) as { error: { code: string } };
    expect(parsed.error.code).toBe("mcp_bridge_removed");
  });

  // 3.x's `clerk mcp run` took no flags, so only a hand-edited entry passes
  // one; it is a plain usage error now that the command is not pass-through.
  test("a flag is a usage error", async () => {
    const result = await clerk.raw(
      "--mode",
      "agent",
      "mcp",
      "run",
      "--url",
      "https://mcp.clerk.com/mcp",
    );
    expect(result.exitCode).toBe(2);
    const parsed = JSON.parse(result.stderr) as { error: { code: string } };
    expect(parsed.error.code).toBe("usage_error");
  });

  test("is left out of completion", () => {
    const mcp = Completions.fromCommand(rootCommand).subcommands.find((c) => c.name === "mcp");
    const names = mcp?.subcommands.map((c) => c.name);
    expect(names).toContain("install");
    expect(names).not.toContain("run");
  });

  test("is left out of `clerk mcp --help`", async () => {
    const { stdout } = await clerk("mcp", "--help");
    expect(stdout).toContain("install");
    expect(stdout).not.toMatch(/^\s+run\b/m);
  });
});
