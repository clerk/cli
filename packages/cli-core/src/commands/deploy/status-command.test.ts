import { describe, expect, it, test, vi } from "@effect/vitest";
import { Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { captureLog, captureUi, forceMode, testMainLayer } from "../../test/lib/effect.ts";
import { captureTelemetryPayload } from "../../test/lib/stubs.ts";
import {
  failureOf,
  fakePlatform,
  jsonResponse,
  notARepo,
  type RecordedRequest,
} from "../../test/lib/platform.ts";
import type { Profile } from "../../startup/config.ts";
import { ERROR_CODE, EXIT_CODE } from "../../startup/errors.ts";
import { toFailure } from "../../lib/errors.ts";
import { CommandFailure } from "../../startup/failure.ts";
import { reportError } from "../../cli-program.ts";
import { _setCliPrefix } from "../../lib/cli-invocation.ts";
import { deployStatusExitCode, deployStatusProgram, humanNextAction } from "./status-command.ts";
import type { DeployStatusReport } from "./status-report.ts";

// The test process isn't a clerk install, so commands would start with bun
// and the test runner. Tests that cover the prefix pass one explicitly.
_setCliPrefix("clerk");

const CONFIG_DIR = "/fake-clerk";
const CONFIG_PATH = `${CONFIG_DIR}/config.json`;
const CWD = "/project";
const PLAPI_URL = "https://test-api.clerk.com";
const APP_PATH = "/v1/platform/applications/app_1";

const PROFILE: Profile = {
  workspaceId: "",
  appId: "app_1",
  appName: "app",
  instances: { development: "ins_dev" },
};

type DomainStatus = {
  status: string;
  dns?: { status: string; required?: boolean };
  ssl?: { status: string; required?: boolean };
  mail?: { status: string; required?: boolean };
};

const completeStatus = (): DomainStatus => ({
  status: "complete",
  dns: { status: "complete" },
  ssl: { status: "complete", required: true },
  mail: { status: "complete", required: true },
});

const pendingDnsStatus = (): DomainStatus => ({
  status: "incomplete",
  dns: { status: "not_started" },
  ssl: { status: "complete", required: true },
  mail: { status: "complete", required: true },
});

const pendingSslStatus = (): DomainStatus => ({
  status: "incomplete",
  dns: { status: "complete" },
  ssl: { status: "pending", required: true },
  mail: { status: "complete", required: true },
});

const pendingMailStatus = (): DomainStatus => ({
  status: "incomplete",
  dns: { status: "complete" },
  ssl: { status: "complete", required: true },
  mail: { status: "pending", required: true },
});

const allPendingStatus = (): DomainStatus => ({
  status: "incomplete",
  dns: { status: "not_started" },
  ssl: { status: "not_started", required: true },
  mail: { status: "not_started", required: true },
});

const FRONTEND_API_RECORD = {
  host: "clerk.example.com",
  value: "frontend-api.clerk.services",
  required: true,
};

const domain = (cnameTargets?: unknown[]) => ({
  object: "domain",
  id: "dmn_1",
  name: "example.com",
  is_satellite: false,
  is_provider_domain: false,
  frontend_api_url: "https://clerk.example.com",
  accounts_portal_url: "https://accounts.example.com",
  development_origin: "",
  ...(cnameTargets && { cname_targets: cnameTargets }),
});

const GOOGLE_SCHEMA = {
  properties: {
    connection_oauth_google: {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
        client_id: { type: "string" },
        client_secret: { type: "string", "x-clerk-sensitive": true },
      },
    },
  },
};

const APPLE_SCHEMA = {
  properties: {
    connection_oauth_apple: {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
        authenticatable: { type: "boolean" },
        client_id: { type: "string" },
        client_secret: { type: "string", "x-clerk-sensitive": true },
        team_id: { type: "string" },
        key_id: { type: "string" },
        bundle_id: { type: "string" },
      },
    },
  },
};

const GOOGLE_CONFIGURED = {
  connection_oauth_google: { enabled: true, client_id: "x", client_secret: "y" },
};
const GOOGLE_ENABLED = { connection_oauth_google: { enabled: true } };

interface Scenario {
  readonly mode?: "human" | "agent";
  readonly wait?: boolean;
  readonly linked?: boolean;
  /** Whether the application has a production instance. */
  readonly production?: boolean;
  readonly domains?: unknown[];
  readonly devConfig?: Record<string, unknown>;
  /** The production configuration, or the response that fails its read. */
  readonly prodConfig?: Record<string, unknown> | Response;
  readonly schema?: Record<string, unknown>;
  /** Domain status reads, in order; the last one repeats. */
  readonly statuses?: ReadonlyArray<DomainStatus | Response>;
  readonly trigger?: () => Response;
  readonly iosApplications?: unknown;
  readonly nativeSettings?: unknown;
  /** Delay the domain-status response, in real milliseconds. */
  readonly statusDelayMs?: number;
  /** The request Ctrl-C lands on: it never answers, and the run is interrupted. */
  readonly interruptOn?: (request: RecordedRequest, path: string) => boolean;
  readonly env?: Record<string, string>;
  /** Files in the project besides its config. */
  readonly files?: Record<string, string>;
}

const pathOf = (request: RecordedRequest) => new URL(request.url).pathname;

function plapiServer(scenario: Scenario) {
  const {
    production = true,
    domains = [domain([FRONTEND_API_RECORD])],
    devConfig = GOOGLE_ENABLED,
    prodConfig = GOOGLE_CONFIGURED,
    schema = GOOGLE_SCHEMA,
    statuses = [completeStatus()],
    trigger = () => jsonResponse({ status: "incomplete", domain_id: "dmn_1", last_run_at: null }),
    iosApplications = [],
    nativeSettings = { object: "native_settings", api_enabled: true },
    statusDelayMs,
    interruptOn,
  } = scenario;
  let statusReads = 0;
  const server = { hung: false, respond };
  return server;

  async function respond(request: RecordedRequest): Promise<Response> {
    const path = pathOf(request);
    if (interruptOn?.(request, path)) {
      server.hung = true;
      return new Promise<Response>(() => {});
    }
    if (path === APP_PATH) {
      const instances = [
        { instance_id: "ins_dev", environment_type: "development", publishable_key: "pk_dev" },
        ...(production
          ? [
              {
                instance_id: "ins_prod",
                environment_type: "production",
                publishable_key: "pk_live",
              },
            ]
          : []),
      ];
      return jsonResponse({ application_id: "app_1", name: "app", instances });
    }
    if (path === `${APP_PATH}/domains`) {
      return jsonResponse({ data: domains, total_count: domains.length });
    }
    if (path.endsWith("/config/schema")) return jsonResponse(schema);
    if (path === `${APP_PATH}/instances/ins_dev/config`) return jsonResponse(devConfig);
    if (path === `${APP_PATH}/instances/ins_prod/config`) {
      return prodConfig instanceof Response ? prodConfig.clone() : jsonResponse(prodConfig);
    }
    if (path.endsWith("/native_settings")) return jsonResponse(nativeSettings);
    if (path.endsWith("/native_applications/ios")) return jsonResponse(iosApplications);
    if (request.method === "POST" && path.endsWith("/dns_check")) return trigger();
    if (path.endsWith("/status")) {
      const next = statuses[Math.min(statusReads++, statuses.length - 1)]!;
      if (statusDelayMs) await Bun.sleep(statusDelayMs);
      return next instanceof Response ? next.clone() : jsonResponse(next);
    }
    return new Response("not found", { status: 404 });
  }
}

