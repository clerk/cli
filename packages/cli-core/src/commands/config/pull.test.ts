import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Exit } from "effect";
import { captureUi, useCaptureLog } from "../../test/lib/stubs.ts";
import { runCommandEffect } from "../../test/lib/command.ts";
import {
  failureOf,
  fakePlatform,
  jsonResponse,
  notARepo,
  type RecordedRequest,
} from "../../test/lib/platform.ts";
import { _resetMode } from "../../startup/mode.ts";
import { _setConfigDir, type Profile } from "../../startup/config.ts";
import { toFailure } from "../../lib/errors.ts";
import { configPullProgram } from "./pull.ts";

const CONFIG_DIR = "/fake-clerk";
const CONFIG_PATH = `${CONFIG_DIR}/config.json`;
const CWD = "/project";
const PLAPI_URL = "https://test-api.clerk.com";
const BAPI_URL = "https://test-bapi.clerk.com";
const SECRET_KEY = "sk_test_keyless";

const CONFIG = { session: { lifetime: 604800 }, sign_up: { mode: "public" } };

const devProfile: Profile = {
  workspaceId: "org_1",
  appId: "app_1",
  instances: { development: "ins_dev" },
};

const APPLICATION = {
  application_id: "app_1",
  instances: [
    { instance_id: "ins_dev", environment_type: "development", publishable_key: "pk_test_1" },
  ],
};

/**
 * What BAPI answers for each readable keyless group.
 */
const BAPI_GROUPS: Record<string, unknown> = {
  "/v1/instance": { object: "instance", id: "ins_1" },
  "/v1/instance/communication": { object: "communication", blocked_country_codes: [] },
  "/v1/instance/organization_settings": { object: "organization_settings", enabled: false },
  "/v1/instance/protect": { object: "protect", rules_enabled: false },
  "/v1/instance/oauth_application_settings": { object: "oauth_application_settings" },
};

const KEYLESS_ENVELOPE = {
  instance: BAPI_GROUPS["/v1/instance"],
  communication: BAPI_GROUPS["/v1/instance/communication"],
  organization_settings: BAPI_GROUPS["/v1/instance/organization_settings"],
  protect: BAPI_GROUPS["/v1/instance/protect"],
  oauth_application_settings: BAPI_GROUPS["/v1/instance/oauth_application_settings"],
};

function respondDefault(request: RecordedRequest): Response | undefined {
  const url = new URL(request.url);
  if (url.origin === BAPI_URL) {
    const body = BAPI_GROUPS[url.pathname];
    return body ? jsonResponse(body) : undefined;
  }
  if (url.pathname === "/v1/platform/applications/app_1") return jsonResponse(APPLICATION);
  if (url.pathname.endsWith("/config")) return jsonResponse(CONFIG);
  return undefined;
}

interface RunOptions {
  readonly profiles?: Record<string, Profile>;
  /** Contents of the project's `.env`. */
  readonly envFile?: string;
  readonly env?: Record<string, string>;
  /** Whether `CLERK_PLATFORM_API_KEY` is set. */
  readonly apiKey?: boolean;
  readonly respond?: (request: RecordedRequest) => Response | undefined;
  readonly unwritable?: ReadonlyArray<string>;
  readonly mode?: "human" | "agent";
}

async function runPull(
  options: { app?: string; instance?: string; output?: string; keys?: string[] } = {},
  {
    profiles,
    envFile,
    env = {},
    apiKey = true,
    respond = respondDefault,
    unwritable,
    mode = "human",
  }: RunOptions = {},
) {
  const platform = fakePlatform({
    env: {
      CLERK_PLATFORM_API_URL: PLAPI_URL,
      CLERK_BACKEND_API_URL: BAPI_URL,
      ...(apiKey && { CLERK_PLATFORM_API_KEY: "ak_test_key" }),
      ...env,
    },
    files: {
      ...(profiles && { [CONFIG_PATH]: JSON.stringify({ profiles }) }),
      ...(envFile !== undefined && { [`${CWD}/.env`]: envFile }),
    },
    respond,
    spawn: notARepo,
    unwritable,
  });
  const exit = await runCommandEffect(
    configPullProgram({ ...options, cwd: CWD }),
    platform.layer,
    mode,
  );
  return { exit, files: platform.files, requests: platform.requests };
}

const reportedFailureOf = <A, E>(exit: Exit.Exit<A, E>) => toFailure(failureOf(exit));

const requestLines = (requests: ReadonlyArray<RecordedRequest>) =>
  requests.map((r) => `${r.method} ${r.url}`);

