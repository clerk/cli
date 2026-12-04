import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Exit } from "effect";
import { _setConfigDir } from "../../startup/config.ts";
import { ERROR_CODE } from "../../startup/errors.ts";
import { toFailure } from "../../lib/errors.ts";
import { CommandFailure } from "../../startup/failure.ts";
import { _resetMode } from "../../startup/mode.ts";
import {
  API_CONFIG_DIR,
  API_CWD,
  apiPlatform,
  type ApiPlatformOptions,
  apiRequests,
  BAPI_URL,
  DEV_INSTANCE,
  FAPI_HOST,
  LINKED_PROFILE,
  PLAPI_URL,
} from "../../test/lib/api.ts";
import { runCommandEffect } from "../../test/lib/command.ts";
import {
  asCliFailure,
  failureOf,
  jsonResponse,
  type RecordedRequest,
  SESSION_KEYCHAIN_KEY,
  storedSession,
} from "../../test/lib/platform.ts";
import { captureTelemetryPayload, captureUi, useCaptureLog } from "../../test/lib/stubs.ts";
import { apiProgram, type ApiOptions } from "./api.ts";

const MOCK_USERS = { data: [{ id: "user_1", email: "test@example.com" }] };

interface Setup extends ApiPlatformOptions {
  /** The response to every request that isn't a PLAPI application lookup. */
  readonly reply?: (request: RecordedRequest) => Response;
}

function setup({ reply, env, ...options }: Setup = {}) {
  const platform = apiPlatform({
    env: { CLERK_SECRET_KEY: "sk_test_123", ...env },
    apps: { app_1: [DEV_INSTANCE] },
    respond: (request) => (reply ? reply(request) : jsonResponse(MOCK_USERS)),
    ...options,
  });
  const run = (
    endpoint: string | undefined,
    apiOptions: ApiOptions = {},
    mode: "human" | "agent" = "agent",
  ) =>
    runCommandEffect(
      apiProgram(endpoint, undefined, { cwd: API_CWD, ...apiOptions }),
      platform.layer,
      mode,
    );
  const sent = () => apiRequests(platform.requests);
  return { run, platform, sent };
}

/** The known failure a failed run reports to the global handler. */
const cliFailureOf = <A, E>(exit: Exit.Exit<A, E>) => asCliFailure(toFailure(failureOf(exit)));

const NO_SECRET_KEY = { CLERK_SECRET_KEY: "" };

