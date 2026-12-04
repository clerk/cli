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
  test.each(SUPPORTED_SHELLS)("%s names the command that prints it", async (shell) => {
    const script = await completionScript(shell);
    expect(script).toContain(`clerk completion ${shell} `);
    expect(script).not.toContain("--completions");
  });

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
    {
      name: "unknown command",
      argv: ["nope"],
      message:
        'Unknown subcommand "nope" for "clerk"\n\n  Did you mean this?\n    open\nRun `clerk --help` for usage.',
    },
    {
      name: "unknown subcommand",
      argv: ["apps", "lst"],
      message:
        'Unknown subcommand "lst" for "clerk apps"\n\n  Did you mean this?\n    list\nRun `clerk apps --help` for usage.',
    },
    {
      name: "unknown flag",
      argv: ["apps", "list", "--bogus"],
      message:
        "Unrecognized flag: --bogus in command clerk apps list\nRun `clerk apps list --help` for usage.",
    },
    {
      name: "missing argument",
      argv: ["apps", "create"],
      message: "Missing required argument: name\nRun `clerk apps create --help` for usage.",
    },
    {
      name: "extra argument",
      argv: ["apps", "list", "extra"],
      message: 'Unexpected positional argument: "extra"\nRun `clerk apps list --help` for usage.',
    },
    {
      name: "value outside the choices",
      argv: ["completion", "nushell"],
      message:
        'Invalid value for argument <shell>: "nushell". Expected: "bash" | "zsh" | "fish" | "powershell"\nRun `clerk completion --help` for usage.',
    },
    {
      name: "unknown outcome",
      argv: ["feedback", "--outcome", "nope"],
      message:
        'Invalid value for flag --outcome: "nope". Expected: "blocked" | "worked_around" | "succeeded_with_friction"\nRun `clerk feedback --help` for usage.',
    },
    {
      name: "repeated flag",
      argv: ["apps", "list", "--json", "--json"],
      message:
        'Invalid value for flag --json: "2 occurrences". Expected: at most 1 value\nRun `clerk apps list --help` for usage.',
    },
    {
      name: "flag missing its value",
      argv: ["env", "pull", "--file"],
      message:
        "Missing value for flag --file. Expected: string\nRun `clerk env pull --help` for usage.",
    },
    {
      name: "invalid integer",
      argv: ["users", "list", "--limit", "abc"],
      message:
        'Invalid --limit value "abc". Must be an integer.\nRun `clerk users list --help` for usage.',
    },
    // A switch never takes the next word as its value, even one that reads as a boolean.
    {
      name: "a switch followed by a boolean word",
      argv: ["apps", "list", "--json", "true"],
      message: 'Unexpected positional argument: "true"\nRun `clerk apps list --help` for usage.',
    },
    {
      name: "a short switch followed by a boolean word",
      argv: ["update", "-y", "true"],
      message: 'Unexpected positional argument: "true"\nRun `clerk update --help` for usage.',
    },
    {
      name: "a negated switch followed by a boolean word",
      argv: ["apps", "list", "--no-json", "false"],
      message: 'Unexpected positional argument: "false"\nRun `clerk apps list --help` for usage.',
    },
    {
      name: "a negated switch with an attached value",
      argv: ["apps", "list", "--no-json=false"],
      message:
        'Invalid value for flag --json: "false". Expected: omit the value and use --no-json=false by itself to set --json to false\nRun `clerk apps list --help` for usage.',
    },
    {
      name: "a nameless flag",
      argv: ["--=x"],
      message: 'Unknown subcommand "--=x" for "clerk"\nRun `clerk --help` for usage.',
    },
    {
      name: "a nameless flag where no argument is taken",
      argv: ["users", "list", "--=x"],
      message: 'Unexpected positional argument: "--=x"\nRun `clerk users list --help` for usage.',
    },
    {
      name: "help given twice",
      argv: ["--help", "--help"],
      message:
        'Invalid value for flag --help: "2 occurrences". Expected: at most 1 value\nRun `clerk --help` for usage.',
    },
    {
      name: "-h given twice",
      argv: ["users", "-h", "-h"],
      message:
        'Invalid value for flag --help: "2 occurrences". Expected: at most 1 value\nRun `clerk users --help` for usage.',
    },
    {
      name: "a built-in given twice with values",
      argv: ["--version=true", "--version=true"],
      message:
        'Invalid value for flag --version: "2 occurrences". Expected: at most 1 value\nRun `clerk --help` for usage.',
    },
  ])("$name: exit 2 with a usage_error envelope", async ({ argv, message }) => {
    const result = await clerk.raw("--mode", "agent", ...argv);
    expect(result.exitCode).toBe(2);
    const error = envelope(result.stderr);
    expect(error.code).toBe("usage_error");
    expect(error.message).toBe(message);
  });

  test("an attached switch value still parses", async () => {
    // `--json=false` sets the switch off; the run gets as far as the API call.
    const result = await clerk.raw("--mode", "agent", "users", "list", "--json=false");
    expect(envelope(result.stderr).code).not.toBe("usage_error");
  });

  // effect/cli answers a built-in by its presence, whatever its value.
  test.each([
    { argv: ["--no-version"], expected: /^\d+\.\d+\.\d+/ },
    { argv: ["--version=false"], expected: /^\d+\.\d+\.\d+/ },
    { argv: ["--no-help"], expected: /^DESCRIPTION/ },
    { argv: ["users", "--help=false"], expected: /^DESCRIPTION\n {2}Manage Clerk users/ },
  ])("$argv is answered as the built-in it names", async ({ argv, expected }) => {
    const result = await clerk.raw(...argv);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(expected);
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
