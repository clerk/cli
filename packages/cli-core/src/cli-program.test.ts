import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { Completions } from "effect/cli";
import { test } from "vitest";
import { formatApiBody, outputJsonError, reportError, rootCommand } from "./cli-program.ts";
import { CliError, ERROR_CODE, EXIT_CODE, UserAbortError } from "./startup/errors.ts";
import { apiFailure, CommandFailure } from "./startup/failure.ts";
import { telemetryResultForError } from "./startup/telemetry.ts";
import { captureLog, forceMode } from "./test/lib/effect.ts";
import { clerk, http, useIntegrationTestHarness } from "./test/integration/lib/harness.ts";

useIntegrationTestHarness();

/** The command at `path` below the root, as completion describes it. */
function commandAt(...path: string[]): Completions.CommandDescriptor {
  let command = Completions.fromCommand(rootCommand);
  for (const name of path) command = command.subcommands.find((c) => c.name === name)!;
  return command;
}

/** The names of a command's subcommands. */
const subcommandNames = (...path: string[]): string[] =>
  commandAt(...path).subcommands.map((c) => c.name);

/** The long flags a command accepts, without dashes. */
const flagNames = (...path: string[]): string[] => commandAt(...path).flags.map((f) => f.name);

/** `clerk <path> --help`. */
async function helpAt(...path: string[]): Promise<string> {
  return (await clerk(...path, "--help")).stdout;
}

test("registers users as a top-level command", () => {
  expect(subcommandNames()).toContain("users");
});

test("does not register the removed clerk skill command", () => {
  expect(subcommandNames()).not.toContain("skill");
});

test("registers users create and list as subcommands", () => {
  expect(subcommandNames("users")).toEqual(expect.arrayContaining(["create", "list"]));
});

test("users list exposes common filters, pagination, and the shared targeting flags", () => {
  expect(flagNames("users", "list")).toEqual(
    expect.arrayContaining([
      "json",
      "limit",
      "offset",
      "query",
      "email-address",
      "phone-number",
      "username",
      "user-id",
      "external-id",
      "order-by",
      "secret-key",
      "app",
      "instance",
    ]),
  );
});

test("deploy exposes the domain and confirmation options", () => {
  expect(flagNames("deploy")).toEqual(expect.arrayContaining(["domain", "yes"]));
});

test("deploy --help describes the bare command, not only the status subcommand", async () => {
  // Without the long description the help lists only `status` and reads as if
  // the CLI can only watch a deploy. Both headless test agents concluded exactly that.
  const help = await helpAt("deploy");
  expect(help).toContain("Running `clerk deploy` with no subcommand starts an interactive setup");
  expect(help).toContain("--domain");
  expect(help).toContain("status");
});

test("deploy passes its options through to the command", async () => {
  // Rejected by the command's own validation, before anything is read.
  const result = await clerk.raw("--mode", "human", "deploy", "--domain", "https://example.com");
  expect(result.stderr).toContain('Invalid --domain "https://example.com"');
});

test("deploy status exposes wait option", () => {
  expect(flagNames("deploy", "status")).toContain("wait");
});

