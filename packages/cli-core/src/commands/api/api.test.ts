import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { ERROR_CODE } from "../../startup/errors.ts";
import { toFailure } from "../../lib/errors.ts";
import {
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
import { captureLog, captureTelemetry, captureUi, runCommand } from "../../test/lib/effect.ts";
import {
  asCliFailure,
  failureOf,
  jsonResponse,
  type RecordedRequest,
  SESSION_KEYCHAIN_KEY,
  storedSession,
} from "../../test/lib/platform.ts";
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
    runCommand(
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

/**
 * Reports `platform` as `process.platform` until the scope closes. The JSON body
 * check reads the running platform to pick which shells its suggestions assume.
 */
const onPlatform = (platform: NodeJS.Platform) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const original = process.platform;
      Object.defineProperty(process, "platform", { value: platform, writable: true });
      return original;
    }),
    (original) =>
      Effect.sync(() => {
        Object.defineProperty(process, "platform", { value: original, writable: true });
      }),
  );

/**
 * A failed request sets `process.exitCode` (`Telemetry.softFail`), the soft
 * exit the global handler reads; put it back when the test ends.
 */
const restoreExitCode = Effect.acquireRelease(
  Effect.sync(() => process.exitCode),
  (code) =>
    Effect.sync(() => {
      process.exitCode = code ?? 0;
    }),
);

/** The `log.*` and `ui.*` output of a test. */
const output = Effect.gen(function* () {
  yield* restoreExitCode;
  const ui = yield* captureUi;
  const captured = yield* captureLog;
  return { captured, ui };
});

