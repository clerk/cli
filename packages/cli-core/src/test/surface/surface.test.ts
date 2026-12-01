/**
 * The CLI's command-line surface as `effect/cli` defines it, recorded as
 * file snapshots next to this test:
 *
 * - `__snapshots__/tree.json`: every listed command with its flags (names,
 *   aliases, value types and choices) and arguments, from `Completions.fromCommand`
 * - `__snapshots__/help/<path>.txt`: `clerk <path> --help` for each command
 * - `__snapshots__/completion.<shell>`: `clerk completion <shell>`'s script
 *
 * A change to any of them is a change users see. Review the diff, then
 * re-record with `bun --bun vitest run --project unit src/test/surface -u`.
 */

import { describe, expect, test } from "vitest";
import { type Command, Completions } from "effect/cli";
import { rootCommand } from "../../cli-program.ts";
import { completionScript } from "../../commands/completion/completion.ts";
import { SUPPORTED_SHELLS } from "../../commands/completion/scripts.ts";
import { clerk, useIntegrationTestHarness } from "../integration/lib/harness.ts";

useIntegrationTestHarness();

const tree = Completions.fromCommand(rootCommand);

/** Every listed command's path below `clerk`, groups before their subcommands. */
function paths(command: Command.Command.Any, prefix: readonly string[] = []): string[][] {
  return command.subcommands
    .flatMap((group) => group.commands)
    .filter((sub) => !sub.unlisted)
    .flatMap((sub) => [[...prefix, sub.name], ...paths(sub, [...prefix, sub.name])]);
}

const COMMAND_PATHS = paths(rootCommand).map((path) => ({ path, name: path.join(" ") }));

test("the command tree", async () => {
  await expect(`${JSON.stringify(tree, null, 2)}\n`).toMatchFileSnapshot("__snapshots__/tree.json");
});

test("clerk --help", async () => {
  const result = await clerk.raw("--help");
  expect(result.exitCode).toBe(0);
  await expect(result.stdout).toMatchFileSnapshot("__snapshots__/help/clerk.txt");
});

describe("help per command", () => {
  test.each(COMMAND_PATHS)("clerk $name --help", async ({ path, name }) => {
    const result = await clerk.raw(...path, "--help");
    expect(result.exitCode).toBe(0);
    await expect(result.stdout).toMatchFileSnapshot(
      `__snapshots__/help/${name.replaceAll(" ", "-")}.txt`,
    );
  });
});

describe("completion scripts", () => {
  test.each(SUPPORTED_SHELLS)("%s", async (shell) => {
    await expect(`${await completionScript(shell)}\n`).toMatchFileSnapshot(
      `__snapshots__/completion.${shell}`,
    );
  });
});

/** The agent-mode error envelope a failed parse writes to stderr. */
function envelope(stderr: string): { code: string; message: string } {
  return (JSON.parse(stderr) as { error: { code: string; message: string } }).error;
}

describe("parse errors", () => {
  test.each([
    { name: "unknown command", argv: ["nope"], message: 'Unknown subcommand "nope"' },
    { name: "unknown subcommand", argv: ["apps", "lst"], message: "Did you mean this?" },
    {
      name: "unknown flag",
      argv: ["apps", "list", "--bogus"],
      message: "Unrecognized flag: --bogus",
    },
    { name: "missing argument", argv: ["apps", "create"], message: "name" },
    {
      name: "extra argument",
      argv: ["apps", "list", "extra"],
      message: 'Unexpected positional argument: "extra"',
    },
    { name: "value outside the choices", argv: ["completion", "nushell"], message: "nushell" },
    {
      name: "repeated flag",
      argv: ["apps", "list", "--json", "--json"],
      message: "at most 1 value",
    },
    {
      name: "flag missing its value",
      argv: ["env", "pull", "--file"],
      message: "Missing value for flag --file",
    },
    {
      name: "invalid integer",
      argv: ["users", "list", "--limit", "abc"],
      message: "Must be an integer",
    },
  ])("$name: exit 2 with a usage_error envelope", async ({ argv, message }) => {
    const result = await clerk.raw("--mode", "agent", ...argv);
    expect(result.exitCode).toBe(2);
    const error = envelope(result.stderr);
    expect(error.code).toBe("usage_error");
    expect(error.message).toContain(message);
  });

  test("human mode prints the error and where to read usage", async () => {
    const result = await clerk.raw("--mode", "human", "apps", "list", "--bogus");
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("Unrecognized flag: --bogus");
    expect(result.stderr).toContain("Run `clerk apps list --help` for usage.");
  });

  test("a group named without a subcommand prints its help on stderr and exits 1", async () => {
    const result = await clerk.raw("apps");
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("clerk apps <subcommand> [flags]");
  });
});
