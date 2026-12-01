import { expect, test } from "vitest";
import { prepareArgv } from "./argv.ts";
import { sampleCommands } from "../test/lib/sample-commands.ts";

const root = sampleCommands();

test.each([
  [["logs"], ["logs", "list"]],
  [
    ["logs", "--since", "1h"],
    ["logs", "list", "--since=1h"],
  ],
  [
    ["logs", "--app", "x", "get", "id"],
    ["logs", "--app=x", "get", "id"],
  ],
  [
    ["logs", "--help"],
    ["logs", "--help"],
  ],
  [
    ["auth", "sign-in", "-y"],
    ["auth", "login", "-y"],
  ],
  [
    ["mcp", "run", "--url", "x"],
    ["mcp", "run", "--", "--url", "x"],
  ],
  [
    ["api", "/users", "-d", "-v is a value"],
    ["api", "/users", "-d=-v is a value"],
  ],
  [
    ["api", "-d", "--verbose"],
    ["api", "-d", "--verbose"],
  ],
  [
    ["api", "--", "-X"],
    ["api", "--", "-X"],
  ],
  [
    ["api", "-X", "GET", "--method=POST"],
    ["api", "--method=POST"],
  ],
  [
    ["logs", "list", "--type", "a", "--type", "b"],
    ["logs", "list", "--type=a", "--type=b"],
  ],
])("prepares %j as %j", (argv, expected) => {
  expect(prepareArgv(root, argv).argv).toEqual(expected);
});

test("names the commands and the flags a line sets", () => {
  expect(prepareArgv(root, ["--verbose", "auth", "signin", "--no-browser", "-y"])).toMatchObject({
    path: ["auth", "login"],
    flags: ["verbose", "no-browser", "yes"],
  });
});
