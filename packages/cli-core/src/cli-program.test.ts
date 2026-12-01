import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { test } from "vitest";
import { createProgram, formatApiBody, outputJsonError, reportError } from "./cli-program.ts";
import { CliError, ERROR_CODE, EXIT_CODE, UserAbortError } from "./startup/errors.ts";
import { apiFailure, CommandFailure } from "./startup/failure.ts";
import { telemetryResultForError } from "./startup/telemetry.ts";
import { captureLog, forceMode } from "./test/lib/effect.ts";

test("registers users as a top-level command", () => {
  const program = createProgram();
  const users = program.commands.find((command) => command.name() === "users");
  expect(users).toBeDefined();
});

test("does not register the removed clerk skill command", () => {
  const program = createProgram();
  const skill = program.commands.find((command) => command.name() === "skill");
  expect(skill).toBeUndefined();
});

test("registers users create and list as subcommands", () => {
  const program = createProgram();
  const users = program.commands.find((command) => command.name() === "users")!;
  const names = users.commands.map((command) => command.name());

  expect(names).toEqual(expect.arrayContaining(["create", "list"]));
});

test("users list exposes common filters and pagination options", () => {
  const program = createProgram();
  const users = program.commands.find((command) => command.name() === "users")!;
  const list = users.commands.find((command) => command.name() === "list")!;
  const optionNames = list.options.map((option) => option.long);

  expect(optionNames).toEqual(
    expect.arrayContaining([
      "--json",
      "--limit",
      "--offset",
      "--query",
      "--email-address",
      "--phone-number",
      "--username",
      "--user-id",
      "--external-id",
      "--order-by",
      "--secret-key",
      "--app",
      "--instance",
    ]),
  );
});

test("deploy exposes the domain and confirmation options", () => {
  const program = createProgram();
  const deploy = program.commands.find((command) => command.name() === "deploy")!;
  const optionNames = deploy.options.map((option) => option.long);

  expect(optionNames).toEqual(["--domain", "--yes"]);
});

test("deploy --help describes the bare command, not only the status subcommand", () => {
  // The wizard is a hidden default subcommand, so without the long
  // description the help lists only `status` and reads as if the CLI can only
  // watch a deploy. Both headless test agents concluded exactly that.
  const program = createProgram();
  program.configureOutput({ getOutHelpWidth: () => 80 });
  const deploy = program.commands.find((command) => command.name() === "deploy")!;
  deploy.configureOutput({ getOutHelpWidth: () => 80 });
  const help = deploy.helpInformation().replace(new RegExp(String.raw`\x1b\[[0-9;]*m`, "g"), "");

  expect(help).toBe(
    [
      "Usage: clerk deploy [options] [command]",
      "",
      "Deploy a Clerk application to production.",
      "",
      "Running `clerk deploy` with no subcommand starts an interactive setup that",
      "creates the production instance, prints the DNS records you must add, collects",
      "production OAuth credentials, and verifies the domain. It needs a terminal;",
      "re-run it at any time to resume where you left off.",
      "",
      "When run by an agent (or without a TTY), it never prompts. It prints a JSON",
      "status report with the current state and a `nextAction` field saying what to",
      "do next, and creates the production instance only when `--domain` is passed.",
      "`clerk deploy status` prints the same report; add `--wait` to keep checking",
      "until DNS, SSL, and email DNS are verified.",
      "",
      "Options:",
      "  --domain <domain>  Production domain you own (skips the prompt; in agent mode,",
      "                     creates the production instance)",
      "  -h, --help         Display help for command",
      "  --yes              Skip the confirmations before the production instance is",
      "                     created",
      "",
      "Commands:",
      "  help    [command]  Display help for command",
      "  status  [options]  Show production deploy status (read-only)",
      "",
      "Examples:",
      "  $ clerk deploy                       Interactive production setup",
      "  $ clerk deploy --domain example.com  Use this domain without prompting",
      "  $ clerk deploy status --wait         Verify DNS, SSL, email DNS, and OAuth",
      "",
    ].join("\n"),
  );
  // The root `clerk --help` table keeps the one-line summary.
  expect(deploy.summary()).toBe("Deploy a Clerk application to production");
});

