import { describe, expect, it } from "@effect/vitest";
import { captureLog, captureUi, runCommand } from "../../test/lib/effect.ts";
import { Exit, Effect } from "effect";
import { failureOf, jsonResponse } from "../../test/lib/platform.ts";
import { captureTelemetryPayload } from "../../test/lib/stubs.ts";
import {
  DEV_INSTANCE,
  FAPI_HOST,
  isRequest,
  LINKED_PROFILE,
  PROD_INSTANCE,
  USERS_CWD,
  usersPlatform,
  type UsersPlatformOptions,
} from "../../test/lib/users.ts";
import { ERROR_CODE } from "../../startup/errors.ts";
import { UsageError, UserAbortError } from "../../lib/errors.ts";
import { type CreateUserOptions, usersCreateProgram } from "./create.ts";

/** The log output of a test, with ui output kept off the terminal. */
const output = Effect.gen(function* () {
  yield* captureUi;
  return yield* captureLog;
});

const CREATED = { id: "user_2", first_name: "Alice" };

const linked: UsersPlatformOptions = {
  profiles: { [USERS_CWD]: LINKED_PROFILE },
  apps: { app_linked: [DEV_INSTANCE] },
};

function setup(platformOptions: UsersPlatformOptions = {}) {
  const platform = usersPlatform({
    ...linked,
    created: () => jsonResponse(CREATED),
    ...platformOptions,
  });
  const run = (options: CreateUserOptions, mode: "human" | "agent" = "human") =>
    runCommand(usersCreateProgram({ cwd: USERS_CWD, ...options }), platform.layer, mode);
  const creates = () => platform.requests.filter(isRequest("POST", "/v1/users"));
  return { run, platform, creates };
}

const settings = (attributes: Record<string, { enabled: boolean; required: boolean }>) => ({
  attributes,
});

/** A failed run sets `process.exitCode`; puts it back when the test ends. */
const resetsExitCode = Effect.addFinalizer(() =>
  Effect.sync(() => {
    process.exitCode = 0;
  }),
);

