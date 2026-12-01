import { expect, test } from "vitest";
import { createProgram } from "../cli-program.ts";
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
    ["auth", "login", "--yes=true"],
  ],
  [
    ["api", "-XPOST", "/users"],
    ["api", "--method=POST", "/users"],
  ],
  [
    ["api", "-dvalue", "/users"],
    ["api", "--data=value", "/users"],
  ],
  [
    ["api", "-d=x"],
    ["api", "--data==x"],
  ],
  [
    ["api", "-XGET", "-XPOST"],
    ["api", "--method=POST"],
  ],
  [
    ["auth", "login", "-y", "yes"],
    ["auth", "login", "--yes=true", "yes"],
  ],
  [
    ["auth", "login", "--no-browser", "false"],
    ["auth", "login", "--browser=false", "false"],
  ],
  [
    ["auth", "login", "--sso", "--no-sso"],
    ["auth", "login", "--sso=false"],
  ],
  [
    ["logs", "list", "--json", "true"],
    ["logs", "list", "--json=true", "true"],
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

// A real command with both a short switch and a short value flag.
const cli = createProgram();
const exportAuth0 = ["migrate", "export", "auth0"];

test.each([
  [
    ["-y", "-o./out"],
    ["--yes=true", "--output=./out"],
  ],
  [
    ["-yo", "out"],
    ["--yes=true", "-o=out"],
  ],
  [["-yofile"], ["--yes=true", "--output=file"]],
])("splits the cluster %j as %j", (argv, expected) => {
  expect(prepareArgv(cli, [...exportAuth0, ...argv]).argv).toEqual([...exportAuth0, ...expected]);
});

test.each([
  [["api", "-zv"], "Unrecognized flag: -zv"],
  [["auth", "login", "-yv"], "Unrecognized flag: -v"],
  [["logs", "list", "--json=false"], "Unrecognized flag: --json=false"],
  [["logs", "list", "--no-json"], "Unrecognized flag: --no-json"],
  [["auth", "login", "--browser"], "Unrecognized flag: --browser"],
])("rejects %j", (argv, error) => {
  const prepared = prepareArgv(root, argv);
  expect(prepared.error).toBe(error);
  expect(prepared.argv).not.toContain("-v");
});

test.each([
  [["--mode", "agent", "logs", "--zz"], "agent"],
  [["logs", "list", "--mode=human", "--since"], "human"],
  [["logs", "list", "--since", "--mode", "agent"], "agent"],
  [["api", "--", "--mode", "agent"], undefined],
])("reads the mode of %j", (argv, mode) => {
  expect(prepareArgv(cli, argv).mode).toBe(mode);
});
