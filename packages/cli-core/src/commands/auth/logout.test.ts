import { describe, expect, it } from "@effect/vitest";
import {
  captureLog,
  captureUi,
  runCommand,
  testMainLayer,
  withLogLevel,
} from "../../test/lib/effect.ts";
import { Effect, Exit, Fiber } from "effect";
import { frameClose } from "../../test/lib/stubs.ts";
import {
  fakePlatform,
  type FakePlatformOptions,
  SESSION_KEYCHAIN_KEY,
  storedSession,
  isRevoke,
} from "../../test/lib/platform.ts";
import {
  _setProfilesOverride,
  DEFAULT_PROFILES,
  setCurrentEnv,
} from "../../startup/environment.ts";
import { authLogoutProgram } from "./logout.ts";

/** The log output of a test, with ui output kept off the terminal. */
const output = Effect.gen(function* () {
  yield* captureUi;
  return yield* captureLog;
});

const CONFIG_DIR = "/clerk";
const CONFIG_PATH = `${CONFIG_DIR}/config.json`;
const CREDENTIALS_PATH = `${CONFIG_DIR}/credentials`;
const OAUTH_BASE = "https://clerk.oauth.test";
const REVOKE_URL = `${OAUTH_BASE}/oauth/token/revoke`;

const ENV = {
  CLERK_CONFIG_DIR: CONFIG_DIR,
  CLERK_OAUTH_BASE_URL: OAUTH_BASE,
  CLERK_OAUTH_CLIENT_ID: "client_cli",
};

const SIGNED_IN_CONFIG = JSON.stringify({
  profiles: {},
  auth: { production: { userId: "user_1" } },
});

function setup(options: FakePlatformOptions = {}) {
  return fakePlatform({
    env: ENV,
    files: { [CONFIG_PATH]: SIGNED_IN_CONFIG },
    keychain: { [SESSION_KEYCHAIN_KEY]: storedSession() },
    respond: (request) => (isRevoke(request) ? new Response(null, { status: 200 }) : undefined),
    ...options,
  });
}

const runLogout = (platform: ReturnType<typeof fakePlatform>, mode: "human" | "agent" = "human") =>
  runCommand(authLogoutProgram(), platform.layer, mode);

const readConfig = (platform: ReturnType<typeof fakePlatform>) =>
  JSON.parse(platform.files[CONFIG_PATH] ?? "null") as unknown;