describe("config pull (Effect)", () => {
  const captured = useCaptureLog();
  let uiCapture: ReturnType<typeof captureUi>;

  beforeEach(() => {
    _setConfigDir(CONFIG_DIR);
    uiCapture = captureUi();
    uiCapture.install();
  });

  afterEach(() => {
    uiCapture.teardown();
    _setConfigDir(undefined);
    _resetMode();
  });

  describe("linked project", () => {
    test("prints the config JSON to stdout", async () => {
      const { exit, requests } = await runPull({}, { profiles: { [CWD]: devProfile } });

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(captured.out).toBe(JSON.stringify(CONFIG, null, 2));
      expect(requestLines(requests)).toEqual([
        `GET ${PLAPI_URL}/v1/platform/applications/app_1/instances/ins_dev/config`,
      ]);
    });

    test("frames the run and shows the target in the spinner", async () => {
      await runPull({}, { profiles: { [CWD]: { ...devProfile, appName: "My SaaS App" } } });

      expect(uiCapture.out).toContain("Pulling configuration");
      expect(uiCapture.out).toContain("Pulling config from My SaaS App (development)");
    });

    test("--instance prod targets the production instance", async () => {
      const { requests } = await runPull(
        { instance: "prod" },
        {
          profiles: {
            [CWD]: { ...devProfile, instances: { development: "ins_dev", production: "ins_prod" } },
          },
        },
      );

      expect(uiCapture.out).toContain("Pulling config from app_1 (production)");
      expect(requests[0]!.url).toContain("/instances/ins_prod/config");
    });

    test("--instance with a literal ID passes through", async () => {
      const { requests } = await runPull(
        { instance: "ins_custom_123" },
        { profiles: { [CWD]: devProfile } },
      );

      expect(requests[0]!.url).toContain("/instances/ins_custom_123/config");
    });

    test("--keys become repeated query params, split on commas and trimmed", async () => {
      const { requests } = await runPull(
        { keys: ["session, auth_email", "sign_up"] },
        { profiles: { [CWD]: devProfile } },
      );

      expect(new URL(requests[0]!.url).searchParams.getAll("keys")).toEqual([
        "session",
        "auth_email",
        "sign_up",
      ]);
    });

    test("--output writes the config to a file instead of stdout", async () => {
      const { files } = await runPull(
        { output: "/out/config.json" },
        { profiles: { [CWD]: devProfile } },
      );

      expect(files["/out/config.json"]).toBe(JSON.stringify(CONFIG, null, 2) + "\n");
      expect(captured.out).toBe("");
      expect(captured.err).toContain("Config written to /out/config.json");
    });

    test("an unwritable --output fails with the system error", async () => {
      const { exit } = await runPull(
        { output: "/out/config.json" },
        { profiles: { [CWD]: devProfile }, unwritable: ["/out/config.json"] },
      );

      expect(reportedFailureOf(exit).message).toContain("PermissionDenied");
    });

    test("an API error fails with the fetch context", async () => {
      const { exit } = await runPull(
        {},
        {
          profiles: { [CWD]: devProfile },
          respond: () => new Response("Unauthorized", { status: 401 }),
        },
      );

      expect(reportedFailureOf(exit)).toMatchObject({
        status: 401,
        context: "Failed to fetch config",
      });
      expect(uiCapture.out).toContain("Failed");
    });

    test("errors when the linked profile has no production instance", async () => {
      const { exit } = await runPull({ instance: "prod" }, { profiles: { [CWD]: devProfile } });

      expect(reportedFailureOf(exit)).toMatchObject({
        message: expect.stringContaining("No production instance configured"),
        code: "instance_not_found",
      });
    });

    test("errors when not authenticated", async () => {
      const { exit } = await runPull({}, { profiles: { [CWD]: devProfile }, apiKey: false });

      expect(reportedFailureOf(exit)).toMatchObject({
        message: expect.stringContaining("Not authenticated"),
      });
    });

    test("agent mode prints the JSON with no frame or spinner", async () => {
      await runPull({}, { profiles: { [CWD]: devProfile }, mode: "agent" });

      expect(captured.out).toBe(JSON.stringify(CONFIG, null, 2));
      expect(uiCapture.out).toBe("");
    });
  });

  test("--app works without a linked profile", async () => {
    const { requests } = await runPull({ app: "app_1" });

    expect(captured.out).toBe(JSON.stringify(CONFIG, null, 2));
    expect(requests.map((r) => new URL(r.url).pathname)).toEqual([
      "/v1/platform/applications/app_1",
      "/v1/platform/applications/app_1/instances/ins_dev/config",
    ]);
  });

  test("errors when no profile is linked and no secret key is on disk", async () => {
    const { exit } = await runPull();

    expect(reportedFailureOf(exit)).toMatchObject({
      message: expect.stringContaining("No Clerk project linked"),
      code: "not_linked",
    });
  });

  describe("keyless project", () => {
    const envFile = `CLERK_SECRET_KEY=${SECRET_KEY}\n`;

    test("prints the BAPI envelope of the readable groups without an account", async () => {
      const { requests } = await runPull({}, { envFile, apiKey: false });

      expect(captured.out).toBe(JSON.stringify(KEYLESS_ENVELOPE, null, 2));
      expect(requestLines(requests)).toEqual(
        Object.keys(BAPI_GROUPS).map((path) => `GET ${BAPI_URL}${path}`),
      );
      expect(requests[0]!.headers.authorization).toBe(`Bearer ${SECRET_KEY}`);
      expect(uiCapture.out).toContain(
        "Pulling config from this accountless application (secret key from .env)",
      );
      expect(captured.err).not.toContain("no read route");
      expect(captured.err).not.toContain("isn't linked to an application");
    });

    test("--keys reads only the named groups", async () => {
      const { requests } = await runPull({ keys: ["protect", "instance"] }, { envFile });

      expect(captured.out).toBe(
        JSON.stringify(
          { protect: KEYLESS_ENVELOPE.protect, instance: KEYLESS_ENVELOPE.instance },
          null,
          2,
        ),
      );
      expect(requests.map((r) => new URL(r.url).pathname)).toEqual([
        "/v1/instance/protect",
        "/v1/instance",
      ]);
    });

    test("warns that a write-only group cannot be read and omits it", async () => {
      const { requests } = await runPull({ keys: ["restrictions"] }, { envFile });

      expect(captured.out).toBe("{}");
      expect(captured.err).toContain(
        "Clerk's Backend API has no read route for restrictions — omitted from the output.",
      );
      expect(requests).toEqual([]);
    });

    test("rejects keys that are not keyless groups", async () => {
      const { exit, requests } = await runPull({ keys: ["session"] }, { envFile });

      expect(reportedFailureOf(exit)).toMatchObject({
        message: expect.stringContaining("Unsupported config key"),
        code: "usage_error",
        exitCode: 2,
      });
      // The refusal reads the instance once, to word itself; nothing else is sent.
      expect(requests.map((r) => new URL(r.url).pathname)).toEqual(["/v1/instance"]);
    });

    /** BAPI with the instance group saying the application belongs to an account. */
    const claimed = (request: RecordedRequest) =>
      new URL(request.url).pathname === "/v1/instance"
        ? jsonResponse({ object: "instance", id: "ins_1", workspace_id: "org_123" })
        : respondDefault(request);

    test("a claimed application says what the secret key left out", async () => {
      await runPull({}, { envFile, respond: claimed });

      expect(captured.err).toContain(
        "This application belongs to a Clerk account, but the secret key from .env only reads instance",
      );
      expect(captured.err).toContain("A login alone isn't enough");
    });

    test("an unclaimed application says nothing extra", async () => {
      await runPull({}, { envFile });

      expect(captured.err).not.toContain("belongs to a Clerk account");
    });

    // `--keys` names the groups, so "only reads" them is no news.
    test("--keys of a claimed application says nothing extra", async () => {
      await runPull({ keys: ["protect"] }, { envFile, respond: claimed });

      expect(captured.err).not.toContain("belongs to a Clerk account");
    });

    test("an unknown key on a claimed application is worded for the account", async () => {
      const { exit } = await runPull({ keys: ["session"] }, { envFile, respond: claimed });

      const { message } = reportedFailureOf(exit) as { message: string };
      expect(message).toContain("Unsupported config key with only a secret key: session");
      expect(message).not.toContain("unclaimed");
    });

    test("a BAPI error names the group being fetched", async () => {
      const { exit } = await runPull(
        {},
        { envFile, respond: () => new Response('{"errors":[]}', { status: 500 }) },
      );

      expect(reportedFailureOf(exit)).toMatchObject({
        status: 500,
        context: "Failed to fetch instance",
      });
    });

    test("says the keyless view covers less when an account is available", async () => {
      await runPull({}, { envFile });

      expect(captured.err).toContain("This directory isn't linked to an application");
    });

    test("--output writes the envelope to a file", async () => {
      const { files } = await runPull({ output: "/out/config.json" }, { envFile });

      expect(files["/out/config.json"]).toBe(JSON.stringify(KEYLESS_ENVELOPE, null, 2) + "\n");
    });
  });
});
