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
import { configSchemaProgram } from "./schema.ts";

const CONFIG_DIR = "/fake-clerk";
const CONFIG_PATH = `${CONFIG_DIR}/config.json`;
const CWD = "/project";
const PLAPI_URL = "https://test-api.clerk.com";

const SCHEMA = {
  type: "object",
  properties: {
    session: { type: "object", properties: { lifetime: { type: "integer" } } },
  },
};

const devProfile: Profile = {
  workspaceId: "org_1",
  appId: "app_1",
  instances: { development: "ins_dev", production: "ins_prod" },
};

const APPLICATION = {
  application_id: "app_1",
  instances: [
    { instance_id: "ins_dev", environment_type: "development", publishable_key: "pk_test_1" },
  ],
};

function respondDefault(request: RecordedRequest): Response | undefined {
  const { pathname } = new URL(request.url);
  if (pathname === "/v1/platform/applications/app_1") return jsonResponse(APPLICATION);
  if (pathname.endsWith("/config/schema")) return jsonResponse(SCHEMA);
  return undefined;
}

interface RunOptions {
  readonly profiles?: Record<string, Profile>;
  /** Contents of the project's `.env`. */
  readonly envFile?: string;
  /** Whether `CLERK_PLATFORM_API_KEY` is set. */
  readonly apiKey?: boolean;
  readonly respond?: (request: RecordedRequest) => Response | undefined;
  readonly mode?: "human" | "agent";
}

async function runSchema(
  options: { app?: string; instance?: string; output?: string; keys?: string[] } = {},
  { profiles, envFile, apiKey = true, respond = respondDefault, mode = "human" }: RunOptions = {},
) {
  const platform = fakePlatform({
    env: {
      CLERK_PLATFORM_API_URL: PLAPI_URL,
      ...(apiKey && { CLERK_PLATFORM_API_KEY: "ak_test_key" }),
    },
    files: {
      ...(profiles && { [CONFIG_PATH]: JSON.stringify({ profiles }) }),
      ...(envFile !== undefined && { [`${CWD}/.env`]: envFile }),
    },
    respond,
    spawn: notARepo,
  });
  const exit = await runCommandEffect(
    configSchemaProgram({ ...options, cwd: CWD }),
    platform.layer,
    mode,
  );
  return { exit, files: platform.files, requests: platform.requests };
}

const reportedFailureOf = <A, E>(exit: Exit.Exit<A, E>) => toFailure(failureOf(exit));

describe("config schema (Effect)", () => {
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

  test("prints the schema JSON to stdout for the linked development instance", async () => {
    const { exit, requests } = await runSchema({}, { profiles: { [CWD]: devProfile } });

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(captured.out).toBe(JSON.stringify(SCHEMA, null, 2));
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      `GET ${PLAPI_URL}/v1/platform/applications/app_1/instances/ins_dev/config/schema`,
    ]);
    expect(uiCapture.out).toContain("Fetching configuration schema");
  });

  test("says which instance it is pulling from", async () => {
    await runSchema({ instance: "prod" }, { profiles: { [CWD]: devProfile } });

    expect(captured.err).toContain("Pulling config schema from app_1 (production)...");
  });

  test("--instance with a literal ID passes through", async () => {
    const { requests } = await runSchema(
      { instance: "ins_custom_123" },
      { profiles: { [CWD]: devProfile } },
    );

    expect(requests[0]!.url).toContain("/instances/ins_custom_123/config/schema");
  });

  test("--keys become repeated query params, split on commas and trimmed", async () => {
    const { requests } = await runSchema(
      { keys: ["session, auth_email"] },
      { profiles: { [CWD]: devProfile } },
    );

    expect(new URL(requests[0]!.url).searchParams.getAll("keys")).toEqual([
      "session",
      "auth_email",
    ]);
  });

  test("--app works without a linked profile", async () => {
    const { requests } = await runSchema({ app: "app_1" });

    expect(captured.out).toBe(JSON.stringify(SCHEMA, null, 2));
    expect(requests.map((r) => new URL(r.url).pathname)).toEqual([
      "/v1/platform/applications/app_1",
      "/v1/platform/applications/app_1/instances/ins_dev/config/schema",
    ]);
  });

  test("--output writes the schema to a file instead of stdout", async () => {
    const { files } = await runSchema(
      { output: "/out/schema.json" },
      { profiles: { [CWD]: devProfile } },
    );

    expect(files["/out/schema.json"]).toBe(JSON.stringify(SCHEMA, null, 2) + "\n");
    expect(captured.out).toBe("");
    expect(captured.err).toContain("Schema written to /out/schema.json");
  });

  test("an API error fails with the fetch context", async () => {
    const { exit } = await runSchema(
      {},
      {
        profiles: { [CWD]: devProfile },
        respond: () => new Response("Unauthorized", { status: 401 }),
      },
    );

    expect(reportedFailureOf(exit)).toMatchObject({
      status: 401,
      context: "Failed to fetch config schema",
    });
  });

  test("errors when no profile is linked", async () => {
    const { exit } = await runSchema();

    expect(reportedFailureOf(exit)).toMatchObject({
      message: expect.stringContaining("No Clerk project linked"),
      code: "not_linked",
    });
  });

  test("errors when not authenticated", async () => {
    const { exit } = await runSchema({}, { profiles: { [CWD]: devProfile }, apiKey: false });

    expect(reportedFailureOf(exit)).toMatchObject({
      message: expect.stringContaining("Not authenticated"),
    });
  });

  /** Answers GET /v1/instance with this `workspace_id`. */
  const workspace =
    (workspaceId: string | null) =>
    (request: RecordedRequest): Response | undefined =>
      new URL(request.url).pathname === "/v1/instance"
        ? jsonResponse({ object: "instance", id: "ins_1", workspace_id: workspaceId })
        : undefined;

  test("a keyless project is told the schema needs a claimed application", async () => {
    const { exit, requests } = await runSchema(
      {},
      { envFile: "CLERK_SECRET_KEY=sk_test_keyless\n", apiKey: false, respond: workspace(null) },
    );

    expect(reportedFailureOf(exit)).toMatchObject({
      message: expect.stringContaining("Config schema is only available for a claimed application"),
      code: "auth_required",
    });
    // The refusal reads the instance once, to word itself; nothing else is sent.
    expect(requests.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
      "GET /v1/instance",
    ]);
  });

  test("a claimed application reached by its secret key is pointed at the account", async () => {
    const { exit } = await runSchema(
      {},
      {
        envFile: "CLERK_SECRET_KEY=sk_test_keyless\n",
        apiKey: false,
        respond: workspace("org_123"),
      },
    );

    const { message } = reportedFailureOf(exit) as { message: string };
    expect(message).toContain("a secret key can't read the config schema");
    expect(message).not.toContain("unclaimed");
  });

  test("agent mode prints the JSON with no frame", async () => {
    await runSchema({}, { profiles: { [CWD]: devProfile }, mode: "agent" });

    expect(captured.out).toBe(JSON.stringify(SCHEMA, null, 2));
    expect(uiCapture.out).toBe("");
  });
});
