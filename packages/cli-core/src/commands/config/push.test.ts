import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { captureLogAndUi, runCommand } from "../../test/lib/effect.ts";
import {
  reportedFailureOf,
  fakePlatform,
  jsonResponse,
  notARepo,
  type RecordedRequest,
} from "../../test/lib/platform.ts";
import type { Profile } from "../../startup/config.ts";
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

const run = Effect.fn("run")(function* (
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
      CLERK_CONFIG_DIR: CONFIG_DIR,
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
  const exit = yield* runCommand(program({ ...options, cwd: CWD }), platform.layer, mode);
  return { exit, requests: platform.requests, prompted: platform.prompted };
});

const requestLines = (requests: ReadonlyArray<RecordedRequest>) =>
  requests.map((r) => `${r.method} ${r.url}`);

const writesOf = (requests: ReadonlyArray<RecordedRequest>) =>
  requests.filter((r) => r.method !== "GET");

describe("config patch/put (Effect)", () => {
  describe("input", () => {
    it.effect("errors when no input source is provided", () =>
      Effect.gen(function* () {
        yield* captureLogAndUi;
        const { exit, requests } = yield* run("patch", {});

        expect(reportedFailureOf(exit)).toMatchObject({
          message: expect.stringContaining("No input provided"),
          code: ERROR_CODE.USAGE_ERROR,
          exitCode: EXIT_CODE.USAGE,
        });
        expect(requests).toEqual([]);
      }),
    );

    it.effect("errors on invalid JSON input", () =>
      Effect.gen(function* () {
        yield* captureLogAndUi;
        const { exit } = yield* run("patch", { json: "not json" });

        expect(reportedFailureOf(exit)).toMatchObject({
          message: "Invalid JSON input. Please provide valid JSON.",
          code: ERROR_CODE.INVALID_JSON,
          exitCode: EXIT_CODE.USAGE,
        });
      }),
    );

    it.effect("errors when JSON is an array", () =>
      Effect.gen(function* () {
        yield* captureLogAndUi;
        const { exit } = yield* run("patch", { json: "[1,2]" });

        expect(reportedFailureOf(exit)).toMatchObject({
          message: "Config must be a JSON object.",
          code: ERROR_CODE.INVALID_JSON,
        });
      }),
    );

    it.effect("errors when --file points to a nonexistent file", () =>
      Effect.gen(function* () {
        yield* captureLogAndUi;
        const { exit } = yield* run("patch", { file: "/nope.json" });

        expect(reportedFailureOf(exit)).toMatchObject({
          message: "File not found: /nope.json",
          code: ERROR_CODE.FILE_NOT_FOUND,
          exitCode: EXIT_CODE.USAGE,
        });
      }),
    );

    it.effect.each([...(["patch", "put"] as const)])(
      "%s: --file naming a directory is a file not found",
      (command) =>
        Effect.gen(function* () {
          yield* captureLogAndUi;
          const { exit, requests } = yield* run(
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
        }),
    );

    it.effect("an unreadable --file fails with exit 1, naming the file", () =>
      Effect.gen(function* () {
        yield* captureLogAndUi;
        const { exit, requests } = yield* run(
          "patch",
          { file: "/in/config.json", yes: true },
          { files: { "/in/config.json": PATCH_JSON }, unreadable: ["/in/config.json"] },
        );

        expect(reportedFailureOf(exit)).toMatchObject({
          message: expect.stringMatching(/^Could not read \/in\/config\.json: /),
          exitCode: 1,
        });
        expect(writesOf(requests)).toHaveLength(0);
      }),
    );

    it.effect("reads config from --file", () =>
      Effect.gen(function* () {
        yield* captureLogAndUi;
        const { requests } = yield* run(
          "patch",
          { file: "/in/config.json", yes: true },
          { files: { "/in/config.json": PATCH_JSON } },
        );

        expect(JSON.parse(writesOf(requests)[0]!.body)).toEqual({ session: { lifetime: 3600 } });
      }),
    );

    it.effect("--json takes priority over --file", () =>
      Effect.gen(function* () {
        yield* captureLogAndUi;
        const { requests } = yield* run(
          "patch",
          { json: '{"session":{"lifetime":1}}', file: "/in/config.json", yes: true },
          { files: { "/in/config.json": PATCH_JSON } },
        );

        expect(JSON.parse(writesOf(requests)[0]!.body)).toEqual({ session: { lifetime: 1 } });
      }),
    );

    it.effect("reads piped stdin when no flag is given", () =>
      Effect.gen(function* () {
        yield* captureLogAndUi;
        const { requests } = yield* run(
          "patch",
          { yes: true },
          { stdin: `  ${PATCH_JSON}\n`, stdinIsTerminal: false },
        );

        expect(JSON.parse(writesOf(requests)[0]!.body)).toEqual({ session: { lifetime: 3600 } });
      }),
    );

    it.effect("errors when piped stdin is empty", () =>
      Effect.gen(function* () {
        yield* captureLogAndUi;
        const { exit } = yield* run("patch", {}, { stdin: "  \n", stdinIsTerminal: false });

        expect(reportedFailureOf(exit)).toMatchObject({
          message: "No input received from stdin",
          code: ERROR_CODE.USAGE_ERROR,
        });
      }),
    );
  });

  describe("account target", () => {
    it.effect("errors when no profile is linked", () =>
      Effect.gen(function* () {
        const { uiCapture } = yield* captureLogAndUi;
        const { exit } = yield* run("patch", { json: PATCH_JSON }, { profiles: {} });

        expect(reportedFailureOf(exit)).toMatchObject({
          message: expect.stringContaining("No Clerk project linked"),
        });
        expect(uiCapture.out).toBe("");
      }),
    );

    it.effect("errors when not authenticated", () =>
      Effect.gen(function* () {
        yield* captureLogAndUi;
        const { exit } = yield* run("patch", { json: PATCH_JSON, yes: true }, { apiKey: false });

        expect(reportedFailureOf(exit)).toMatchObject({
          message: expect.stringContaining("Not authenticated"),
        });
      }),
    );

    it.effect("patch sends PATCH to the development instance and prints the result", () =>
      Effect.gen(function* () {
        const { captured, uiCapture } = yield* captureLogAndUi;
        const { exit, requests } = yield* run("patch", { json: PATCH_JSON, yes: true });

        expect(Exit.isSuccess(exit)).toBe(true);
        expect(requestLines(requests)).toEqual([`GET ${CONFIG_URL}`, `PATCH ${CONFIG_URL}`]);
        expect(captured.out).toBe(JSON.stringify(UPDATED, null, 2));
        expect(captured.err).toContain("Updating config on");
        expect(captured.err).toContain("Config pushed successfully");
        expect(captured.err).toContain("clerk config pull");
        expect(uiCapture.out).toContain("Patching configuration");
      }),
    );

    it.effect("prints the diff of what changes", () =>
      Effect.gen(function* () {
        const { captured } = yield* captureLogAndUi;
        yield* run("patch", { json: PATCH_JSON, yes: true });

        expect(captured.stderr).toContain("  session:");
        expect(captured.stderr).toContain("    lifetime:");
        expect(captured.err).toContain("- 604800");
        expect(captured.err).toContain("+ 3600");
      }),
    );

    it.effect("put sends PUT and says it is replacing", () =>
      Effect.gen(function* () {
        const { captured, uiCapture } = yield* captureLogAndUi;
        const { requests } = yield* run("put", { json: JSON.stringify(UPDATED), yes: true });

        expect(requestLines(requests)).toEqual([`GET ${CONFIG_URL}`, `PUT ${CONFIG_URL}`]);
        expect(captured.err).toContain("Replacing config on");
        expect(uiCapture.out).toContain("Replacing configuration");
      }),
    );

    it.effect("--app works without a linked profile", () =>
      Effect.gen(function* () {
        yield* captureLogAndUi;
        const { requests } = yield* run(
          "patch",
          { app: "app_1", json: PATCH_JSON, yes: true },
          { profiles: {} },
        );

        expect(requests.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
          "GET /v1/platform/applications/app_1",
          "GET /v1/platform/applications/app_1/instances/ins_dev/config",
          "PATCH /v1/platform/applications/app_1/instances/ins_dev/config",
        ]);
      }),
    );

    it.effect("--instance prod targets the production instance", () =>
      Effect.gen(function* () {
        yield* captureLogAndUi;
        const { requests } = yield* run("patch", {
          json: PATCH_JSON,
          instance: "prod",
          yes: true,
        });

        expect(writesOf(requests)[0]!.url).toContain("/instances/ins_prod/config");
      }),
    );

    it.effect("--instance with a literal ID passes through", () =>
      Effect.gen(function* () {
        yield* captureLogAndUi;
        const { requests } = yield* run("patch", {
          json: PATCH_JSON,
          instance: "ins_custom",
          yes: true,
        });

        expect(writesOf(requests)[0]!.url).toContain("/instances/ins_custom/config");
      }),
    );

    it.effect.each([["patch"], ["put"]] as Array<["patch" | "put"]>)(
      "%s strips config_version from the payload before sending",
      ([method]) =>
        Effect.gen(function* () {
          yield* captureLogAndUi;
          const { requests } = yield* run(method, {
            json: JSON.stringify({ ...UPDATED, config_version: 7 }),
            yes: true,
          });

          expect(JSON.parse(writesOf(requests)[0]!.body)).toEqual(UPDATED);
        }),
    );

    it.effect.each([["patch"], ["put"]] as Array<["patch" | "put"]>)(
      "%s sends ?destructive=true only with --destructive",
      ([method]) =>
        Effect.gen(function* () {
          yield* captureLogAndUi;
          const json = JSON.stringify(UPDATED);
          const plain = yield* run(method, { json, yes: true });
          const destructive = yield* run(method, { json, yes: true, destructive: true });

          expect(writesOf(plain.requests)[0]!.url).toBe(CONFIG_URL);
          expect(writesOf(destructive.requests)[0]!.url).toBe(`${CONFIG_URL}?destructive=true`);
        }),
    );

    it.effect("patch skips the write when the payload matches the current config", () =>
      Effect.gen(function* () {
        const { captured } = yield* captureLogAndUi;
        const { requests } = yield* run("patch", { json: '{"session":{"lifetime":604800}}' });

        expect(writesOf(requests)).toEqual([]);
        expect(captured.err).toContain("No changes detected");
      }),
    );

    it.effect("put skips the write when the payload matches the current config", () =>
      Effect.gen(function* () {
        const { captured } = yield* captureLogAndUi;
        const { requests } = yield* run("put", { json: JSON.stringify(CURRENT) });

        expect(writesOf(requests)).toEqual([]);
        expect(captured.err).toContain("No changes detected");
      }),
    );

    it.effect("put detects no changes when the current config has config_version", () =>
      Effect.gen(function* () {
        const { captured } = yield* captureLogAndUi;
        const { requests } = yield* run(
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
      }),
    );

    it.effect("an API error fails with the push context", () =>
      Effect.gen(function* () {
        const { uiCapture } = yield* captureLogAndUi;
        const { exit } = yield* run(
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
      }),
    );
  });

  // The response goes to stdout, which an agent reads. If Clerk echoes a
  // saved credential back, it must not land there, dry run or not.
  it.effect.each([{ dryRun: false }, { dryRun: true }])(
    "patch redacts secrets in the response it prints (dryRun: $dryRun)",
    ({ dryRun }) =>
      Effect.gen(function* () {
        const { captured } = yield* captureLogAndUi;
        const echoed = {
          connection_oauth_google: {
            enabled: true,
            client_id: "client.apps.googleusercontent.com",
            client_secret: "FAKE_OAUTH_SECRET",
          },
        };
        const respond = (request: RecordedRequest) =>
          request.method === "GET" ? respondDefault(request) : jsonResponse(echoed);

        yield* run(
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
      }),
  );

  // `clerk deploy`'s `oauth.setup` payload holds `<key>` under each credential
  // key for the user to replace. Saved as is, the placeholder would become the
  // production credential.
  describe("oauth.setup placeholders", () => {
    const patchGoogle = Effect.fn("patchGoogle")(function* (
      credentials: Record<string, string>,
      dryRun = false,
    ) {
      const { exit, requests } = yield* run("patch", {
        json: JSON.stringify({ connection_oauth_google: { enabled: true, ...credentials } }),
        yes: true,
        dryRun,
      });
      return { exit, writes: writesOf(requests).map((r) => r.method) };
    });

    it.effect.each([{ dryRun: false }, { dryRun: true }])(
      "refuses a field that still holds its placeholder (dryRun: $dryRun)",
      ({ dryRun }) =>
        Effect.gen(function* () {
          yield* captureLogAndUi;
          const { exit, writes } = yield* patchGoogle(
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
        }),
    );

    it.effect("names every field still holding its placeholder", () =>
      Effect.gen(function* () {
        yield* captureLogAndUi;
        const { exit, writes } = yield* patchGoogle({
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
      }),
    );

    // Only the exact `<key>` under `key` is the report's: anything else may be
    // a real credential.
    it.effect.each(["<fake-client-secret>", "x<client_secret>", "<client_id>"])(
      "saves a client_secret of %j",
      (clientSecret) =>
        Effect.gen(function* () {
          yield* captureLogAndUi;
          const { exit, writes } = yield* patchGoogle({
            client_id: "client.apps.googleusercontent.com",
            client_secret: clientSecret,
          });

          expect(Exit.isSuccess(exit)).toBe(true);
          expect(writes).toEqual(["PATCH"]);
        }),
    );
  });

  // `clerk config` prints secret-named values as `[REDACTED]`. Fed back in,
  // that text would be saved over the real secret.
  describe("[REDACTED] values", () => {
    const push = Effect.fn("push")(function* (
      op: "patch" | "put",
      payload: Record<string, unknown>,
      dryRun = false,
    ) {
      const { exit, requests } = yield* run(op, {
        json: JSON.stringify(payload),
        yes: true,
        dryRun,
      });
      return { exit, writes: writesOf(requests).map((r) => r.method) };
    });

    it.effect.each([
      { op: "patch" as const, dryRun: false },
      { op: "patch" as const, dryRun: true },
      { op: "put" as const, dryRun: false },
      { op: "put" as const, dryRun: true },
    ])("$op refuses a secret that is still [REDACTED] (dryRun: $dryRun)", ({ op, dryRun }) =>
      Effect.gen(function* () {
        yield* captureLogAndUi;
        const { exit, writes } = yield* push(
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
      }),
    );

    it.effect("names every secret still holding [REDACTED]", () =>
      Effect.gen(function* () {
        yield* captureLogAndUi;
        const { exit, writes } = yield* push("patch", {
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
      }),
    );

    // Only the exact text, and only under a key the redaction covers.
    it.effect.each([
      {
        label: "under a key that isn't secret-named",
        payload: { session: { name: "[REDACTED]" } },
      },
      {
        label: "inside a longer secret",
        payload: { connection_oauth_google: { enabled: true, client_secret: "x[REDACTED]" } },
      },
    ])("saves [REDACTED] $label", ({ payload }) =>
      Effect.gen(function* () {
        yield* captureLogAndUi;
        const { exit, writes } = yield* push("patch", payload);

        expect(Exit.isSuccess(exit)).toBe(true);
        expect(writes).toEqual(["PATCH"]);
      }),
    );
  });

  describe("confirmation", () => {
    it.effect("asks before writing and writes when confirmed", () =>
      Effect.gen(function* () {
        yield* captureLogAndUi;
        const { requests, prompted } = yield* run(
          "patch",
          { json: PATCH_JSON },
          { confirms: [true] },
        );

        expect(prompted).toEqual(["Proceed?"]);
        expect(writesOf(requests)).toHaveLength(1);
      }),
    );

    it.effect("a declined prompt writes nothing and pauses", () =>
      Effect.gen(function* () {
        const { uiCapture } = yield* captureLogAndUi;
        const { exit, requests } = yield* run("patch", { json: PATCH_JSON }, { confirms: [false] });

        expect(reportedFailureOf(exit)).toMatchObject({ kind: "abort" });
        expect(writesOf(requests)).toEqual([]);
        expect(uiCapture.out).toContain("Paused");
      }),
    );

    it.effect("put warns that it overwrites everything before asking", () =>
      Effect.gen(function* () {
        const { captured } = yield* captureLogAndUi;
        yield* run("put", { json: JSON.stringify(UPDATED) }, { confirms: [true] });

        expect(captured.err).toContain("This will overwrite the entire instance configuration.");
      }),
    );

    it.effect("--yes skips the prompt", () =>
      Effect.gen(function* () {
        const { captured } = yield* captureLogAndUi;
        const { prompted } = yield* run("put", { json: JSON.stringify(UPDATED), yes: true });

        expect(prompted).toEqual([]);
        expect(captured.err).not.toContain("overwrite the entire");
      }),
    );

    it.effect("agent mode skips the prompt and the frame", () =>
      Effect.gen(function* () {
        const { captured, uiCapture } = yield* captureLogAndUi;
        const { exit, prompted } = yield* run("patch", { json: PATCH_JSON }, { mode: "agent" });

        expect(Exit.isSuccess(exit)).toBe(true);
        expect(prompted).toEqual([]);
        expect(captured.out).toBe(JSON.stringify(UPDATED, null, 2));
        expect(uiCapture.out).toBe("");
      }),
    );
  });

  describe("dry run", () => {
    it.effect("patch sends PATCH with ?dry_run=true and prints the projected result", () =>
      Effect.gen(function* () {
        const { captured } = yield* captureLogAndUi;
        const { requests, prompted } = yield* run("patch", { json: PATCH_JSON, dryRun: true });

        expect(requestLines(requests)).toEqual([
          `GET ${CONFIG_URL}`,
          `PATCH ${CONFIG_URL}?dry_run=true`,
        ]);
        expect(prompted).toEqual([]);
        expect(captured.out).toBe(JSON.stringify(UPDATED, null, 2));
        expect(captured.err).toContain("[dry-run] Proposing PATCH config on");
        expect(captured.err).toContain("[dry-run] Validation passed — no changes applied");
        expect(captured.err).toMatch(/clerk config patch.* without .*--dry-run/);
      }),
    );

    it.effect("put sends PUT with ?dry_run=true", () =>
      Effect.gen(function* () {
        const { captured } = yield* captureLogAndUi;
        const { requests } = yield* run("put", { json: JSON.stringify(UPDATED), dryRun: true });

        expect(writesOf(requests).map((r) => `${r.method} ${r.url}`)).toEqual([
          `PUT ${CONFIG_URL}?dry_run=true`,
        ]);
        expect(captured.err).toMatch(/clerk config put.* without .*--dry-run/);
      }),
    );

    it.effect("reports no changes without hitting the server", () =>
      Effect.gen(function* () {
        const { captured } = yield* captureLogAndUi;
        const { requests } = yield* run("patch", {
          json: '{"session":{"lifetime":604800}}',
          dryRun: true,
        });

        expect(writesOf(requests)).toEqual([]);
        expect(captured.err).toContain("[dry-run] No changes detected");
      }),
    );

    it.effect("surfaces server validation errors", () =>
      Effect.gen(function* () {
        yield* captureLogAndUi;
        const { exit } = yield* run(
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
      }),
    );
  });

  describe("keyless target", () => {
    const envFile = `CLERK_SECRET_KEY=${SECRET_KEY}\n`;
    const keylessJson = '{"instance":{"support_email":"new@example.com"}}';
    const pathsOf = (requests: ReadonlyArray<RecordedRequest>) =>
      requests.map((r) => `${r.method} ${new URL(r.url).pathname}`);

    it.effect("patch applies the payload without an account", () =>
      Effect.gen(function* () {
        const { captured } = yield* captureLogAndUi;
        const { exit, requests } = yield* run(
          "patch",
          { json: keylessJson, yes: true },
          { profiles: {}, envFile, apiKey: false },
        );

        expect(Exit.isSuccess(exit)).toBe(true);
        expect(pathsOf(requests)).toEqual(["GET /v1/instance", "PATCH /v1/instance"]);
        expect(captured.err).toContain("Config pushed successfully");
        expect(captured.err).toContain("this accountless application");
      }),
    );

    it.effect("patch --dry-run sends nothing", () =>
      Effect.gen(function* () {
        const { captured } = yield* captureLogAndUi;
        const { exit, requests } = yield* run(
          "patch",
          { json: keylessJson, dryRun: true },
          { profiles: {}, envFile, apiKey: false },
        );

        expect(Exit.isSuccess(exit)).toBe(true);
        expect(pathsOf(requests)).toEqual(["GET /v1/instance"]);
        expect(captured.err).toContain("[dry-run] Nothing sent — no changes applied");
        expect(captured.err).toMatch(/clerk config patch.* without .*--dry-run/);
      }),
    );

    it.effect("patch rejects unreachable keys before showing a diff or touching the API", () =>
      Effect.gen(function* () {
        const { captured, uiCapture } = yield* captureLogAndUi;
        const { exit, requests } = yield* run(
          "patch",
          { json: '{"session":{"lifetime":1}}', yes: true },
          { profiles: {}, envFile, apiKey: false },
        );

        expect(reportedFailureOf(exit)).toMatchObject({
          message: expect.stringContaining("Unsupported config key"),
          exitCode: EXIT_CODE.USAGE,
        });
        // The refusal reads the instance once, to word itself; nothing else is sent.
        expect(pathsOf(requests)).toEqual(["GET /v1/instance"]);
        expect(captured.err).not.toContain("Updating config");
        expect(uiCapture.out).toBe("");
      }),
    );

    it.effect("put explains that a full replace needs a claimed application", () =>
      Effect.gen(function* () {
        yield* captureLogAndUi;
        const { exit, requests } = yield* run(
          "put",
          { json: '{"instance":{}}', yes: true },
          { profiles: {}, envFile, apiKey: false },
        );

        expect(reportedFailureOf(exit)).toMatchObject({
          message: expect.stringContaining(
            "Replacing the entire configuration is only available for a claimed application",
          ),
          code: ERROR_CODE.AUTH_REQUIRED,
        });
        expect(pathsOf(requests)).toEqual(["GET /v1/instance"]);
      }),
    );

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
    it.effect(
      "patch tells a claimed application how to reach the setting, without calling it unclaimed",
      () =>
        Effect.gen(function* () {
          yield* captureLogAndUi;
          const { exit } = yield* keylessRun("patch", usernamePatch, workspace("org_123"));

          const message = messageOf(exit);
          expect(message).not.toContain("unclaimed");
          expect(message).toContain("Unsupported config key with only a secret key: auth_username");
          expect(message).toContain("Supported top-level keys: instance");
          expect(message).toContain(
            "This application belongs to a Clerk account, so a secret key can't change auth_username.",
          );
          expect(message).toContain(
            "Pass `--app <id> --instance <dev|prod>` (or run `clerk link`)",
          );
          expect(message).toContain("`clerk auth login` or `CLERK_PLATFORM_API_KEY`");
          expect(message).toContain("A login alone isn't enough while the secret key from .env");
        }),
    );

    it.effect("patch keeps the claim-the-app wording for an unclaimed application", () =>
      Effect.gen(function* () {
        yield* captureLogAndUi;
        const { exit } = yield* keylessRun("patch", usernamePatch, workspace(null));

        const message = messageOf(exit);
        expect(message).toContain("for an unclaimed accountless application: auth_username");
        expect(message).toContain("Run `clerk auth login` to claim the application");
        expect(message).not.toContain("belongs to a Clerk account");
      }),
    );

    // Without an answer, the message covers both, and never calls it unclaimed.
    it.effect(
      "patch covers both cases when Clerk can't say whether the application is claimed",
      () =>
        Effect.gen(function* () {
          yield* captureLogAndUi;
          const { exit } = yield* keylessRun("patch", usernamePatch, workspace("fail"));

          const message = messageOf(exit);
          expect(message).toContain("Unsupported config key with only a secret key: auth_username");
          expect(message).toContain(
            "If this application is unclaimed, run `clerk auth login` to claim it",
          );
          expect(message).toContain(
            "If it belongs to a Clerk account, a secret key can't change auth_username.",
          );
          expect(message).not.toContain("for an unclaimed accountless application");
        }),
    );

    it.effect("put on a claimed application points at the account, not at claiming it", () =>
      Effect.gen(function* () {
        yield* captureLogAndUi;
        const { exit } = yield* keylessRun("put", "{}", workspace("org_123"));

        const message = messageOf(exit);
        expect(message).toContain("a secret key can't replace the whole config");
        expect(message).not.toContain("unclaimed");
      }),
    );

    // A patch diffs against a pull, but the warning is the pull command's alone.
    it.effect("patch of a claimed application's instance doesn't warn about the pull", () =>
      Effect.gen(function* () {
        const { captured } = yield* captureLogAndUi;
        const respond = (request: RecordedRequest) =>
          request.method === "GET" ? workspace("org_123")(request) : respondDefault(request);

        const { exit } = yield* keylessRun("patch", keylessJson, respond);

        expect(Exit.isSuccess(exit)).toBe(true);
        expect(captured.err).not.toContain("only reads");
      }),
    );

    it.effect("a valid patch that doesn't touch instance never reads it", () =>
      Effect.gen(function* () {
        yield* captureLogAndUi;
        const respond = () => jsonResponse({ object: "organization_settings", enabled: true });

        const { requests } = yield* keylessRun(
          "patch",
          '{"organization_settings":{"enabled":true}}',
          respond,
        );

        expect(pathsOf(requests)).not.toContain("GET /v1/instance");
      }),
    );
  });
});
