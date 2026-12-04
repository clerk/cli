/**
 * `clerk logs --help` is how an agent learns the command: the description
 * states the output shapes, and the examples walk the discovery flow. These
 * tests pin that text, check every example (in the help and in the README)
 * against the real command tree, and keep the README's discovery flow equal to
 * the help's.
 */

import { Completions } from "effect/cli";
import { describe, expect, test } from "vitest";
import { logsCommand } from "./index.ts";

const README = await Bun.file(new URL("./README.md", import.meta.url)).text();

/** The `logs` command, or one of its subcommands. */
function logsAt(...path: string[]) {
  let command = logsCommand as
    | typeof logsCommand
    | (typeof logsCommand.subcommands)[number]["commands"][number];
  for (const name of path) {
    command = command.subcommands.flatMap((group) => group.commands).find((c) => c.name === name)!;
  }
  return command;
}

/** The commands of a command's examples. */
function helpExamples(...path: string[]): string[] {
  return logsAt(...path).examples.map((example) => example.command);
}

/** Every `clerk logs …` line of the README's fenced `sh` blocks, minus comments. */
function readmeCommands(markdown: string): string[] {
  const blocks = [...markdown.matchAll(/^```sh\n([\s\S]*?)^```/gm)].map((match) => match[1]!);
  return blocks.flatMap((block) =>
    block
      .split("\n")
      .map((line) => line.split(" #")[0]!.trim())
      .filter((line) => line.startsWith("clerk logs")),
  );
}

/** The commands of the README's discovery flow block. */
function readmeDiscoveryFlow(markdown: string): string[] {
  const section = markdown.split("## Discovery flow\n")[1]?.split("\n## ")[0] ?? "";
  return readmeCommands(section);
}

const TREE = Completions.fromCommand(logsCommand);

/** Walks as deep as the tree allows below `clerk logs`; the first flag or positional stops it. */
function resolve(tokens: string[]): { command: Completions.CommandDescriptor; rest: string[] } {
  let command = TREE;
  let index = 0;
  for (; index < tokens.length; index++) {
    const child = command.subcommands.find((c) => c.name === tokens[index]);
    if (!child) break;
    command = child;
  }
  return { command, rest: tokens.slice(index) };
}

/** The flags a command accepts: its own, the group's shared ones, and their negations. */
function flagsOf(command: Completions.CommandDescriptor): string[] {
  return command.flags.flatMap((flag) => [
    `--${flag.name}`,
    ...flag.aliases.map((alias) => `-${alias}`),
    ...(flag.type._tag === "Boolean" ? [`--no-${flag.name}`] : []),
  ]);
}

/** The words of an example after `clerk logs`. */
function words(example: string): string[] {
  return example.split(/\s+/).slice(2);
}

describe("clerk logs --help", () => {
  test("teaches the output shapes and the discovery flow", () => {
    expect(logsAt().description).toBe(
      [
        "Read your instance's Application Logs.",
        "",
        "`list` is the default subcommand, so `clerk logs` alone lists the newest logs",
        "and takes every `list` flag. Start with `clerk logs schema` to find the event",
        "types and the payload fields `--type`, `--payload-filter` and `--fields` take.",
        "",
        "With --json (implied in agent mode), list and get print `{ data, cursor }`:",
        "`data` holds the logs as the Backend API returns them, and `cursor.next` is what",
        "to pass to --cursor for the next page (null when there are none). With",
        "--grouped, `data` holds `log_group` items next to the logs outside a group, and",
        "a group with `has_more_events` continues with",
        "`clerk logs get <group_id> --cursor <events_cursor>`. With --follow the output",
        "is NDJSON instead, one log per line. schema prints the API's schema objects",
        "as-is. Logs go back as far as your plan's log retention;",
        "`cursor.retention_limit_reached` says a list reached it.",
      ].join("\n"),
    );
  });

  test("keeps the one-line summary for the root help table", () => {
    expect(logsAt().shortDescription).toBe("Read your instance's Application Logs");
  });

  test.each([["list"], ["get"], ["schema"]])(
    "clerk logs %s --help shows --json examples",
    (name) => {
      expect(helpExamples(name).some((example) => example.endsWith("--json"))).toBe(true);
    },
  );
});

const HELP_EXAMPLES: string[] = [[], ["list"], ["get"], ["schema"]].flatMap((path) =>
  helpExamples(...path),
);

const README_EXAMPLES = readmeCommands(README);

describe("clerk logs examples", () => {
  // Guards the extractors: a regex that matched nothing would pass vacuously.
  test("finds the examples", () => {
    expect(HELP_EXAMPLES.length).toBeGreaterThan(25);
    expect(README_EXAMPLES.length).toBeGreaterThan(25);
  });

  test.each([...HELP_EXAMPLES, ...README_EXAMPLES])(
    "`%s` uses only flags the command accepts",
    (example) => {
      expect(example.startsWith("clerk logs")).toBe(true);
      const { command, rest } = resolve(words(example));
      const flags = rest.filter((token) => token.startsWith("--")).map((t) => t.split("=")[0]!);
      expect(flags.filter((flag) => !flagsOf(command).includes(flag))).toEqual([]);
      const firstFlag = rest.findIndex((token) => token.startsWith("-"));
      const positionals = firstFlag === -1 ? rest : rest.slice(0, firstFlag);
      expect(positionals.length).toBeLessThanOrEqual(command.arguments.length);
    },
  );

  test("the README's discovery flow is the one clerk logs --help shows", () => {
    expect(readmeDiscoveryFlow(README)).toEqual(helpExamples());
  });
});