describe("api command", () => {
  const captured = useCaptureLog();
  let ui: ReturnType<typeof captureUi>;

  beforeEach(() => {
    _setConfigDir(API_CONFIG_DIR);
    ui = captureUi();
    ui.install();
  });

  afterEach(() => {
    ui.teardown();
    _setConfigDir(undefined);
    _resetMode();
    process.exitCode = 0;
  });

  // --- GET requests ---

  test("sends GET request with CLERK_SECRET_KEY", async () => {
    const { run, sent } = setup();

    const exit = await run("/users");

    expect(exit).toEqual(Exit.succeed("success"));
    expect(sent()[0]).toMatchObject({ method: "GET", url: `${BAPI_URL}/v1/users` });
    expect(sent()[0]!.headers.authorization).toBe("Bearer sk_test_123");
    expect(captured.out).toContain(JSON.stringify(MOCK_USERS, null, 2));
  });

  test("prints a body that isn't JSON as is", async () => {
    const { run } = setup({ reply: () => new Response("plain text") });

    await run("/health");

    expect(captured.out).toBe("plain text");
  });

  // --- POST requests ---

  test("defaults to POST when -d data is provided", async () => {
    const { run, sent } = setup();

    await run("/users", { data: '{"email_address":["a@b.com"]}' });

    expect(sent()[0]!.method).toBe("POST");
    expect(JSON.parse(sent()[0]!.body)).toEqual({ email_address: ["a@b.com"] });
    expect(sent()[0]!.headers["content-type"]).toBe("application/json");
  });

  // --- Explicit method ---

  test("uses explicit -X method override", async () => {
    const { run, sent } = setup();

    await run("/users/user_1", { method: "PATCH", data: '{"first_name":"Alice"}' });

    expect(sent()[0]!.method).toBe("PATCH");
  });

  test("method is case-insensitive", async () => {
    const { run, sent } = setup();

    await run("/users", { method: "delete" });

    expect(sent()[0]!.method).toBe("DELETE");
  });

  test.each(["PROPFIND", "propfind", "PropFind"])(
    "forwards a method outside the common set (%s) upper-cased",
    async (method) => {
      const { run, sent } = setup();

      const exit = await run("/users", { method, data: '{"a":1}' });

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(sent()).toHaveLength(1);
      expect(sent()[0]).toMatchObject({
        method: "PROPFIND",
        url: `${BAPI_URL}/v1/users`,
        body: '{"a":1}',
      });
    },
  );

  // --- --file option ---

  test("reads body from --file", async () => {
    const { run, sent } = setup({
      files: { "/work/body.json": JSON.stringify({ first_name: "Bob" }) },
    });

    await run("/users/user_1", { method: "PATCH", file: "/work/body.json" });

    expect(JSON.parse(sent()[0]!.body)).toEqual({ first_name: "Bob" });
  });

  test("errors when --file does not exist", async () => {
    const { run } = setup();

    const exit = await run("/users", { file: "/tmp/nonexistent-file.json" });

    expect(cliFailureOf(exit)).toMatchObject({
      code: ERROR_CODE.FILE_NOT_FOUND,
      message: "File not found: /tmp/nonexistent-file.json",
    });
  });

  test("-d takes priority over --file", async () => {
    const { run, sent } = setup({ files: { "/work/body.json": '{"from":"file"}' } });

    await run("/users", { data: '{"from":"inline"}', file: "/work/body.json" });

    expect(JSON.parse(sent()[0]!.body)).toEqual({ from: "inline" });
  });

  // --- --include option ---

  test("--include shows response headers", async () => {
    const { run } = setup({
      reply: () =>
        new Response(JSON.stringify(MOCK_USERS), { headers: { "x-request-id": "req_123" } }),
    });

    await run("/users", { include: true });

    expect(captured.err).toContain("HTTP 200");
    expect(captured.err).toContain("x-request-id: req_123");
    expect(captured.out).toContain(JSON.stringify(MOCK_USERS, null, 2));
  });

  test("--include shows headers on error responses too", async () => {
    const { run } = setup({
      reply: () =>
        new Response('{"error":"bad"}', { status: 400, headers: { "x-request-id": "req_err" } }),
    });

    const exit = await run("/users", { include: true });

    expect(exit).toEqual(Exit.succeed("failed"));
    expect(process.exitCode).toBe(1);
    expect(captured.err).toContain("HTTP 400");
    expect(captured.err).toContain("x-request-id: req_err");
  });

  // --- --dry-run option ---

  test("--dry-run shows request without executing", async () => {
    const { run, sent } = setup();

    await run("/users", { dryRun: true });

    expect(sent()).toHaveLength(0);
    expect(captured.err).toContain(`[dry-run] GET ${BAPI_URL}/v1/users`);
  });

  test("--dry-run shows a method outside the common set upper-cased", async () => {
    const { run, sent } = setup();

    const exit = await run("/users", { dryRun: true, method: "purge" });

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(sent()).toHaveLength(0);
    expect(captured.err).toContain(`[dry-run] PURGE ${BAPI_URL}/v1/users`);
  });

  test("--dry-run shows body when present", async () => {
    const { run } = setup();

    await run("/users", { dryRun: true, data: '{"email":"a@b.com"}' });

    expect(captured.out).toContain(JSON.stringify({ email: "a@b.com" }, null, 2));
  });

  test("--dry-run rejects an invalid body too", async () => {
    const { run } = setup();

    const exit = await run("/users", { dryRun: true, data: "{first_name:Alice}" });

    expect(cliFailureOf(exit).message).toContain("Invalid JSON in --data");
  });

  // --- secret key resolution ---

  test("--secret-key overrides env var", async () => {
    const { run, sent } = setup();

    await run("/users", { secretKey: "sk_live_override" });

    expect(sent()[0]!.headers.authorization).toBe("Bearer sk_live_override");
  });

  test("rejects a platform key passed as --secret-key", async () => {
    const { run } = setup();

    const exit = await run("/users", { secretKey: "ak_test_wrong" });

    expect(cliFailureOf(exit).message).toContain("Expected a Secret key");
  });

  test("uses --app to resolve a secret key without a linked profile", async () => {
    const { run, sent, platform } = setup({
      env: { ...NO_SECRET_KEY, CLERK_PLATFORM_API_KEY: "ak_test_platform" },
    });

    await run("/users", { app: "app_1" });

    expect(platform.requests[0]!.headers.authorization).toBe("Bearer ak_test_platform");
    expect(sent()[0]!.headers.authorization).toBe("Bearer sk_test_derived");
  });

  test("uses the stored session to resolve a secret key for --app", async () => {
    const { run, sent, platform } = setup({
      env: NO_SECRET_KEY,
      keychain: { [SESSION_KEYCHAIN_KEY]: storedSession("oauth_token_123") },
    });

    await run("/users", { app: "app_1" });

    expect(platform.requests[0]!.headers.authorization).toBe("Bearer oauth_token_123");
    expect(sent()[0]!.headers.authorization).toBe("Bearer sk_test_derived");
  });

  test("uses the linked profile's instance", async () => {
    const { run, sent } = setup({
      env: { ...NO_SECRET_KEY, CLERK_PLATFORM_API_KEY: "ak_test_platform" },
      profiles: { [API_CWD]: LINKED_PROFILE },
    });

    await run("/users");

    expect(sent()[0]!.headers.authorization).toBe("Bearer sk_test_derived");
  });

  test("errors when no secret key available", async () => {
    const { run } = setup({ env: NO_SECRET_KEY });

    const exit = await run("/users");

    expect(cliFailureOf(exit)).toMatchObject({ code: ERROR_CODE.NO_SECRET_KEY });
    expect(cliFailureOf(exit).message).toContain("No secret key found");
  });

  // --- --platform mode ---

  test("--platform uses Platform API URL and key", async () => {
    const { run, sent } = setup({ env: { CLERK_PLATFORM_API_KEY: "ak_plat_key_123" } });

    await run("/v1/platform/applications", { platform: true });

    expect(sent()[0]!.url).toBe(`${PLAPI_URL}/v1/platform/applications`);
    expect(sent()[0]!.headers.authorization).toBe("Bearer ak_plat_key_123");
  });

  test("--platform errors when not authenticated", async () => {
    const { run } = setup();

    const exit = await run("/v1/platform/applications", { platform: true });

    expect(cliFailureOf(exit).message).toContain("Not authenticated");
  });

  test("--platform --dry-run shows the Platform API URL", async () => {
    const { run, sent } = setup();

    await run("/platform/applications", { platform: true, dryRun: true });

    expect(sent()).toHaveLength(0);
    expect(captured.err).toContain(`[dry-run] GET ${PLAPI_URL}/v1/platform/applications`);
  });

  // --- --fapi mode ---

  const fapiEnv = { ...NO_SECRET_KEY, CLERK_PLATFORM_API_KEY: "ak_test_platform" };

  test("--fapi resolves the FAPI host from the publishable key and sends no auth header", async () => {
    const { run, sent } = setup({ env: fapiEnv, reply: () => jsonResponse({ environment: "ok" }) });

    await run("/environment", { fapi: true, app: "app_1", instance: "dev" });

    const url = new URL(sent()[0]!.url);
    expect(url.origin).toBe(`https://${FAPI_HOST}`);
    expect(url.pathname).toBe("/v1/environment");
    expect(url.searchParams.get("_clerk_js_version")).not.toBeNull();
    expect(sent()[0]!.headers.authorization).toBeUndefined();
  });

  test("--fapi on an instance without a publishable key fails as a malformed key", async () => {
    const { instance_id, environment_type } = DEV_INSTANCE;
    const { run, sent } = setup({
      env: fapiEnv,
      apps: { app_1: [{ instance_id, environment_type }] },
    });

    const exit = await run("/environment", { fapi: true, app: "app_1", instance: "dev" });

    expect(cliFailureOf(exit)).toMatchObject({ code: ERROR_CODE.INVALID_KEY_FORMAT });
    expect(sent()).toHaveLength(0);
  });

  test("--fapi resolves the linked profile's instance", async () => {
    const { run, sent } = setup({ env: fapiEnv, profiles: { [API_CWD]: LINKED_PROFILE } });

    await run("/environment", { fapi: true });

    expect(new URL(sent()[0]!.url).origin).toBe(`https://${FAPI_HOST}`);
  });

  test.each([
    ["/environment", "/v1/environment"],
    ["/v1/environment", "/v1/environment"],
  ])("--fapi: %s resolves to the same FAPI path %s", async (input, expectedPath) => {
    const { run, sent } = setup({ env: fapiEnv });

    await run(input, { fapi: true, app: "app_1" });

    expect(new URL(sent()[0]!.url).pathname).toBe(expectedPath);
  });

  test("--fapi cannot be combined with --platform", async () => {
    const { run } = setup();

    const exit = await run("/environment", { fapi: true, platform: true });

    expect(cliFailureOf(exit).message).toContain("cannot be combined");
  });

  test("--fapi prints API error response body to stdout and exits 1", async () => {
    const errorBody = { errors: [{ message: "no environment", code: "not_found" }] };
    const { run } = setup({ env: fapiEnv, reply: () => jsonResponse(errorBody, 404) });

    const exit = await run("/environment", { fapi: true, app: "app_1" }, "human");

    expect(exit).toEqual(Exit.succeed("failed"));
    expect(process.exitCode).toBe(1);
    expect(captured.out).toContain(JSON.stringify(errorBody, null, 2));
  });

  test("--fapi without --app and no linked project errors with NOT_LINKED guidance", async () => {
    const { run } = setup({ env: NO_SECRET_KEY });

    const exit = await run("/environment", { fapi: true });

    const error = cliFailureOf(exit);
    expect(error.code).toBe(ERROR_CODE.NOT_LINKED);
    expect(error.exitCode).toBe(2);
    expect(error.message).toMatch(/clerk link|--app/);
  });

  test("--fapi with an unknown instance names it", async () => {
    const { run } = setup({ env: fapiEnv });

    const exit = await run("/environment", { fapi: true, app: "app_1", instance: "ins_other" });

    expect(cliFailureOf(exit)).toMatchObject({
      code: ERROR_CODE.INSTANCE_NOT_FOUND,
      message: "Instance ins_other not found in application.",
    });
  });

  test("--fapi + --secret-key emits a warning that --secret-key is ignored", async () => {
    const { run } = setup({ env: fapiEnv });

    await run("/environment", { fapi: true, app: "app_1", secretKey: "sk_test_ignored" });

    expect(captured.err).toMatch(/--secret-key is ignored/);
  });

  test("--fapi + --dry-run does not make any network request", async () => {
    const { run, platform } = setup();

    await run("/environment", { fapi: true, app: "app_1", dryRun: true });

    expect(platform.requests).toHaveLength(0);
    expect(captured.err).toContain("[dry-run] GET <fapi-host>/v1/environment");
  });

  // --- Error handling ---

  test("prints API error response body to stdout and exits 1 in a failed frame", async () => {
    const errorBody = { errors: [{ message: "not found", code: "resource_not_found" }] };
    const { run } = setup({ reply: () => jsonResponse(errorBody, 404) });

    const exit = await run("/users/bad_id", {}, "human");

    expect(exit).toEqual(Exit.succeed("failed"));
    expect(process.exitCode).toBe(1);
    expect(captured.out).toContain(JSON.stringify(errorBody, null, 2));
    expect(ui.out).toContain("Failed");
    expect(ui.out).not.toContain("Done");
    // A structured Clerk error means the endpoint resolved; don't suggest searching.
    expect(captured.err).not.toContain("clerk api ls");
  });

  test("a successful request closes the frame with Done", async () => {
    const { run } = setup();

    await run("/users", {}, "human");

    expect(ui.out).toContain("Calling Clerk API");
    expect(ui.out).toContain("Done");
  });

  // --- 404 endpoint-search hint ---

  test("suggests the endpoint search on an unstructured 404", async () => {
    const { run } = setup({ reply: () => new Response("404 page not found", { status: 404 }) });

    await run("/organization_role", {}, "human");

    expect(process.exitCode).toBe(1);
    expect(captured.err).toContain("If the endpoint path was a guess");
    expect(captured.err).toContain("clerk api ls <keyword>");
    // Diagnostics on stderr only; stdout stays the raw response body for piping.
    expect(captured.out).not.toContain("clerk api ls");
    expect(captured.out).toContain("404 page not found");
  });

  test("scopes the endpoint search hint to the platform catalog with --platform", async () => {
    const { run } = setup({
      env: { CLERK_PLATFORM_API_KEY: "ak_plat_key_123" },
      reply: () => new Response("404 page not found", { status: 404 }),
    });

    await run("/v1/platform/bogus", { platform: true }, "human");

    expect(captured.err).toContain("clerk api ls <keyword> --platform");
  });

  test("omits the endpoint search hint for FAPI, which has no catalog", async () => {
    const { run } = setup({
      env: fapiEnv,
      reply: () => new Response("404 page not found", { status: 404 }),
    });

    await run("/bogus", { fapi: true, app: "app_1", instance: "dev" }, "human");

    expect(captured.err).not.toContain("clerk api ls");
  });

  // --- Confirmation ---

  test("asks before a mutating request in human mode and sends it when confirmed", async () => {
    const { run, sent, platform } = setup({ confirms: [true] });

    await run("/users", { method: "POST", data: '{"a":1}' }, "human");

    expect(platform.prompted).toEqual(["Proceed?"]);
    expect(captured.err).toContain("About to POST /users");
    expect(captured.err).toContain(JSON.stringify({ a: 1 }, null, 2));
    expect(sent()).toHaveLength(1);
  });

  test("--yes skips the confirmation", async () => {
    const { run, platform } = setup();

    await run("/users", { method: "DELETE", yes: true }, "human");

    expect(platform.prompted).toEqual([]);
  });

  test("agent mode sends a mutating request without asking, as --yes does", async () => {
    const { run, sent, platform } = setup();

    await run("/users", { method: "POST", data: "{}" }, "agent");

    expect(platform.prompted).toEqual([]);
    expect(captured.err).not.toContain("About to POST /users");
    expect(sent()).toHaveLength(1);
  });

  test("a declined confirmation aborts without a request and pauses the frame", async () => {
    const { run, sent } = setup({ confirms: [false] });

    const exit = await run("/users", { method: "POST", data: "{}" }, "human");

    expect(toFailure(failureOf(exit))).toMatchObject({ kind: "abort" });
    expect(sent()).toHaveLength(0);
    expect(ui.out).toContain("Paused");
    expect(ui.out).toContain("Run this command again to continue.");
    expect(ui.out).not.toContain("Done");
  });

  // --- request body is parse-checked before it goes out ---

  test("rejects invalid -d without making a request", async () => {
    const { run, sent } = setup();

    // What PowerShell before 7.3 leaves of -d '{"first_name":"Alice"}'.
    const exit = await run("/users", { data: "{first_name:Alice}" });

    expect(cliFailureOf(exit).message).toContain("Invalid JSON in --data");
    expect(cliFailureOf(exit).exitCode).toBe(2);
    expect(sent()).toHaveLength(0);
  });

  test('rejects an explicit -d "" instead of sending a bodyless request', async () => {
    const { run, sent } = setup();

    const exit = await run("/users", { data: "" });

    expect(cliFailureOf(exit).message).toBe("Invalid JSON in --data: the body is empty.");
    expect(sent()).toHaveLength(0);
  });

  test("rejects an invalid --file body", async () => {
    const { run } = setup({ files: { "/work/broken.json": '{"first_name":"Alice"' } });

    const exit = await run("/users", { file: "/work/broken.json" });

    expect(cliFailureOf(exit).message).toContain("Invalid JSON in --file /work/broken.json");
  });

  test("rejects an invalid piped body", async () => {
    const { run } = setup({ stdinIsTerminal: false, stdin: "not json at all" });

    const exit = await run("/users");

    expect(cliFailureOf(exit).message).toContain("Invalid JSON in the piped request body");
  });

  // CI jobs and cron have a non-TTY stdin with nothing on it; a plain GET must
  // still go out rather than be rejected as an empty body.
  test("treats an empty non-TTY stdin as no body, not an empty one", async () => {
    const { run, sent } = setup({ stdinIsTerminal: false, stdin: "" });

    await run("/users");

    expect(sent()[0]!.method).toBe("GET");
    expect(sent()[0]!.body).toBe("");
  });

  test("forwards a piped body untrimmed", async () => {
    const raw = '{"first_name": "Alice"}\n';
    const { run, sent } = setup({ stdinIsTerminal: false, stdin: raw });

    await run("/users");

    expect(sent()[0]!.method).toBe("POST");
    expect(sent()[0]!.body).toBe(raw);
  });

  test("forwards a valid body byte-for-byte", async () => {
    const raw = '{"first_name":  "Alice", "n": 12345678901234567890}';
    const { run, sent } = setup();

    await run("/users", { data: raw });

    expect(sent()[0]!.body).toBe(raw);
  });

  test("the suggested --file command repeats the caller's targeting flags", async () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", writable: true });
    try {
      const { run } = setup();

      const exit = await run("/environment", {
        fapi: true,
        app: "app_1",
        instance: "dev",
        method: "post",
        data: "{a:b}",
      });

      const error = cliFailureOf(exit);
      expect(error.code).toBe(ERROR_CODE.INVALID_JSON_SHELL_QUOTING);
      expect(error.examples?.[0]?.command).toBe(
        "clerk api --fapi /environment -X POST --app app_1 --instance dev --file body.json",
      );
      expect(error.examples?.[0]?.command).not.toContain("sk_");
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform, writable: true });
    }
  });

  // The API error is caught here to put the raw body on stdout, so the throw
  // path never classifies it. What the event carries instead — per status,
  // since telemetry has neither the status nor the endpoint.
  describe("what telemetry records as the error code", () => {
    // Telemetry reads and writes the CLI config (machine id, notice flag).
    let configDir: string;
    beforeEach(async () => {
      configDir = await mkdtemp(join(tmpdir(), "clerk-api-"));
      _setConfigDir(configDir);
    });
    afterEach(async () => {
      _setConfigDir(undefined);
      await rm(configDir, { recursive: true, force: true });
    });

    const clerkBody = (code: string) => JSON.stringify({ errors: [{ code, message: "" }] });

    function recordedFor(
      endpoint: string,
      reply: (request: RecordedRequest) => Response,
      options: ApiOptions = {},
      env: Record<string, string> = {},
    ) {
      return captureTelemetryPayload(
        "api",
        async () => {
          const exit = await setup({ reply, env }).run(endpoint, options);
          if (Exit.isFailure(exit)) throw new CommandFailure(toFailure(failureOf(exit)));
        },
        { captureError: true },
      );
    }

    test("a Clerk error code in the response body", async () => {
      const { payload } = await recordedFor(
        "/users/bad_id",
        () => new Response(clerkBody("resource_not_found"), { status: 404 }),
      );
      expect(payload.outcome).toBe("error");
      expect(payload.exit_code).toBe(1);
      expect(payload.error_code).toBe("resource_not_found");
    });

    test.each([
      [429, "api_rate_limited"],
      [404, "api_not_found"],
      [400, "api_client_error"],
      [500, "api_error"],
    ])("an uncoded %i is api-prefixed by status", async (status, expected) => {
      const { payload } = await recordedFor(
        "/organization_role",
        () => new Response("<html>nope</html>", { status }),
      );
      expect(payload.outcome).toBe("error");
      expect(payload.exit_code).toBe(1);
      expect(payload.error_code).toBe(expected);
    });

    // `--fapi` only decides whether there is a catalog to suggest searching;
    // the status is the status.
    test("--fapi makes no difference to an uncoded 404", async () => {
      const { payload } = await recordedFor(
        "/bogus",
        () => new Response("404 page not found", { status: 404 }),
        { fapi: true, app: "app_1", instance: "dev" },
        fapiEnv,
      );
      expect(payload.error_code).toBe("api_not_found");
      expect(captured.err).not.toContain("clerk api ls");
    });

    test("a rejected request is still a thrown unexpected_error", async () => {
      const { payload, error } = await recordedFor("/users", () => {
        throw new Error("socket hang up");
      });
      expect(error).toBeInstanceOf(Error);
      expect(payload.outcome).toBe("error");
      expect(payload.error_code).toBe("unexpected_error");
    });

    test("a successful request is a success with no code", async () => {
      const { payload } = await recordedFor("/users", () => jsonResponse(MOCK_USERS));
      expect(payload.outcome).toBe("success");
      expect(payload.exit_code).toBe(0);
      expect(payload.error_code).toBeNull();
    });

    // The printed output is the reason the error is caught locally; recording
    // it must not change a byte of it.
    test("--include on an error still prints the headers and body, with the code on the event", async () => {
      const { payload } = await recordedFor(
        "/users",
        () =>
          new Response('{"error":"bad"}', { status: 400, headers: { "x-request-id": "req_err" } }),
        { include: true },
      );
      expect(captured.err).toContain("HTTP 400");
      expect(captured.err).toContain("x-request-id: req_err");
      expect(captured.out).toContain('"error": "bad"');
      expect(payload.error_code).toBe("api_client_error");
      expect(payload.exit_code).toBe(1);
    });
  });
});