const serverError = () =>
  new Response(JSON.stringify({ errors: [{ code: "server_error", message: "boom" }] }), {
    status: 500,
  });

/** Real time for the fake HTTP client's promises to settle between clock ticks. */
const settle = Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 0)));

/**
 * Run `clerk deploy status` over a fake platform, advancing the test clock a
 * second at a time until it finishes, or interrupting it once the scenario's
 * `interruptOn` request is in flight.
 */
const runStatus = Effect.fn("runStatus")(function* (scenario: Scenario = {}) {
  const { mode = "agent", wait, linked = true, env = {}, files = {} } = scenario;
  const server = plapiServer(scenario);
  const platform = fakePlatform({
    env: {
      CLERK_PLATFORM_API_URL: PLAPI_URL,
      CLERK_PLATFORM_API_KEY: "ak_test",
      CLERK_CONFIG_DIR: CONFIG_DIR,
      ...env,
    },
    files: {
      ...files,
      ...(linked && { [CONFIG_PATH]: JSON.stringify({ profiles: { [CWD]: PROFILE } }) }),
    },
    respond: server.respond,
    spawn: notARepo,
  });

  const exit = yield* Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(deployStatusProgram({ wait, cwd: CWD }));
    while (fiber.pollUnsafe() === undefined) {
      if (server.hung) {
        yield* Fiber.interrupt(fiber);
        break;
      }
      yield* settle;
      yield* TestClock.adjust(1000);
    }
    return yield* Fiber.join(fiber);
  }).pipe(Effect.exit, Effect.provide(testMainLayer(platform.layer, mode)));

  return { exit, requests: platform.requests };
});

/**
 * End a run as its Commander action would: a report sets the exit code, and a
 * failure is thrown as the error the global handler receives.
 */
function endAsAction({ exit }: { exit: Exit.Exit<DeployStatusReport, unknown> }) {
  if (Exit.isSuccess(exit)) {
    process.exitCode = deployStatusExitCode(exit.value);
    return;
  }
  const error = failureOf(exit);
  if (error) throw new CommandFailure(toFailure(error));
  throw new Error("interrupted");
}

/**
 * The telemetry event a run as the Commander action sends. The capture is
 * promise-based startup code, so the run goes back into this test's services
 * (and its test clock) from inside it.
 */
const statusTelemetry = Effect.fn("statusTelemetry")(function* (scenario: Scenario = {}) {
  const run = Effect.runPromiseWith(yield* Effect.context<never>());
  return yield* Effect.promise(() =>
    captureTelemetryPayload(
      "deploy status",
      async () => endAsAction(await run(runStatus(scenario))),
      { captureError: true },
    ),
  );
});

const reportOf = (exit: Exit.Exit<DeployStatusReport, unknown>) => {
  if (!Exit.isSuccess(exit)) throw new Error("expected a report");
  return exit.value;
};

const requestLines = (requests: ReadonlyArray<RecordedRequest>) =>
  requests.map((r) => `${r.method} ${pathOf(r)}`);

function stripAnsi(value: string): string {
  return value.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g"), "");
}

/** The `log.*` output of a test, with `ui.*` output kept off the terminal. */
const capturedOutput = Effect.gen(function* () {
  yield* captureUi;
  return yield* captureLog;
});

