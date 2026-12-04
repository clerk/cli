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
import { ERROR_CODE, EXIT_CODE } from "../../startup/errors.ts";
import { configPatchProgram, configPutProgram } from "./push.ts";

const CONFIG_DIR = "/fake-clerk";
const CONFIG_PATH = `${CONFIG_DIR}/config.json`;
const CWD = "/project";
const PLAPI_URL = "https://test-api.clerk.com";
const BAPI_URL = "https://test-bapi.clerk.com";
const SECRET_KEY = "sk_test_keyless";
const CONFIG_URL = `${PLAPI_URL}/v1/platform/applications/app_1/instances/ins_dev/config`;

// The "current" config the GET answers with. Differs from the payloads below
// so each write has something to change.
const CURRENT = { session: { lifetime: 604800 }, sign_up: { mode: "restricted" } };
const UPDATED = { session: { lifetime: 3600 }, sign_up: { mode: "public" } };
const PATCH_JSON = '{"session":{"lifetime":3600}}';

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

// `workspace_id` is null until the application is claimed.
const INSTANCE = {
  object: "instance",
  id: "ins_1",
  support_email: "old@example.com",
  workspace_id: null as string | null,
};

function respondDefault(request: RecordedRequest): Response | undefined {
  const url = new URL(request.url);
  if (url.origin === BAPI_URL) return respondBapi(request.method, url.pathname, request.body);
  if (url.pathname === "/v1/platform/applications/app_1") return jsonResponse(APPLICATION);
  if (url.pathname.endsWith("/config")) {
    return jsonResponse(request.method === "GET" ? CURRENT : UPDATED);
  }
  return undefined;
}

function respondBapi(method: string, path: string, body: string): Response | undefined {
  if (path !== "/v1/instance") return undefined;
  if (method === "PATCH") return jsonResponse({ ...INSTANCE, ...JSON.parse(body) });
  return jsonResponse(INSTANCE);
}

type PushOptions = {
  app?: string;
  instance?: string;
  file?: string;
  json?: string;
  dryRun?: boolean;
  yes?: boolean;
  destructive?: boolean;
};

interface RunOptions {
  readonly profiles?: Record<string, Profile>;
  /** Contents of the project's `.env`. */
  readonly envFile?: string;
  /** Whether `CLERK_PLATFORM_API_KEY` is set. */
  readonly apiKey?: boolean;
  readonly files?: Record<string, string>;
  readonly unreadable?: ReadonlyArray<string>;
  readonly respond?: (request: RecordedRequest) => Response | undefined;
  readonly confirms?: ReadonlyArray<boolean>;
  readonly stdin?: string;
  readonly stdinIsTerminal?: boolean;
  readonly mode?: "human" | "agent";
}

async function run(
  method: "patch" | "put",
  options: PushOptions,
  {
    profiles = { [CWD]: devProfile },
    envFile,
    apiKey = true,
    files,
    unreadable,
    respond = respondDefault,
    confirms,
    stdin,
    stdinIsTerminal = true,
    mode = "human",
  }: RunOptions = {},
) {
  const platform = fakePlatform({
    env: {
      CLERK_PLATFORM_API_URL: PLAPI_URL,
      CLERK_BACKEND_API_URL: BAPI_URL,
      ...(apiKey && { CLERK_PLATFORM_API_KEY: "ak_test_key" }),
    },
    files: {
      ...files,
      [CONFIG_PATH]: JSON.stringify({ profiles }),
      ...(envFile !== undefined && { [`${CWD}/.env`]: envFile }),
    },
    unreadable,
    respond,
    confirms,
    stdin,
    stdinIsTerminal,
    spawn: notARepo,
  });
  const program = method === "patch" ? configPatchProgram : configPutProgram;
  const exit = await runCommandEffect(program({ ...options, cwd: CWD }), platform.layer, mode);
  return { exit, requests: platform.requests, prompted: platform.prompted };
}

const reportedFailureOf = <A, E>(exit: Exit.Exit<A, E>) => toFailure(failureOf(exit));

const requestLines = (requests: ReadonlyArray<RecordedRequest>) =>
  requests.map((r) => `${r.method} ${r.url}`);

