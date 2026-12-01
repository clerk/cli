import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { captureLog, captureUi, runCommand } from "../../test/lib/effect.ts";
import {
  failureOf,
  fakePlatform,
  jsonResponse,
  notARepo,
  type RecordedRequest,
} from "../../test/lib/platform.ts";
import type { Profile } from "../../startup/config.ts";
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

const runSchema = Effect.fn("runSchema")(function* (
  options: { app?: string; instance?: string; output?: string; keys?: string[] } = {},
  { profiles, envFile, apiKey = true, respond = respondDefault, mode = "human" }: RunOptions = {},
) {
  const platform = fakePlatform({
    env: {
      CLERK_PLATFORM_API_URL: PLAPI_URL,
      CLERK_CONFIG_DIR: CONFIG_DIR,
      ...(apiKey && { CLERK_PLATFORM_API_KEY: "ak_test_key" }),
    },
    files: {
      ...(profiles && { [CONFIG_PATH]: JSON.stringify({ profiles }) }),
      ...(envFile !== undefined && { [`${CWD}/.env`]: envFile }),
    },
    respond,
    spawn: notARepo,
  });
  const exit = yield* runCommand(
    configSchemaProgram({ ...options, cwd: CWD }),
    platform.layer,
    mode,
  );
  return { exit, files: platform.files, requests: platform.requests };
});

/** The `log.*` and `ui.*` output of a test. */
const output = Effect.gen(function* () {
  const uiCapture = yield* captureUi;
  const captured = yield* captureLog;
  return { captured, uiCapture };
});

const reportedFailureOf = <A, E>(exit: Exit.Exit<A, E>) => toFailure(failureOf(exit));

describe("config schema (Effect)", () => {
  it.effect("prints the schema JSON to stdout for the linked development instance", () =>
    Effect.gen(function* () {
      const { captured, uiCapture } = yield* output;
      const { exit, requests } = yield* runSchema({}, { profiles: { [CWD]: devProfile } });

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(captured.out).toBe(JSON.stringify(SCHEMA, null, 2));
      expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
        `GET ${PLAPI_URL}/v1/platform/applications/app_1/instances/ins_dev/config/schema`,
      ]);
      expect(uiCapture.out).toContain("Fetching configuration schema");
    }),
  );

  it.effect("says which instance it is pulling from", () =>
    Effect.gen(function* () {
      const { captured } = yield* output;
      yield* runSchema({ instance: "prod" }, { profiles: { [CWD]: devProfile } });

      expect(captured.err).toContain("Pulling config schema from app_1 (production)...");
    }),
  );

  it.effect("--instance with a literal ID passes through", () =>
    Effect.gen(function* () {
      yield* output;
      const { requests } = yield* runSchema(
        { instance: "ins_custom_123" },
        { profiles: { [CWD]: devProfile } },
      );

      expect(requests[0]!.url).toContain("/instances/ins_custom_123/config/schema");
    }),
  );

  it.effect("--keys become repeated query params, split on commas and trimmed", () =>
    Effect.gen(function* () {
      yield* output;
      const { requests } = yield* runSchema(
        { keys: ["session, auth_email"] },
        { profiles: { [CWD]: devProfile } },
      );

      expect(new URL(requests[0]!.url).searchParams.getAll("keys")).toEqual([
        "session",
        "auth_email",
      ]);
    }),
  );

  it.effect("--app works without a linked profile", () =>
    Effect.gen(function* () {
      const { captured } = yield* output;
      const { requests } = yield* runSchema({ app: "app_1" });

      expect(captured.out).toBe(JSON.stringify(SCHEMA, null, 2));
      expect(requests.map((r) => new URL(r.url).pathname)).toEqual([
        "/v1/platform/applications/app_1",
        "/v1/platform/applications/app_1/instances/ins_dev/config/schema",
      ]);
    }),
  );

  it.effect("--output writes the schema to a file instead of stdout", () =>
    Effect.gen(function* () {
      const { captured } = yield* output;
      const { files } = yield* runSchema(
        { output: "/out/schema.json" },
        { profiles: { [CWD]: devProfile } },
      );

      expect(files["/out/schema.json"]).toBe(JSON.stringify(SCHEMA, null, 2) + "\n");
      expect(captured.out).toBe("");
      expect(captured.err).toContain("Schema written to /out/schema.json");
    }),
  );

  it.effect("an API error fails with the fetch context", () =>
    Effect.gen(function* () {
      yield* output;
      const { exit } = yield* runSchema(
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
    }),
  );

  it.effect("errors when no profile is linked", () =>
    Effect.gen(function* () {
      yield* output;
      const { exit } = yield* runSchema();

      expect(reportedFailureOf(exit)).toMatchObject({
        message: expect.stringContaining("No Clerk project linked"),
        code: "not_linked",
      });
    }),
  );

  it.effect("errors when not authenticated", () =>
    Effect.gen(function* () {
      yield* output;
      const { exit } = yield* runSchema({}, { profiles: { [CWD]: devProfile }, apiKey: false });

      expect(reportedFailureOf(exit)).toMatchObject({
        message: expect.stringContaining("Not authenticated"),
      });
    }),
  );

  /** Answers GET /v1/instance with this `workspace_id`. */
  const workspace =
    (workspaceId: string | null) =>
    (request: RecordedRequest): Response | undefined =>
      new URL(request.url).pathname === "/v1/instance"
        ? jsonResponse({ object: "instance", id: "ins_1", workspace_id: workspaceId })
        : undefined;

  it.effect("a keyless project is told the schema needs a claimed application", () =>
    Effect.gen(function* () {
      yield* output;
      const { exit, requests } = yield* runSchema(
        {},
        { envFile: "CLERK_SECRET_KEY=sk_test_keyless\n", apiKey: false, respond: workspace(null) },
      );

      expect(reportedFailureOf(exit)).toMatchObject({
        message: expect.stringContaining(
          "Config schema is only available for a claimed application",
        ),
        code: "auth_required",
      });
      // The refusal reads the instance once, to word itself; nothing else is sent.
      expect(requests.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
        "GET /v1/instance",
      ]);
    }),
  );

  it.effect("a claimed application reached by its secret key is pointed at the account", () =>
    Effect.gen(function* () {
      yield* output;
      const { exit } = yield* runSchema(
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
    }),
  );

  it.effect("agent mode prints the JSON with no frame", () =>
    Effect.gen(function* () {
      const { captured, uiCapture } = yield* output;
      yield* runSchema({}, { profiles: { [CWD]: devProfile }, mode: "agent" });

      expect(captured.out).toBe(JSON.stringify(SCHEMA, null, 2));
      expect(uiCapture.out).toBe("");
    }),
  );
});
