import { expect, test } from "vitest";
import { join } from "node:path";
import { createProgram } from "./cli-program.ts";
import { formatHelp } from "./startup/help-format.ts";

const README_PATH = join(import.meta.dirname, "../../../README.md");

/** The fenced code block under `## Usage` that mirrors `clerk --help`. */
function readmeUsageBlock(readme: string): string {
  const match = readme.match(/## Usage\n+```\n(Usage: clerk[\s\S]*?)```/);
  if (!match) throw new Error(`No usage block found in ${README_PATH}`);
  return match[1]!.trim();
}

test("README usage block matches `clerk --help` output", async () => {
  const readme = await Bun.file(README_PATH).text();
  // The committed block is rendered at the 80-column non-TTY fallback width;
  // pin it so the test doesn't depend on the local terminal size.
  const help = formatHelp([createProgram()], 80).trim();

  expect(readmeUsageBlock(readme)).toBe(help);
});
