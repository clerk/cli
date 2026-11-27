import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Exit } from "effect";
import { runCommandEffect } from "../../test/lib/command.ts";
import { failureOf, jsonResponse } from "../../test/lib/platform.ts";
import { captureTelemetryPayload, captureUi, useCaptureLog } from "../../test/lib/stubs.ts";
import {
  DEV_INSTANCE,
  FAPI_HOST,
  isRequest,
  LINKED_PROFILE,
  PROD_INSTANCE,
  USERS_CONFIG_DIR,
  USERS_CWD,
  usersPlatform,
  type UsersPlatformOptions,
} from "../../test/lib/users.ts";
import { _resetMode } from "../../startup/mode.ts";
import { _setConfigDir } from "../../startup/config.ts";
import { ERROR_CODE } from "../../startup/errors.ts";
import { UsageError, UserAbortError } from "../../lib/errors.ts";
import { type CreateUserOptions, usersCreateProgram } from "./create.ts";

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
    runCommandEffect(usersCreateProgram({ cwd: USERS_CWD, ...options }), platform.layer, mode);
  const creates = () => platform.requests.filter(isRequest("POST", "/v1/users"));
  return { run, platform, creates };
}

const settings = (attributes: Record<string, { enabled: boolean; required: boolean }>) => ({
  attributes,
});

