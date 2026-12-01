import { describe, expect, test } from "vitest";
import { parseAndRun } from "./command-parser.ts";
import { prepareArgv, quickOutcome } from "../startup/argv.ts";
import { type ActionCall, sampleCommands } from "../test/lib/sample-commands.ts";

async function run(argv: string[]) {
  const calls: ActionCall[] = [];
  const hooked: string[] = [];
  const root = sampleCommands(calls);
  const outcome = await parseAndRun(
    root,
    prepareArgv(root, argv).argv,
    {
      before: async (c) => void hooked.push(`before ${c.path}`),
      after: async (c) => void hooked.push(`after ${c.path}`),
    },
    "1.2.3",
  );
  return { outcome, calls, hooked };
}

describe("parseAndRun", () => {
  test("runs the action with its own options and every option on its path", async () => {
    const { outcome, calls, hooked } = await run([
      "--verbose",
      "logs",
      "--app",
      "a",
      "--type",
      "x",
      "--type",
      "y",
    ]);
    expect(outcome).toEqual({ _tag: "Ran" });
    expect(hooked).toEqual(["before logs list", "after logs list"]);
    expect(calls).toEqual([
      {
        name: "logs list",
        args: {},
        options: { since: undefined, json: undefined, type: ["x", "y"], match: "all" },
        context: {
          path: "logs list",
          options: {
            inputJson: undefined,
            mode: undefined,
            verbose: true,
            app: "a",
            json: undefined,
            since: undefined,
            type: ["x", "y"],
            match: "all",
          },
        },
      },
    ]);
  });

  test("a group's flag after a subcommand reaches the subcommand's own option of that name", async () => {
    const { calls } = await run(["logs", "list", "--json"]);
    expect(calls[0]?.options).toMatchObject({ json: true });
  });

  test("a negated switch defaults on and turns off", async () => {
    expect((await run(["auth", "login"])).calls[0]?.options).toMatchObject({
      yes: undefined,
      browser: true,
    });
    expect((await run(["auth", "login", "--no-browser"])).calls[0]?.options).toMatchObject({
      yes: undefined,
      browser: false,
    });
  });

  test.each([
    [[], undefined],
    [["--sso"], true],
    [["--no-sso"], false],
  ])("--x declared with --no-x is tri-state: %j gives %s", async (flags, sso) => {
    const { calls } = await run(["auth", "login", ...flags]);
    expect(calls[0]?.options).toMatchObject({ sso });
  });

  test.each([
    [["users", "--verbose", "true"], { verbose: true, user: "true" }],
    [["users", "--verbose", "false"], { verbose: true, user: "false" }],
  ])("a switch never takes the next word as its value: %j", async (argv, expected) => {
    const { calls } = await run(argv);
    expect(calls[0]).toMatchObject({
      args: { user: expected.user },
      context: { options: { verbose: expected.verbose } },
    });
  });

  test("positionals reach the action by name", async () => {
    const { calls } = await run(["api", "/users", "-X", "POST"]);
    expect(calls[0]).toMatchObject({
      args: { endpoint: "/users", filter: undefined },
      options: { method: "POST" },
    });
  });

  test.each([
    [["users"], "users", { user: undefined }, { app: undefined }],
    [["users", "user_1", "--app", "a"], "users", { user: "user_1" }, { app: "a" }],
    [["users", "--app", "a", "list", "--limit", "5"], "users list", {}, { limit: "5" }],
    [["plain"], "plain", {}, {}],
    [["plain", "sub"], "plain sub", {}, {}],
  ])("%j runs the action of %s", async (argv, name, args, options) => {
    const { outcome, calls } = await run(argv);
    expect(outcome).toEqual({ _tag: "Ran" });
    expect(calls[0]).toMatchObject({ name, args, options });
  });

  test("a pass-through command accepts what it does not declare", async () => {
    const { outcome, calls } = await run(["mcp", "run", "--url", "x", "extra"]);
    expect(outcome).toEqual({ _tag: "Ran" });
    expect(calls[0]?.name).toBe("mcp run");
  });

  test.each([
    [["--help"], { _tag: "Help", path: [] }],
    [["logs", "get", "-h"], { _tag: "Help", path: ["logs", "get"] }],
    [["-v"], { _tag: "Version" }],
    [["auth"], { _tag: "MissingSubcommand", path: ["auth"] }],
  ])("%j ends as %j without running an action", async (argv, expected) => {
    const { outcome, calls } = await run(argv);
    expect(outcome).toEqual(expected);
    expect(calls).toEqual([]);
  });

  test.each([
    [["api", "--zz"], "Unrecognized flag: --zz"],
    [["auth", "nope"], 'Unknown subcommand "nope"'],
    [["logs", "list", "--match", "some"], "--match"],
    [["logs", "get", "a", "b"], 'Unexpected positional argument: "b"'],
  ])("%j is a usage error", async (argv, message) => {
    const { outcome, calls } = await run(argv);
    expect(outcome).toMatchObject({ _tag: "UsageError" });
    expect(outcome._tag === "UsageError" && outcome.message).toContain(message);
    expect(calls).toEqual([]);
  });

  test.each([
    [["--help"]],
    [["-h"]],
    [["logs", "--help"]],
    [["logs", "get", "-h"]],
    [["auth", "login", "--yes", "--help"]],
    [["--verbose", "users", "list", "--help"]],
    [["-v"]],
    [["--version"]],
  ])("the quick outcome of %j is the parser's", async (argv) => {
    const root = sampleCommands();
    const prepared = prepareArgv(root, argv);
    expect(quickOutcome(prepared)).toEqual((await run(argv)).outcome);
  });

  test.each([[["logs"]], [["mcp", "run", "--help"]], [["api", "-v"]], [["--verbose", "-v"]]])(
    "%j is left to the parser",
    (argv) => {
      expect(quickOutcome(prepareArgv(sampleCommands(), argv))).toBeUndefined();
    },
  );

  test.each([[["-v", "-v"]], [["--version", "--verbose", "-v"]], [["logs", "-v", "--version"]]])(
    "a repeated version flag %j still prints the version",
    async (argv) => {
      expect((await run(argv)).outcome).toEqual({ _tag: "Version" });
    },
  );

  // effect/cli rejects a built-in given twice; the CLI has always read the first.
  test.each([
    [["--version=true", "--version=true"], "Version"],
    [["-v", "--version=true"], "Version"],
    [["--version=false", "--version"], "Version"],
    [["--version", "--version=bogus"], "Version"],
    [["--help=true", "--help=true"], "Help"],
    [["logs", "list", "--help=false", "--help=true"], "Help"],
    [["--help=true", "--help=bogus"], "Help"],
  ])("a repeated built-in %j still ends in %s", async (argv, tag) => {
    expect((await run(argv)).outcome).toMatchObject({ _tag: tag });
  });

  test.each([
    [["auth", "login", "--no-browser", "false"], "false"],
    [["auth", "login", "-y", "true"], "true"],
  ])("a negated or short switch never takes the next word: %j", async (argv, word) => {
    const { outcome, calls } = await run(argv);
    expect(outcome).toMatchObject({
      _tag: "UsageError",
      message: expect.stringContaining(`Unexpected positional argument: "${word}"`),
    });
    expect(calls).toEqual([]);
  });

  test("a throwing action ends with its error", async () => {
    const { outcome } = await run(["fail"]);
    expect(outcome).toMatchObject({ _tag: "ActionFailed" });
    expect(outcome._tag === "ActionFailed" && (outcome.error as Error).message).toBe("boom");
  });
});
