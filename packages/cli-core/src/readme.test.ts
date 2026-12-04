import { expect, test } from "vitest";
import { join } from "node:path";
import { clerk, useIntegrationTestHarness } from "./test/integration/lib/harness.ts";

useIntegrationTestHarness();

const README_PATH = join(import.meta.dirname, "../../../README.md");

/** The fenced code block under `## Usage` that mirrors `clerk --help`. */
function readmeUsageBlock(readme: string): string {
  const match = readme.match(/## Usage\n+```\n(DESCRIPTION[\s\S]*?)```/);
  if (!match) throw new Error(`No usage block found in ${README_PATH}`);
  return match[1]!.trim();
}

test("README usage block matches `clerk --help` output", async () => {
  const readme = await Bun.file(README_PATH).text();
  const help = (await clerk("--help")).stdout.trim();

  expect(readmeUsageBlock(readme)).toBe(help);
});