describe("users create", () => {
  const captured = useCaptureLog();
  let ui: ReturnType<typeof captureUi>;

  beforeEach(() => {
    _setConfigDir(USERS_CONFIG_DIR);
    ui = captureUi();
    ui.install();
  });

  afterEach(() => {
    ui.teardown();
    _setConfigDir(undefined);
    _resetMode();
    process.exitCode = 0;
  });

  test("creates the user with curated flags overriding the raw payload", async () => {
    const { run, creates } = setup();

    const exit = await run({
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
  });

  test("reports the new user on stderr and points at `clerk users open`", async () => {
    const { run } = setup();

    await run({ email: "alice@example.com", yes: true });

    expect(captured.out).toBe("");
    expect(captured.err).toContain("Created user user_2");
    expect(ui.out).toContain("Creating user");
    expect(ui.out).toContain("clerk users open user_2");
  });

  test.each([
    { label: "--json", options: { json: true }, mode: "human" as const },
    { label: "agent mode", options: {}, mode: "agent" as const },
  ])("prints the response body to stdout with $label", async ({ options, mode }) => {
    const { run } = setup();

    await run({ email: "alice@example.com", yes: true, ...options }, mode);

    expect(JSON.parse(captured.out)).toEqual(CREATED);
    expect(captured.err).not.toContain("Created user");
  });

  test("fails with a usage error and never prompts without input in agent mode", async () => {
    const { run, platform, creates } = setup();

    const exit = await run({}, "agent");

    const error = failureOf(exit);
    expect(error).toBeInstanceOf(UsageError);
    expect((error as UsageError).message).toContain("No input provided");
    expect(platform.prompted).toEqual([]);
    expect(creates()).toHaveLength(0);
  });

  test("--dry-run previews a redacted payload without resolving a key or calling BAPI", async () => {
    const { run, platform } = setup();

    const exit = await run({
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
  });

  describe("confirmation", () => {
    test("previews the redacted payload and creates once confirmed", async () => {
      const { run, platform, creates } = setup({ confirms: [true] });

      await run({ email: "alice@example.com", password: "Sup3rSecret!" });

      expect(platform.prompted).toEqual(["Proceed?"]);
      expect(captured.err).toContain("About to POST /v1/users");
      expect(captured.err).toContain('"password": "[REDACTED]"');
      expect(creates()).toHaveLength(1);
    });

    test("a declined confirmation aborts without calling BAPI", async () => {
      const { run, creates } = setup({ confirms: [false] });

      const exit = await run({ email: "alice@example.com" });

      expect(failureOf(exit)).toBeInstanceOf(UserAbortError);
      expect(creates()).toHaveLength(0);
    });

    test.each([
      { label: "--yes", options: { yes: true }, mode: "human" as const },
      { label: "agent mode", options: {}, mode: "agent" as const },
    ])("is skipped with $label", async ({ options, mode }) => {
      const { run, platform, creates } = setup();

      await run({ email: "alice@example.com", ...options }, mode);

      expect(platform.prompted).toEqual([]);
      expect(creates()).toHaveLength(1);
    });
  });

  describe("request body input", () => {
    test("reads the body from --file", async () => {
      const { run, creates } = setup({
        files: { "/tmp/user.json": '{"email_address":["alice@example.com"]}' },
      });

      await run({ file: "/tmp/user.json", yes: true });

      expect(JSON.parse(creates()[0]!.body)).toEqual({ email_address: ["alice@example.com"] });
    });

    test("a missing --file is a file_not_found usage error", async () => {
      const { run } = setup();

      const exit = await run({ file: "/tmp/missing.json", yes: true });

      expect(failureOf(exit)).toEqual(
        new UsageError({
          message: "File not found: /tmp/missing.json",
          code: ERROR_CODE.FILE_NOT_FOUND,
        }),
      );
    });

    test.each([
      ["not json", "Invalid JSON input. Please provide valid JSON."],
      ['["alice@example.com"]', "User payload must be a JSON object."],
      ["null", "User payload must be a JSON object."],
    ])("rejects %s as invalid_json", async (data, message) => {
      const { run } = setup();

      const exit = await run({ data, yes: true });

      expect(failureOf(exit)).toEqual(new UsageError({ message, code: ERROR_CODE.INVALID_JSON }));
    });
  });

  describe("a BAPI rejection", () => {
    const rejected = () =>
      jsonResponse(
        { errors: [{ code: "form_param_missing", message: "email_address is required" }] },
        422,
      );

    test("is reported on stderr in human mode and exits 1", async () => {
      const { run } = setup({ created: rejected });

      const exit = await run({ email: "alice@example.com", yes: true });

      expect(exit).toEqual(Exit.succeed(undefined));
      expect(process.exitCode).toBe(1);
      expect(captured.err).toContain("Failed to create user: email_address is required");
      expect(captured.err).not.toContain("Created user");
      expect(ui.out).toContain("Failed");
    });

    test("prints the raw body to stdout in agent mode", async () => {
      const { run } = setup({ created: rejected });

      await run({ email: "alice@example.com", yes: true }, "agent");

      expect(process.exitCode).toBe(1);
      expect(JSON.parse(captured.out)).toEqual({
        errors: [{ code: "form_param_missing", message: "email_address is required" }],
      });
    });

    describe("telemetry", () => {
      let configDir: string;

      beforeEach(async () => {
        // Telemetry writes its notice state through the legacy config module.
        configDir = await mkdtemp(join(tmpdir(), "clerk-users-create-telemetry-"));
        _setConfigDir(configDir);
      });

      afterEach(async () => {
        await rm(configDir, { recursive: true, force: true });
      });

      const input = { secretKey: "sk_test_flag", email: "alice@example.com", yes: true };

      test.each([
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
      ])("records $label as the telemetry error code", async ({ created, code }) => {
        const { run } = setup({ created });

        const { payload } = await captureTelemetryPayload("users create", async () => {
          await run(input);
        });

        expect(payload.outcome).toBe("error");
        expect(payload.exit_code).toBe(1);
        expect(payload.error_code).toBe(code);
      });

      test("a created user records success", async () => {
        const { run } = setup();

        const { payload } = await captureTelemetryPayload("users create", async () => {
          await run(input);
        });

        expect(payload.outcome).toBe("success");
        expect(payload.error_code).toBeNull();
      });
    });
  });

  describe("wizard", () => {
    test("asks only for the attributes the instance enables, marking required ones", async () => {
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

      const exit = await run({});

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
    });

    test("skips the dev browser on a production instance", async () => {
      const { run, platform } = setup({
        apps: { app_prod: [PROD_INSTANCE] },
        userSettings: settings({ email_address: { enabled: true, required: true } }),
        texts: ["alice@example.com"],
      });

      const exit = await run({ app: "app_prod", instance: "production", yes: true });

      expect(exit).toEqual(Exit.succeed(undefined));
      expect(
        platform.requests
          .filter((request) => new URL(request.url).host === FAPI_HOST)
          .map((request) => new URL(request.url).pathname),
      ).toEqual(["/v1/environment"]);
    });

    test("asks the full curated set as optional when FAPI settings can't be read", async () => {
      const { run, platform, creates } = setup({
        texts: ["alice@example.com", "", "", "", ""],
        passwords: [""],
      });

      await run({ yes: true });

      expect(platform.prompted).toEqual([
        "Email address (optional)",
        "Phone number (optional)",
        "Username (optional)",
        "Password (optional)",
        "First name (optional)",
        "Last name (optional)",
      ]);
      expect(JSON.parse(creates()[0]!.body)).toEqual({ email_address: ["alice@example.com"] });
    });

    test("creates against the app picked when nothing is linked", async () => {
      const { run, platform, creates } = setup({
        profiles: {},
        apps: { app_picked: [DEV_INSTANCE] },
        selects: ["app_picked"],
        texts: ["alice@example.com", "", "", "", ""],
        passwords: [""],
      });

      await run({ yes: true });

      expect(platform.prompted[0]).toBe("Select a Clerk application to use:");
      expect(creates()[0]!.headers.authorization).toBe("Bearer sk_test_dev");
      expect(platform.requests.some(isRequest("GET", "/v1/platform/applications/app_picked"))).toBe(
        true,
      );
    });

    test("with --secret-key alone asks the full set and uses that key", async () => {
      const { run, platform, creates } = setup({
        profiles: {},
        texts: ["alice@example.com", "", "", "", ""],
        passwords: [""],
      });

      await run({ secretKey: "sk_test_flag", yes: true });

      expect(platform.prompted).toHaveLength(6);
      expect(creates()[0]!.headers.authorization).toBe("Bearer sk_test_flag");
    });

    test("fails with a usage error when every answer is empty", async () => {
      const { run, creates } = setup({ texts: ["", "", "", "", ""], passwords: [""] });

      const exit = await run({ yes: true });

      expect((failureOf(exit) as UsageError).message).toContain("No input provided");
      expect(creates()).toHaveLength(0);
    });
  });
});