describe("api command", () => {
  // --- GET requests ---

  it.effect("sends GET request with CLERK_SECRET_KEY", () =>
    Effect.gen(function* () {
      const { captured } = yield* output;
      const { run, sent } = setup();

      const exit = yield* run("/users");

      expect(exit).toEqual(Exit.succeed("success"));
      expect(sent()[0]).toMatchObject({ method: "GET", url: `${BAPI_URL}/v1/users` });
      expect(sent()[0]!.headers.authorization).toBe("Bearer sk_test_123");
      expect(captured.out).toContain(JSON.stringify(MOCK_USERS, null, 2));
    }),
  );

  it.effect("prints a body that isn't JSON as is", () =>
    Effect.gen(function* () {
      const { captured } = yield* output;
      const { run } = setup({ reply: () => new Response("plain text") });

      yield* run("/health");

      expect(captured.out).toBe("plain text");
    }),
  );

  // --- POST requests ---

  it.effect("defaults to POST when -d data is provided", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, sent } = setup();

      yield* run("/users", { data: '{"email_address":["a@b.com"]}' });

      expect(sent()[0]!.method).toBe("POST");
      expect(JSON.parse(sent()[0]!.body)).toEqual({ email_address: ["a@b.com"] });
      expect(sent()[0]!.headers["content-type"]).toBe("application/json");
    }),
  );

  // --- Explicit method ---

  it.effect("uses explicit -X method override", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, sent } = setup();

      yield* run("/users/user_1", { method: "PATCH", data: '{"first_name":"Alice"}' });

      expect(sent()[0]!.method).toBe("PATCH");
    }),
  );

  it.effect("method is case-insensitive", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, sent } = setup();

      yield* run("/users", { method: "delete" });

      expect(sent()[0]!.method).toBe("DELETE");
    }),
  );

  it.effect.each(["PROPFIND", "propfind", "PropFind"])(
    "forwards a method outside the common set (%s) upper-cased",
    (method) =>
      Effect.gen(function* () {
        yield* output;
        const { run, sent } = setup();

        const exit = yield* run("/users", { method, data: '{"a":1}' });

        expect(Exit.isSuccess(exit)).toBe(true);
        expect(sent()).toHaveLength(1);
        expect(sent()[0]).toMatchObject({
          method: "PROPFIND",
          url: `${BAPI_URL}/v1/users`,
          body: '{"a":1}',
        });
      }),
  );

  // --- --file option ---

  it.effect("reads body from --file", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, sent } = setup({
        files: { "/work/body.json": JSON.stringify({ first_name: "Bob" }) },
      });

      yield* run("/users/user_1", { method: "PATCH", file: "/work/body.json" });

      expect(JSON.parse(sent()[0]!.body)).toEqual({ first_name: "Bob" });
    }),
  );

  it.effect("errors when --file does not exist", () =>
    Effect.gen(function* () {
      yield* output;
      const { run } = setup();

      const exit = yield* run("/users", { file: "/tmp/nonexistent-file.json" });

      expect(cliFailureOf(exit)).toMatchObject({
        code: ERROR_CODE.FILE_NOT_FOUND,
        message: "File not found: /tmp/nonexistent-file.json",
      });
    }),
  );

  it.effect("-d takes priority over --file", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, sent } = setup({ files: { "/work/body.json": '{"from":"file"}' } });

      yield* run("/users", { data: '{"from":"inline"}', file: "/work/body.json" });

      expect(JSON.parse(sent()[0]!.body)).toEqual({ from: "inline" });
    }),
  );

  // --- --include option ---

  it.effect("--include shows response headers", () =>
    Effect.gen(function* () {
      const { captured } = yield* output;
      const { run } = setup({
        reply: () =>
          new Response(JSON.stringify(MOCK_USERS), { headers: { "x-request-id": "req_123" } }),
      });

      yield* run("/users", { include: true });

      expect(captured.err).toContain("HTTP 200");
      expect(captured.err).toContain("x-request-id: req_123");
      expect(captured.out).toContain(JSON.stringify(MOCK_USERS, null, 2));
    }),
  );

  it.effect("--include shows headers on error responses too", () =>
    Effect.gen(function* () {
      const { captured } = yield* output;
      const { run } = setup({
        reply: () =>
          new Response('{"error":"bad"}', { status: 400, headers: { "x-request-id": "req_err" } }),
      });

      const exit = yield* run("/users", { include: true });

      expect(exit).toEqual(Exit.succeed("failed"));
      expect(process.exitCode).toBe(1);
      expect(captured.err).toContain("HTTP 400");
      expect(captured.err).toContain("x-request-id: req_err");
    }),
  );

  // --- --dry-run option ---

  it.effect("--dry-run shows request without executing", () =>
    Effect.gen(function* () {
      const { captured } = yield* output;
      const { run, sent } = setup();

      yield* run("/users", { dryRun: true });

      expect(sent()).toHaveLength(0);
      expect(captured.err).toContain(`[dry-run] GET ${BAPI_URL}/v1/users`);
    }),
  );

  it.effect("--dry-run shows a method outside the common set upper-cased", () =>
    Effect.gen(function* () {
      const { captured } = yield* output;
      const { run, sent } = setup();

      const exit = yield* run("/users", { dryRun: true, method: "purge" });

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(sent()).toHaveLength(0);
      expect(captured.err).toContain(`[dry-run] PURGE ${BAPI_URL}/v1/users`);
    }),
  );

  it.effect("--dry-run shows body when present", () =>
    Effect.gen(function* () {
      const { captured } = yield* output;
      const { run } = setup();

      yield* run("/users", { dryRun: true, data: '{"email":"a@b.com"}' });

      expect(captured.out).toContain(JSON.stringify({ email: "a@b.com" }, null, 2));
    }),
  );

  it.effect("--dry-run rejects an invalid body too", () =>
    Effect.gen(function* () {
      yield* output;
      const { run } = setup();

      const exit = yield* run("/users", { dryRun: true, data: "{first_name:Alice}" });

      expect(cliFailureOf(exit).message).toContain("Invalid JSON in --data");
    }),
  );

  // --- secret key resolution ---

  it.effect("--secret-key overrides env var", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, sent } = setup();

      yield* run("/users", { secretKey: "sk_live_override" });

      expect(sent()[0]!.headers.authorization).toBe("Bearer sk_live_override");
    }),
  );

  it.effect("rejects a platform key passed as --secret-key", () =>
    Effect.gen(function* () {
      yield* output;
      const { run } = setup();

      const exit = yield* run("/users", { secretKey: "ak_test_wrong" });

      expect(cliFailureOf(exit).message).toContain("Expected a Secret key");
    }),
  );

  it.effect("uses --app to resolve a secret key without a linked profile", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, sent, platform } = setup({
        env: { ...NO_SECRET_KEY, CLERK_PLATFORM_API_KEY: "ak_test_platform" },
      });

      yield* run("/users", { app: "app_1" });

      expect(platform.requests[0]!.headers.authorization).toBe("Bearer ak_test_platform");
      expect(sent()[0]!.headers.authorization).toBe("Bearer sk_test_derived");
    }),
  );

  it.effect("uses the stored session to resolve a secret key for --app", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, sent, platform } = setup({
        env: NO_SECRET_KEY,
        keychain: { [SESSION_KEYCHAIN_KEY]: storedSession("oauth_token_123") },
      });

      yield* run("/users", { app: "app_1" });

      expect(platform.requests[0]!.headers.authorization).toBe("Bearer oauth_token_123");
      expect(sent()[0]!.headers.authorization).toBe("Bearer sk_test_derived");
    }),
  );

  it.effect("uses the linked profile's instance", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, sent } = setup({
        env: { ...NO_SECRET_KEY, CLERK_PLATFORM_API_KEY: "ak_test_platform" },
        profiles: { [API_CWD]: LINKED_PROFILE },
      });

      yield* run("/users");

      expect(sent()[0]!.headers.authorization).toBe("Bearer sk_test_derived");
    }),
  );

  it.effect("errors when no secret key available", () =>
    Effect.gen(function* () {
      yield* output;
      const { run } = setup({ env: NO_SECRET_KEY });

      const exit = yield* run("/users");

      expect(cliFailureOf(exit)).toMatchObject({ code: ERROR_CODE.NO_SECRET_KEY });
      expect(cliFailureOf(exit).message).toContain("No secret key found");
    }),
  );

  // --- --platform mode ---

  it.effect("--platform uses Platform API URL and key", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, sent } = setup({ env: { CLERK_PLATFORM_API_KEY: "ak_plat_key_123" } });

      yield* run("/v1/platform/applications", { platform: true });

      expect(sent()[0]!.url).toBe(`${PLAPI_URL}/v1/platform/applications`);
      expect(sent()[0]!.headers.authorization).toBe("Bearer ak_plat_key_123");
    }),
  );

  it.effect("--platform errors when not authenticated", () =>
    Effect.gen(function* () {
      yield* output;
      const { run } = setup();

      const exit = yield* run("/v1/platform/applications", { platform: true });

      expect(cliFailureOf(exit).message).toContain("Not authenticated");
    }),
  );

  it.effect("--platform --dry-run shows the Platform API URL", () =>
    Effect.gen(function* () {
      const { captured } = yield* output;
      const { run, sent } = setup();

      yield* run("/platform/applications", { platform: true, dryRun: true });

      expect(sent()).toHaveLength(0);
      expect(captured.err).toContain(`[dry-run] GET ${PLAPI_URL}/v1/platform/applications`);
    }),
  );

  // --- --fapi mode ---

  const fapiEnv = { ...NO_SECRET_KEY, CLERK_PLATFORM_API_KEY: "ak_test_platform" };

  it.effect("--fapi resolves the FAPI host from the publishable key and sends no auth header", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, sent } = setup({
        env: fapiEnv,
        reply: () => jsonResponse({ environment: "ok" }),
      });

      yield* run("/environment", { fapi: true, app: "app_1", instance: "dev" });

      const url = new URL(sent()[0]!.url);
      expect(url.origin).toBe(`https://${FAPI_HOST}`);
      expect(url.pathname).toBe("/v1/environment");
      expect(url.searchParams.get("_clerk_js_version")).not.toBeNull();
      expect(sent()[0]!.headers.authorization).toBeUndefined();
    }),
  );

  it.effect("--fapi on an instance without a publishable key fails as a malformed key", () =>
    Effect.gen(function* () {
      yield* output;
      const { instance_id, environment_type } = DEV_INSTANCE;
      const { run, sent } = setup({
        env: fapiEnv,
        apps: { app_1: [{ instance_id, environment_type }] },
      });

      const exit = yield* run("/environment", { fapi: true, app: "app_1", instance: "dev" });

      expect(cliFailureOf(exit)).toMatchObject({ code: ERROR_CODE.INVALID_KEY_FORMAT });
      expect(sent()).toHaveLength(0);
    }),
  );

  it.effect("--fapi resolves the linked profile's instance", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, sent } = setup({ env: fapiEnv, profiles: { [API_CWD]: LINKED_PROFILE } });

      yield* run("/environment", { fapi: true });

      expect(new URL(sent()[0]!.url).origin).toBe(`https://${FAPI_HOST}`);
    }),
  );

  it.effect.each([
    ["/environment", "/v1/environment"],
    ["/v1/environment", "/v1/environment"],
  ])("--fapi: %s resolves to the same FAPI path %s", ([input, expectedPath]) =>
    Effect.gen(function* () {
      yield* output;
      const { run, sent } = setup({ env: fapiEnv });

      yield* run(input!, { fapi: true, app: "app_1" });

      expect(new URL(sent()[0]!.url).pathname).toBe(expectedPath);
    }),
  );

  it.effect("--fapi cannot be combined with --platform", () =>
    Effect.gen(function* () {
      yield* output;
      const { run } = setup();

      const exit = yield* run("/environment", { fapi: true, platform: true });

      expect(cliFailureOf(exit).message).toContain("cannot be combined");
    }),
  );

  it.effect("--fapi prints API error response body to stdout and exits 1", () =>
    Effect.gen(function* () {
      const { captured } = yield* output;
      const errorBody = { errors: [{ message: "no environment", code: "not_found" }] };
      const { run } = setup({ env: fapiEnv, reply: () => jsonResponse(errorBody, 404) });

      const exit = yield* run("/environment", { fapi: true, app: "app_1" }, "human");

      expect(exit).toEqual(Exit.succeed("failed"));
      expect(process.exitCode).toBe(1);
      expect(captured.out).toContain(JSON.stringify(errorBody, null, 2));
    }),
  );

  it.effect("--fapi without --app and no linked project errors with NOT_LINKED guidance", () =>
    Effect.gen(function* () {
      yield* output;
      const { run } = setup({ env: NO_SECRET_KEY });

      const exit = yield* run("/environment", { fapi: true });

      const error = cliFailureOf(exit);
      expect(error.code).toBe(ERROR_CODE.NOT_LINKED);
      expect(error.exitCode).toBe(2);
      expect(error.message).toMatch(/clerk link|--app/);
    }),
  );

  it.effect("--fapi with an unknown instance names it", () =>
    Effect.gen(function* () {
      yield* output;
      const { run } = setup({ env: fapiEnv });

      const exit = yield* run("/environment", { fapi: true, app: "app_1", instance: "ins_other" });

      expect(cliFailureOf(exit)).toMatchObject({
        code: ERROR_CODE.INSTANCE_NOT_FOUND,
        message: "Instance ins_other not found in application.",
      });
    }),
  );

  it.effect("--fapi + --secret-key emits a warning that --secret-key is ignored", () =>
    Effect.gen(function* () {
      const { captured } = yield* output;
      const { run } = setup({ env: fapiEnv });

      yield* run("/environment", { fapi: true, app: "app_1", secretKey: "sk_test_ignored" });

      expect(captured.err).toMatch(/--secret-key is ignored/);
    }),
  );

  it.effect("--fapi + --dry-run does not make any network request", () =>
    Effect.gen(function* () {
      const { captured } = yield* output;
      const { run, platform } = setup();

      yield* run("/environment", { fapi: true, app: "app_1", dryRun: true });

      expect(platform.requests).toHaveLength(0);
      expect(captured.err).toContain("[dry-run] GET <fapi-host>/v1/environment");
    }),
  );

  // --- Error handling ---

  it.effect("prints API error response body to stdout and exits 1 in a failed frame", () =>
    Effect.gen(function* () {
      const { captured, ui } = yield* output;
      const errorBody = { errors: [{ message: "not found", code: "resource_not_found" }] };
      const { run } = setup({ reply: () => jsonResponse(errorBody, 404) });

      const exit = yield* run("/users/bad_id", {}, "human");

      expect(exit).toEqual(Exit.succeed("failed"));
      expect(process.exitCode).toBe(1);
      expect(captured.out).toContain(JSON.stringify(errorBody, null, 2));
      expect(ui.out).toContain("Failed");
      expect(ui.out).not.toContain("Done");
      // A structured Clerk error means the endpoint resolved; don't suggest searching.
      expect(captured.err).not.toContain("clerk api ls");
    }),
  );

  it.effect("a successful request closes the frame with Done", () =>
    Effect.gen(function* () {
      const { ui } = yield* output;
      const { run } = setup();

      yield* run("/users", {}, "human");

      expect(ui.out).toContain("Calling Clerk API");
      expect(ui.out).toContain("Done");
    }),
  );

  // --- 404 endpoint-search hint ---

  it.effect("suggests the endpoint search on an unstructured 404", () =>
    Effect.gen(function* () {
      const { captured } = yield* output;
      const { run } = setup({ reply: () => new Response("404 page not found", { status: 404 }) });

      yield* run("/organization_role", {}, "human");

      expect(process.exitCode).toBe(1);
      expect(captured.err).toContain("If the endpoint path was a guess");
      expect(captured.err).toContain("clerk api ls <keyword>");
      // Diagnostics on stderr only; stdout stays the raw response body for piping.
      expect(captured.out).not.toContain("clerk api ls");
      expect(captured.out).toContain("404 page not found");
    }),
  );

  it.effect("scopes the endpoint search hint to the platform catalog with --platform", () =>
    Effect.gen(function* () {
      const { captured } = yield* output;
      const { run } = setup({
        env: { CLERK_PLATFORM_API_KEY: "ak_plat_key_123" },
        reply: () => new Response("404 page not found", { status: 404 }),
      });

      yield* run("/v1/platform/bogus", { platform: true }, "human");

      expect(captured.err).toContain("clerk api ls <keyword> --platform");
    }),
  );

  it.effect("omits the endpoint search hint for FAPI, which has no catalog", () =>
    Effect.gen(function* () {
      const { captured } = yield* output;
      const { run } = setup({
        env: fapiEnv,
        reply: () => new Response("404 page not found", { status: 404 }),
      });

      yield* run("/bogus", { fapi: true, app: "app_1", instance: "dev" }, "human");

      expect(captured.err).not.toContain("clerk api ls");
    }),
  );

  // --- Confirmation ---

  it.effect("asks before a mutating request in human mode and sends it when confirmed", () =>
    Effect.gen(function* () {
      const { captured } = yield* output;
      const { run, sent, platform } = setup({ confirms: [true] });

      yield* run("/users", { method: "POST", data: '{"a":1}' }, "human");

      expect(platform.prompted).toEqual(["Proceed?"]);
      expect(captured.err).toContain("About to POST /users");
      expect(captured.err).toContain(JSON.stringify({ a: 1 }, null, 2));
      expect(sent()).toHaveLength(1);
    }),
  );

  it.effect("--yes skips the confirmation", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, platform } = setup();

      yield* run("/users", { method: "DELETE", yes: true }, "human");

      expect(platform.prompted).toEqual([]);
    }),
  );

  it.effect("agent mode sends a mutating request without asking, as --yes does", () =>
    Effect.gen(function* () {
      const { captured } = yield* output;
      const { run, sent, platform } = setup();

      yield* run("/users", { method: "POST", data: "{}" }, "agent");

      expect(platform.prompted).toEqual([]);
      expect(captured.err).not.toContain("About to POST /users");
      expect(sent()).toHaveLength(1);
    }),
  );

  it.effect("a declined confirmation aborts without a request and pauses the frame", () =>
    Effect.gen(function* () {
      const { ui } = yield* output;
      const { run, sent } = setup({ confirms: [false] });

      const exit = yield* run("/users", { method: "POST", data: "{}" }, "human");

      expect(toFailure(failureOf(exit))).toMatchObject({ kind: "abort" });
      expect(sent()).toHaveLength(0);
      expect(ui.out).toContain("Paused");
      expect(ui.out).toContain("Run this command again to continue.");
      expect(ui.out).not.toContain("Done");
    }),
  );

  // --- request body is parse-checked before it goes out ---

  it.effect("rejects invalid -d without making a request", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, sent } = setup();

      // What PowerShell before 7.3 leaves of -d '{"first_name":"Alice"}'.
      const exit = yield* run("/users", { data: "{first_name:Alice}" });

      expect(cliFailureOf(exit).message).toContain("Invalid JSON in --data");
      expect(cliFailureOf(exit).exitCode).toBe(2);
      expect(sent()).toHaveLength(0);
    }),
  );

  it.effect('rejects an explicit -d "" instead of sending a bodyless request', () =>
    Effect.gen(function* () {
      yield* output;
      const { run, sent } = setup();

      const exit = yield* run("/users", { data: "" });

      expect(cliFailureOf(exit).message).toBe("Invalid JSON in --data: the body is empty.");
      expect(sent()).toHaveLength(0);
    }),
  );

  it.effect("rejects an invalid --file body", () =>
    Effect.gen(function* () {
      yield* output;
      const { run } = setup({ files: { "/work/broken.json": '{"first_name":"Alice"' } });

      const exit = yield* run("/users", { file: "/work/broken.json" });

      expect(cliFailureOf(exit).message).toContain("Invalid JSON in --file /work/broken.json");
    }),
  );

  it.effect("rejects an invalid piped body", () =>
    Effect.gen(function* () {
      yield* output;
      const { run } = setup({ stdinIsTerminal: false, stdin: "not json at all" });

      const exit = yield* run("/users");

      expect(cliFailureOf(exit).message).toContain("Invalid JSON in the piped request body");
    }),
  );

  // CI jobs and cron have a non-TTY stdin with nothing on it; a plain GET must
  // still go out rather than be rejected as an empty body.
  it.effect("treats an empty non-TTY stdin as no body, not an empty one", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, sent } = setup({ stdinIsTerminal: false, stdin: "" });

      yield* run("/users");

      expect(sent()[0]!.method).toBe("GET");
      expect(sent()[0]!.body).toBe("");
    }),
  );

  it.effect("forwards a piped body untrimmed", () =>
    Effect.gen(function* () {
      yield* output;
      const raw = '{"first_name": "Alice"}\n';
      const { run, sent } = setup({ stdinIsTerminal: false, stdin: raw });

      yield* run("/users");

      expect(sent()[0]!.method).toBe("POST");
      expect(sent()[0]!.body).toBe(raw);
    }),
  );

  it.effect("forwards a valid body byte-for-byte", () =>
    Effect.gen(function* () {
      yield* output;
      const raw = '{"first_name":  "Alice", "n": 12345678901234567890}';
      const { run, sent } = setup();

      yield* run("/users", { data: raw });

      expect(sent()[0]!.body).toBe(raw);
    }),
  );

  it.effect("the suggested --file command repeats the caller's targeting flags", () =>
    Effect.gen(function* () {
      yield* output;
      // On Windows the `--file` form is the first suggestion (`json-body.test.ts`
      // pins each platform's order).
      yield* onPlatform("win32");
      const { run } = setup();

      const exit = yield* run("/environment", {
        fapi: true,
        app: "app_1",
        instance: "dev",
        method: "post",
        data: "{a:b}",
      });

      const error = cliFailureOf(exit);
      const commands = error.examples?.map((example) => example.command);
      expect(error.code).toBe(ERROR_CODE.INVALID_JSON_SHELL_QUOTING);
      expect(commands?.[0]).toBe(
        "clerk api --fapi /environment -X POST --app app_1 --instance dev --file body.json",
      );
      expect(commands?.join("\n")).not.toContain("sk_");
    }),
  );

  // The API error is caught here to put the raw body on stdout, so the throw
  // path never classifies it. What the event carries instead — per status,
  // since telemetry has neither the status nor the endpoint.
  describe("what telemetry records as the error code", () => {
    // Telemetry reads and writes the CLI config (machine id, notice flag) in
    // the per-file `CLERK_CONFIG_DIR` that `test/setup.ts` creates.
    const clerkBody = (code: string) => JSON.stringify({ errors: [{ code, message: "" }] });

    const recordedFor = (
      endpoint: string,
      reply: (request: RecordedRequest) => Response,
      options: ApiOptions = {},
      env: Record<string, string> = {},
    ) =>
      Effect.gen(function* () {
        const telemetry = yield* captureTelemetry("api");
        const exit = yield* setup({ reply, env }).run(endpoint, options);
        return { payload: yield* telemetry.payload(exit), exit };
      });

    it.effect("a Clerk error code in the response body", () =>
      Effect.gen(function* () {
        yield* output;
        const { payload } = yield* recordedFor(
          "/users/bad_id",
          () => new Response(clerkBody("resource_not_found"), { status: 404 }),
        );
        expect(payload.outcome).toBe("error");
        expect(payload.exit_code).toBe(1);
        expect(payload.error_code).toBe("resource_not_found");
      }),
    );

    it.effect.each([
      [429, "api_rate_limited"],
      [404, "api_not_found"],
      [400, "api_client_error"],
      [500, "api_error"],
    ] as const)("an uncoded %i is api-prefixed by status", ([status, expected]) =>
      Effect.gen(function* () {
        yield* output;
        const { payload } = yield* recordedFor(
          "/organization_role",
          () => new Response("<html>nope</html>", { status }),
        );
        expect(payload.outcome).toBe("error");
        expect(payload.exit_code).toBe(1);
        expect(payload.error_code).toBe(expected);
      }),
    );

    // `--fapi` only decides whether there is a catalog to suggest searching;
    // the status is the status.
    it.effect("--fapi makes no difference to an uncoded 404", () =>
      Effect.gen(function* () {
        const { captured } = yield* output;
        const { payload } = yield* recordedFor(
          "/bogus",
          () => new Response("404 page not found", { status: 404 }),
          { fapi: true, app: "app_1", instance: "dev" },
          fapiEnv,
        );
        expect(payload.error_code).toBe("api_not_found");
        expect(captured.err).not.toContain("clerk api ls");
      }),
    );

    it.effect("a rejected request is still a thrown unexpected_error", () =>
      Effect.gen(function* () {
        yield* output;
        const { payload, exit } = yield* recordedFor("/users", () => {
          throw new Error("socket hang up");
        });
        expect(Exit.isFailure(exit)).toBe(true);
        expect(payload.outcome).toBe("error");
        expect(payload.error_code).toBe("unexpected_error");
      }),
    );

    it.effect("a successful request is a success with no code", () =>
      Effect.gen(function* () {
        yield* output;
        const { payload } = yield* recordedFor("/users", () => jsonResponse(MOCK_USERS));
        expect(payload.outcome).toBe("success");
        expect(payload.exit_code).toBe(0);
        expect(payload.error_code).toBeNull();
      }),
    );

    // The printed output is the reason the error is caught locally; recording
    // it must not change a byte of it.
    it.effect(
      "--include on an error still prints the headers and body, with the code on the event",
      () =>
        Effect.gen(function* () {
          const { captured } = yield* output;
          const { payload } = yield* recordedFor(
            "/users",
            () =>
              new Response('{"error":"bad"}', {
                status: 400,
                headers: { "x-request-id": "req_err" },
              }),
            { include: true },
          );
          expect(captured.err).toContain("HTTP 400");
          expect(captured.err).toContain("x-request-id: req_err");
          expect(captured.out).toContain('"error": "bad"');
          expect(payload.error_code).toBe("api_client_error");
          expect(payload.exit_code).toBe(1);
        }),
    );
  });
});
