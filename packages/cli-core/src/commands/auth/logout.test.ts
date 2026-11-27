import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { Effect, Exit, Fiber } from "effect";
import { captureUi, frameClose, useCaptureLog } from "../../test/lib/stubs.ts";
import { runCommandEffect } from "../../test/lib/command.ts";
import {
  fakePlatform,
  type FakePlatformOptions,
  SESSION_KEYCHAIN_KEY,
  storedSession,
  isRevoke,
} from "../../test/lib/platform.ts";
import { _resetMode, setMode } from "../../startup/mode.ts";
import * as legacyEnvironment from "../../startup/environment.ts";
import { setLogLevel } from "../../startup/log.ts";
import { makeMainLayer } from "../../lib/runtime.ts";
import { authLogoutProgram } from "./logout.ts";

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

async function runLogout(
  platform: ReturnType<typeof fakePlatform>,
  mode: "human" | "agent" = "human",
) {
  return runCommandEffect(authLogoutProgram(), platform.layer, mode);
}

const readConfig = (platform: ReturnType<typeof fakePlatform>) =>
  JSON.parse(platform.files[CONFIG_PATH] ?? "null") as unknown;

describe("auth logout (Effect)", () => {
  const captured = useCaptureLog();
  let uiCapture: ReturnType<typeof captureUi>;

  beforeEach(() => {
    uiCapture = captureUi();
    uiCapture.install();
  });

  afterEach(() => {
    uiCapture.teardown();
    _resetMode();
    setLogLevel("info");
  });

  test("revokes the stored refresh token, deletes it locally, and clears auth config", async () => {
    const platform = setup({ files: { [CONFIG_PATH]: SIGNED_IN_CONFIG, [CREDENTIALS_PATH]: "x" } });

    expect(await runLogout(platform)).toStrictEqual(Exit.void);

    expect(platform.requests.filter(isRevoke)).toHaveLength(1);
    expect(platform.keychain).toStrictEqual({});
    expect(CREDENTIALS_PATH in platform.files).toBe(false);
    expect(readConfig(platform)).toStrictEqual({ profiles: {} });
  });

  // The hint is registered in RFC 7009 §4.1.2.2; `client_id` identifies a
  // public client (RFC 6749 §3.2.1).
  test("RFC 7009 §2.1: the revoke request carries the token, a registered token_type_hint, and client_id", async () => {
    const platform = setup();

    await runLogout(platform);

    const [revoke] = platform.requests.filter(isRevoke);
    expect(revoke?.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(revoke?.body))).toStrictEqual({
      token: "ort_test",
      token_type_hint: "refresh_token",
      client_id: "client_cli",
    });
  });

  test("prints success message", async () => {
    await runLogout(setup());

    expect(captured.err).toContain("Logged out successfully");
  });

  test("closes the frame with the logout next steps", async () => {
    await runLogout(setup());

    expect(uiCapture.out + captured.err).toContain("Run `clerk auth login` to sign in again");
    expect(frameClose(uiCapture.out)).toBe("Next steps");
  });

  test.each([["human" as const], ["agent" as const]])(
    "reports success when there was no session to revoke (%s mode)",
    async (mode) => {
      const platform = setup({ keychain: {} });

      expect(await runLogout(platform, mode)).toStrictEqual(Exit.void);

      expect(platform.requests).toHaveLength(0);
      expect(captured.err).toContain("Logged out successfully");
      expect(captured.err).not.toContain("could not be revoked");
    },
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

  test.each(FAILURES)("warns instead of claiming success when %s", async (_, options) => {
    const platform = setup(options);

    expect(await runLogout(platform)).toStrictEqual(Exit.void);

    expect(captured.err).toContain("could not be revoked with Clerk");
    expect(captured.err).not.toContain("Logged out successfully");
    expect(platform.keychain).toStrictEqual({});
    expect(readConfig(platform)).toStrictEqual({ profiles: {} });
  });

  test("warns and still deletes locally when the credential store is unreadable", async () => {
    const platform = setup({
      keychain: {},
      files: { [CONFIG_PATH]: SIGNED_IN_CONFIG, [CREDENTIALS_PATH]: storedSession() },
      unreadable: [CREDENTIALS_PATH],
    });

    expect(await runLogout(platform)).toStrictEqual(Exit.void);

    expect(platform.requests).toHaveLength(0);
    expect(captured.err).toContain("could not be revoked with Clerk");
    expect(CREDENTIALS_PATH in platform.files).toBe(false);
    expect(readConfig(platform)).toStrictEqual({ profiles: {} });
  });

  test("deletes the local session and leaves the frame open when interrupted mid-revocation", async () => {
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

    setMode("human");
    const fiber = Effect.runFork(
      authLogoutProgram().pipe(Effect.provide(makeMainLayer(platform.layer))),
    );
    await revoking;
    await Effect.runPromise(Fiber.interrupt(fiber));
    const exit = await Effect.runPromise(Fiber.await(fiber));

    expect(Exit.hasInterrupts(exit)).toBe(true);
    expect(platform.keychain).toStrictEqual({});
    expect(uiCapture.out).toContain("Signing out");
    expect(frameClose(uiCapture.out)).toBeUndefined();
  });

  test("warns that a platform API key still authenticates", async () => {
    await runLogout(setup({ env: { ...ENV, CLERK_PLATFORM_API_KEY: "ak_test" } }));

    expect(captured.err).toContain("CLERK_PLATFORM_API_KEY");
  });

  test("an empty CLERK_PLATFORM_API_KEY is not warned about", async () => {
    await runLogout(setup({ env: { ...ENV, CLERK_PLATFORM_API_KEY: "" } }));

    expect(captured.err).not.toContain("CLERK_PLATFORM_API_KEY");
  });

  test("a session in the encoding earlier versions wrote is revoked and deleted", async () => {
    const legacy = {
      accessToken: "oat_legacy",
      refreshToken: "ort_legacy",
      expiresAt: Date.now() + 3_600_000,
      tokenType: "Bearer",
    };
    const platform = setup({ keychain: { [SESSION_KEYCHAIN_KEY]: JSON.stringify(legacy) } });

    await runLogout(platform);

    const [revoke] = platform.requests.filter(isRevoke);
    expect(new URLSearchParams(revoke?.body).get("token")).toBe("ort_legacy");
    expect(platform.keychain).toStrictEqual({});
    expect(captured.err).toContain("Logged out successfully");
  });

  describe("in a non-production environment", () => {
    let envName: ReturnType<typeof spyOn>;

    beforeAll(() => {
      envName = spyOn(legacyEnvironment, "getCurrentEnvName").mockReturnValue("staging");
    });

    afterAll(() => {
      envName.mockRestore();
    });

    test("touches only that environment's keychain entry, credentials file, and auth entry", async () => {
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

      await runLogout(platform);

      expect(platform.keychain).toStrictEqual({
        [SESSION_KEYCHAIN_KEY]: storedSession("oat_prod"),
      });
      expect(CREDENTIALS_PATH in platform.files).toBe(true);
      expect(`${CREDENTIALS_PATH}.staging` in platform.files).toBe(false);
      expect(readConfig(platform)).toStrictEqual({
        profiles: {},
        auth: { production: { userId: "user_prod" } },
      });
    });
  });

  test("--verbose shows the oauth, credentials, and config lines", async () => {
    setLogLevel("debug");

    await runLogout(setup());

    const lines = captured.stderr.join("\n");
    expect(lines).toContain("credentials: revoking stored OAuth session");
    expect(lines).toContain(`oauth: POST ${REVOKE_URL}`);
    expect(lines).toContain(`config: reading ${CONFIG_PATH}`);
    expect(lines).toContain(`config: writing ${CONFIG_PATH}`);
  });

  test("--verbose explains a refused revocation", async () => {
    setLogLevel("debug");

    await runLogout(
      setup({
        respond: (request) =>
          isRevoke(request) ? new Response("unsupported", { status: 400 }) : undefined,
      }),
    );

    expect(captured.err).toContain(`oauth: 400 POST ${REVOKE_URL} — unsupported`);
  });
});