test("deploy passes its options through to the command", async () => {
  // Rejected by the command's own validation, before anything is read.
  await expect(
    createProgram().parseAsync(["deploy", "--domain", "https://example.com"], { from: "user" }),
  ).rejects.toThrow('Invalid --domain "https://example.com"');
});

test("deploy status refuses the flags that only create", async () => {
  await expect(
    createProgram().parseAsync(["deploy", "status", "--domain", "example.com"], { from: "user" }),
  ).rejects.toThrow("apply to `clerk deploy`, not `clerk deploy status`");
});

test("deploy status exposes wait option", () => {
  const program = createProgram();
  const deploy = program.commands.find((command) => command.name() === "deploy")!;
  const status = deploy.commands.find((command) => command.name() === "status")!;
  const optionNames = status.options.map((option) => option.long);

  expect(optionNames).toContain("--wait");
});

describe("parseIntegerOption (via users list --limit / --offset)", () => {
  function parseUsersList(args: readonly string[]) {
    return createProgram().parseAsync(["users", "list", ...args], { from: "user" });
  }

  test.each([
    {
      label: "--limit 0",
      args: ["--limit", "0"],
      expected: /Must be 1-250/,
    },
    {
      label: "--limit 251",
      args: ["--limit", "251"],
      expected: /Must be 1-250/,
    },
    {
      label: "--limit -5 (post-fix surfaces range message)",
      args: ["--limit", "-5"],
      expected: /Must be 1-250/,
    },
    {
      label: "--limit abc",
      args: ["--limit", "abc"],
      expected: /Must be an integer/,
    },
    {
      label: "--limit 1.5",
      args: ["--limit", "1.5"],
      expected: /Must be an integer/,
    },
    {
      label: "--offset -1",
      args: ["--offset", "-1"],
      expected: /Must be >= 0/,
    },
  ])("rejects $label", async ({ args, expected }) => {
    await expect(parseUsersList(args)).rejects.toThrow(expected);
  });
});

test("users create exposes --json output, curated flags, and -d/--data for inline request bodies", () => {
  const program = createProgram();
  const users = program.commands.find((command) => command.name() === "users")!;
  const create = users.commands.find((command) => command.name() === "create")!;
  const optionNames = create.options.map((option) => option.long);

  expect(optionNames).toEqual(
    expect.arrayContaining([
      "--json",
      "--email",
      "--phone",
      "--username",
      "--password",
      "--first-name",
      "--last-name",
      "--external-id",
      "--data",
      "--file",
      "--dry-run",
      "--yes",
    ]),
  );
});

test("users parent command exposes targeting flags inherited by subcommands", () => {
  const program = createProgram();
  const users = program.commands.find((command) => command.name() === "users")!;
  const optionNames = users.options.map((option) => option.long);

  expect(optionNames).toEqual(expect.arrayContaining(["--secret-key", "--app", "--instance"]));
});

describe("help output ordering", () => {
  type AnyCommand = ReturnType<typeof createProgram>["commands"][number];

  function collectCommands(cmd: AnyCommand, path: string): { path: string; cmd: AnyCommand }[] {
    return [
      { path, cmd },
      ...cmd.commands.flatMap((sub) => collectCommands(sub, `${path} ${sub.name()}`)),
    ];
  }

  const allCommands = collectCommands(createProgram() as AnyCommand, "clerk");

  // Commander's option sort key: short flag if present, else long flag.
  const optionSortKey = (option: { short?: string; long?: string }): string =>
    option.short ? option.short.replace(/^-/, "") : (option.long ?? "").replace(/^--/, "");

  test.each(allCommands)("$path lists subcommands alphabetically in help", ({ cmd }) => {
    const helper = cmd.createHelp();
    const names = helper.visibleCommands(cmd).map((sub) => sub.name());
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
  });

  test.each(allCommands)("$path lists options alphabetically in help", ({ cmd }) => {
    const helper = cmd.createHelp();
    const keys = helper.visibleOptions(cmd).map(optionSortKey);
    expect(keys).toEqual([...keys].sort((a, b) => a.localeCompare(b)));
  });
});