const writesOf = (requests: ReadonlyArray<RecordedRequest>) =>
  requests.filter((r) => r.method !== "GET");

describe("config patch/put (Effect)", () => {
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

  describe("input", () => {
    test("errors when no input source is provided", async () => {
      const { exit, requests } = await run("patch", {});

      expect(reportedFailureOf(exit)).toMatchObject({
        message: expect.stringContaining("No input provided"),
        code: ERROR_CODE.USAGE_ERROR,
        exitCode: EXIT_CODE.USAGE,
      });
      expect(requests).toEqual([]);
    });

    test("errors on invalid JSON input", async () => {
      const { exit } = await run("patch", { json: "not json" });

      expect(reportedFailureOf(exit)).toMatchObject({
        message: "Invalid JSON input. Please provide valid JSON.",
        code: ERROR_CODE.INVALID_JSON,
        exitCode: EXIT_CODE.USAGE,
      });
    });

    test("errors when JSON is an array", async () => {
      const { exit } = await run("patch", { json: "[1,2]" });

      expect(reportedFailureOf(exit)).toMatchObject({
        message: "Config must be a JSON object.",
        code: ERROR_CODE.INVALID_JSON,
      });
    });

    test("errors when --file points to a nonexistent file", async () => {
      const { exit } = await run("patch", { file: "/nope.json" });

      expect(reportedFailureOf(exit)).toMatchObject({
        message: "File not found: /nope.json",
        code: ERROR_CODE.FILE_NOT_FOUND,
        exitCode: EXIT_CODE.USAGE,
      });
    });

    test.each([...(["patch", "put"] as const)])(
      "%s: --file naming a directory is a file not found",
      async (command) => {
        const { exit, requests } = await run(
          command,
          { file: "/in", yes: true },
          { files: { "/in/config.json": PATCH_JSON } },
        );

        expect(reportedFailureOf(exit)).toMatchObject({
          message: "File not found: /in",
          code: ERROR_CODE.FILE_NOT_FOUND,
          exitCode: EXIT_CODE.USAGE,
        });
        expect(writesOf(requests)).toHaveLength(0);
      },
    );

    test("an unreadable --file fails with exit 1, naming the file", async () => {
      const { exit, requests } = await run(
        "patch",
        { file: "/in/config.json", yes: true },
        { files: { "/in/config.json": PATCH_JSON }, unreadable: ["/in/config.json"] },
      );

      expect(reportedFailureOf(exit)).toMatchObject({
        message: expect.stringMatching(/^Could not read \/in\/config\.json: /),
        exitCode: 1,
      });
      expect(writesOf(requests)).toHaveLength(0);
    });

    test("reads config from --file", async () => {
      const { requests } = await run(
        "patch",
        { file: "/in/config.json", yes: true },
        { files: { "/in/config.json": PATCH_JSON } },
      );

      expect(JSON.parse(writesOf(requests)[0]!.body)).toEqual({ session: { lifetime: 3600 } });
    });

    test("--json takes priority over --file", async () => {
      const { requests } = await run(
        "patch",
        { json: '{"session":{"lifetime":1}}', file: "/in/config.json", yes: true },
        { files: { "/in/config.json": PATCH_JSON } },
      );

      expect(JSON.parse(writesOf(requests)[0]!.body)).toEqual({ session: { lifetime: 1 } });
    });

    test("reads piped stdin when no flag is given", async () => {
      const { requests } = await run(
        "patch",
        { yes: true },
        { stdin: `  ${PATCH_JSON}\n`, stdinIsTerminal: false },
      );

      expect(JSON.parse(writesOf(requests)[0]!.body)).toEqual({ session: { lifetime: 3600 } });
    });

    test("errors when piped stdin is empty", async () => {
      const { exit } = await run("patch", {}, { stdin: "  \n", stdinIsTerminal: false });

      expect(reportedFailureOf(exit)).toMatchObject({
        message: "No input received from stdin",
        code: ERROR_CODE.USAGE_ERROR,
      });
    });
  });

  describe("account target", () => {
    test("errors when no profile is linked", async () => {
      const { exit } = await run("patch", { json: PATCH_JSON }, { profiles: {} });

      expect(reportedFailureOf(exit)).toMatchObject({
        message: expect.stringContaining("No Clerk project linked"),
      });
      expect(uiCapture.out).toBe("");
    });

    test("errors when not authenticated", async () => {
      const { exit } = await run("patch", { json: PATCH_JSON, yes: true }, { apiKey: false });

      expect(reportedFailureOf(exit)).toMatchObject({
        message: expect.stringContaining("Not authenticated"),
      });
    });

    test("patch sends PATCH to the development instance and prints the result", async () => {
      const { exit, requests } = await run("patch", { json: PATCH_JSON, yes: true });

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(requestLines(requests)).toEqual([`GET ${CONFIG_URL}`, `PATCH ${CONFIG_URL}`]);
      expect(captured.out).toBe(JSON.stringify(UPDATED, null, 2));
      expect(captured.err).toContain("Updating config on");
      expect(captured.err).toContain("Config pushed successfully");
      expect(captured.err).toContain("clerk config pull");
      expect(uiCapture.out).toContain("Patching configuration");
    });

    test("prints the diff of what changes", async () => {
      await run("patch", { json: PATCH_JSON, yes: true });

      expect(captured.stderr).toContain("  session:");
      expect(captured.stderr).toContain("    lifetime:");
      expect(captured.err).toContain("- 604800");
      expect(captured.err).toContain("+ 3600");
    });

    test("put sends PUT and says it is replacing", async () => {
      const { requests } = await run("put", { json: JSON.stringify(UPDATED), yes: true });

      expect(requestLines(requests)).toEqual([`GET ${CONFIG_URL}`, `PUT ${CONFIG_URL}`]);
      expect(captured.err).toContain("Replacing config on");
      expect(uiCapture.out).toContain("Replacing configuration");
    });

    test("--app works without a linked profile", async () => {
      const { requests } = await run(
        "patch",
        { app: "app_1", json: PATCH_JSON, yes: true },
        { profiles: {} },
      );

      expect(requests.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
        "GET /v1/platform/applications/app_1",
        "GET /v1/platform/applications/app_1/instances/ins_dev/config",
        "PATCH /v1/platform/applications/app_1/instances/ins_dev/config",
      ]);
    });

    test("--instance prod targets the production instance", async () => {
      const { requests } = await run("patch", {
        json: PATCH_JSON,
        instance: "prod",
        yes: true,
      });

      expect(writesOf(requests)[0]!.url).toContain("/instances/ins_prod/config");
    });

    test("--instance with a literal ID passes through", async () => {
      const { requests } = await run("patch", {
        json: PATCH_JSON,
        instance: "ins_custom",
        yes: true,
      });

      expect(writesOf(requests)[0]!.url).toContain("/instances/ins_custom/config");
    });

    test.each([["patch"], ["put"]] as Array<["patch" | "put"]>)(
      "%s strips config_version from the payload before sending",
      async (method) => {
        const { requests } = await run(method, {
          json: JSON.stringify({ ...UPDATED, config_version: 7 }),
          yes: true,
        });

        expect(JSON.parse(writesOf(requests)[0]!.body)).toEqual(UPDATED);
      },
    );

    test.each([["patch"], ["put"]] as Array<["patch" | "put"]>)(
      "%s sends ?destructive=true only with --destructive",
      async (method) => {
        const json = JSON.stringify(UPDATED);
        const plain = await run(method, { json, yes: true });
        const destructive = await run(method, { json, yes: true, destructive: true });

        expect(writesOf(plain.requests)[0]!.url).toBe(CONFIG_URL);
        expect(writesOf(destructive.requests)[0]!.url).toBe(`${CONFIG_URL}?destructive=true`);
      },
    );

    test("patch skips the write when the payload matches the current config", async () => {
      const { requests } = await run("patch", { json: '{"session":{"lifetime":604800}}' });

      expect(writesOf(requests)).toEqual([]);
      expect(captured.err).toContain("No changes detected");
    });

    test("put skips the write when the payload matches the current config", async () => {
      const { requests } = await run("put", { json: JSON.stringify(CURRENT) });

      expect(writesOf(requests)).toEqual([]);
      expect(captured.err).toContain("No changes detected");
    });

    test("put detects no changes when the current config has config_version", async () => {
      const { requests } = await run(
        "put",
        { json: JSON.stringify(CURRENT) },
        {
          respond: (request) =>
            new URL(request.url).pathname.endsWith("/config")
              ? jsonResponse({ ...CURRENT, config_version: 3 })
              : undefined,
        },
      );

      expect(writesOf(requests)).toEqual([]);
      expect(captured.err).toContain("No changes detected");
    });

    test("an API error fails with the push context", async () => {
      const { exit } = await run(
        "patch",
        { json: PATCH_JSON, yes: true },
        {
          respond: (request) =>
            request.method === "GET"
              ? jsonResponse(CURRENT)
              : jsonResponse({ errors: [{ message: "Bad request" }] }, 400),
        },
      );

      expect(reportedFailureOf(exit)).toMatchObject({
        status: 400,
        context: "Failed to push config",
      });
      expect(uiCapture.out).toContain("Failed");
    });
  });

  // The response goes to stdout, which an agent reads. If Clerk echoes a
  // saved credential back, it must not land there, dry run or not.
  test.each([{ dryRun: false }, { dryRun: true }])(
    "patch redacts secrets in the response it prints (dryRun: $dryRun)",
    async ({ dryRun }) => {
      const echoed = {
        connection_oauth_google: {
          enabled: true,
          client_id: "client.apps.googleusercontent.com",
          client_secret: "FAKE_OAUTH_SECRET",
        },
      };
      const respond = (request: RecordedRequest) =>
        request.method === "GET" ? respondDefault(request) : jsonResponse(echoed);

      await run(
        "patch",
        {
          json: JSON.stringify({
            connection_oauth_google: { enabled: true, client_secret: "FAKE_OAUTH_SECRET" },
          }),
          yes: true,
          dryRun,
        },
        { respond },
      );

      expect(captured.out).toContain('"client_secret": "[REDACTED]"');
      expect(captured.out).toContain('"client_id": "client.apps.googleusercontent.com"');
      expect(captured.out + captured.err).not.toContain("FAKE_OAUTH_SECRET");
    },
  );

  // `clerk deploy`'s `oauth.setup` payload holds `<key>` under each credential
  // key for the user to replace. Saved as is, the placeholder would become the
  // production credential.
  describe("oauth.setup placeholders", () => {
    async function patchGoogle(credentials: Record<string, string>, dryRun = false) {
      const { exit, requests } = await run("patch", {
        json: JSON.stringify({ connection_oauth_google: { enabled: true, ...credentials } }),
        yes: true,
        dryRun,
      });
      return { exit, writes: writesOf(requests).map((r) => r.method) };
    }

    test.each([{ dryRun: false }, { dryRun: true }])(
      "refuses a field that still holds its placeholder (dryRun: $dryRun)",
      async ({ dryRun }) => {
        const { exit, writes } = await patchGoogle(
          { client_id: "client.apps.googleusercontent.com", client_secret: "<client_secret>" },
          dryRun,
        );

        expect(reportedFailureOf(exit)).toMatchObject({
          message:
            "Nothing was saved: connection_oauth_google.client_secret still holds its placeholder, " +
            "<client_secret>. Replace it with the real value, then run the command again.",
          exitCode: EXIT_CODE.USAGE,
        });
        expect(writes).toEqual([]);
      },
    );

    test("names every field still holding its placeholder", async () => {
      const { exit, writes } = await patchGoogle({
        client_id: "<client_id>",
        client_secret: "<client_secret>",
      });

      expect(reportedFailureOf(exit)).toMatchObject({
        message:
          "Nothing was saved: connection_oauth_google.client_id and " +
          "connection_oauth_google.client_secret still hold their placeholders " +
          "(<client_id>, <client_secret>). Replace them with the real values, then run the command again.",
      });
      expect(writes).toEqual([]);
    });

    // Only the exact `<key>` under `key` is the report's: anything else may be
    // a real credential.
    test.each(["<fake-client-secret>", "x<client_secret>", "<client_id>"])(
      "saves a client_secret of %p",
      async (clientSecret) => {
        const { exit, writes } = await patchGoogle({
          client_id: "client.apps.googleusercontent.com",
          client_secret: clientSecret,
        });

        expect(Exit.isSuccess(exit)).toBe(true);
        expect(writes).toEqual(["PATCH"]);
      },
    );
  });

  // `clerk config` prints secret-named values as `[REDACTED]`. Fed back in,
  // that text would be saved over the real secret.
  describe("[REDACTED] values", () => {
    async function push(op: "patch" | "put", payload: Record<string, unknown>, dryRun = false) {
      const { exit, requests } = await run(op, {
        json: JSON.stringify(payload),
        yes: true,
        dryRun,
      });
      return { exit, writes: writesOf(requests).map((r) => r.method) };
    }

    test.each([
      { op: "patch" as const, dryRun: false },
      { op: "patch" as const, dryRun: true },
      { op: "put" as const, dryRun: false },
      { op: "put" as const, dryRun: true },
    ])(
      "$op refuses a secret that is still [REDACTED] (dryRun: $dryRun)",
      async ({ op, dryRun }) => {
        const { exit, writes } = await push(
          op,
          {
            connection_oauth_google: {
              enabled: true,
              client_id: "client.apps.googleusercontent.com",
              client_secret: "[REDACTED]",
            },
          },
          dryRun,
        );

        expect(reportedFailureOf(exit)).toMatchObject({
          message:
            "Nothing was saved: connection_oauth_google.client_secret holds [REDACTED], which " +
            "`clerk config` prints in place of a secret. Replace it with the real value, then run " +
            "the command again.",
          exitCode: EXIT_CODE.USAGE,
        });
        expect(writes).toEqual([]);
      },
    );

    test("names every secret still holding [REDACTED]", async () => {
      const { exit, writes } = await push("patch", {
        connection_oauth_google: { enabled: true, client_secret: "[REDACTED]" },
        connection_oauth_apple: { enabled: true, client_secret: "[REDACTED]" },
      });

      expect(reportedFailureOf(exit)).toMatchObject({
        message:
          "Nothing was saved: connection_oauth_google.client_secret and " +
          "connection_oauth_apple.client_secret hold [REDACTED], which `clerk config` prints in " +
          "place of a secret. Replace them with the real values, then run the command again.",
      });
      expect(writes).toEqual([]);
    });

    // Only the exact text, and only under a key the redaction covers.
    test.each([
      {
        label: "under a key that isn't secret-named",
        payload: { session: { name: "[REDACTED]" } },
      },
      {
        label: "inside a longer secret",
        payload: { connection_oauth_google: { enabled: true, client_secret: "x[REDACTED]" } },
      },
    ])("saves [REDACTED] $label", async ({ payload }) => {
      const { exit, writes } = await push("patch", payload);

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(writes).toEqual(["PATCH"]);
    });
  });

  describe("confirmation", () => {
    test("asks before writing and writes when confirmed", async () => {
      const { requests, prompted } = await run("patch", { json: PATCH_JSON }, { confirms: [true] });

      expect(prompted).toEqual(["Proceed?"]);
      expect(writesOf(requests)).toHaveLength(1);
    });

    test("a declined prompt writes nothing and pauses", async () => {
      const { exit, requests } = await run("patch", { json: PATCH_JSON }, { confirms: [false] });

      expect(reportedFailureOf(exit)).toMatchObject({ kind: "abort" });
      expect(writesOf(requests)).toEqual([]);
      expect(uiCapture.out).toContain("Paused");
    });

    test("put warns that it overwrites everything before asking", async () => {
      await run("put", { json: JSON.stringify(UPDATED) }, { confirms: [true] });

      expect(captured.err).toContain("This will overwrite the entire instance configuration.");
    });

    test("--yes skips the prompt", async () => {
      const { prompted } = await run("put", { json: JSON.stringify(UPDATED), yes: true });

      expect(prompted).toEqual([]);
      expect(captured.err).not.toContain("overwrite the entire");
    });

    test("agent mode skips the prompt and the frame", async () => {
      const { exit, prompted } = await run("patch", { json: PATCH_JSON }, { mode: "agent" });

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(prompted).toEqual([]);
      expect(captured.out).toBe(JSON.stringify(UPDATED, null, 2));
      expect(uiCapture.out).toBe("");
    });
  });

  describe("dry run", () => {
    test("patch sends PATCH with ?dry_run=true and prints the projected result", async () => {
      const { requests, prompted } = await run("patch", { json: PATCH_JSON, dryRun: true });

      expect(requestLines(requests)).toEqual([
        `GET ${CONFIG_URL}`,
        `PATCH ${CONFIG_URL}?dry_run=true`,
      ]);
      expect(prompted).toEqual([]);
      expect(captured.out).toBe(JSON.stringify(UPDATED, null, 2));
      expect(captured.err).toContain("[dry-run] Proposing PATCH config on");
      expect(captured.err).toContain("[dry-run] Validation passed — no changes applied");
      expect(captured.err).toMatch(/clerk config patch.* without .*--dry-run/);
    });

    test("put sends PUT with ?dry_run=true", async () => {
      const { requests } = await run("put", { json: JSON.stringify(UPDATED), dryRun: true });

      expect(writesOf(requests).map((r) => `${r.method} ${r.url}`)).toEqual([
        `PUT ${CONFIG_URL}?dry_run=true`,
      ]);
      expect(captured.err).toMatch(/clerk config put.* without .*--dry-run/);
    });

    test("reports no changes without hitting the server", async () => {
      const { requests } = await run("patch", {
        json: '{"session":{"lifetime":604800}}',
        dryRun: true,
      });

      expect(writesOf(requests)).toEqual([]);
      expect(captured.err).toContain("[dry-run] No changes detected");
    });

    test("surfaces server validation errors", async () => {
      const { exit } = await run(
        "patch",
        { json: PATCH_JSON, dryRun: true },
        {
          respond: (request) =>
            request.method === "GET"
              ? jsonResponse(CURRENT)
              : jsonResponse({ errors: [{ message: "invalid lifetime" }] }, 422),
        },
      );

      expect(reportedFailureOf(exit)).toMatchObject({ status: 422, context: "Dry-run failed" });
    });
  });

  describe("keyless target", () => {
    const envFile = `CLERK_SECRET_KEY=${SECRET_KEY}\n`;
    const keylessJson = '{"instance":{"support_email":"new@example.com"}}';
    let bapiRequests: string[];

    beforeEach(() => {
      bapiRequests = [];
    });

    const respondKeyless = (request: RecordedRequest) => {
      const url = new URL(request.url);
      bapiRequests.push(`${request.method} ${url.pathname}`);
      return respondDefault(request);
    };

    test("patch applies the payload without an account", async () => {
      const { exit } = await run(
        "patch",
        { json: keylessJson, yes: true },
        { profiles: {}, envFile, apiKey: false, respond: respondKeyless },
      );

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(bapiRequests).toEqual(["GET /v1/instance", "PATCH /v1/instance"]);
      expect(captured.err).toContain("Config pushed successfully");
      expect(captured.err).toContain("this accountless application");
    });

    test("patch --dry-run sends nothing", async () => {
      const { exit } = await run(
        "patch",
        { json: keylessJson, dryRun: true },
        { profiles: {}, envFile, apiKey: false, respond: respondKeyless },
      );

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(bapiRequests).toEqual(["GET /v1/instance"]);
      expect(captured.err).toContain("[dry-run] Nothing sent — no changes applied");
      expect(captured.err).toMatch(/clerk config patch.* without .*--dry-run/);
    });

    test("patch rejects unreachable keys before showing a diff or touching the API", async () => {
      const { exit } = await run(
        "patch",
        { json: '{"session":{"lifetime":1}}', yes: true },
        { profiles: {}, envFile, apiKey: false, respond: respondKeyless },
      );

      expect(reportedFailureOf(exit)).toMatchObject({
        message: expect.stringContaining("Unsupported config key"),
        exitCode: EXIT_CODE.USAGE,
      });
      // The refusal reads the instance once, to word itself; nothing else is sent.
      expect(bapiRequests).toEqual(["GET /v1/instance"]);
      expect(captured.err).not.toContain("Updating config");
      expect(uiCapture.out).toBe("");
    });

    test("put explains that a full replace needs a claimed application", async () => {
      const { exit } = await run(
        "put",
        { json: '{"instance":{}}', yes: true },
        { profiles: {}, envFile, apiKey: false, respond: respondKeyless },
      );

      expect(reportedFailureOf(exit)).toMatchObject({
        message: expect.stringContaining(
          "Replacing the entire configuration is only available for a claimed application",
        ),
        code: ERROR_CODE.AUTH_REQUIRED,
      });
      expect(bapiRequests).toEqual(["GET /v1/instance"]);
    });

    /** Answers GET /v1/instance with this `workspace_id`, or fails it. */
    const workspace =
      (workspaceId: string | null | "fail") =>
      (request: RecordedRequest): Response | undefined => {
        if (new URL(request.url).pathname !== "/v1/instance") return undefined;
        return workspaceId === "fail"
          ? new Response("{}", { status: 500 })
          : jsonResponse({ ...INSTANCE, workspace_id: workspaceId });
      };
    const usernamePatch = '{"auth_username":{"allow_extended_special_characters":true}}';
    const keylessRun = (
      method: "patch" | "put",
      json: string,
      respond: (request: RecordedRequest) => Response | undefined,
    ) => run(method, { json, yes: true }, { profiles: {}, envFile, apiKey: false, respond });
    const messageOf = <A, E>(exit: Exit.Exit<A, E>) => reportedFailureOf(exit).message as string;

    // A secret key for a claimed application takes this path too.
    test("patch tells a claimed application how to reach the setting, without calling it unclaimed", async () => {
      const { exit } = await keylessRun("patch", usernamePatch, workspace("org_123"));

      const message = messageOf(exit);
      expect(message).not.toContain("unclaimed");
      expect(message).toContain("Unsupported config key with only a secret key: auth_username");
      expect(message).toContain("Supported top-level keys: instance");
      expect(message).toContain(
        "This application belongs to a Clerk account, so a secret key can't change auth_username.",
      );
      expect(message).toContain("Pass `--app <id> --instance <dev|prod>` (or run `clerk link`)");
      expect(message).toContain("`clerk auth login` or `CLERK_PLATFORM_API_KEY`");
      expect(message).toContain("A login alone isn't enough while the secret key from .env");
    });

    test("patch keeps the claim-the-app wording for an unclaimed application", async () => {
      const { exit } = await keylessRun("patch", usernamePatch, workspace(null));

      const message = messageOf(exit);
      expect(message).toContain("for an unclaimed accountless application: auth_username");
      expect(message).toContain("Run `clerk auth login` to claim the application");
      expect(message).not.toContain("belongs to a Clerk account");
    });

    // Without an answer, the message covers both, and never calls it unclaimed.
    test("patch covers both cases when Clerk can't say whether the application is claimed", async () => {
      const { exit } = await keylessRun("patch", usernamePatch, workspace("fail"));

      const message = messageOf(exit);
      expect(message).toContain("Unsupported config key with only a secret key: auth_username");
      expect(message).toContain(
        "If this application is unclaimed, run `clerk auth login` to claim it",
      );
      expect(message).toContain(
        "If it belongs to a Clerk account, a secret key can't change auth_username.",
      );
      expect(message).not.toContain("for an unclaimed accountless application");
    });

    test("put on a claimed application points at the account, not at claiming it", async () => {
      const { exit } = await keylessRun("put", "{}", workspace("org_123"));

      const message = messageOf(exit);
      expect(message).toContain("a secret key can't replace the whole config");
      expect(message).not.toContain("unclaimed");
    });

    // A patch diffs against a pull, but the warning is the pull command's alone.
    test("patch of a claimed application's instance doesn't warn about the pull", async () => {
      const respond = (request: RecordedRequest) =>
        request.method === "GET" ? workspace("org_123")(request) : respondDefault(request);

      const { exit } = await keylessRun("patch", keylessJson, respond);

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(captured.err).not.toContain("only reads");
    });

    test("a valid patch that doesn't touch instance never reads it", async () => {
      const respond = (request: RecordedRequest) => {
        bapiRequests.push(`${request.method} ${new URL(request.url).pathname}`);
        return jsonResponse({ object: "organization_settings", enabled: true });
      };

      await keylessRun("patch", '{"organization_settings":{"enabled":true}}', respond);

      expect(bapiRequests).not.toContain("GET /v1/instance");
    });
  });
});
