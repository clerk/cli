import { describe, expect, it } from "@effect/vitest";
import {
  captureLog,
  captureUi,
  forceMode,
  testMainLayer,
  withLogLevel,
} from "../../test/lib/effect.ts";
import { createHash } from "node:crypto";
import { Effect, Exit, Fiber, Option } from "effect";
import { TestClock } from "effect/testing";
import { fakeTelemetryCommand, frameClose } from "../../test/lib/stubs.ts";
import {
  fakePlatform,
  type FakePlatformOptions,
  jsonResponse,
  type ProcessResult,
  type RecordedRequest,
  SESSION_KEYCHAIN_KEY,
  type SpawnedCommand,
  storedSession,
  failureOf,
  isClaim,
  isRevoke,
  unansweredUntilAborted,
} from "../../test/lib/platform.ts";
import { AUTH_TIMEOUT_MS, DEFAULT_FIRST_APPLICATION_NAME } from "../../startup/constants.ts";
import { ERROR_CODE, EXIT_CODE, UserAbortError } from "../../startup/errors.ts";
import { UserAbortError as TaggedUserAbortError, toFailure } from "../../lib/errors.ts";
import type { TextOptions } from "../../lib/prompts.ts";
import { _resetInterruptState, beginInterrupt } from "../../startup/signals.ts";
import { intro, outro } from "../../startup/spinner.ts";
import {
  currentTelemetryStage,
  setTelemetryStage,
  startCommandTelemetry,
  type TelemetryStage,
} from "../../startup/telemetry.ts";
import { authLoginProgram, type LoginOptions, PASTE_REDIRECT_PROMPT } from "./login.ts";

/** The log output of a test, with ui output kept off the terminal. */
const logOutput = Effect.gen(function* () {
  yield* captureUi;
  return yield* captureLog;
});

const CONFIG_DIR = "/clerk";
const CONFIG_PATH = `${CONFIG_DIR}/config.json`;
const CREDENTIALS_PATH = `${CONFIG_DIR}/credentials`;
const OAUTH_BASE = "https://clerk.oauth.test";
const AUTHORIZE_URL = `${OAUTH_BASE}/oauth/authorize`;
const TOKEN_URL = `${OAUTH_BASE}/oauth/token`;
const USERINFO_URL = `${OAUTH_BASE}/oauth/userinfo`;
const APPLICATIONS_URL = "https://plapi.test/v1/platform/applications";

const ENV = {
  CLERK_CONFIG_DIR: CONFIG_DIR,
  CLERK_OAUTH_BASE_URL: OAUTH_BASE,
  CLERK_OAUTH_CLIENT_ID: "client_cli",
  CLERK_OAUTH_SCOPES: "profile email",
  CLERK_PLATFORM_API_URL: "https://plapi.test",
};

const SIGNED_IN_CONFIG = JSON.stringify({
  profiles: {},
  auth: { production: { userId: "user_old" } },
});

const TOKEN_RESPONSE = {
  access_token: "oat_new",
  token_type: "Bearer",
  expires_in: 3600,
  refresh_token: "ort_new",
};

const isPost = (url: string) => (request: RecordedRequest) =>
  request.method === "POST" && request.url === url;
const isTokenRequest = isPost(TOKEN_URL);
const isListApplications = (request: RecordedRequest) =>
  request.method === "GET" && request.url === APPLICATIONS_URL;
const isCreateApplication = isPost(APPLICATIONS_URL);
const isRefresh = (request: RecordedRequest) =>
  isTokenRequest(request) &&
  new URLSearchParams(request.body).get("grant_type") === "refresh_token";

/**
 * A stored session for `oat_old`, valid under `TestClock` unless overridden.
 */
const session = (fields: { refreshToken?: string; expiresAt?: number } = {}) =>
  JSON.stringify({
    accessToken: "oat_old",
    refreshToken: fields.refreshToken ?? "ort_test",
    expiresAt: fields.expiresAt ?? 3_600_000,
    tokenType: "Bearer",
  });

/**
 * The OAuth instance: mints `TOKEN_RESPONSE`, identifies each access token's
 * user, and accepts every revocation. The Platform API lists one existing
 * application, so first-application setup has nothing to create.
 */
function oauthServer(request: RecordedRequest): Response | undefined {
  if (isTokenRequest(request)) return jsonResponse(TOKEN_RESPONSE);
  if (isRevoke(request)) return new Response(null, { status: 200 });
  if (request.url === USERINFO_URL) {
    const user =
      request.headers.authorization === "Bearer oat_new"
        ? { sub: "user_new", email: "new@example.com" }
        : { sub: "user_old", email: "old@example.com" };
    return jsonResponse(user);
  }
  if (isListApplications(request)) {
    return jsonResponse([{ application_id: "app_existing", instances: [] }]);
  }
  return undefined;
}

/**
 * A browser that records the authorize URL it was asked to open. `git` is
 * answered as outside a repository.
 */
function browser(launch: ProcessResult = {}) {
  const seen: { url?: URL } = {};
  let opened!: (url: URL) => void;
  const launched = new Promise<URL>((resolve) => {
    opened = resolve;
  });
  const spawn = ({ command, args }: SpawnedCommand): ProcessResult => {
    if (command === "git") return { exitCode: 128 };
    // Every launcher is handed the URL, whether or not it is installed.
    seen.url ??= new URL(args.at(-1)!);
    opened(seen.url);
    return launch;
  };
  return { spawn, launched, seen };
}

/**
 * The project directory every login is run in, through `cwd`.
 */
const PROJECT = "/project";
const BREADCRUMB_PATH = `${PROJECT}/.clerk/keyless.json`;
const DEV_INSTANCE = {
  instance_id: "ins_dev_claimed",
  environment_type: "development",
  publishable_key: "pk_test_claimed",
};

const PROD_INSTANCE = {
  instance_id: "ins_prod_claimed",
  environment_type: "production",
  publishable_key: "pk_live_claimed",
};

const CLAIMED_APP = {
  application_id: "app_claimed",
  name: "bad-agent",
  instances: [DEV_INSTANCE],
};

interface Scenario extends FakePlatformOptions {
  readonly mode?: "human" | "agent";
  readonly options?: LoginOptions;
  readonly launch?: ProcessResult;
  /**
   * Start in a keyless project, and answer its claim with this response.
   */
  readonly claim?: () => Response;
  /**
   * What happens once the browser opened, given the authorize URL. Defaults
   * to the user approving, which redirects back with `code_1`.
   */
  readonly drive?: (
    authorize: URL,
    login: Fiber.Fiber<unknown, unknown>,
    platform: ReturnType<typeof fakePlatform>,
  ) => Effect.Effect<void>;
}

/**
 * Redirect the browser to the callback with `params`.
 */
const redirect = (
  authorize: URL,
  platform: ReturnType<typeof fakePlatform>,
  params: Record<string, string>,
) =>
  Effect.promise(async () => {
    const callback = new URL(authorize.searchParams.get("redirect_uri")!);
    for (const [key, value] of Object.entries(params)) callback.searchParams.set(key, value);
    return platform.deliver(new Request(callback.href));
  });

const approve: NonNullable<Scenario["drive"]> = (authorize, _, platform) =>
  Effect.asVoid(
    redirect(authorize, platform, { code: "code_1", state: authorize.searchParams.get("state")! }),
  );

/**
 * Run the login program over a fake platform. Once the browser opens, the
 * scenario's `drive` plays the user's part.
 */
const login = Effect.fn("login")(function* (scenario: Scenario = {}) {
  const {
    mode = "human",
    options,
    launch,
    claim,
    drive = approve,
    respond = oauthServer,
    files,
    ...platformOptions
  } = scenario;
  const opener = browser(launch);
  const platform = fakePlatform({
    env: ENV,
    // The paste-back prompt only appears on an interactive stdin. Off unless a
    // scenario asks, so the loopback is the only way the code arrives.
    stdinIsTerminal: false,
    files: {
      ...(claim && {
        [BREADCRUMB_PATH]: JSON.stringify({ claimToken: "claim_1", createdAt: "2026-10-15" }),
      }),
      ...files,
    },
    respond: (request) => (claim && isClaim(request) ? claim() : respond(request)),
    spawn: opener.spawn,
    ...platformOptions,
  });

  const exit = yield* Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(authLoginProgram({ cwd: PROJECT, ...options }));
    const authorize = yield* Effect.race(
      Effect.map(
        Effect.promise(() => opener.launched),
        (url) => Option.some(url),
      ),
      Effect.as(Fiber.await(fiber), Option.none<URL>()),
    );
    if (Option.isSome(authorize)) yield* drive(authorize.value, fiber, platform);
    return yield* Fiber.join(fiber);
  }).pipe(Effect.provide(testMainLayer(platform.layer, mode)), Effect.exit);

  return { exit, platform, authorizeUrl: opener.seen.url };
});

