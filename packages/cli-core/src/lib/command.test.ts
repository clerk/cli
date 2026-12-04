import { describe, expect, test } from "vitest";
import { Command, Flag } from "effect/cli";
import { flagsSet, optional, switchFlag, stringFlag } from "./command.ts";

const list = Command.make("list", {
  json: switchFlag("json", "Output as JSON"),
  browser: Flag.Boolean("browser").pipe(Flag.withDefault(true)),
  data: optional(Flag.String("data").pipe(Flag.withAlias("d"))),
});
const users = Command.make("users").pipe(
  Command.withSharedFlags({ app: stringFlag("app", "App") }),
  Command.withSubcommands([list]),
);
const root = Command.make("clerk").pipe(Command.withSubcommands([users]));

describe("flagsSet", () => {
  test.each([
    { argv: ["users", "list", "--json"], expected: ["json"] },
    { argv: ["users", "list", "--no-browser"], expected: ["no-browser"] },
    { argv: ["users", "list", "-d", "{}"], expected: ["data"] },
    { argv: ["users", "list", "--data={}", "--json"], expected: ["json", "data"] },
    { argv: ["users", "--app", "app_1", "list"], expected: ["app"] },
    { argv: ["users", "list", "--verbose", "--mode", "agent"], expected: ["mode", "verbose"] },
    { argv: ["users", "list", "--", "--json"], expected: [] },
    { argv: ["users", "list", "--bogus"], expected: [] },
  ])("$argv sets $expected", ({ argv, expected }) => {
    expect(flagsSet(root, ["users", "list"], argv)).toEqual(expected);
  });

  test("names the flags, never their values", () => {
    expect(flagsSet(root, ["users", "list"], ["--data", "--json"])).toEqual(["json", "data"]);
  });
});