test("users create documents -d and --file for raw BAPI request bodies", () => {
  const program = createProgram();
  const users = program.commands.find((command) => command.name() === "users")!;
  const create = users.commands.find((command) => command.name() === "create")!;
  const help = create.helpInformation();

  expect(help).toContain("-d, --data");
  expect(help).toContain("--file");
});

describe("users --help", () => {
  // People who want to bulk-import users look under `clerk users` first.
  // `helpInformation()` leaves out text added with `addHelpText`, so render
  // the whole help screen instead.
  it.effect("points bulk imports to clerk migrate", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const program = createProgram();
      const users = program.commands.find((command) => command.name() === "users")!;
      users.outputHelp();

      expect(
        captured.out
          .trimEnd()
          .endsWith(
            [
              "",
              "To bring users in from another provider (Auth0, Firebase, Supabase, and more),",
              "use `clerk migrate`.",
            ].join("\n"),
          ),
      ).toBe(true);
    }),
  );

  it.effect("leaves the hint off the subcommands", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const program = createProgram();
      const users = program.commands.find((command) => command.name() === "users")!;
      const list = users.commands.find((command) => command.name() === "list")!;
      list.outputHelp();

      expect(captured.out).not.toContain("clerk migrate");
    }),
  );
});

describe("formatApiBody", () => {
  // --- Single error with meta ---

  test("surfaces unsupported_features from meta", () => {
    const body = JSON.stringify({
      errors: [
        {
          code: "unsupported_subscription_plan_features",
          message: "Your plan does not support these features",
          meta: { unsupported_features: ["saml", "custom_roles"] },
        },
      ],
    });
    const result = formatApiBody(body, false);
    expect(result).toContain("Your plan does not support these features");
    expect(result).toContain("Unsupported features: saml, custom_roles");
  });

  test("surfaces suggestions from unknown_config_key meta", () => {
    const body = JSON.stringify({
      errors: [
        {
          code: "unknown_config_key",
          message: "Unknown config key: sesion",
          meta: { param_name: "sesion", suggestions: ["session"] },
        },
      ],
    });
    const result = formatApiBody(body, false);
    expect(result).toContain("Unknown config key: sesion");
    expect(result).toContain("Did you mean: session");
    expect(result).toContain("Parameter: sesion");
  });

  test("surfaces feature name from feature_not_enabled meta", () => {
    const body = JSON.stringify({
      errors: [
        {
          code: "feature_not_enabled",
          message: "This feature is not enabled on this instance",
          meta: { param_name: "organizations" },
        },
      ],
    });
    const result = formatApiBody(body, false);
    expect(result).toContain("This feature is not enabled on this instance");
    expect(result).toContain("Feature: organizations");
  });

  test("surfaces param_name for config_validation_error", () => {
    const body = JSON.stringify({
      errors: [
        {
          code: "config_validation_error",
          message: "Invalid value for session.lifetime",
          meta: { param_name: "session.lifetime", config_key: "session" },
        },
      ],
    });
    const result = formatApiBody(body, false);
    expect(result).toContain("Invalid value for session.lifetime");
    expect(result).toContain("Parameter: session.lifetime");
  });

  test("surfaces param_name for destructive_operation_not_allowed", () => {
    const body = JSON.stringify({
      errors: [
        {
          code: "destructive_operation_not_allowed",
          message: "Cannot clear this key without destructive=true",
          meta: { param_name: "sign_up.mode" },
        },
      ],
    });
    const result = formatApiBody(body, false);
    expect(result).toContain("Cannot clear this key");
    expect(result).toContain("Parameter: sign_up.mode");
  });

  test("surfaces param_name for form_param_value_invalid", () => {
    const body = JSON.stringify({
      errors: [
        {
          code: "form_param_value_invalid",
          message: "Value is not in the allowed set",
          meta: { param_name: "branding.logo_url" },
        },
      ],
    });
    const result = formatApiBody(body, false);
    expect(result).toContain("Value is not in the allowed set");
    expect(result).toContain("Parameter: branding.logo_url");
  });

  // --- Multiple errors ---

  test("formats multiple errors joined by newlines", () => {
    const body = JSON.stringify({
      errors: [
        {
          code: "config_validation_error",
          message: "Invalid session lifetime",
          meta: { param_name: "session.lifetime" },
        },
        {
          code: "unknown_config_key",
          message: "Unknown key: bogus",
          meta: { param_name: "bogus", suggestions: ["session"] },
        },
      ],
    });
    const result = formatApiBody(body, false);
    expect(result).toContain("Invalid session lifetime");
    expect(result).toContain("Unknown key: bogus");
    expect(result).toContain("Did you mean: session");
    // Two errors separated by newline
    const lines = result.split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(2);
  });

  // --- Error without meta ---

  test("handles error without meta gracefully", () => {
    const body = JSON.stringify({
      errors: [{ code: "resource_not_found", message: "Instance not found" }],
    });
    const result = formatApiBody(body, false);
    expect(result).toBe("Instance not found");
  });

  // --- Fallback paths ---

  test("falls back to parsed.error when no errors array", () => {
    const body = JSON.stringify({ error: "Something went wrong" });
    const result = formatApiBody(body, false);
    expect(result).toBe("Something went wrong");
  });

  test("falls back to parsed.message when no errors array or error field", () => {
    const body = JSON.stringify({ message: "Bad request" });
    const result = formatApiBody(body, false);
    expect(result).toBe("Bad request");
  });

  test("truncates non-JSON body over 200 chars", () => {
    const body = "x".repeat(300);
    const result = formatApiBody(body, false);
    expect(result).toBe("x".repeat(200) + "...");
  });

  test("returns short non-JSON body as-is", () => {
    const result = formatApiBody("Bad Request", false);
    expect(result).toBe("Bad Request");
  });

  // --- Verbose mode ---

  test("verbose mode returns full pretty-printed JSON", () => {
    const obj = { errors: [{ code: "test", message: "test msg" }] };
    const body = JSON.stringify(obj);
    const result = formatApiBody(body, true);
    expect(result).toBe("\n" + JSON.stringify(obj, null, 2));
  });

  test("verbose mode returns raw body for non-JSON", () => {
    const result = formatApiBody("not json", true);
    expect(result).toBe("\nnot json");
  });

  // --- Edge cases ---

  test("handles empty errors array by falling through to message", () => {
    const body = JSON.stringify({ errors: [], message: "fallback" });
    const result = formatApiBody(body, false);
    expect(result).toBe("fallback");
  });

  test("handles error with empty meta", () => {
    const body = JSON.stringify({
      errors: [{ code: "config_validation_error", message: "Bad value", meta: {} }],
    });
    const result = formatApiBody(body, false);
    expect(result).toBe("Bad value");
  });

  test("handles unsupported_subscription_plan_features with empty unsupported_features", () => {
    const body = JSON.stringify({
      errors: [
        {
          code: "unsupported_subscription_plan_features",
          message: "Plan limitation",
          meta: { unsupported_features: [] },
        },
      ],
    });
    const result = formatApiBody(body, false);
    expect(result).toBe("Plan limitation");
  });
});