describe("users create", () => {
  it.effect("creates the user with curated flags overriding the raw payload", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, creates } = setup();

      const exit = yield* run({
        data: '{"first_name":"Json","skip_password_requirement":true}',
        firstName: "Flag",
        email: "alice@example.com",
        yes: true,
      });

      expect(exit).toEqual(Exit.succeed(undefined));
      expect(creates()[0]!.headers.authorization).toBe("Bearer sk_test_dev");
      expect(JSON.parse(creates()[0]!.body)).toEqual({
        first_name: "Flag",
        skip_password_requirement: true,
        email_address: ["alice@example.com"],
      });
    }),
  );

  it.effect("reports the new user on stderr and points at `clerk users open`", () =>
    Effect.gen(function* () {
      const ui = yield* captureUi;
      const captured = yield* captureLog;
      const { run } = setup();

      yield* run({ email: "alice@example.com", yes: true });

      expect(captured.out).toBe("");
      expect(captured.err).toContain("Created user user_2");
      expect(ui.out).toContain("Creating user");
      expect(ui.out).toContain("clerk users open user_2");
    }),
  );

  it.effect.each([
    { label: "--json", options: { json: true }, mode: "human" as const },
    { label: "agent mode", options: {}, mode: "agent" as const },
  ])("prints the response body to stdout with $label", ({ options, mode }) =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { run } = setup();

      yield* run({ email: "alice@example.com", yes: true, ...options }, mode);

      expect(JSON.parse(captured.out)).toEqual(CREATED);
      expect(captured.err).not.toContain("Created user");
    }),
  );

  it.effect("fails with a usage error and never prompts without input in agent mode", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, platform, creates } = setup();

      const exit = yield* run({}, "agent");

      const error = failureOf(exit);
      expect(error).toBeInstanceOf(UsageError);
      expect((error as UsageError).message).toContain("No input provided");
      expect(platform.prompted).toEqual([]);
      expect(creates()).toHaveLength(0);
    }),
  );

  it.effect("--dry-run previews a redacted payload without resolving a key or calling BAPI", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { run, platform } = setup();

      const exit = yield* run({
        email: "alice@example.com",
        password: "Sup3rSecret!",
        data: '{"private_metadata":{"tier":"gold"}}',
        dryRun: true,
      });

      expect(exit).toEqual(Exit.succeed(undefined));
      expect(captured.err).toContain("[dry-run] POST /v1/users");
      expect(captured.err).toContain('"alice@example.com"');
      expect(captured.err).toContain('"password": "[REDACTED]"');
      expect(captured.err).toContain('"private_metadata": "[REDACTED]"');
      expect(captured.err).not.toContain("Sup3rSecret!");
      expect(captured.out).toBe("");
      expect(platform.requests).toHaveLength(0);
    }),
  );

  describe("confirmation", () => {
    it.effect("previews the redacted payload and creates once confirmed", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        const { run, platform, creates } = setup({ confirms: [true] });

        yield* run({ email: "alice@example.com", password: "Sup3rSecret!" });

        expect(platform.prompted).toEqual(["Proceed?"]);
        expect(captured.err).toContain("About to POST /v1/users");
        expect(captured.err).toContain('"password": "[REDACTED]"');
        expect(creates()).toHaveLength(1);
      }),
    );

    it.effect("a declined confirmation aborts without calling BAPI", () =>
      Effect.gen(function* () {
        yield* output;
        const { run, creates } = setup({ confirms: [false] });

        const exit = yield* run({ email: "alice@example.com" });

        expect(failureOf(exit)).toBeInstanceOf(UserAbortError);
        expect(creates()).toHaveLength(0);
      }),
    );

    it.effect.each([
      { label: "--yes", options: { yes: true }, mode: "human" as const },
      { label: "agent mode", options: {}, mode: "agent" as const },
    ])("is skipped with $label", ({ options, mode }) =>
      Effect.gen(function* () {
        yield* output;
        const { run, platform, creates } = setup();

        yield* run({ email: "alice@example.com", ...options }, mode);

        expect(platform.prompted).toEqual([]);
        expect(creates()).toHaveLength(1);
      }),
    );
  });

  describe("request body input", () => {
    it.effect("reads the body from --file", () =>
      Effect.gen(function* () {
        yield* output;
        const { run, creates } = setup({
          files: { "/tmp/user.json": '{"email_address":["alice@example.com"]}' },
        });

        yield* run({ file: "/tmp/user.json", yes: true });

        expect(JSON.parse(creates()[0]!.body)).toEqual({ email_address: ["alice@example.com"] });
      }),
    );

    it.effect("a missing --file is a file_not_found usage error", () =>
      Effect.gen(function* () {
        yield* output;
        const { run } = setup();

        const exit = yield* run({ file: "/tmp/missing.json", yes: true });

        expect(failureOf(exit)).toEqual(
          new UsageError({
            message: "File not found: /tmp/missing.json",
            code: ERROR_CODE.FILE_NOT_FOUND,
          }),
        );
      }),
    );

    it.effect.each<[string, string]>([
      ["not json", "Invalid JSON input. Please provide valid JSON."],
      ['["alice@example.com"]', "User payload must be a JSON object."],
      ["null", "User payload must be a JSON object."],
    ])("rejects %s as invalid_json", ([data, message]) =>
      Effect.gen(function* () {
        yield* output;
        const { run } = setup();

        const exit = yield* run({ data, yes: true });

        expect(failureOf(exit)).toEqual(new UsageError({ message, code: ERROR_CODE.INVALID_JSON }));
      }),
    );
  });

  describe("a BAPI rejection", () => {
    const rejected = () =>
      jsonResponse(
        { errors: [{ code: "form_param_missing", message: "email_address is required" }] },
        422,
      );

    it.effect("is reported on stderr in human mode and exits 1", () =>
      Effect.gen(function* () {
        yield* resetsExitCode;
        const ui = yield* captureUi;
        const captured = yield* captureLog;
        const { run } = setup({ created: rejected });

        const exit = yield* run({ email: "alice@example.com", yes: true });

        expect(exit).toEqual(Exit.succeed(undefined));
        expect(process.exitCode).toBe(1);
        expect(captured.err).toContain("Failed to create user: email_address is required");
        expect(captured.err).not.toContain("Created user");
        expect(ui.out).toContain("Failed");
      }),
    );

    it.effect("prints the raw body to stdout in agent mode", () =>
      Effect.gen(function* () {
        yield* resetsExitCode;
        const captured = yield* output;
        const { run } = setup({ created: rejected });

        yield* run({ email: "alice@example.com", yes: true }, "agent");

        expect(process.exitCode).toBe(1);
        expect(JSON.parse(captured.out)).toEqual({
          errors: [{ code: "form_param_missing", message: "email_address is required" }],
        });
      }),
    );

    describe("telemetry", () => {
      const input = { secretKey: "sk_test_flag", email: "alice@example.com", yes: true };

      it.effect.each([
        {
          label: "a Clerk error code in the body",
          created: rejected,
          code: "form_param_missing",
        },
        {
          label: "an uncoded response, split by status",
          created: () => new Response("bad gateway", { status: 502 }),
          code: "api_error",
        },
        {
          label: "an uncoded 404, which the CLI's own path caused",
          created: () => new Response("404 page not found", { status: 404 }),
          code: "cli_endpoint_not_found",
        },
      ])("records $label as the telemetry error code", ({ created, code }) =>
        Effect.gen(function* () {
          yield* output;
          const { run } = setup({ created });

          const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
          const { payload } = yield* Effect.promise(() =>
            captureTelemetryPayload("users create", async () => {
              await runPromise(run(input));
            }),
          );

          expect(payload.outcome).toBe("error");
          expect(payload.exit_code).toBe(1);
          expect(payload.error_code).toBe(code);
        }),
      );

      it.effect("a created user records success", () =>
        Effect.gen(function* () {
          yield* output;
          const { run } = setup();

          const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
          const { payload } = yield* Effect.promise(() =>
            captureTelemetryPayload("users create", async () => {
              await runPromise(run(input));
            }),
          );

          expect(payload.outcome).toBe("success");
          expect(payload.error_code).toBeNull();
        }),
      );
    });
  });

  describe("wizard", () => {
    it.effect("asks only for the attributes the instance enables, marking required ones", () =>
      Effect.gen(function* () {
        yield* output;
        const { run, platform, creates } = setup({
          userSettings: settings({
            email_address: { enabled: true, required: true },
            password: { enabled: true, required: false },
            first_name: { enabled: true, required: false },
            phone_number: { enabled: false, required: false },
            username: { enabled: false, required: false },
            last_name: { enabled: false, required: false },
          }),
          texts: ["  alice@example.com  ", "Alice"],
          passwords: [" pass word "],
          confirms: [true],
        });

        const exit = yield* run({});

        expect(exit).toEqual(Exit.succeed(undefined));
        expect(platform.prompted).toEqual([
          "Email address *",
          "Password (optional)",
          "First name (optional)",
          "Proceed?",
        ]);
        expect(JSON.parse(creates()[0]!.body)).toEqual({
          email_address: ["alice@example.com"],
          password: " pass word ",
          first_name: "Alice",
        });
        // A development instance needs a dev browser for FAPI.
        expect(platform.requests.map((request) => new URL(request.url).pathname)).toContain(
          "/v1/dev_browser",
        );
        expect(
          platform.requests.find((request) => new URL(request.url).host === FAPI_HOST)?.url,
        ).toBe(`https://${FAPI_HOST}/v1/dev_browser`);
      }),
    );

    it.effect("skips the dev browser on a production instance", () =>
      Effect.gen(function* () {
        yield* output;
        const { run, platform } = setup({
          apps: { app_prod: [PROD_INSTANCE] },
          userSettings: settings({ email_address: { enabled: true, required: true } }),
          texts: ["alice@example.com"],
        });

        const exit = yield* run({ app: "app_prod", instance: "production", yes: true });

        expect(exit).toEqual(Exit.succeed(undefined));
        expect(
          platform.requests
            .filter((request) => new URL(request.url).host === FAPI_HOST)
            .map((request) => new URL(request.url).pathname),
        ).toEqual(["/v1/environment"]);
      }),
    );

    it.effect("asks the full curated set as optional when FAPI settings can't be read", () =>
      Effect.gen(function* () {
        yield* output;
        const { run, platform, creates } = setup({
          texts: ["alice@example.com", "", "", "", ""],
          passwords: [""],
        });

        yield* run({ yes: true });

        expect(platform.prompted).toEqual([
          "Email address (optional)",
          "Phone number (optional)",
          "Username (optional)",
          "Password (optional)",
          "First name (optional)",
          "Last name (optional)",
        ]);
        expect(JSON.parse(creates()[0]!.body)).toEqual({ email_address: ["alice@example.com"] });
      }),
    );

    it.effect("creates against the app picked when nothing is linked", () =>
      Effect.gen(function* () {
        yield* output;
        const { run, platform, creates } = setup({
          profiles: {},
          apps: { app_picked: [DEV_INSTANCE] },
          selects: ["app_picked"],
          texts: ["alice@example.com", "", "", "", ""],
          passwords: [""],
        });

        yield* run({ yes: true });

        expect(platform.prompted[0]).toBe("Select a Clerk application to use:");
        expect(creates()[0]!.headers.authorization).toBe("Bearer sk_test_dev");
        expect(
          platform.requests.some(isRequest("GET", "/v1/platform/applications/app_picked")),
        ).toBe(true);
      }),
    );

    it.effect("with --secret-key alone asks the full set and uses that key", () =>
      Effect.gen(function* () {
        yield* output;
        const { run, platform, creates } = setup({
          profiles: {},
          texts: ["alice@example.com", "", "", "", ""],
          passwords: [""],
        });

        yield* run({ secretKey: "sk_test_flag", yes: true });

        expect(platform.prompted).toHaveLength(6);
        expect(creates()[0]!.headers.authorization).toBe("Bearer sk_test_flag");
      }),
    );

    it.effect("fails with a usage error when every answer is empty", () =>
      Effect.gen(function* () {
        yield* output;
        const { run, creates } = setup({ texts: ["", "", "", "", ""], passwords: [""] });

        const exit = yield* run({ yes: true });

        expect((failureOf(exit) as UsageError).message).toContain("No input provided");
        expect(creates()).toHaveLength(0);
      }),
    );
  });
});