/**
 * What the global handler reports for a failed run.
 */
const reportedFailureOf = (exit: Exit.Exit<unknown, unknown>) => toFailure(failureOf(exit));

const tokenRequestOf = (platform: ReturnType<typeof fakePlatform>) => {
  const [request] = platform.requests.filter(isTokenRequest);
  return Object.fromEntries(new URLSearchParams(request?.body));
};

const readConfig = (platform: ReturnType<typeof fakePlatform>) =>
  JSON.parse(platform.files[CONFIG_PATH] ?? "null") as unknown;

describe("auth login (Effect)", () => {
  describe("a fresh login", () => {
    it.effect("signs in through the browser, stores the session, and records the account", () =>
      Effect.gen(function* () {
        const ui = yield* captureUi;
        const captured = yield* captureLog;
        const { exit, platform } = yield* login();

        expect(exit).toStrictEqual(Exit.succeed({ userId: "user_new", email: "new@example.com" }));
        expect(JSON.parse(platform.keychain[SESSION_KEYCHAIN_KEY]!)).toStrictEqual({
          accessToken: "oat_new",
          refreshToken: "ort_new",
          // The fake platform's TestClock starts at 0.
          expiresAt: 3_600_000,
          tokenType: "Bearer",
        });
        expect(readConfig(platform)).toStrictEqual({
          profiles: {},
          auth: { production: { userId: "user_new" } },
        });
        expect(captured.err).toContain("Logged in as new@example.com");
        expect(ui.out).toContain("Signing in");
        expect(frameClose(ui.out)).toBe("Next steps");
      }),
    );

    // OIDC only returns `email` under the `email` scope.
    it.effect("signs in when the userinfo response has no email", () =>
      Effect.gen(function* () {
        const captured = yield* logOutput;
        const { exit, platform } = yield* login({
          respond: (request) =>
            request.url === USERINFO_URL ? jsonResponse({ sub: "user_new" }) : oauthServer(request),
        });

        expect(exit).toStrictEqual(Exit.succeed({ userId: "user_new", email: undefined }));
        expect(readConfig(platform)).toStrictEqual({
          profiles: {},
          auth: { production: { userId: "user_new" } },
        });
        expect(captured.err).toContain("Logged in as user_new");
      }),
    );

    it.effect("prints the banner frame, the waiting message, and the next steps", () =>
      Effect.gen(function* () {
        const ui = yield* captureUi;
        const captured = yield* captureLog;
        yield* login();

        const output = ui.out + captured.err;
        expect(output).toContain("Signing in");
        expect(output).toContain("Waiting for authentication (timeout in 15m)...");
        expect(output).toContain("Run `clerk link` to connect");
      }),
    );

    it.effect("authorize URL includes clerk_client=cli so dashboard recognizes CLI sign-up", () =>
      Effect.gen(function* () {
        yield* logOutput;
        const { authorizeUrl } = yield* login();

        expect(authorizeUrl?.origin + authorizeUrl!.pathname).toBe(AUTHORIZE_URL);
        expect(authorizeUrl?.searchParams.get("clerk_client")).toBe("cli");
        expect(authorizeUrl?.searchParams.get("response_type")).toBe("code");
        expect(authorizeUrl?.searchParams.get("client_id")).toBe("client_cli");
        expect(authorizeUrl?.searchParams.get("scope")).toBe("profile email");
      }),
    );

    it.effect(
      "always prints the authorize URL as a manual fallback, even when the browser opens",
      () =>
        Effect.gen(function* () {
          const captured = yield* logOutput;
          const { authorizeUrl } = yield* login();

          expect(captured.err).toContain("If it doesn't open, use this URL");
          expect(captured.err).toContain(authorizeUrl!.toString());
          expect(captured.err).not.toContain("Could not open your browser automatically");
        }),
    );

    it.effect("warns when the browser cannot be opened, pointing at the printed URL", () =>
      Effect.gen(function* () {
        const captured = yield* logOutput;
        // No launcher is installed; the user opens the printed URL themselves.
        const { exit, authorizeUrl } = yield* login({ launch: { notFound: true } });

        expect(Exit.isSuccess(exit)).toBe(true);
        expect(captured.err).toContain(authorizeUrl!.toString());
        expect(captured.err).toContain("Could not open your browser automatically");
        expect(captured.err).toContain("(no-launcher)");
      }),
    );

    it.effect("calls first-application setup after a successful OAuth flow", () =>
      Effect.gen(function* () {
        yield* logOutput;
        const { platform } = yield* login({ options: { showNextSteps: false } });

        const listed = platform.requests.findIndex(isListApplications);
        expect(listed).toBeGreaterThan(platform.requests.findIndex(isTokenRequest));
        expect(platform.requests[listed]?.headers.authorization).toBe("Bearer oat_new");
      }),
    );

    it.effect("suppresses login's next steps when the caller asks", () =>
      Effect.gen(function* () {
        const ui = yield* captureUi;
        const captured = yield* captureLog;
        yield* login({ options: { showNextSteps: false } });

        const output = ui.out + captured.err;
        expect(output).toContain("Done");
        expect(output).not.toContain("Next steps");
      }),
    );

    it.effect("--verbose shows the oauth, auth-server, credentials, and config lines", () =>
      Effect.gen(function* () {
        const captured = yield* logOutput;
        yield* withLogLevel("debug");

        yield* login();

        expect(captured.err).toContain("auth-server: listening on 127.0.0.1:49152 for /callback");
        expect(captured.err).toContain(`oauth: POST ${TOKEN_URL}`);
        expect(captured.err).toContain(`oauth: GET ${USERINFO_URL}`);
        expect(captured.err).toContain(`config: writing ${CONFIG_PATH}`);
      }),
    );

    it.effect("a session stored by Session.persist keeps the encoding earlier versions read", () =>
      Effect.gen(function* () {
        yield* logOutput;
        const { platform } = yield* login();

        expect(JSON.parse(platform.keychain[SESSION_KEYCHAIN_KEY]!)).toStrictEqual({
          accessToken: "oat_new",
          refreshToken: "ort_new",
          expiresAt: 3_600_000,
          tokenType: "Bearer",
        });
      }),
    );
  });

  describe("first-application setup", () => {
    const FIRST_APP_WARNING =
      "Could not set up a default application. Run `clerk apps create` to create one.";

    /**
     * The Platform API answering the list with `listed` and the create with
     * `created`.
     */
    const platformApi =
      (listed: Response, created = jsonResponse({ application_id: "app_first" })) =>
      (request: RecordedRequest) => {
        if (isListApplications(request)) return listed;
        if (isCreateApplication(request)) return created;
        return oauthServer(request);
      };

    it.effect("creates the default application when the account has none", () =>
      Effect.gen(function* () {
        const captured = yield* logOutput;
        const { exit, platform } = yield* login({ respond: platformApi(jsonResponse([])) });

        expect(Exit.isSuccess(exit)).toBe(true);
        const creates = platform.requests.filter(isCreateApplication);
        expect(creates.map((request) => JSON.parse(request.body))).toStrictEqual([
          { name: DEFAULT_FIRST_APPLICATION_NAME, from_source: "cli" },
        ]);
        expect(captured.err).not.toContain(FIRST_APP_WARNING);
      }),
    );

    it.effect("creates nothing when the account already has applications", () =>
      Effect.gen(function* () {
        const captured = yield* logOutput;
        const { platform } = yield* login();

        expect(platform.requests.filter(isListApplications)).toHaveLength(1);
        expect(platform.requests.filter(isCreateApplication)).toHaveLength(0);
        expect(captured.err).not.toContain(FIRST_APP_WARNING);
      }),
    );

    it.effect.each<[string, Scenario["respond"]]>([
      ["listing", platformApi(new Response("down", { status: 503 }))],
      ["creating", platformApi(jsonResponse([]), new Response("down", { status: 503 }))],
    ])("warns without failing the login when %s fails", ([, respond]) =>
      Effect.gen(function* () {
        const captured = yield* logOutput;
        const { exit } = yield* login({ respond });

        expect(exit).toStrictEqual(Exit.succeed({ userId: "user_new", email: "new@example.com" }));
        expect(captured.err).toContain(FIRST_APP_WARNING);
        expect(captured.err).toContain("Logged in as new@example.com");
      }),
    );

    it.effect("a failed listing creates nothing", () =>
      Effect.gen(function* () {
        yield* logOutput;
        const { platform } = yield* login({
          respond: platformApi(new Response("down", { status: 503 })),
        });

        expect(platform.requests.filter(isCreateApplication)).toHaveLength(0);
      }),
    );

    it.effect("--verbose shows the ensure-first-app and plapi lines", () =>
      Effect.gen(function* () {
        const captured = yield* logOutput;
        yield* withLogLevel("debug");

        yield* login({ respond: platformApi(jsonResponse([])) });

        expect(captured.err).toContain(`plapi: GET ${APPLICATIONS_URL}`);
        expect(captured.err).toContain(`plapi: POST ${APPLICATIONS_URL}`);
        expect(captured.err).toContain("ensure-first-app: created app_first");
      }),
    );

    it.effect("--verbose says why nothing was created when applications exist", () =>
      Effect.gen(function* () {
        const captured = yield* logOutput;
        yield* withLogLevel("debug");

        yield* login();

        expect(captured.err).toContain("ensure-first-app: user has 1 application(s), skipping");
      }),
    );

    it.effect("--verbose explains a failure", () =>
      Effect.gen(function* () {
        const captured = yield* logOutput;
        yield* withLogLevel("debug");

        yield* login({ respond: platformApi(new Response("down", { status: 503 })) });

        expect(captured.err).toContain("ensure-first-app: failed (non-fatal): down");
      }),
    );
  });

  // Each pinned to the section it conforms to.
  describe("protocol conformance", () => {
    it.effect("RFC 7636 §4.5: the token request carries the code verifier", () =>
      Effect.gen(function* () {
        yield* logOutput;
        const { platform } = yield* login();

        expect(tokenRequestOf(platform)).toMatchObject({
          grant_type: "authorization_code",
          code: "code_1",
          code_verifier: expect.stringMatching(/^[A-Za-z0-9._~-]{43,128}$/),
        });
      }),
    );

    it.effect(
      "RFC 7636 §7.2, RFC 9700 §2.1.1: the challenge is S256 of the verifier, never plain",
      () =>
        Effect.gen(function* () {
          yield* logOutput;
          const { platform, authorizeUrl } = yield* login();

          const verifier = tokenRequestOf(platform).code_verifier!;
          expect(authorizeUrl?.searchParams.get("code_challenge_method")).toBe("S256");
          expect(authorizeUrl?.searchParams.get("code_challenge")).toBe(
            createHash("sha256").update(verifier).digest("base64url"),
          );
        }),
    );

    it.effect(
      "RFC 6749 §4.1.3: the token request's redirect_uri is identical to the authorize request's",
      () =>
        Effect.gen(function* () {
          yield* logOutput;
          const { platform, authorizeUrl } = yield* login();

          expect(tokenRequestOf(platform).redirect_uri).toBe(
            authorizeUrl!.searchParams.get("redirect_uri")!,
          );
        }),
    );

    it.effect("RFC 6749 §4.1.3: the token request sends client_id", () =>
      Effect.gen(function* () {
        yield* logOutput;
        const { platform } = yield* login();

        expect(tokenRequestOf(platform).client_id).toBe("client_cli");
      }),
    );

    it.effect("RFC 8252 §7.3: the redirect uses the loopback IP literal and the bound port", () =>
      Effect.gen(function* () {
        yield* logOutput;
        const { platform, authorizeUrl } = yield* login();

        expect(platform.servers).toMatchObject([{ hostname: "127.0.0.1", port: 49152 }]);
        expect(authorizeUrl?.searchParams.get("redirect_uri")).toBe(
          "http://127.0.0.1:49152/callback",
        );
      }),
    );

    it.effect("the code verifier never appears in output, --verbose included", () =>
      Effect.gen(function* () {
        const ui = yield* captureUi;
        const captured = yield* captureLog;
        yield* withLogLevel("debug");

        const { platform } = yield* login();

        const verifier = tokenRequestOf(platform).code_verifier!;
        expect(verifier).toBeTruthy();
        expect(captured.err + captured.out + ui.out).not.toContain(verifier);
      }),
    );
  });

  describe("when the browser flow fails", () => {
    it.effect("a mismatched state fails with the CSRF error and stops the server", () =>
      Effect.gen(function* () {
        const ui = yield* captureUi;
        yield* captureLog;
        const { exit, platform } = yield* login({
          drive: (authorize, _, platform) =>
            Effect.asVoid(redirect(authorize, platform, { code: "code_1", state: "forged" })),
        });

        expect(reportedFailureOf(exit)).toMatchObject({
          code: ERROR_CODE.OAUTH_STATE_MISMATCH,
          message: "Invalid state parameter. Possible CSRF attack.",
        });
        expect(platform.servers).toMatchObject([{ stopped: true }]);
        expect(platform.requests.filter(isTokenRequest)).toHaveLength(0);
        // The frame is left open for the error that follows.
        expect(ui.out).toContain("Signing in");
        expect(frameClose(ui.out)).toBeUndefined();
      }),
    );

    it.effect("a provider error fails with the provider's description", () =>
      Effect.gen(function* () {
        yield* logOutput;
        const { exit } = yield* login({
          drive: (authorize, _, platform) =>
            Effect.asVoid(
              redirect(authorize, platform, {
                error: "access_denied",
                error_description: "The user denied access",
                state: authorize.searchParams.get("state")!,
              }),
            ),
        });

        expect(reportedFailureOf(exit)).toMatchObject({
          code: ERROR_CODE.OAUTH_PROVIDER_ERROR,
          message: "OAuth error: The user denied access",
        });
      }),
    );

    it.effect("the wait times out on the Effect clock without real waiting", () =>
      Effect.gen(function* () {
        yield* logOutput;
        const { exit, platform } = yield* login({
          drive: () => TestClock.adjust(AUTH_TIMEOUT_MS),
        });

        expect(reportedFailureOf(exit)).toMatchObject({
          code: ERROR_CODE.AUTH_TIMEOUT,
          message: expect.stringContaining("Authentication timed out."),
        });
        expect(platform.servers).toMatchObject([{ stopped: true }]);
      }),
    );

    it.effect("a refused code exchange reads as a token exchange failure", () =>
      Effect.gen(function* () {
        yield* logOutput;
        const { exit } = yield* login({
          respond: (request) =>
            isTokenRequest(request)
              ? new Response('{"errors":[{"message":"invalid_grant"}]}', { status: 400 })
              : oauthServer(request),
        });

        const failure = reportedFailureOf(exit);
        expect(failure).toMatchObject({
          kind: "api",
          status: 400,
          context: "Token exchange failed",
        });
      }),
    );

    it.effect("a refused userinfo request reads as failing to fetch user info", () =>
      Effect.gen(function* () {
        yield* logOutput;
        const { exit } = yield* login({
          respond: (request) =>
            request.url === USERINFO_URL
              ? new Response("unauthorized", { status: 401 })
              : oauthServer(request),
        });

        expect(reportedFailureOf(exit)).toMatchObject({
          status: 401,
          context: "Failed to fetch user info",
        });
      }),
    );

    it.effect(
      "Ctrl-C while waiting leaves the frame open, stops the server, and keeps the stored session",
      () =>
        Effect.gen(function* () {
          const ui = yield* captureUi;
          yield* captureLog;
          const { exit, platform } = yield* login({
            // A stored session without a config account is not reused, so the
            // OAuth flow runs; it must survive being abandoned.
            keychain: { [SESSION_KEYCHAIN_KEY]: storedSession("oat_kept") },
            drive: (_, fiber) => Effect.asVoid(Fiber.interrupt(fiber)),
          });

          expect(Exit.hasInterrupts(exit)).toBe(true);
          expect(ui.out).toContain("Signing in");
          expect(frameClose(ui.out)).toBeUndefined();
          expect(platform.servers).toMatchObject([{ stopped: true }]);
          expect(platform.keychain).toStrictEqual({
            [SESSION_KEYCHAIN_KEY]: storedSession("oat_kept"),
          });
          expect(platform.requests).toHaveLength(0);
        }),
    );
  });

  describe("paste-back sign-in", () => {
    /**
     * Sign in on another device: the loopback never hears back, and the paste
     * prompt is answered with `paste` of the redirect the browser landed on.
     * Every question the prompt is asked with is kept in `asked`.
     */
    function pasting(paste: (redirectTo: URL) => string = (redirectTo) => redirectTo.href) {
      const asked: TextOptions[] = [];
      let opened!: (authorize: URL) => void;
      const authorize = new Promise<URL>((resolve) => {
        opened = resolve;
      });
      const scenario: Scenario = {
        stdinIsTerminal: true,
        drive: (url) =>
          Effect.sync(() => {
            opened(url);
          }),
        text: async (options) => {
          asked.push(options);
          const url = await authorize;
          const redirectTo = new URL(url.searchParams.get("redirect_uri")!);
          redirectTo.searchParams.set("code", "code_pasted");
          redirectTo.searchParams.set("state", url.searchParams.get("state")!);
          return paste(redirectTo);
        },
      };
      return { scenario, asked };
    }

    /**
     * A login whose paste prompt nobody types into, so the loopback redirect
     * wins. Resolves with the run, the validator login handed the prompt, the
     * state it checks against, and the prompt's abort signal.
     */
    const unpasted = Effect.fn("unpasted")(function* () {
      let signal: AbortSignal | undefined;
      const asked: TextOptions[] = [];
      const run = yield* login({
        stdinIsTerminal: true,
        text: async (options, aborted) => {
          asked.push(options);
          signal = aborted;
          return unansweredUntilAborted(aborted);
        },
      });
      return {
        ...run,
        validate: asked[0]!.validate!,
        state: run.authorizeUrl!.searchParams.get("state")!,
        signal,
      };
    });

    it.effect("signs in with a pasted redirect URL when the loopback never fires", () =>
      Effect.gen(function* () {
        yield* logOutput;
        const { scenario, asked } = pasting();

        const { exit, platform } = yield* login(scenario);

        expect(exit).toStrictEqual(Exit.succeed({ userId: "user_new", email: "new@example.com" }));
        expect(asked.map((options) => options.message)).toStrictEqual([PASTE_REDIRECT_PROMPT]);
        // The token request quotes the loopback redirect URI the authorize
        // request used, even though the code arrived by paste.
        const { redirect_uri, code } = tokenRequestOf(platform);
        expect(code).toBe("code_pasted");
        expect(redirect_uri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
        expect(platform.servers).toMatchObject([{ stopped: true }]);
      }),
    );

    // The race carries on after the paste wins; a loopback wait left open
    // would pin the human-wait counter, and every later Ctrl-C would report
    // a clean exit.
    it.effect("ends the loopback wait when the paste wins", () =>
      Effect.gen(function* () {
        yield* logOutput;
        yield* login(pasting().scenario);
        yield* Effect.addFinalizer(() => Effect.sync(_resetInterruptState));

        expect(beginInterrupt()).toBe(EXIT_CODE.SIGINT);
      }),
    );

    it.effect("closes the paste prompt when the loopback redirect wins", () =>
      Effect.gen(function* () {
        yield* logOutput;
        const { exit, platform, signal } = yield* unpasted();

        expect(Exit.isSuccess(exit)).toBe(true);
        expect(tokenRequestOf(platform).code).toBe("code_1");
        expect(signal?.aborted).toBe(true);
      }),
    );

    it.effect("fails the login when the pasted URL carries an OAuth error", () =>
      Effect.gen(function* () {
        yield* logOutput;
        const { scenario } = pasting((redirectTo) => {
          redirectTo.searchParams.delete("code");
          redirectTo.searchParams.set("error", "access_denied");
          redirectTo.searchParams.set("error_description", "User denied access");
          return redirectTo.href;
        });

        const { exit, platform } = yield* login(scenario);

        expect(reportedFailureOf(exit)).toMatchObject({
          code: ERROR_CODE.OAUTH_PROVIDER_ERROR,
          message: "OAuth error: User denied access",
        });
        expect(platform.requests.filter(isTokenRequest)).toHaveLength(0);
        expect(platform.servers).toMatchObject([{ stopped: true }]);
      }),
    );

    it.effect("cancelling the paste prompt abandons the login and stops the server", () =>
      Effect.gen(function* () {
        yield* logOutput;
        const { exit, platform } = yield* login({
          stdinIsTerminal: true,
          drive: () => Effect.void,
          text: () => Promise.reject(new UserAbortError()),
        });

        expect(Exit.findErrorOption(exit)).toStrictEqual(Option.some(new TaggedUserAbortError()));
        expect(platform.servers).toMatchObject([{ stopped: true }]);
        expect(platform.requests.filter(isTokenRequest)).toHaveLength(0);
      }),
    );

    it.effect("does not offer the paste prompt when stdin is not a terminal", () =>
      Effect.gen(function* () {
        yield* logOutput;
        const { exit, platform } = yield* login({ stdinIsTerminal: false });

        expect(Exit.isSuccess(exit)).toBe(true);
        expect(platform.prompted).not.toContain(PASTE_REDIRECT_PROMPT);
      }),
    );

    it.effect("does not offer the paste prompt in agent mode", () =>
      Effect.gen(function* () {
        yield* logOutput;
        const { exit, platform } = yield* login({ mode: "agent", stdinIsTerminal: true });

        expect(Exit.isSuccess(exit)).toBe(true);
        expect(platform.prompted).not.toContain(PASTE_REDIRECT_PROMPT);
      }),
    );

    it.effect("accepts a matching redirect URL", () =>
      Effect.gen(function* () {
        yield* logOutput;
        const { validate, state } = yield* unpasted();

        expect(validate(`http://127.0.0.1:54321/callback?code=c&state=${state}`)).toBeUndefined();
      }),
    );

    // A denied consent is a real answer, not a typo: let it through so the
    // login fails the same way it does on the loopback path.
    it.effect("lets a redirect carrying an OAuth error through to end the login", () =>
      Effect.gen(function* () {
        yield* logOutput;
        const { validate } = yield* unpasted();

        expect(validate("http://127.0.0.1:54321/callback?error=access_denied")).toBeUndefined();
      }),
    );

    it.effect.each<[string, (state: string) => string, string]>([
      ["not a URL", () => "code_pasted", "full URL"],
      [
        "a redirect from another sign-in attempt",
        () => "http://127.0.0.1:54321/callback?code=c&state=other",
        "different sign-in attempt",
      ],
      [
        "a URL without a code",
        (state: string) => `http://127.0.0.1:54321/callback?state=${state}`,
        "no authorization code",
      ],
    ])("re-prompts on %s", ([_label, input, message]) =>
      Effect.gen(function* () {
        yield* logOutput;
        const { validate, state } = yield* unpasted();

        expect(validate(input(state))).toContain(message);
      }),
    );
  });

  describe("telemetry stages", () => {
    // Each test starts a run, so the stage read afterwards is the one its event would carry.
    const telemetryRun = Effect.sync(() =>
      startCommandTelemetry(fakeTelemetryCommand("auth login")),
    );

    it.effect("a completed login waits at awaiting_callback and ends at done", () =>
      Effect.gen(function* () {
        yield* logOutput;
        yield* telemetryRun;
        const waitingAt: Array<TelemetryStage | null> = [];

        yield* login({
          drive: (authorize, fiber, platform) => {
            waitingAt.push(currentTelemetryStage());
            return approve(authorize, fiber, platform);
          },
        });

        expect(waitingAt).toStrictEqual(["awaiting_callback"]);
        expect(currentTelemetryStage()).toBe("done");
      }),
    );

    // The browser wait is where the flow is known to lose people; a run that
    // stops there must be attributable to that step and no other.
    it.effect("a login abandoned during the browser wait stops at awaiting_callback", () =>
      Effect.gen(function* () {
        yield* logOutput;
        yield* telemetryRun;
        yield* login({ drive: (_, fiber) => Effect.asVoid(Fiber.interrupt(fiber)) });

        expect(currentTelemetryStage()).toBe("awaiting_callback");
      }),
    );

    it.effect("a failure exchanging the code stops at token_exchange", () =>
      Effect.gen(function* () {
        yield* logOutput;
        yield* telemetryRun;
        yield* login({
          respond: (request) =>
            isTokenRequest(request) ? new Response("down", { status: 503 }) : oauthServer(request),
        });

        expect(currentTelemetryStage()).toBe("token_exchange");
      }),
    );

    it.effect("a failure persisting the token stops at store", () =>
      Effect.gen(function* () {
        yield* logOutput;
        yield* telemetryRun;
        const { exit } = yield* login({
          // No keychain, and the credentials file cannot be written either.
          keychainUnavailable: true,
          unwritable: [`${CONFIG_DIR}/credentials`],
        });

        expect(reportedFailureOf(exit)?.message).toContain("PermissionDenied");
        expect(currentTelemetryStage()).toBe("store");
      }),
    );

    // `init` and `link` invoke login mid-flow; a clean return must hand the
    // caller's stage back instead of leaving the outer command at "done".
    it.effect("a nested login hands the caller's stage back on success", () =>
      Effect.gen(function* () {
        yield* logOutput;
        yield* telemetryRun;
        setTelemetryStage("link");

        yield* login({ options: { showNextSteps: false } });

        expect(currentTelemetryStage()).toBe("link");
      }),
    );

    it.effect("a nested login that fails keeps its own stage", () =>
      Effect.gen(function* () {
        yield* logOutput;
        yield* telemetryRun;
        setTelemetryStage("link");

        yield* login({ drive: () => TestClock.adjust(AUTH_TIMEOUT_MS) });

        expect(currentTelemetryStage()).toBe("awaiting_callback");
      }),
    );
  });

  it.effect("a login inside an open frame draws its own frame nested in it, as main did", () =>
    Effect.gen(function* () {
      const ui = yield* captureUi;
      const captured = yield* captureLog;
      yield* forceMode("human");
      intro("Linking");
      yield* login({ options: { showNextSteps: false } }).pipe(
        // The login's own service graph resets the forced mode when it closes,
        // so the outer frame closes in human mode again, as the caller's would.
        Effect.ensuring(
          Effect.scoped(
            Effect.andThen(
              forceMode("human"),
              Effect.promise(() => outro()),
            ),
          ),
        ),
      );

      const out = Bun.stripANSI(ui.out);
      expect(out.match(/^┌ {2}.*$/gm)).toStrictEqual(["┌  Linking", "┌  Signing in"]);
      expect(out.match(/^└ {2}.*$/gm)).toStrictEqual(["└  Done", "└  Done"]);
      expect(captured.err).toContain("Logged in as new@example.com");
    }),
  );

  describe("after signing in", () => {
    const claimed = (app: unknown) => () => jsonResponse(app);
    const refused =
      (status: number, body = "") =>
      () =>
        new Response(body, { status });
    const managedWorkspace = (longMessage?: string) =>
      refused(
        403,
        JSON.stringify({
          errors: [
            {
              code: "accountless_application_managed_workspace",
              message: "managed",
              ...(longMessage && { long_message: longMessage }),
            },
          ],
        }),
      );

    /**
     * The OAuth instance, plus PLAPI serving the claimed app's keys to the
     * env pull that follows a claim.
     */
    const withClaimedKeys = (request: RecordedRequest) =>
      request.url.startsWith(`${APPLICATIONS_URL}/app_claimed?`)
        ? jsonResponse({
            ...CLAIMED_APP,
            instances: [{ ...DEV_INSTANCE, secret_key: "sk_test_claimed" }],
          })
        : oauthServer(request);

    /** The log output, with the next steps drawn in the frame and logged after it. */
    const withNextSteps = Effect.gen(function* () {
      const ui = yield* captureUi;
      const captured = yield* captureLog;
      return { captured, nextSteps: () => ui.out + captured.err };
    });

    it.effect("claims the keyless app, links it, and pulls its env vars", () =>
      Effect.gen(function* () {
        const { captured, nextSteps } = yield* withNextSteps;
        const { exit, platform } = yield* login({
          claim: claimed(CLAIMED_APP),
          respond: withClaimedKeys,
        });

        expect(Exit.isSuccess(exit)).toBe(true);
        const [claim] = platform.requests.filter(isClaim);
        expect(claim?.headers.authorization).toBe("Bearer oat_new");
        expect(JSON.parse(claim!.body)).toMatchObject({ token: "claim_1" });
        expect(platform.files[BREADCRUMB_PATH]).toBeUndefined();
        expect(readConfig(platform)).toMatchObject({
          profiles: { [PROJECT]: { appId: "app_claimed", appName: "bad-agent" } },
        });
        expect(platform.files[`${PROJECT}/.env.local`]).toContain(
          "CLERK_SECRET_KEY=sk_test_claimed",
        );
        expect(captured.err).toContain("Claimed and linked application: `bad-agent`");
        expect(nextSteps()).toContain("Run `clerk doctor` to verify your setup");
        expect(nextSteps()).not.toContain("Run `clerk env pull` to refresh");
      }),
    );

    it.effect("the env pull draws its own frame nested in the sign-in frame", () =>
      Effect.gen(function* () {
        const ui = yield* captureUi;
        yield* captureLog;
        yield* login({ claim: claimed(CLAIMED_APP), respond: withClaimedKeys });

        const out = Bun.stripANSI(ui.out);
        expect(out.match(/^┌ {2}.*$/gm)).toStrictEqual([
          "┌  Signing in",
          "┌  Pulling environment variables",
        ]);
        expect(out.match(/^└ {2}.*$/gm)).toStrictEqual(["└  Done", "└  Next steps"]);
      }),
    );

    it.effect("claims in the cwd it is given, not the process's working directory", () =>
      Effect.gen(function* () {
        const { nextSteps } = yield* withNextSteps;
        const { platform } = yield* login({
          files: {
            [`${process.cwd()}/.clerk/keyless.json`]: JSON.stringify({
              claimToken: "claim_elsewhere",
              createdAt: "2026-10-15",
            }),
          },
        });

        expect(platform.requests.filter(isClaim)).toEqual([]);
        expect(nextSteps()).toContain("Run `clerk link` to connect");
      }),
    );

    it.effect("prints where the claimed app now lives in the Dashboard", () =>
      Effect.gen(function* () {
        const captured = yield* logOutput;
        yield* login({ claim: claimed(CLAIMED_APP) });

        expect(captured.err).toContain("Claimed and linked application: `bad-agent`");
        expect(captured.err).toMatch(
          /Your app now lives in your Clerk account:\n[^\n]*? {2}https:\/\/dashboard\.clerk\.com\/apps\/app_claimed\/instances\/ins_dev_claimed/,
        );
      }),
    );

    it.effect("links to the development instance even when production is listed first", () =>
      Effect.gen(function* () {
        const captured = yield* logOutput;
        yield* login({
          claim: claimed({ ...CLAIMED_APP, instances: [PROD_INSTANCE, DEV_INSTANCE] }),
        });

        expect(captured.err).toContain(
          "https://dashboard.clerk.com/apps/app_claimed/instances/ins_dev_claimed",
        );
        expect(captured.err).not.toContain("ins_prod_claimed");
      }),
    );

    it.effect(
      "a claim response without instances says the folder wasn't linked, points at clerk link, and does not fail",
      () =>
        Effect.gen(function* () {
          const { captured, nextSteps } = yield* withNextSteps;
          const { exit } = yield* login({
            // Deliberately shaped like API JSON that dropped the array.
            claim: claimed({ application_id: "app_claimed", name: "bad-agent" }),
          });

          expect(Exit.isSuccess(exit)).toBe(true);
          expect(captured.err).toContain("Claimed application: `bad-agent`");
          expect(captured.err).not.toContain("Claimed and linked application");
          expect(captured.err).not.toContain("Your app now lives");
          expect(captured.err).toContain(
            "This folder wasn't linked: the application has no development instance. Run `clerk link` to finish setup.",
          );
          expect(nextSteps()).toContain("Run `clerk link` to connect your Clerk application");
        }),
    );

    it.effect("a failed env pull still signs in, with the reason under --verbose", () =>
      Effect.gen(function* () {
        const { captured, nextSteps } = yield* withNextSteps;
        yield* withLogLevel("debug");

        const { exit } = yield* login({ claim: claimed(CLAIMED_APP) });

        expect(Exit.isSuccess(exit)).toBe(true);
        expect(captured.err).toContain("Auto env pull failed: ");
        expect(nextSteps()).toContain("Run `clerk env pull` to refresh your environment variables");
      }),
    );

    it.effect.each<[string, () => Response, string, string]>([
      [
        "an invalid claim token",
        refused(404, "Not Found"),
        "Claim token is no longer valid - the application may have been claimed from the dashboard.",
        "Run `clerk link` to connect your Clerk application",
      ],
      [
        "no active organization",
        refused(403, "Forbidden"),
        "Unable to claim - your account does not have an active organization.",
        "Run `clerk link` to connect your Clerk application",
      ],
      [
        "a transient failure",
        refused(500, "Internal Server Error"),
        "Couldn't claim the application `clerk init` created because of a temporary error. " +
          "Rerun `clerk link` to retry, or run `clerk link --app <app_id>` to link a different application.",
        "Run `clerk auth login` again to retry auto-claim",
      ],
    ])("%s warns and closes with matching next steps", ([, claim, warning, step]) =>
      Effect.gen(function* () {
        const { captured, nextSteps } = yield* withNextSteps;
        const { exit } = yield* login({ claim });

        expect(Exit.isSuccess(exit)).toBe(true);
        expect(captured.err).toContain(warning);
        expect(nextSteps()).toContain(step);
      }),
    );

    it.effect(
      "explains a managed-workspace claim rejection with the provider named by the API",
      () =>
        Effect.gen(function* () {
          const { captured, nextSteps } = yield* withNextSteps;
          yield* login({
            claim: managedWorkspace(
              "The target application cannot be claimed into the current workspace. Select a different workspace and try again.",
            ),
          });

          expect(captured.err).toContain(
            "Unable to claim - The target application cannot be claimed into the current workspace. Select a different workspace and try again.",
          );
          expect(nextSteps()).toContain("Select a different workspace in the Clerk Dashboard");
        }),
    );

    it.effect(
      "falls back to a generic provider when the managed-workspace rejection has no long message",
      () =>
        Effect.gen(function* () {
          const captured = yield* logOutput;
          yield* login({ claim: managedWorkspace() });

          expect(captured.err).toContain(
            "Unable to claim - this workspace is managed by an integration provider.",
          );
        }),
    );

    const FOREIGN_KEY = {
      [`${PROJECT}/.env.local`]: "CLERK_PUBLISHABLE_KEY=pk_test_other\n",
    };
    const MISMATCH_ADVICE =
      "Run `clerk link --app <app_id>` with the application this folder should use";

    it.effect(
      "warns, links nothing, and exits 0 when the folder's key belongs to another app",
      () =>
        Effect.gen(function* () {
          const { captured, nextSteps } = yield* withNextSteps;
          const { exit, platform } = yield* login({
            claim: claimed(CLAIMED_APP),
            files: FOREIGN_KEY,
            options: { checkClaimKeys: true },
          });

          expect(Exit.isSuccess(exit)).toBe(true);
          expect(captured.err).toContain(
            "Claimed application `bad-agent` (app_claimed) into your account, but .env.local holds a publishable key for a different application, " +
              "so this folder wasn't linked and its keys weren't changed. " +
              "Run `clerk link --app <app_id>` with the application this folder should use.",
          );
          expect(captured.err).not.toContain("Claimed and linked application");
          // The next step repeats the warning's advice: if a person ran a bare `clerk link`, picked the
          // claimed app in the picker and then ran `clerk env pull`, its keys would overwrite the other app's.
          expect(nextSteps().split(MISMATCH_ADVICE).length - 1).toBe(2);
          expect(nextSteps()).not.toContain("Run `clerk link` to connect your Clerk application");
          expect(nextSteps()).not.toContain("clerk env pull");
          expect(readConfig(platform)).toMatchObject({ profiles: {} });
          expect(platform.files[`${PROJECT}/.env.local`]).toBe(
            "CLERK_PUBLISHABLE_KEY=pk_test_other\n",
          );
        }),
    );

    it.effect("clerk init's sign-in call claims without the key check", () =>
      Effect.gen(function* () {
        const captured = yield* logOutput;
        const { platform } = yield* login({
          claim: claimed(CLAIMED_APP),
          files: FOREIGN_KEY,
          options: { showNextSteps: false },
        });

        expect(captured.err).toContain("Claimed and linked application: `bad-agent`");
        expect(readConfig(platform)).toMatchObject({
          profiles: { [PROJECT]: { appId: "app_claimed" } },
        });
      }),
    );

    it.effect("a claim that didn't link the folder says so and points at clerk link", () =>
      Effect.gen(function* () {
        const { captured, nextSteps } = yield* withNextSteps;
        const { exit } = yield* login({
          claim: claimed({ ...CLAIMED_APP, instances: [PROD_INSTANCE] }),
        });

        expect(Exit.isSuccess(exit)).toBe(true);
        expect(captured.err).toContain("Claimed application: `bad-agent`");
        expect(captured.err).not.toContain("Claimed and linked application");
        expect(captured.err).toContain(
          "This folder wasn't linked: the application has no development instance. Run `clerk link` to finish setup.",
        );
        expect(nextSteps()).toContain("Run `clerk link` to connect your Clerk application");
      }),
    );

    it.effect("claim: false signs in without claiming, for clerk link to claim itself", () =>
      Effect.gen(function* () {
        const captured = yield* logOutput;
        const { platform } = yield* login({
          claim: claimed(CLAIMED_APP),
          options: { showNextSteps: false, claim: false },
        });

        expect(platform.requests.filter(isClaim)).toStrictEqual([]);
        expect(platform.files[BREADCRUMB_PATH]).toBeDefined();
        expect(captured.err).not.toContain("Claimed and linked application");
      }),
    );

    it.effect(
      "a temporary claim failure gives the same advice as clerk link, and the --app next step",
      () =>
        Effect.gen(function* () {
          const { captured, nextSteps } = yield* withNextSteps;
          yield* login({ claim: refused(503, "Service Unavailable") });

          expect(captured.err).toContain(
            "Couldn't claim the application `clerk init` created because of a temporary error. " +
              "Rerun `clerk link` to retry, or run `clerk link --app <app_id>` to link a different application.",
          );
          expect(captured.err).not.toContain("retried on your next `clerk auth login`");
          expect(nextSteps()).toContain("Run `clerk auth login` again to retry auto-claim");
          expect(nextSteps()).toContain(
            "Run `clerk link --app <app_id>` to link a different application",
          );
          expect(nextSteps()).not.toContain(
            "Run `clerk link` to connect your application manually",
          );
        }),
    );

    it.effect(
      "a 4xx claim failure says Clerk rejected the claim, and the next steps offer no retry",
      () =>
        Effect.gen(function* () {
          const { captured, nextSteps } = yield* withNextSteps;
          yield* login({
            claim: refused(
              400,
              JSON.stringify({
                errors: [{ code: "form_param_invalid", message: "Invalid claim token" }],
              }),
            ),
          });

          expect(captured.err).toContain(
            "Clerk rejected the claim of the application `clerk init` created. " +
              "Run `clerk link --app <app_id>` with the application this folder should use. " +
              "Clerk's reason (400): Invalid claim token",
          );
          expect(captured.err).not.toContain("temporary error");
          // The next step; the warning above words the --app advice differently.
          expect(nextSteps()).toContain(
            "Run `clerk link --app <app_id>` to link a different application",
          );
          expect(nextSteps()).not.toContain("Run `clerk auth login` again to retry auto-claim");
        }),
    );

    it.effect(
      "a 401 claim failure says to sign in again, with no --app advice in the warning or next steps",
      () =>
        Effect.gen(function* () {
          const { captured, nextSteps } = yield* withNextSteps;
          yield* login({ claim: refused(401, "Unauthorized") });

          expect(captured.err).toContain(
            "Clerk rejected the saved sign-in while claiming the application `clerk init` created. " +
              "Run `clerk auth login` to sign in again, then rerun `clerk link`.",
          );
          expect(nextSteps()).toContain("Run `clerk auth login` to sign in again");
          expect(nextSteps()).not.toContain("--app");
        }),
    );

    it.effect(
      "a 401 with CLERK_PLATFORM_API_KEY set says to fix or unset the key, not to sign in",
      () =>
        Effect.gen(function* () {
          const { captured, nextSteps } = yield* withNextSteps;
          yield* login({
            claim: refused(401, "Unauthorized"),
            env: { ...ENV, CLERK_PLATFORM_API_KEY: "ak_test" },
          });

          expect(captured.err).toContain(
            "Clerk rejected `CLERK_PLATFORM_API_KEY` while claiming the application `clerk init` created. " +
              "Fix or unset it, then rerun `clerk link`.",
          );
          expect(nextSteps()).toContain(
            "Fix or unset `CLERK_PLATFORM_API_KEY`, then run `clerk link` to claim the application",
          );
          expect(nextSteps()).not.toContain("sign in again");
        }),
    );

    it.effect(
      "a CLI error with CLERK_PLATFORM_API_KEY set warns with its own message, and the next step is the key",
      () =>
        Effect.gen(function* () {
          const { captured, nextSteps } = yield* withNextSteps;
          const { platform } = yield* login({
            claim: claimed(CLAIMED_APP),
            env: { ...ENV, CLERK_PLATFORM_API_KEY: "sk_test_wrong_kind" },
          });

          expect(platform.requests.filter(isClaim)).toStrictEqual([]);
          expect(captured.err).toContain("sk_");
          expect(captured.err).not.toContain("temporary error");
          expect(nextSteps()).not.toContain("Run `clerk auth login` again to retry auto-claim");
          expect(nextSteps()).toContain(
            "Fix or unset `CLERK_PLATFORM_API_KEY`, then run `clerk link` to claim the application",
          );
          expect(nextSteps()).not.toContain("clerk link --app");
        }),
    );

    /**
     * The OAuth instance minting a session that has already expired, so the
     * first Platform API request after sign-in refreshes it and gets
     * `refreshed` back.
     */
    const expiringSession =
      (refreshed: () => Response) =>
      (request: RecordedRequest): Response | undefined => {
        if (isRefresh(request)) return refreshed();
        if (isTokenRequest(request)) return jsonResponse({ ...TOKEN_RESPONSE, expires_in: 0 });
        return oauthServer(request);
      };

    it.effect(
      "a CLI error without CLERK_PLATFORM_API_KEY set shows no next steps beyond its message",
      () =>
        Effect.gen(function* () {
          const { captured, nextSteps } = yield* withNextSteps;
          const { platform } = yield* login({
            claim: claimed(CLAIMED_APP),
            respond: expiringSession(() =>
              jsonResponse({
                access_token: "oat_refreshed",
                token_type: "Bearer",
                expires_in: 3600,
              }),
            ),
          });

          expect(platform.requests.filter(isClaim)).toStrictEqual([]);
          expect(captured.err).toContain(
            "Authentication response did not include a refresh token. Run `clerk auth login` to re-authenticate",
          );
          expect(captured.err).not.toContain("temporary error");
          expect(nextSteps()).not.toContain("Next steps");
          expect(nextSteps()).not.toContain("clerk link --app");
        }),
    );

    it.effect("an expired session during the claim gives the sign-in advice", () =>
      Effect.gen(function* () {
        const { captured, nextSteps } = yield* withNextSteps;
        const { platform } = yield* login({
          claim: claimed(CLAIMED_APP),
          // A refused refresh reads as an expired session.
          respond: expiringSession(() => jsonResponse({ error: "invalid_client" }, 401)),
        });

        expect(platform.requests.filter(isClaim)).toStrictEqual([]);
        expect(captured.err).toContain(
          "Run `clerk auth login` to sign in again, then rerun `clerk link`.",
        );
        expect(captured.err).not.toContain("temporary error");
        expect(nextSteps()).toContain("Run `clerk auth login` to sign in again");
      }),
    );

    it.effect("an unreadable credentials file during the claim gives the temporary advice", () =>
      Effect.gen(function* () {
        const { captured, nextSteps } = yield* withNextSteps;
        // The keychain refuses the new session, so it lands in a credentials file the claim can't read.
        const { platform } = yield* login({
          claim: claimed(CLAIMED_APP),
          keychainUnavailable: true,
          unreadable: [CREDENTIALS_PATH],
        });

        expect(platform.requests.filter(isClaim)).toStrictEqual([]);
        expect(captured.err).toContain(
          "Couldn't claim the application `clerk init` created because of a temporary error.",
        );
        expect(nextSteps()).toContain("Run `clerk auth login` again to retry auto-claim");
      }),
    );

    it.effect.each<[string, { appName?: string }, string]>([
      ["with name and id", { appName: "My App" }, "Linked to `My App` (app_abc123)"],
      ["with only an id", {}, "Linked to `app_abc123`"],
    ])("shows the linked app %s in the next steps", ([, extra, expected]) =>
      Effect.gen(function* () {
        const captured = yield* logOutput;
        yield* login({
          files: {
            [CONFIG_PATH]: JSON.stringify({
              profiles: {
                [PROJECT]: {
                  workspaceId: "ws_123",
                  appId: "app_abc123",
                  instances: { development: "ins_dev" },
                  ...extra,
                },
              },
            }),
          },
        });

        expect(captured.err).toContain(expected);
      }),
    );

    it.effect("shows the default next steps when not linked", () =>
      Effect.gen(function* () {
        const captured = yield* logOutput;
        yield* login();

        expect(captured.err).not.toContain("Linked to");
      }),
    );
  });

  describe("with a stored session", () => {
    const signedIn = {
      files: { [CONFIG_PATH]: SIGNED_IN_CONFIG },
      keychain: { [SESSION_KEYCHAIN_KEY]: storedSession("oat_old") },
    };

    it.effect("in agent mode, returns early without prompting or signing in again", () =>
      Effect.gen(function* () {
        const captured = yield* logOutput;
        const { exit, platform } = yield* login({ ...signedIn, mode: "agent" });

        expect(exit).toStrictEqual(Exit.succeed({ userId: "user_old", email: "old@example.com" }));
        expect(captured.err).toContain("Logged in as old@example.com");
        expect(platform.prompted).toStrictEqual([]);
        expect(platform.servers).toStrictEqual([]);
        expect(platform.requests.filter(isRevoke)).toStrictEqual([]);
      }),
    );

    it.effect("in agent mode, the early return still claims a keyless app", () =>
      Effect.gen(function* () {
        const captured = yield* logOutput;
        const { exit, platform } = yield* login({
          ...signedIn,
          mode: "agent",
          claim: () => jsonResponse(CLAIMED_APP),
        });

        expect(Exit.isSuccess(exit)).toBe(true);
        const [claim] = platform.requests.filter(isClaim);
        expect(claim?.headers.authorization).toBe("Bearer oat_old");
        expect(captured.err).toContain("Claimed and linked application: `bad-agent`");
      }),
    );

    it.effect(
      "in agent mode, checkClaimKeys turns the key check on, as the clerk auth login command does",
      () =>
        Effect.gen(function* () {
          const captured = yield* logOutput;
          const { platform } = yield* login({
            ...signedIn,
            mode: "agent",
            claim: () => jsonResponse(CLAIMED_APP),
            files: {
              ...signedIn.files,
              [`${PROJECT}/.env.local`]: "CLERK_PUBLISHABLE_KEY=pk_test_other\n",
            },
            options: { checkClaimKeys: true },
          });

          expect(platform.requests.filter(isClaim)).toHaveLength(1);
          expect(captured.err).toContain("holds a publishable key for a different application");
          expect(readConfig(platform)).toMatchObject({ profiles: {} });
        }),
    );

    it.effect("claim: false also skips the claim when an agent reuses a session", () =>
      Effect.gen(function* () {
        yield* logOutput;
        const { platform } = yield* login({
          ...signedIn,
          mode: "agent",
          claim: () => jsonResponse(CLAIMED_APP),
          options: { claim: false },
        });

        expect(platform.requests.filter(isClaim)).toStrictEqual([]);
        expect(platform.files[BREADCRUMB_PATH]).toBeDefined();
      }),
    );

    it.effect("skips first-application setup on session reuse", () =>
      Effect.gen(function* () {
        yield* logOutput;
        const { platform } = yield* login({ ...signedIn, mode: "agent" });

        expect(platform.requests.filter(isListApplications)).toHaveLength(0);
        expect(platform.requests.filter(isCreateApplication)).toHaveLength(0);
      }),
    );

    it.effect("in human mode, accepting the re-auth prompt signs in again", () =>
      Effect.gen(function* () {
        const captured = yield* logOutput;
        const { exit, platform } = yield* login({ ...signedIn, confirms: [true] });

        expect(exit).toStrictEqual(Exit.succeed({ userId: "user_new", email: "new@example.com" }));
        expect(platform.prompted).toStrictEqual([
          "You're already logged in as old@example.com. Re-authenticate?",
        ]);
        expect(captured.err).toContain("Logged in as new@example.com");
      }),
    );

    it.effect("in human mode, the re-auth prompt names a session without an email by user ID", () =>
      Effect.gen(function* () {
        yield* logOutput;
        const { platform } = yield* login({
          ...signedIn,
          confirms: [true],
          respond: (request) =>
            request.url === USERINFO_URL && request.headers.authorization !== "Bearer oat_new"
              ? jsonResponse({ sub: "user_old" })
              : oauthServer(request),
        });

        expect(platform.prompted).toStrictEqual([
          "You're already logged in as user_old. Re-authenticate?",
        ]);
      }),
    );

    it.effect(
      "in human mode, declining the re-auth prompt closes with Done and exits as a user abort",
      () =>
        Effect.gen(function* () {
          const ui = yield* captureUi;
          const captured = yield* captureLog;
          const { exit, platform } = yield* login({
            ...signedIn,
            confirms: [false],
            claim: () => jsonResponse(CLAIMED_APP),
          });

          // A typed failure, not a defect, so callers can tell it from a crash.
          expect(Exit.findErrorOption(exit)).toStrictEqual(Option.some(new TaggedUserAbortError()));
          expect(reportedFailureOf(exit)).toMatchObject({ kind: "abort" });
          // Nothing to run again: the user kept the session they have.
          expect(frameClose(ui.out)).toBe("Done");
          expect(ui.out).not.toContain("Paused");
          expect(captured.err).not.toContain("error");
          expect(platform.servers).toStrictEqual([]);
          expect(platform.keychain).toStrictEqual(signedIn.keychain);
          expect(platform.requests.filter(isClaim)).toStrictEqual([]);
        }),
    );

    it.effect("with -y, re-authenticates without prompting and revokes the superseded grant", () =>
      Effect.gen(function* () {
        yield* logOutput;
        const { exit, platform } = yield* login({ ...signedIn, options: { yes: true } });

        expect(exit).toStrictEqual(Exit.succeed({ userId: "user_new", email: "new@example.com" }));
        expect(platform.prompted).toStrictEqual([]);
        const revokes = platform.requests.filter(isRevoke);
        expect(revokes).toHaveLength(1);
        // RFC 7009 §2.1: the token, its type hint, and the client's identity.
        expect(Object.fromEntries(new URLSearchParams(revokes[0]?.body))).toStrictEqual({
          token: "ort_test",
          token_type_hint: "refresh_token",
          client_id: "client_cli",
        });
        expect(JSON.parse(platform.keychain[SESSION_KEYCHAIN_KEY]!)).toMatchObject({
          accessToken: "oat_new",
          refreshToken: "ort_new",
        });
      }),
    );

    it.effect("revokes only after the replacement session is stored", () =>
      Effect.gen(function* () {
        const ui = yield* captureUi;
        const captured = yield* captureLog;
        const seen: { atRevoke?: string } = {};
        let platformRef: ReturnType<typeof fakePlatform> | undefined;
        yield* login({
          ...signedIn,
          options: { yes: true },
          respond: (request) => {
            if (isRevoke(request)) seen.atRevoke = platformRef?.keychain[SESSION_KEYCHAIN_KEY];
            return oauthServer(request);
          },
          drive: (authorize, fiber, platform) => {
            platformRef = platform;
            return approve(authorize, fiber, platform);
          },
        });

        expect(JSON.parse(seen.atRevoke!)).toMatchObject({ accessToken: "oat_new" });
        expect(ui.out + captured.err).toContain("Revoking previous session");
      }),
    );

    it.effect(
      "snapshots the outgoing session after the callback, so a rotation meanwhile is what gets revoked",
      () =>
        Effect.gen(function* () {
          yield* logOutput;
          const { platform } = yield* login({
            ...signedIn,
            options: { yes: true },
            drive: (authorize, fiber, platform) =>
              Effect.suspend(() => {
                // Another process refreshes while the user is in the browser.
                platform.keychain[SESSION_KEYCHAIN_KEY] = session({ refreshToken: "ort_rotated" });
                return approve(authorize, fiber, platform);
              }),
          });

          const [revoke] = platform.requests.filter(isRevoke);
          expect(new URLSearchParams(revoke?.body).get("token")).toBe("ort_rotated");
        }),
    );

    it.effect("re-authenticates without prompting when the stored token has expired", () =>
      Effect.gen(function* () {
        yield* logOutput;
        const { exit, platform } = yield* login({
          files: signedIn.files,
          keychain: { [SESSION_KEYCHAIN_KEY]: session({ expiresAt: -1 }) },
          respond: (request) =>
            isRefresh(request)
              ? new Response("unauthorized", { status: 401 })
              : oauthServer(request),
        });

        expect(exit).toStrictEqual(Exit.succeed({ userId: "user_new", email: "new@example.com" }));
        expect(platform.prompted).toStrictEqual([]);
        expect(platform.servers).toHaveLength(1);
        expect(JSON.parse(platform.keychain[SESSION_KEYCHAIN_KEY]!)).toMatchObject({
          accessToken: "oat_new",
        });
      }),
    );

    it.effect(
      "signs in without prompting when a token is stored but the config records no account",
      () =>
        Effect.gen(function* () {
          yield* logOutput;
          const { exit, platform } = yield* login({ keychain: signedIn.keychain });

          expect(exit).toStrictEqual(
            Exit.succeed({ userId: "user_new", email: "new@example.com" }),
          );
          expect(platform.prompted).toStrictEqual([]);
          expect(platform.servers).toHaveLength(1);
        }),
    );

    it.effect("revokes the outgoing grant even when the session pre-check fails", () =>
      Effect.gen(function* () {
        yield* logOutput;
        const { exit, platform } = yield* login({
          ...signedIn,
          respond: (request) => {
            // The stored session is live, but verifying it hits a network blip.
            if (request.headers.authorization === "Bearer oat_old") {
              throw new Error("network unreachable");
            }
            return oauthServer(request);
          },
        });

        expect(Exit.isSuccess(exit)).toBe(true);
        expect(platform.prompted).toStrictEqual([]);
        const [revoke] = platform.requests.filter(isRevoke);
        expect(new URLSearchParams(revoke?.body).get("token")).toBe("ort_test");
      }),
    );

    it.effect("warns when the superseded grant could not be revoked, and still signs in", () =>
      Effect.gen(function* () {
        const captured = yield* logOutput;
        const { exit } = yield* login({
          ...signedIn,
          options: { yes: true },
          respond: (request) =>
            isRevoke(request) ? new Response("no", { status: 400 }) : oauthServer(request),
        });

        expect(Exit.isSuccess(exit)).toBe(true);
        expect(captured.err).toContain(
          "Signed in, but the previous session could not be revoked with Clerk.",
        );
      }),
    );

    it.effect("revokes nothing when there was no session", () =>
      Effect.gen(function* () {
        const ui = yield* captureUi;
        const captured = yield* captureLog;
        const { exit, platform } = yield* login();

        expect(Exit.isSuccess(exit)).toBe(true);
        expect(platform.requests.filter(isRevoke)).toStrictEqual([]);
        expect(ui.out + captured.err).not.toContain("Revoking previous session");
      }),
    );

    it.effect("an unreadable credential store revokes nothing and does not fail the login", () =>
      Effect.gen(function* () {
        yield* logOutput;
        const { exit, platform } = yield* login({
          files: signedIn.files,
          keychainUnavailable: true,
          unreadable: [CREDENTIALS_PATH],
        });

        expect(exit).toStrictEqual(Exit.succeed({ userId: "user_new", email: "new@example.com" }));
        expect(platform.requests.filter(isRevoke)).toStrictEqual([]);
      }),
    );

    it.effect("a failed browser flow leaves the existing session intact and revokes nothing", () =>
      Effect.gen(function* () {
        yield* logOutput;
        const { exit, platform } = yield* login({
          ...signedIn,
          options: { yes: true },
          drive: (authorize, _, platform) =>
            Effect.asVoid(redirect(authorize, platform, { code: "code_1", state: "forged" })),
        });

        expect(reportedFailureOf(exit)).toMatchObject({ code: ERROR_CODE.OAUTH_STATE_MISMATCH });
        expect(platform.keychain).toStrictEqual(signedIn.keychain);
        expect(readConfig(platform)).toStrictEqual(JSON.parse(SIGNED_IN_CONFIG));
        expect(platform.requests.filter(isRevoke)).toStrictEqual([]);
      }),
    );
  });

  it.effect("stops the callback server once the code arrives, after answering the browser", () =>
    Effect.gen(function* () {
      yield* logOutput;
      const seen: { stoppedAtExchange?: boolean[]; page?: number } = {};
      let platformRef: ReturnType<typeof fakePlatform> | undefined;
      const { exit } = yield* login({
        respond: (request) => {
          if (isTokenRequest(request)) {
            seen.stoppedAtExchange = platformRef?.servers.map((server) => server.stopped);
          }
          return oauthServer(request);
        },
        drive: (authorize, _, platform) => {
          platformRef = platform;
          return Effect.map(
            redirect(authorize, platform, {
              code: "code_1",
              state: authorize.searchParams.get("state")!,
            }),
            (response) => {
              seen.page = response.status;
            },
          );
        },
      });

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(seen.page).toBe(200);
      expect(seen.stoppedAtExchange).toStrictEqual([true]);
    }),
  );
});