describe("outputJsonError", () => {
  const parse = (err: string) => JSON.parse(err.trim()) as { error: Record<string, unknown> };

  it.effect("includes raw {command, description} examples in the payload", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      outputJsonError("usage_error", "--forward-to <url> is required.", undefined, undefined, [
        { command: "clerk webhooks listen --forward-to <url>", description: "Forward events" },
      ]);
      expect(parse(captured.err).error.examples).toEqual([
        { command: "clerk webhooks listen --forward-to <url>", description: "Forward events" },
      ]);
    }),
  );

  it.effect("omits the examples key when there are none", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      outputJsonError("usage_error", "boom");
      expect(parse(captured.err).error).not.toHaveProperty("examples");
    }),
  );
});

// `reportError` is the whole error-dispatch cascade of `runProgram`'s catch,
// minus the `process.exit` call. Exercising it directly is the only way to
// cover every branch — going through `runProgram` needs a `process.exit` spy
// and can only reach one branch per invocation.
describe("reportError", () => {
  /** Human mode unless a test forces agent, with the output captured. */
  const reporting = Effect.gen(function* () {
    yield* forceMode("human");
    return yield* captureLog;
  });

  const json = (err: string) => JSON.parse(err.trim()) as { error: Record<string, any> };

  describe("aborts", () => {
    it.effect("UserAbortError exits clean and prints nothing", () =>
      Effect.gen(function* () {
        const captured = yield* reporting;
        expect(reportError(new UserAbortError(), false)).toBe(EXIT_CODE.SUCCESS);
        expect(captured.err).toBe("");
        expect(captured.out).toBe("");
      }),
    );

    it.effect("an unrelated error is not treated as an abort", () =>
      Effect.gen(function* () {
        const captured = yield* reporting;
        expect(reportError(new Error("something else"), false)).toBe(EXIT_CODE.GENERAL);
        expect(captured.err).toContain("something else");
      }),
    );
  });

  describe("CliError", () => {
    it.effect("returns the error's own exit code", () =>
      Effect.gen(function* () {
        yield* reporting;
        const error = new CliError("bad flag", {
          code: ERROR_CODE.USAGE_ERROR,
          exitCode: EXIT_CODE.USAGE,
        });
        expect(reportError(error, false)).toBe(EXIT_CODE.USAGE);
      }),
    );

    it.effect("human mode prints message, examples, and docs link", () =>
      Effect.gen(function* () {
        const captured = yield* reporting;
        const error = new CliError("Not linked", {
          code: ERROR_CODE.NOT_LINKED,
          docsUrl: "https://example.com/docs/link",
          examples: [{ command: "clerk link", description: "Link this directory" }],
        });
        reportError(error, false);
        expect(captured.err).toContain("Not linked");
        expect(captured.err).toContain("clerk link");
        expect(captured.err).toContain("For more information, see: https://example.com/docs/link");
      }),
    );

    it.effect("agent mode emits a JSON payload carrying code, docs URL, and examples", () =>
      Effect.gen(function* () {
        const captured = yield* reporting;
        yield* forceMode("agent");
        const error = new CliError("Not linked", {
          code: ERROR_CODE.NOT_LINKED,
          docsUrl: "https://example.com/docs/link",
          examples: [{ command: "clerk link", description: "Link this directory" }],
        });
        expect(reportError(error, false)).toBe(EXIT_CODE.GENERAL);
        expect(json(captured.err).error).toMatchObject({
          code: ERROR_CODE.NOT_LINKED,
          message: "Not linked",
          docsUrl: "https://example.com/docs/link",
          examples: [{ command: "clerk link", description: "Link this directory" }],
        });
      }),
    );

    it.effect("agent mode falls back to human rendering when the error has no code", () =>
      Effect.gen(function* () {
        const captured = yield* reporting;
        yield* forceMode("agent");
        reportError(new CliError("uncoded failure"), false);
        expect(captured.err).toContain("uncoded failure");
        expect(() => json(captured.err)).toThrow();
      }),
    );
  });

  describe("API failures", () => {
    const body = JSON.stringify({
      errors: [
        { code: "form_param_missing", message: "Missing param", meta: { param_name: "email" } },
      ],
      clerk_trace_id: "trace_123",
    });

    // Only the prefix + status wiring is asserted here; the detail string is
    // `formatSingleError`'s job and is covered by the `formatApiBody` block.
    it.effect("human mode prefixes with the status", () =>
      Effect.gen(function* () {
        const captured = yield* reporting;
        reportError(new CommandFailure(apiFailure(400, body)), false);
        expect(captured.err).toContain("Request failed (400): Missing param");
      }),
    );

    it.effect("human mode prefers the error's context over the default prefix", () =>
      Effect.gen(function* () {
        const captured = yield* reporting;
        const error = apiFailure(400, body, { context: "Platform API request failed" });
        reportError(new CommandFailure(error), false);
        expect(captured.err).toContain("Platform API request failed (400):");
        expect(captured.err).not.toContain("Request failed (400):");
      }),
    );

    it.effect("verbose adds the request URL and trace id", () =>
      Effect.gen(function* () {
        const captured = yield* reporting;
        reportError(
          new CommandFailure(apiFailure(400, body, { url: "https://api.clerk.com/v1/apps" })),
          true,
        );
        expect(captured.err).toContain("URL: https://api.clerk.com/v1/apps");
        expect(captured.err).toContain("Trace: trace_123");
      }),
    );

    it.effect("agent mode emits the code and a structured errors array", () =>
      Effect.gen(function* () {
        const captured = yield* reporting;
        yield* forceMode("agent");
        reportError(new CommandFailure(apiFailure(400, body)), false);
        expect(json(captured.err).error).toMatchObject({
          code: "form_param_missing",
          message: "Request failed (400): Missing param\n  Parameter: email",
          errors: [
            { code: "form_param_missing", message: "Missing param", meta: { param_name: "email" } },
          ],
        });
      }),
    );

    it.effect(
      "agent mode falls back to api_error and omits errors when there is no code or meta",
      () =>
        Effect.gen(function* () {
          const captured = yield* reporting;
          yield* forceMode("agent");
          reportError(new CommandFailure(apiFailure(502, "upstream exploded")), false);
          expect(json(captured.err).error.code).toBe("api_error");
          expect(json(captured.err).error).not.toHaveProperty("errors");
        }),
    );
  });

  describe("unexpected failures", () => {
    it.effect("a plain Error prints its message in human mode", () =>
      Effect.gen(function* () {
        const captured = yield* reporting;
        expect(reportError(new Error("socket hang up"), false)).toBe(EXIT_CODE.GENERAL);
        expect(captured.err).toContain("socket hang up");
      }),
    );

    it.effect("a plain Error becomes unexpected_error in agent mode", () =>
      Effect.gen(function* () {
        const captured = yield* reporting;
        yield* forceMode("agent");
        reportError(new Error("socket hang up"), false);
        expect(json(captured.err).error).toMatchObject({
          code: "unexpected_error",
          message: "socket hang up",
        });
      }),
    );

    it.effect("a non-Error throw gets a generic message in human mode", () =>
      Effect.gen(function* () {
        const captured = yield* reporting;
        expect(reportError("just a string", false)).toBe(EXIT_CODE.GENERAL);
        expect(captured.err).toContain("An unexpected error occurred");
      }),
    );

    it.effect("a non-Error throw gets a generic message in agent mode", () =>
      Effect.gen(function* () {
        const captured = yield* reporting;
        yield* forceMode("agent");
        expect(reportError({ nope: true }, false)).toBe(EXIT_CODE.GENERAL);
        expect(json(captured.err).error).toMatchObject({
          code: "unexpected_error",
          message: "An unexpected error occurred",
        });
      }),
    );
  });

  // `telemetryResultForError` reads the same failure to decide what exit code
  // the event reports. If the two drift, telemetry records a code the user
  // never saw, and nothing else in the suite would notice.
  describe("agrees with telemetryResultForError on the exit code", () => {
    const fixtures: [string, unknown][] = [
      ["UserAbortError", new UserAbortError()],
      ["CliError (default code)", new CliError("boom")],
      [
        "CliError (usage code)",
        new CliError("bad flag", { code: ERROR_CODE.USAGE_ERROR, exitCode: EXIT_CODE.USAGE }),
      ],
      ["API failure", new CommandFailure(apiFailure(404, "{}"))],
      [
        "API failure with a URL",
        new CommandFailure(apiFailure(500, "{}", { url: "https://api.clerk.com/v1/apps" })),
      ],
      ["a command failure", new CommandFailure({ kind: "cli", message: "boom", exitCode: 2 })],
      ["a cancelled command", new CommandFailure({ kind: "abort", message: "User aborted" })],
      ["plain Error", new Error("socket hang up")],
      ["non-Error throw", "just a string"],
    ];

    for (const [name, error] of fixtures) {
      it.effect(name, () =>
        Effect.gen(function* () {
          yield* reporting;
          expect(reportError(error, false)).toBe(telemetryResultForError(error).exitCode);
        }),
      );
    }
  });
});