describe("auth logout (Effect)", () => {
  it.effect("revokes the stored refresh token, deletes it locally, and clears auth config", () =>
    Effect.gen(function* () {
      yield* output;
      const platform = setup({
        files: { [CONFIG_PATH]: SIGNED_IN_CONFIG, [CREDENTIALS_PATH]: "x" },
      });

      expect(yield* runLogout(platform)).toStrictEqual(Exit.void);

      expect(platform.requests.filter(isRevoke)).toHaveLength(1);
      expect(platform.keychain).toStrictEqual({});
      expect(CREDENTIALS_PATH in platform.files).toBe(false);
      expect(readConfig(platform)).toStrictEqual({ profiles: {} });
    }),
  );

  // The hint is registered in RFC 7009 §4.1.2.2; `client_id` identifies a
  // public client (RFC 6749 §3.2.1).
  it.effect(
    "RFC 7009 §2.1: the revoke request carries the token, a registered token_type_hint, and client_id",
    () =>
      Effect.gen(function* () {
        yield* output;
        const platform = setup();

        yield* runLogout(platform);

        const [revoke] = platform.requests.filter(isRevoke);
        expect(revoke?.headers["content-type"]).toBe("application/x-www-form-urlencoded");
        expect(Object.fromEntries(new URLSearchParams(revoke?.body))).toStrictEqual({
          token: "ort_test",
          token_type_hint: "refresh_token",
          client_id: "client_cli",
        });
      }),
  );

  it.effect("prints success message", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      yield* runLogout(setup());

      expect(captured.err).toContain("Logged out successfully");
    }),
  );

  it.effect("closes the frame with the logout next steps", () =>
    Effect.gen(function* () {
      const ui = yield* captureUi;
      const captured = yield* captureLog;
      yield* runLogout(setup());

      expect(ui.out + captured.err).toContain("Run `clerk auth login` to sign in again");
      expect(frameClose(ui.out)).toBe("Next steps");
    }),
  );

  it.effect.each([["human" as const], ["agent" as const]])(
    "reports success when there was no session to revoke (%s mode)",
    ([mode]) =>
      Effect.gen(function* () {
        const captured = yield* output;
        const platform = setup({ keychain: {} });

        expect(yield* runLogout(platform, mode)).toStrictEqual(Exit.void);

        expect(platform.requests).toHaveLength(0);
        expect(captured.err).toContain("Logged out successfully");
        expect(captured.err).not.toContain("could not be revoked");
      }),
  );

  const FAILURES: Array<[string, FakePlatformOptions]> = [
    [
      "the server refuses the revocation",
      {
        respond: (request) => (isRevoke(request) ? new Response("no", { status: 400 }) : undefined),
      },
    ],
    [
      "the server is unreachable",
      {
        respond: (request) => {
          if (isRevoke(request)) throw new Error("connect ECONNREFUSED");
          return undefined;
        },
      },
    ],
    ["the stored value is not a session", { keychain: { [SESSION_KEYCHAIN_KEY]: "raw-token" } }],
    ["the OAuth base URL is malformed", { env: { ...ENV, CLERK_OAUTH_BASE_URL: "not a url" } }],
  ];

  it.effect.each(FAILURES)("warns instead of claiming success when %s", ([, options]) =>
    Effect.gen(function* () {
      const captured = yield* output;
      const platform = setup(options);

      expect(yield* runLogout(platform)).toStrictEqual(Exit.void);

      expect(captured.err).toContain("could not be revoked with Clerk");
      expect(captured.err).not.toContain("Logged out successfully");
      expect(platform.keychain).toStrictEqual({});
      expect(readConfig(platform)).toStrictEqual({ profiles: {} });
    }),
  );

  it.effect("warns and still deletes locally when the credential store is unreadable", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const platform = setup({
        keychain: {},
        files: { [CONFIG_PATH]: SIGNED_IN_CONFIG, [CREDENTIALS_PATH]: storedSession() },
        unreadable: [CREDENTIALS_PATH],
      });

      expect(yield* runLogout(platform)).toStrictEqual(Exit.void);

      expect(platform.requests).toHaveLength(0);
      expect(captured.err).toContain("could not be revoked with Clerk");
      expect(CREDENTIALS_PATH in platform.files).toBe(false);
      expect(readConfig(platform)).toStrictEqual({ profiles: {} });
    }),
  );

  it.effect(
    "deletes the local session and leaves the frame open when interrupted mid-revocation",
    () =>
      Effect.gen(function* () {
        const ui = yield* captureUi;
        yield* captureLog;
        let requested!: () => void;
        const revoking = new Promise<void>((resolve) => {
          requested = resolve;
        });
        const platform = setup({
          respond: (request) => {
            if (!isRevoke(request)) return undefined;
            requested();
            return new Promise<Response>(() => {});
          },
        });

        const fiber = yield* Effect.forkChild(
          authLogoutProgram().pipe(Effect.provide(testMainLayer(platform.layer))),
        );
        yield* Effect.promise(() => revoking);
        yield* Fiber.interrupt(fiber);
        const exit = yield* Fiber.await(fiber);

        expect(Exit.hasInterrupts(exit)).toBe(true);
        expect(platform.keychain).toStrictEqual({});
        expect(ui.out).toContain("Signing out");
        expect(frameClose(ui.out)).toBeUndefined();
      }),
  );

  it.effect("warns that a platform API key still authenticates", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      yield* runLogout(setup({ env: { ...ENV, CLERK_PLATFORM_API_KEY: "ak_test" } }));

      expect(captured.err).toContain("CLERK_PLATFORM_API_KEY");
    }),
  );

  it.effect("an empty CLERK_PLATFORM_API_KEY is not warned about", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      yield* runLogout(setup({ env: { ...ENV, CLERK_PLATFORM_API_KEY: "" } }));

      expect(captured.err).not.toContain("CLERK_PLATFORM_API_KEY");
    }),
  );

  it.effect("a session in the encoding earlier versions wrote is revoked and deleted", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const legacy = {
        accessToken: "oat_legacy",
        refreshToken: "ort_legacy",
        expiresAt: Date.now() + 3_600_000,
        tokenType: "Bearer",
      };
      const platform = setup({ keychain: { [SESSION_KEYCHAIN_KEY]: JSON.stringify(legacy) } });

      yield* runLogout(platform);

      const [revoke] = platform.requests.filter(isRevoke);
      expect(new URLSearchParams(revoke?.body).get("token")).toBe("ort_legacy");
      expect(platform.keychain).toStrictEqual({});
      expect(captured.err).toContain("Logged out successfully");
    }),
  );

  describe("in a non-production environment", () => {
    /** Makes `staging` the active environment until the scope closes, as `--env` does at startup. */
    const staging = Effect.acquireRelease(
      Effect.sync(() => {
        _setProfilesOverride({ ...DEFAULT_PROFILES, staging: DEFAULT_PROFILES.production! });
        setCurrentEnv("staging");
      }),
      () =>
        Effect.sync(() => {
          setCurrentEnv("production");
          _setProfilesOverride(undefined);
        }),
    );

    it.effect(
      "touches only that environment's keychain entry, credentials file, and auth entry",
      () =>
        Effect.gen(function* () {
          yield* output;
          yield* staging;
          const platform = setup({
            files: {
              [CONFIG_PATH]: JSON.stringify({
                profiles: {},
                auth: { production: { userId: "user_prod" }, staging: { userId: "user_staging" } },
              }),
              [CREDENTIALS_PATH]: storedSession("oat_prod_file"),
              [`${CREDENTIALS_PATH}.staging`]: storedSession("oat_staging_file"),
            },
            keychain: {
              [SESSION_KEYCHAIN_KEY]: storedSession("oat_prod"),
              [`${SESSION_KEYCHAIN_KEY}:staging`]: storedSession("oat_staging"),
            },
          });

          yield* runLogout(platform);

          expect(platform.keychain).toStrictEqual({
            [SESSION_KEYCHAIN_KEY]: storedSession("oat_prod"),
          });
          expect(CREDENTIALS_PATH in platform.files).toBe(true);
          expect(`${CREDENTIALS_PATH}.staging` in platform.files).toBe(false);
          expect(readConfig(platform)).toStrictEqual({
            profiles: {},
            auth: { production: { userId: "user_prod" } },
          });
        }),
    );
  });

  it.effect("--verbose shows the oauth, credentials, and config lines", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      yield* withLogLevel("debug");

      yield* runLogout(setup());

      const lines = captured.stderr.join("\n");
      expect(lines).toContain("credentials: revoking stored OAuth session");
      expect(lines).toContain(`oauth: POST ${REVOKE_URL}`);
      expect(lines).toContain(`config: reading ${CONFIG_PATH}`);
      expect(lines).toContain(`config: writing ${CONFIG_PATH}`);
    }),
  );

  it.effect("--verbose explains a refused revocation", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      yield* withLogLevel("debug");

      yield* runLogout(
        setup({
          respond: (request) =>
            isRevoke(request) ? new Response("unsupported", { status: 400 }) : undefined,
        }),
      );

      expect(captured.err).toContain(`oauth: 400 POST ${REVOKE_URL} — unsupported`);
    }),
  );
});