describe("deploy status (Effect)", () => {
  describe("agent mode", () => {
    it.effect("no production instance reports not_started without a DNS check", () =>
      Effect.gen(function* () {
        const captured = yield* capturedOutput;

        const { exit, requests } = yield* runStatus({ production: false });

        const report = reportOf(exit);
        expect(report).toMatchObject({ state: "not_started", complete: false });
        expect(deployStatusExitCode(report)).toBe(EXIT_CODE.GENERAL);
        expect(JSON.parse(captured.out).state).toBe("not_started");
        expect(requestLines(requests)).not.toContain(`POST ${APP_PATH}/domains/dmn_1/dns_check`);
      }),
    );

    it.effect("a complete deploy triggers one DNS check and reports complete", () =>
      Effect.gen(function* () {
        const captured = yield* capturedOutput;

        const { exit, requests } = yield* runStatus();

        const report = reportOf(exit);
        expect(deployStatusExitCode(report)).toBe(EXIT_CODE.SUCCESS);
        expect(JSON.parse(captured.out)).toMatchObject({
          complete: true,
          state: "complete",
          domain: "example.com",
          domainStatus: { dns: "complete", ssl: "complete", mail: "complete" },
        });
        expect(requestLines(requests).filter((line) => line.endsWith("/dns_check"))).toEqual([
          `POST ${APP_PATH}/domains/dmn_1/dns_check`,
        ]);
      }),
    );

    it.effect("pending DNS reports the records to add, after one check and one read", () =>
      Effect.gen(function* () {
        const captured = yield* capturedOutput;

        const { exit, requests } = yield* runStatus({ statuses: [pendingDnsStatus()] });

        expect(deployStatusExitCode(reportOf(exit))).toBe(EXIT_CODE.GENERAL);
        const lines = requestLines(requests);
        const trigger = lines.indexOf(`POST ${APP_PATH}/domains/dmn_1/dns_check`);
        const read = lines.indexOf(`GET ${APP_PATH}/domains/dmn_1/status`);
        expect(trigger).toBeGreaterThanOrEqual(0);
        expect(trigger).toBeLessThan(read);
        expect(lines.filter((line) => line.endsWith("/status"))).toHaveLength(1);
        const payload = JSON.parse(captured.out);
        expect(payload).toMatchObject({
          state: "domain_pending",
          complete: false,
          domainStatus: { dns: "pending", ssl: "complete", mail: "complete" },
        });
        expect(payload.pendingDnsRecords).toEqual([{ type: "CNAME", ...FRONTEND_API_RECORD }]);
      }),
    );

    it.effect("an optional record passes through as required: false", () =>
      Effect.gen(function* () {
        const captured = yield* capturedOutput;

        yield* runStatus({
          domains: [
            domain([
              FRONTEND_API_RECORD,
              { host: "accounts.example.com", value: "accounts.clerk.services", required: false },
            ]),
          ],
          statuses: [pendingDnsStatus()],
        });

        const payload = JSON.parse(captured.out);
        expect(
          payload.pendingDnsRecords.map((r: { host: string; required: boolean }) => [
            r.host,
            r.required,
          ]),
        ).toEqual([
          ["clerk.example.com", true],
          ["accounts.example.com", false],
        ]);
      }),
    );
    it.effect("a failed status read fails the run and prints nothing", () =>
      Effect.gen(function* () {
        const captured = yield* capturedOutput;

        const { exit, requests } = yield* runStatus({ statuses: [serverError()] });

        expect(toFailure(failureOf(exit))).toMatchObject({ kind: "api" });
        expect(captured.out).toBe("");
        expect(requestLines(requests)).toContain(`POST ${APP_PATH}/domains/dmn_1/dns_check`);
      }),
    );

    it.effect("a DNS check already in flight is not an error", () =>
      Effect.gen(function* () {
        yield* capturedOutput;

        const { exit } = yield* runStatus({
          trigger: () => jsonResponse({ errors: [{ code: "conflict" }] }, 409),
        });

        expect(reportOf(exit).state).toBe("complete");
      }),
    );

    // A 404 from the domain's own endpoints means its status isn't readable yet.
    // The application was read moments earlier, so "re-link" would be wrong.
    const domainNotFound = () =>
      jsonResponse({ errors: [{ code: "resource_not_found", message: "not found" }] }, 404);
    const domainStatusUnreadable =
      "The production instance exists, but Clerk couldn't read its domain status yet. " +
      "Run `clerk deploy status` again shortly. " +
      "If the production instance was deleted, `clerk deploy status` reports `not_started` once Clerk stops listing it; then run `clerk deploy --domain`.";

    it.effect("a 404 on the domain status says the instance exists, not to re-link", () =>
      Effect.gen(function* () {
        const captured = yield* capturedOutput;

        const { exit } = yield* runStatus({ statuses: [domainNotFound()] });

        expect(toFailure(failureOf(exit))).toMatchObject({
          kind: "cli",
          code: ERROR_CODE.DEPLOY_INSTANCE_UNRESOLVED,
          message: domainStatusUnreadable,
        });
        expect(captured.out).toBe("");
      }),
    );

    it.effect("a 404 on the DNS check says the instance exists, not to re-link", () =>
      Effect.gen(function* () {
        yield* capturedOutput;

        const { exit, requests } = yield* runStatus({ trigger: domainNotFound });

        expect(toFailure(failureOf(exit))).toMatchObject({
          code: ERROR_CODE.DEPLOY_INSTANCE_UNRESOLVED,
          message: domainStatusUnreadable,
        });
        expect(requestLines(requests).filter((line) => line.endsWith("/status"))).toEqual([]);
      }),
    );

    it.effect("a 404 while waiting on DNS says the instance exists, not to re-link", () =>
      Effect.gen(function* () {
        yield* capturedOutput;

        const { exit } = yield* runStatus({
          wait: true,
          statuses: [pendingDnsStatus(), domainNotFound()],
        });

        expect(toFailure(failureOf(exit))).toMatchObject({
          code: ERROR_CODE.DEPLOY_INSTANCE_UNRESOLVED,
          message: domainStatusUnreadable,
        });
      }),
    );

    it.effect("an unlinked directory fails with not_linked", () =>
      Effect.gen(function* () {
        yield* capturedOutput;

        const { exit } = yield* runStatus({ linked: false });

        expect(toFailure(failureOf(exit))).toMatchObject({
          code: ERROR_CODE.NOT_LINKED,
          message:
            "No Clerk project linked to this directory. Run `clerk link`, then rerun `clerk deploy status`.",
        });
      }),
    );

    describe("not_linked message names the app the folder runs on", () => {
      const INIT_APP =
        "This folder holds a claim token a signed-out `clerk init` wrote to `.clerk/keyless.json`. " +
        "If no account owns that application yet, `clerk link` claims it into your account. " +
        "Run `clerk link` to link this folder, then rerun `clerk deploy status`.";
      const SDK_APP =
        "This folder holds a claim link a Clerk SDK wrote to `.clerk/.tmp/keyless.json`. " +
        "If no account owns that application yet, a person must run `clerk open` to claim it in the Dashboard. " +
        "Then run `clerk link` and choose it (agents: `clerk auth login` if needed, then `clerk apps list --json` and `clerk link --app <app_id>`), " +
        "then rerun `clerk deploy status`.";
      const PLAIN =
        "No Clerk project linked to this directory. Run `clerk link`, then rerun `clerk deploy status`.";

      /** An unlinked folder holding the keyless file a state names. */
      const unlinkedFolder = (state: "init_app" | "sdk_app" | "plain"): Record<string, string> => {
        if (state === "init_app") {
          return {
            [`${CWD}/.clerk/keyless.json`]: JSON.stringify({
              claimToken: "tok_init",
              createdAt: "2026-11-02T00:00:00.000Z",
            }),
          };
        }
        if (state === "sdk_app") {
          return {
            [`${CWD}/.clerk/.tmp/keyless.json`]: JSON.stringify({
              claimUrl: "https://dashboard.clerk.com/apps/claim?token=tok_sdk",
            }),
          };
        }
        return {};
      };

      it.effect.each([
        ["init_app", INIT_APP],
        ["sdk_app", SDK_APP],
        ["plain", PLAIN],
      ] as const)("%s folder: the agent JSON error carries the message", ([state, expected]) =>
        Effect.gen(function* () {
          const captured = yield* capturedOutput;

          const { exit } = yield* runStatus({ linked: false, files: unlinkedFolder(state) });
          captured.clear();
          // The handler renders for the mode the command ran in.
          yield* forceMode("agent");

          const exitCode = reportError(new CommandFailure(toFailure(failureOf(exit))), false);

          expect(exitCode).toBe(EXIT_CODE.GENERAL);
          expect(JSON.parse(captured.err.trim())).toEqual({
            error: { code: "not_linked", message: expected },
          });
        }),
      );

      it.effect("init_app folder in human mode prints the same message", () =>
        Effect.gen(function* () {
          yield* capturedOutput;

          const { exit } = yield* runStatus({
            mode: "human",
            linked: false,
            files: unlinkedFolder("init_app"),
          });

          expect(toFailure(failureOf(exit))).toMatchObject({
            code: ERROR_CODE.NOT_LINKED,
            message: INIT_APP,
          });
        }),
      );
    });

    it.effect("--wait polls with backoff until the domain verifies", () =>
      Effect.gen(function* () {
        yield* capturedOutput;

        const { exit, requests } = yield* runStatus({
          wait: true,
          statuses: [pendingDnsStatus(), pendingSslStatus(), completeStatus()],
        });

        expect(reportOf(exit)).toMatchObject({ state: "complete", complete: true });
        // The state read, then two polls.
        expect(requestLines(requests).filter((line) => line.endsWith("/status"))).toHaveLength(3);
      }),
    );

    it.effect("--wait gives up after five retries and reports what the last poll saw", () =>
      Effect.gen(function* () {
        yield* capturedOutput;

        const { exit, requests } = yield* runStatus({
          wait: true,
          statuses: [pendingDnsStatus(), pendingDnsStatus(), pendingSslStatus()],
        });

        expect(reportOf(exit)).toMatchObject({
          state: "domain_pending",
          domainStatus: { dns: "complete", ssl: "pending", mail: "complete" },
        });
        // The state read, the first wait read, then five retries.
        expect(requestLines(requests).filter((line) => line.endsWith("/status"))).toHaveLength(7);
      }),
    );

    it.effect("--wait stops on a failed poll", () =>
      Effect.gen(function* () {
        yield* capturedOutput;

        const { exit } = yield* runStatus({
          wait: true,
          statuses: [pendingDnsStatus(), serverError()],
        });

        expect(toFailure(failureOf(exit))).toMatchObject({ kind: "api" });
      }),
    );
  });

  describe("native-only Apple", () => {
    const nativeConnection = {
      enabled: true,
      authenticatable: true,
      bundle_id: "com.example.native",
    };
    const registration = {
      object: "ios_application",
      id: "ios_native",
      app_id_prefix: "ABCDE12345",
      bundle_id: "com.example.native",
    };
    const apple = (scenario: Scenario): Scenario => ({
      schema: APPLE_SCHEMA,
      devConfig: { connection_oauth_apple: { enabled: true } },
      prodConfig: { connection_oauth_apple: nativeConnection },
      ...scenario,
    });

    it.effect("an exact production registration completes Apple", () =>
      Effect.gen(function* () {
        yield* capturedOutput;

        const { exit, requests } = yield* runStatus(apple({ iosApplications: [registration] }));

        expect(reportOf(exit)).toMatchObject({ state: "complete", complete: true });
        expect(requestLines(requests)).toEqual(
          expect.arrayContaining([
            `GET ${APP_PATH}/instances/ins_prod/native_applications/ios`,
            `GET ${APP_PATH}/instances/ins_prod/native_settings`,
          ]),
        );
      }),
    );

    it.effect(
      "records verified native Apple registration as OAuth complete without web credentials",
      () =>
        Effect.gen(function* () {
          yield* capturedOutput;

          const { payload, error } = yield* statusTelemetry(
            apple({ iosApplications: [registration] }),
          );

          expect(error).toBeUndefined();
          expect(payload.components).toEqual({ dns: true, ssl: true, mail: true, oauth: true });
        }),
    );

    it.effect("a missing registration points at the Native Applications page", () =>
      Effect.gen(function* () {
        yield* capturedOutput;

        const { exit } = yield* runStatus(
          apple({ iosApplications: [{ ...registration, bundle_id: "com.example.other" }] }),
        );

        const report = reportOf(exit);
        expect(report.state).toBe("oauth_pending");
        expect(report.nativeAppleReadinessIssue).toEqual({
          bundleId: "com.example.native",
          reason: "registration-missing",
          dashboardUrl:
            "https://dashboard.clerk.com/apps/app_1/instances/ins_prod/native-applications",
        });
        expect(report.nextAction).not.toContain("missing production credentials: apple");
      }),
    );

    it.effect("a malformed native response is unverifiable, not missing", () =>
      Effect.gen(function* () {
        yield* capturedOutput;

        const { exit } = yield* runStatus(apple({ nativeSettings: { object: "native_settings" } }));

        const report = reportOf(exit);
        expect(report.nativeAppleReadinessIssue?.reason).toBe("verification-unavailable");
        expect(report.nextAction).toContain("don't create another registration");
      }),
    );

    it.effect("production cloned without a Bundle ID keeps development's native intent", () =>
      Effect.gen(function* () {
        yield* capturedOutput;

        const { exit, requests } = yield* runStatus(
          apple({
            devConfig: { connection_oauth_apple: nativeConnection },
            prodConfig: { connection_oauth_apple: { enabled: true, authenticatable: true } },
          }),
        );

        const report = reportOf(exit);
        expect(report.nativeAppleReadinessIssue).toMatchObject({ reason: "bundle-id-missing" });
        expect(report.nextAction).toContain("has no Bundle ID");
        expect(requestLines(requests).some((line) => line.includes("native_"))).toBe(false);
      }),
    );

    /** Production cloned without the Bundle ID development's native-only Apple has. */
    const clonedWithoutBundleId = (scenario: Scenario = {}): Scenario =>
      apple({
        devConfig: { connection_oauth_apple: nativeConnection },
        prodConfig: { connection_oauth_apple: { enabled: true, authenticatable: true } },
        ...scenario,
      });

    // `oauth.setup` asks for web credentials (Services ID, .p8 key), which
    // native-only Apple doesn't use; an entry there would bury the Bundle ID
    // fix the readiness issue carries.
    it.effect("leaves native-only Apple out of oauth.setup", () =>
      Effect.gen(function* () {
        yield* capturedOutput;

        const report = reportOf((yield* runStatus(clonedWithoutBundleId())).exit);

        expect(report.state).toBe("oauth_pending");
        // Still pending: the readiness issue is what's missing.
        expect(report.oauth.pending).toEqual(["apple"]);
        expect(report.oauth.setup).toEqual([]);
        expect(report.nativeAppleReadinessIssue?.reason).toBe("bundle-id-missing");
        expect(report.nextAction).toContain("has no Bundle ID");
        expect(report.nextAction).not.toContain("oauth.setup");
      }),
    );

    // A Bundle ID with no web credentials reads as native-only, but the app may
    // also offer Apple sign-in on the web, which development serves with
    // Clerk's shared credentials. The wizard asks; the report says it.
    it.effect("says web Sign in with Apple still needs web credentials", () =>
      Effect.gen(function* () {
        yield* capturedOutput;

        const report = reportOf((yield* runStatus(clonedWithoutBundleId())).exit);

        expect(report.nextAction).toContain(
          "If the app also offers Sign in with Apple on the web, production needs Apple web " +
            "credentials too; the user can add them with `clerk deploy` in a terminal.",
        );
      }),
    );

    it.effect("leaves native-only Apple out of oauth.setup while the domain is pending", () =>
      Effect.gen(function* () {
        yield* capturedOutput;

        const report = reportOf(
          (yield* runStatus(clonedWithoutBundleId({ statuses: [allPendingStatus()] }))).exit,
        );

        expect(report.state).toBe("domain_pending");
        expect(report.oauth.setup).toEqual([]);
        expect(report.nextAction).toContain("has no Bundle ID");
      }),
    );

    it.effect("sends a pending Google to oauth.setup next to the native Apple guidance", () =>
      Effect.gen(function* () {
        yield* capturedOutput;

        const report = reportOf(
          (yield* runStatus(
            clonedWithoutBundleId({
              schema: {
                properties: {
                  ...APPLE_SCHEMA.properties,
                  ...GOOGLE_SCHEMA.properties,
                },
              },
              devConfig: { connection_oauth_apple: nativeConnection, ...GOOGLE_ENABLED },
              prodConfig: {
                connection_oauth_apple: { enabled: true, authenticatable: true },
                ...GOOGLE_ENABLED,
              },
            }),
          )).exit,
        );

        expect(report.state).toBe("oauth_pending");
        expect(report.oauth.pending).toEqual(["apple", "google"]);
        expect(report.oauth.setup.map((entry) => entry.provider)).toEqual(["google"]);
        expect(report.nextAction).toContain("has no Bundle ID");
        expect(report.nextAction).toContain("also missing production credentials: google");
        expect(report.nextAction).toContain("For each entry in `oauth.setup`");
        // The wizard would ask for Apple web credentials first.
        expect(report.nextAction).not.toContain("in a terminal to enter them interactively");
      }),
    );
  });

  describe("Ctrl-C", () => {
    it.effect("while resolving the linked application reports interrupted", () =>
      Effect.gen(function* () {
        const captured = yield* capturedOutput;

        const { exit } = yield* runStatus({ interruptOn: (_, path) => path === APP_PATH });

        expect(Exit.hasInterrupts(exit)).toBe(true);
        expect(JSON.parse(captured.out).state).toBe("interrupted");
      }),
    );

    it.effect("during the preflight reports interrupted, not not_started", () =>
      Effect.gen(function* () {
        const captured = yield* capturedOutput;

        const { exit } = yield* runStatus({
          interruptOn: (request) => request.method === "POST",
        });

        expect(Exit.hasInterrupts(exit)).toBe(true);
        const payload = JSON.parse(captured.out);
        expect(payload).toMatchObject({ complete: false, state: "interrupted", domain: null });
        expect(payload.nextAction).toContain("Run `clerk deploy status` again");
      }),
    );

    it.effect("during the state read reports interrupted", () =>
      Effect.gen(function* () {
        const captured = yield* capturedOutput;

        const { exit } = yield* runStatus({ interruptOn: (_, path) => path.endsWith("/status") });

        expect(Exit.hasInterrupts(exit)).toBe(true);
        expect(JSON.parse(captured.out).state).toBe("interrupted");
      }),
    );

    it.effect("mid-wait reports what the last completed poll established", () =>
      Effect.gen(function* () {
        const captured = yield* capturedOutput;

        let reads = 0;
        const { exit } = yield* runStatus({
          wait: true,
          statuses: [pendingDnsStatus(), pendingSslStatus()],
          interruptOn: (_, path) => path.endsWith("/status") && ++reads > 2,
        });

        expect(Exit.hasInterrupts(exit)).toBe(true);
        const payload = JSON.parse(captured.out);
        expect(payload.state).toBe("domain_pending");
        // From the poll, not the state read, which still had DNS pending.
        expect(payload.domainStatus).toEqual({ dns: "complete", ssl: "pending", mail: "complete" });
      }),
    );

    // The interrupted report carries the last observation rather than a
    // hardcoded "not verified", so a deploy that was already complete when
    // the interrupt landed says so. The exit code is what tells a script the
    // command did not finish.
    it.effect("mid-wait on an already complete deploy still reports complete", () =>
      Effect.gen(function* () {
        const captured = yield* capturedOutput;

        let reads = 0;
        const { exit } = yield* runStatus({
          wait: true,
          interruptOn: (_, path) => path.endsWith("/status") && ++reads > 1,
        });

        expect(Exit.hasInterrupts(exit)).toBe(true);
        expect(JSON.parse(captured.out)).toMatchObject({ complete: true, state: "complete" });
      }),
    );

    it.effect("in human mode during the preflight prints only the next action", () =>
      Effect.gen(function* () {
        const captured = yield* capturedOutput;

        yield* runStatus({ mode: "human", interruptOn: (request) => request.method === "POST" });

        const output = stripAnsi(captured.err);
        expect(output).toContain("Interrupted before the deploy status could be read");
        expect(output).not.toContain("OAuth");
        expect(captured.out).toBe("");
      }),
    );
  });

  describe("human mode", () => {
    const human = (scenario: Scenario = {}) => runStatus({ mode: "human", ...scenario });

    it.effect("not_started prints a readable status block and no JSON", () =>
      Effect.gen(function* () {
        const captured = yield* capturedOutput;

        yield* human({ production: false });

        expect(captured.out).toBe("");
        const output = stripAnsi(captured.err);
        expect(output).toContain("No production instance yet.");
        expect(output).toContain("Run `clerk deploy` to set it up.");
        expect(output).toContain(
          "If `clerk deploy` just created it, Clerk may not list it yet: run `clerk deploy` again " +
            "with the same domain instead of choosing a new one.",
        );
        expect(output).not.toContain("ask the user");
        expect(output).not.toContain("OAuth");
      }),
    );

    it.effect("domain_provisioning does not claim OAuth was checked", () =>
      Effect.gen(function* () {
        const captured = yield* capturedOutput;

        yield* human({ domains: [] });

        const output = stripAnsi(captured.err);
        expect(output).toContain("its domain is still provisioning");
        // Same advice as the wizard's: until the domain shows, `clerk deploy
        // --domain` is refused and a bare `clerk deploy` has nothing to resume.
        expect(output).toContain(
          "Run `clerk deploy status` again shortly, and run `clerk deploy` again once it shows the domain.",
        );
        expect(output).not.toContain("to finish setup");
        expect(output).not.toContain("OAuth");
      }),
    );

    it.effect("oauth_pending tells the person to finish the wizard", () =>
      Effect.gen(function* () {
        const captured = yield* capturedOutput;

        yield* human({ prodConfig: GOOGLE_ENABLED });

        const output = stripAnsi(captured.err);
        expect(output).toContain("OAuth    pending: google");
        expect(output).toContain(
          "missing production credentials: google. Run `clerk deploy` to finish setup.",
        );
        expect(output).not.toContain("domains page");
      }),
    );

    it.effect("says the unsupported-provider warning once, in its own row", () =>
      Effect.gen(function* () {
        const captured = yield* capturedOutput;

        yield* human({
          devConfig: { ...GOOGLE_ENABLED, connection_oauth_discord: { enabled: true } },
          prodConfig: { ...GOOGLE_CONFIGURED, connection_oauth_discord: { enabled: true } },
        });

        const output = stripAnsi(captured.err);
        expect(output).toContain("not supported by automated deploy: discord");
        expect(output).not.toContain("could not configure them for production");
      }),
    );

    it.effect("prints the pending records and refers to them", () =>
      Effect.gen(function* () {
        const captured = yield* capturedOutput;

        yield* human({ statuses: [pendingDnsStatus()] });

        const output = stripAnsi(captured.err);
        expect(output).toContain(
          "Add the following records at your DNS provider if you haven't already:",
        );
        expect(output).toContain("Host:  clerk.example.com");
        expect(output).toContain("Value: frontend-api.clerk.services");
        expect(output).toContain("Once they're added, run `clerk deploy` again to resume.");
        expect(output).not.toContain("--wait");
        expect(output).not.toContain("pendingDnsRecords");
      }),
    );

    it.effect("keeps Clerk's optional flag on a pending record instead of inventing one", () =>
      Effect.gen(function* () {
        const captured = yield* capturedOutput;

        yield* human({
          domains: [
            domain([
              FRONTEND_API_RECORD,
              {
                host: "clk2._domainkey.example.com",
                value: "dkim2.clerk.services",
                required: false,
              },
            ]),
          ],
          statuses: [{ ...pendingDnsStatus(), mail: { status: "not_started", required: true } }],
        });

        const output = stripAnsi(captured.err);
        // The wizard prints the same record as optional; status must agree.
        expect(output).toMatch(
          /Email \(DKIM\) \(optional\)\n\s+Type:  CNAME\n\s+Host:  clk2\._domainkey\.example\.com/,
        );
        expect(output).not.toMatch(/Frontend API \(optional\)/);
      }),
    );

    it.effect("omits the email note when only non-email records are pending", () =>
      Effect.gen(function* () {
        const captured = yield* capturedOutput;

        // Email DNS verified, Frontend API not: the filtered list has no email
        // row, so a sentence about "the email records" would point at nothing.
        yield* human({
          domains: [
            domain([
              FRONTEND_API_RECORD,
              { host: "clkmail.example.com", value: "mail.clerk.services", required: true },
            ]),
          ],
          statuses: [pendingDnsStatus()],
        });

        const output = stripAnsi(captured.err);
        expect(output).toContain("Host:  clerk.example.com");
        expect(output).not.toContain("Host:  clkmail.example.com");
        expect(output).not.toContain("SPF or DKIM");
      }),
    );

    it.effect("records missing from the API says so and how to resume", () =>
      Effect.gen(function* () {
        const captured = yield* capturedOutput;

        yield* human({ domains: [domain()], statuses: [pendingDnsStatus()] });

        expect(stripAnsi(captured.err)).toContain(
          "DNS records not found yet for example.com, but Clerk didn't return the list of records to add. Find them on the Domains page in the Clerk Dashboard, add them, then run `clerk deploy` again to resume.",
        );
      }),
    );

    it.effect("shows Dashboard monitoring guidance for pending SSL", () =>
      Effect.gen(function* () {
        const captured = yield* capturedOutput;

        yield* human({ statuses: [pendingSslStatus()] });

        const output = stripAnsi(captured.err);
        expect(output).toContain(
          "SSL certificate still pending for example.com. Clerk issues it automatically now that DNS is verified; re-run `clerk deploy status` in a few minutes. Visit the Clerk Dashboard domains page to monitor its status there: https://dashboard.clerk.com/apps/app_1/instances/ins_prod/domains",
        );
        expect(output).not.toContain("Add the following records");
      }),
    );

    // Dashboard links follow CLERK_DASHBOARD_URL, which is http:// for a local
    // Dashboard; the human rewrite must not depend on https.
    // The report's Dashboard links read the process environment, not the
    // platform's.
    it.effect("rewrites the agent clause for a plain-http Dashboard URL too", () =>
      Effect.gen(function* () {
        const captured = yield* capturedOutput;

        vi.stubEnv("CLERK_DASHBOARD_URL", "http://localhost:4000");
        yield* human({
          statuses: [pendingSslStatus()],
          env: { CLERK_DASHBOARD_URL: "http://localhost:4000" },
        });

        const output = stripAnsi(captured.err);
        expect(output).toContain(
          "Visit the Clerk Dashboard domains page to monitor its status there: http://localhost:4000/apps/app_1/instances/ins_prod/domains",
        );
        expect(output).not.toContain("Ask the user to visit");
      }),
    );

    it.effect.each([
      {
        label: "finalizing",
        domain: (): DomainStatus => ({ ...completeStatus(), status: "incomplete" }),
        expected: "still finalizing on Clerk's side",
      },
      {
        label: "complete",
        domain: completeStatus,
        expected:
          "Manage users, settings, and billing for this instance: https://dashboard.clerk.com/apps/app_1/instances/ins_prod",
      },
    ])("$label prints no records block and no agent copy", ({ domain, expected }) =>
      Effect.gen(function* () {
        const captured = yield* capturedOutput;

        yield* human({ statuses: [domain()], trigger: () => jsonResponse(domain()) });

        const output = stripAnsi(captured.err);
        expect(output).toContain(expected);
        expect(output).not.toContain("Add the following records");
        expect(output).not.toContain("Ask the user");
        expect(output).not.toContain("--wait");
      }),
    );

    it.effect("complete links the instance and prints the verified line", () =>
      Effect.gen(function* () {
        const captured = yield* capturedOutput;

        yield* human();

        const output = stripAnsi(captured.err);
        expect(output).toContain(
          "Manage users, settings, and billing for this instance: https://dashboard.clerk.com/apps/app_1/instances/ins_prod",
        );
        expect(output).toContain("DNS verified for example.com.");
      }),
    );

    it.effect("waits through the DNS check under a spinner, then polls with a countdown", () =>
      Effect.gen(function* () {
        const captured = yield* capturedOutput;
        const uiCapture = yield* captureUi;

        yield* human({ statuses: [pendingDnsStatus(), completeStatus()] });

        const ui = stripAnsi(uiCapture.out);
        expect(ui).toContain("Waiting for Clerk DNS check to process");
        expect(ui).toContain("Verifying DNS records for example.com");
        expect(stripAnsi(captured.err)).toContain("DNS verified for example.com.");
      }),
    );
  });

  describe("telemetry", () => {
    it.effect("a deploy with no production instance is incomplete at not_started", () =>
      Effect.gen(function* () {
        yield* capturedOutput;

        const { payload } = yield* statusTelemetry({ production: false });

        expect(payload).toMatchObject({
          outcome: "incomplete",
          exit_code: EXIT_CODE.GENERAL,
          stage: "not_started",
        });
      }),
    );

    it.effect("a provisioning domain is incomplete at domain_provisioning", () =>
      Effect.gen(function* () {
        yield* capturedOutput;

        const { payload } = yield* statusTelemetry({ domains: [] });

        expect(payload).toMatchObject({ outcome: "incomplete", stage: "domain_provisioning" });
      }),
    );

    it.effect("a verified domain missing OAuth credentials is incomplete at oauth_pending", () =>
      Effect.gen(function* () {
        yield* capturedOutput;

        const { payload } = yield* statusTelemetry({ prodConfig: GOOGLE_ENABLED });

        expect(payload).toMatchObject({ outcome: "incomplete", stage: "oauth_pending" });
        expect(payload.components).toEqual({ dns: true, ssl: true, mail: true, oauth: false });
      }),
    );

    it.effect("a complete deploy declares nothing and is a success at exit 0", () =>
      Effect.gen(function* () {
        yield* capturedOutput;

        const { payload } = yield* statusTelemetry();

        expect(payload).toMatchObject({
          outcome: "success",
          exit_code: EXIT_CODE.SUCCESS,
          stage: "complete",
        });
      }),
    );

    // The deploy a fresh wizard run leaves behind when it skips OAuth (see
    // "a fresh run that skips OAuth is at domain_pending" in index.test.ts):
    // instance present, DNS unverified, OAuth unconfigured.
    it.effect(
      "a deploy with DNS unverified and OAuth unconfigured is incomplete at domain_pending",
      () =>
        Effect.gen(function* () {
          yield* capturedOutput;

          const { payload } = yield* statusTelemetry({
            prodConfig: GOOGLE_ENABLED,
            statuses: [allPendingStatus()],
          });

          expect(payload).toMatchObject({ outcome: "incomplete", stage: "domain_pending" });
          expect(payload.components).toEqual({ dns: false, ssl: false, mail: false, oauth: false });
        }),
    );

    it.effect("a run that fails before it has a report is an error with no stage", () =>
      Effect.gen(function* () {
        yield* capturedOutput;

        const { payload, error } = yield* statusTelemetry({ statuses: [serverError()] });

        expect(error).toMatchObject({ failure: { kind: "api" } });
        expect(payload.outcome).toBe("error");
        expect(payload.stage).toBeNull();
      }),
    );

    it.effect("not linked fails before any state and records null", () =>
      Effect.gen(function* () {
        yield* capturedOutput;

        const { payload } = yield* statusTelemetry({ linked: false });

        expect(payload.error_code).toBe("not_linked");
        expect(payload.stage).toBeNull();
      }),
    );
    // No state was established, so no stage — but the configuration read that
    // ran alongside the failed domain read did observe OAuth.
    it.effect("a failed domain read keeps the OAuth the configuration read observed", () =>
      Effect.gen(function* () {
        yield* capturedOutput;

        const { payload } = yield* statusTelemetry({
          statuses: [serverError()],
          statusDelayMs: 20,
        });

        expect(payload.stage).toBeNull();
        expect(payload.components).toEqual({ dns: null, ssl: null, mail: null, oauth: true });
      }),
    );

    // Both answer at once: the configuration read's failure must not cancel
    // the domain read before it records.
    it.effect("a failed configuration read keeps what the domain read observed", () =>
      Effect.gen(function* () {
        yield* capturedOutput;

        const { payload, error } = yield* statusTelemetry({ prodConfig: serverError() });

        expect(error).toMatchObject({ failure: { kind: "api" } });
        expect(payload.stage).toBeNull();
        expect(payload.components).toEqual({ dns: true, ssl: true, mail: true, oauth: null });
      }),
    );

    it.effect("a failed domain read keeps the OAuth an immediate configuration read observed", () =>
      Effect.gen(function* () {
        yield* capturedOutput;

        const { payload } = yield* statusTelemetry({ statuses: [serverError()] });

        expect(payload.components).toEqual({ dns: null, ssl: null, mail: null, oauth: true });
      }),
    );

    it.effect.each([
      ["DNS only", pendingDnsStatus, { dns: false, ssl: true, mail: true, oauth: true }],
      ["SSL only", pendingSslStatus, { dns: true, ssl: false, mail: true, oauth: true }],
      ["email DNS only", pendingMailStatus, { dns: true, ssl: true, mail: false, oauth: true }],
      [
        "every domain component",
        allPendingStatus,
        { dns: false, ssl: false, mail: false, oauth: true },
      ],
      ["nothing", completeStatus, { dns: true, ssl: true, mail: true, oauth: true }],
    ] as const)("%s pending records the observed booleans", ([, status, expected]) =>
      Effect.gen(function* () {
        yield* capturedOutput;

        const { payload } = yield* statusTelemetry({ statuses: [status()] });

        expect(payload.components).toEqual(expected);
      }),
    );

    it.effect("under --wait the last poll's state is recorded, and OAuth is read once", () =>
      Effect.gen(function* () {
        yield* capturedOutput;

        const result = yield* statusTelemetry({
          wait: true,
          statuses: [pendingDnsStatus(), pendingSslStatus(), completeStatus()],
        });

        expect(result.payload).toMatchObject({ outcome: "success", stage: "complete" });
        expect(result.payload.components).toEqual({
          dns: true,
          ssl: true,
          mail: true,
          oauth: true,
        });
      }),
    );

    it.effect("a failed poll after a successful state read keeps what the read observed", () =>
      Effect.gen(function* () {
        yield* capturedOutput;

        const { payload, error } = yield* statusTelemetry({
          wait: true,
          statuses: [pendingDnsStatus(), serverError()],
        });

        expect(error).toMatchObject({ failure: { kind: "api" } });
        expect(payload.stage).toBe("domain_pending");
        expect(payload.components).toEqual({ dns: false, ssl: true, mail: true, oauth: true });
      }),
    );

    it.effect("Ctrl-C mid-wait keeps the state the last completed poll established", () =>
      Effect.gen(function* () {
        yield* capturedOutput;

        let reads = 0;
        const { payload } = yield* statusTelemetry({
          wait: true,
          statuses: [pendingDnsStatus()],
          interruptOn: (_, path) => path.endsWith("/status") && ++reads > 2,
        });

        expect(payload.stage).toBe("domain_pending");
      }),
    );
  });
});

