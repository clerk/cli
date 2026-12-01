import { expect, test } from "vitest";
import { formatHelp, wrap } from "./help-format.ts";
import { resolvePath } from "./command-spec.ts";
import { sampleCommands } from "../test/lib/sample-commands.ts";

const root = sampleCommands();

test("the root lists its options, with help and version, and its visible commands", () => {
  expect(formatHelp([root])).toBe(`Usage: clerk [options] [command]

Clerk CLI

Options:
  -h, --help           Display help for command
  --input-json <json>  Pass options as JSON
  --mode <mode>        Interaction mode
  -v, --version        Output the version number
  --verbose            Show debug output

Commands:
  api    [options] [endpoint] [filter]  Call the API
  auth                                  Manage authentication
  fail                                  Always fails
  logs   [options]                      Read logs
  mcp                                   MCP
  plain                                 A group with an action and no flags
  users  [options] [user]               Manage users`);
});

test("a command lists choices, defaults, and aliases", () => {
  expect(formatHelp(resolvePath(root, ["logs", "list"])!)).toContain(
    '--match <mode>      Match mode (choices: "all", "any", default: "all")',
  );
  expect(formatHelp(resolvePath(root, ["auth"])!)).toContain("login|signin  [options]  Log in");
});

test("wraps long descriptions under their column", () => {
  expect(wrap("one two three four", 9, 2)).toBe("one two\n  three\n  four");
});