// A flag the CLI parses itself reports its own message, once, not wrapped in
// effect/cli's "Invalid value for flag … Expected:" frame.
describe("custom-parsed flag values", () => {
  test.each([
    { line: "users list --limit 0", message: 'Invalid --limit value "0". Must be 1-250.' },
    { line: "users list --limit 251", message: 'Invalid --limit value "251". Must be 1-250.' },
    { line: "users list --limit -5", message: 'Invalid --limit value "-5". Must be 1-250.' },
    { line: "users list --limit abc", message: 'Invalid --limit value "abc". Must be an integer.' },
    { line: "users list --limit 1.5", message: 'Invalid --limit value "1.5". Must be an integer.' },
    { line: "users list --offset -1", message: 'Invalid --offset value "-1". Must be >= 0.' },
    {
      line: "impersonate --expires-in abc",
      message: 'Invalid --expires-in value "abc". Must be an integer.',
    },
    { line: "logs --limit 501", message: 'Invalid --limit value "501". Must be 1-500.' },
    {
      line: "migrate import --firebase-rounds abc",
      message: 'Invalid --firebase-rounds value "abc". Must be an integer.',
    },
    {
      line: "logs --interval abc",
      message:
        'Invalid --interval value "abc". Use a number followed by s, m, h, d or w, like 30m, 2h, 7d or 1h30m.',
    },
    {
      line: "logs list --since 0s",
      message: 'Invalid --since value "0s". The duration must be longer than zero.',
    },
    { line: "logs --from nope", message: /error: Invalid --from value "nope"\. / },
    { line: "logs --to nope", message: /error: Invalid --to value "nope"\. / },
    // An ID goes into the request path, where "." and ".." would address
    // another resource.
    { line: "users list --app ..", message: 'Invalid --app value "..". Must be an ID.' },
    { line: "config pull --instance .", message: 'Invalid --instance value ".". Must be an ID.' },
    {
      line: "impersonate revoke ..",
      message: 'Invalid <actorTokenId> value "..". Must be an ID.',
    },
  ])("$line", async ({ line, message }) => {
    const argv = line.split(" ");
    const result = await clerk.raw("--mode", "human", ...argv);
    expect(result.exitCode).toBe(EXIT_CODE.USAGE);
    if (message instanceof RegExp) {
      expect(result.stderr).toMatch(message);
      return;
    }
    expect(result.stderr).toContain(`error: ${message}\nRun \`clerk `);
    expect(result.stderr).not.toContain("Expected:");
  });
});

test("impersonate revoke names its argument when the actor token ID is empty", async () => {
  const result = await clerk.raw("--mode", "human", "impersonate", "revoke", "");
  expect(result.exitCode).toBe(EXIT_CODE.USAGE);
  expect(result.stderr).toContain('error: Invalid <actorTokenId> value "". Must be an ID.');
});

describe("a failed API request under --verbose", () => {
  const stubFailedRequest = () =>
    http.stub(
      async () =>
        new Response(JSON.stringify({ errors: [{ message: "nope" }], clerk_trace_id: "t1" }), {
          status: 422,
        }),
    );

  test.each(["--verbose", "--verbose=true"])(
    "%s adds the request URL and trace id",
    async (flag) => {
      stubFailedRequest();
      const result = await clerk.raw("--mode", "human", flag, "apps", "list");
      expect(result.stderr).toContain("URL: ");
      expect(result.stderr).toContain("Trace: t1");
    },
  );

  test.each(["--verbose=false", "--no-verbose"])("%s leaves them out", async (flag) => {
    stubFailedRequest();
    const result = await clerk.raw("--mode", "human", flag, "apps", "list");
    expect(result.stderr).toContain("nope");
    expect(result.stderr).not.toContain("URL: ");
  });
});

test("users create exposes --json output, curated flags, and -d/--data for inline request bodies", () => {
  expect(flagNames("users", "create")).toEqual(
    expect.arrayContaining([
      "json",
      "email",
      "phone",
      "username",
      "password",
      "first-name",
      "last-name",
      "external-id",
      "data",
      "file",
      "dry-run",
      "yes",
    ]),
  );
  expect(commandAt("users", "create").flags.find((f) => f.name === "data")?.aliases).toEqual(["d"]);
});

test("users parent command exposes targeting flags inherited by subcommands", () => {
  expect(flagNames("users")).toEqual(expect.arrayContaining(["secret-key", "app", "instance"]));
});

describe("users --help", () => {
  // People who want to bulk-import users look under `clerk users` first.
  test("points bulk imports to clerk migrate", async () => {
    expect((await helpAt("users")).trimEnd()).toMatch(
      /To bring users in from another provider \(Auth0, Firebase, Supabase, and more\),\nuse `clerk migrate`\.$/,
    );
  });

  test("leaves the hint off the subcommands", async () => {
    expect(await helpAt("users", "list")).not.toContain("clerk migrate");
  });
});

test("--version prints the version", async () => {
  expect((await clerk("--version")).stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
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

    it.effect.each(fixtures)("%s", ([, error]) =>
      Effect.gen(function* () {
        yield* reporting;
        expect(reportError(error, false)).toBe(telemetryResultForError(error).exitCode);
      }),
    );
  });
});