describe("humanNextAction", () => {
  test.each(["records_available", "records_unavailable", "ssl_pending", "finalizing"] as const)(
    "%s preserves domain guidance and adds the native Apple blocker",
    (kind) => {
      const step = {
        kind,
        domain: "example.com",
        records: "DNS",
        domainsUrl: "https://dashboard.clerk.com/domains",
      };
      const domainGuidance = humanNextAction(step);
      const line = humanNextAction({
        ...step,
        nativeAppleReadinessIssue: {
          bundleId: "com.example.app",
          reason: "native-api-disabled",
          dashboardUrl: "https://dashboard.clerk.com/native-applications",
        },
      });
      expect(line.slice(0, domainGuidance.length)).toBe(domainGuidance);
      expect(line).toContain("Native API is disabled");
      expect(line).toContain("https://dashboard.clerk.com/native-applications");
    },
  );

  // These are the three things that used to leak from the agent sentence into
  // the human one. Now that each audience has its own renderer, this pins the
  // human side for every state rather than trusting seven replace rules.
  const URL = "https://dashboard.clerk.com/apps/app_1/instances/ins_prod";
  const steps = [
    { kind: "not_started" as const },
    { kind: "domain_provisioning" as const, domainsUrl: `${URL}/domains` },
    { kind: "interrupted" as const },
    {
      kind: "complete" as const,
      domain: "example.com",
      productionInstanceId: "ins_prod",
      oauthUnsupported: ["x"],
      instanceUrl: URL,
    },
    {
      kind: "oauth_pending" as const,
      oauthPending: ["github"],
      oauthUnsupported: ["x"],
      setupFromFile: [],
      setupCount: 1,
    },
    ...(["records_available", "records_unavailable", "ssl_pending", "finalizing"] as const).map(
      (kind) => ({ kind, domain: "example.com", records: "DNS", domainsUrl: `${URL}/domains` }),
    ),
  ];

  test.each(steps.map((step) => ({ kind: step.kind, step })))(
    "never speaks to an agent: $kind",
    ({ step }) => {
      const line = humanNextAction(step);
      expect(line).not.toContain("ask the user");
      expect(line).not.toContain("Ask the user");
      expect(line).not.toContain("pendingDnsRecords");
      expect(line).not.toContain("--wait");
      expect(line).not.toContain("human terminal");
      // The warning row above the sentence already names unsupported providers.
      expect(line).not.toContain("could not configure them");
    },
  );

  test("a complete Apple project is pointed at clerk doctor for the Xcode side", () => {
    const step = {
      kind: "complete" as const,
      domain: "example.com",
      productionInstanceId: "ins_prod",
      oauthUnsupported: [],
      instanceUrl: URL,
    };
    expect(humanNextAction(step)).not.toContain("clerk doctor");
    expect(humanNextAction({ ...step, appleProject: true })).toContain(
      "For the iOS or macOS app, run `clerk doctor` in its Xcode project",
    );
  });

  // A bare `env pull` writes the production keys over the development ones in
  // the local env file, which breaks localhost. `--print` writes no file.
  test.each([
    { productionInstanceId: "ins_prod", instance: "ins_prod" },
    { productionInstanceId: null, instance: "prod" },
  ])(
    "complete has the person print the keys for the host (instance $instance)",
    ({ productionInstanceId, instance }) => {
      const line = humanNextAction({
        kind: "complete",
        domain: "example.com",
        productionInstanceId,
        oauthUnsupported: [],
        instanceUrl: URL,
      });
      expect(line).toBe(
        "Clerk's production setup for https://example.com is verified. If you haven't already, " +
          `run \`clerk env pull --instance ${instance} --print\` and add the lines it prints to your ` +
          "host's production environment variables, with the other Clerk variables from your env " +
          "file (it writes no local file, so localhost keeps its development keys), then redeploy " +
          "and sign up at https://example.com to confirm." +
          ` Manage users, settings, and billing for this instance: ${URL}`,
      );
      expect(line).not.toContain("`clerk env pull --instance prod`");
    },
  );

  test("points a person at the wizard to resume, and at the Dashboard to watch", () => {
    const line = humanNextAction({
      kind: "records_available",
      domain: "example.com",
      records: "DNS",
      domainsUrl: `${URL}/domains`,
    });
    expect(line).toBe(
      "DNS records not found yet for example.com. Once they're added, run `clerk deploy` again to resume. " +
        `Propagation usually takes minutes. Visit the Clerk Dashboard domains page to monitor its status there: ${URL}/domains`,
    );
  });
});
