import { describe, expect, it } from "@effect/vitest";
import { captureLog, captureUi, runCommand } from "../../test/lib/effect.ts";
import { Exit, Effect } from "effect";
import {
  failureOf,
  fakePlatform,
  jsonResponse,
  notARepo,
  type RecordedRequest,
} from "../../test/lib/platform.ts";
import { type Profile } from "../../startup/config.ts";
import { toFailure } from "../../lib/errors.ts";
import { ERROR_CODE, EXIT_CODE } from "../../startup/errors.ts";
import { orgsDisableProgram, orgsEnableProgram } from "./orgs.ts";

/** The log output of a test, with ui output kept off the terminal. */
const output = Effect.gen(function* () {
  yield* captureUi;
  return yield* captureLog;
});

const CONFIG_DIR = "/fake-clerk";
const CONFIG_PATH = `${CONFIG_DIR}/config.json`;
const CWD = "/project";
const PLAPI_URL = "https://test-api.clerk.com";
const BAPI_URL = "https://test-bapi.clerk.com";
const SECRET_KEY = "sk_test_keyless";
const CONFIG_URL = `${PLAPI_URL}/v1/platform/applications/app_1/instances/ins_dev/config`;

const devProfile: Profile = {
  workspaceId: "org_1",
  appId: "app_1",
  instances: { development: "ins_dev" },
};

const ORGS_OFF = { organization_settings: { enabled: false } };
const ORGS_ON = { organization_settings: { enabled: true } };

type OrgsOptions = {
  app?: string;
  instance?: string;
  forceSelection?: boolean;
  autoCreate?: boolean;
  maxMembers?: string;
  domains?: boolean;
  yes?: boolean;
  dryRun?: boolean;
};

interface RunOptions {
  readonly profiles?: Record<string, Profile>;
  /** Contents of the project's `.env`. */
  readonly envFile?: string;
  /** Whether `CLERK_PLATFORM_API_KEY` is set. */
  readonly apiKey?: boolean;
  /** The account config document the GET answers with. */
  readonly current?: Record<string, unknown>;
  readonly respond?: (request: RecordedRequest) => Response | undefined;
  readonly confirms?: ReadonlyArray<boolean>;
  readonly mode?: "human" | "agent";
}

/**
 * Answers the account config API with `current` (a write echoes the merged
 * payload), and the keyless org settings resource with a state a PATCH
 * updates, so the write's round-trip check confirms it.
 */
function respondWith(current: Record<string, unknown>) {
  let orgSettings: Record<string, unknown> = {
    object: "organization_settings",
    ...(current.organization_settings as Record<string, unknown>),
  };
  return (request: RecordedRequest): Response | undefined => {
    const url = new URL(request.url);
    if (url.origin === BAPI_URL) {
      if (url.pathname !== "/v1/instance/organization_settings") return undefined;
      if (request.method === "PATCH") {
        orgSettings = { ...orgSettings, ...JSON.parse(request.body) };
      }
      return jsonResponse(orgSettings);
    }
    if (url.pathname.endsWith("/config")) {
      return jsonResponse(
        request.method === "GET" ? current : { ...current, ...JSON.parse(request.body) },
      );
    }
    return undefined;
  };
}

const run = Effect.fn("run")(function* (
  command: "enable" | "disable",
  options: OrgsOptions,
  {
    profiles = { [CWD]: devProfile },
    envFile,
    apiKey = true,
    current = command === "enable" ? ORGS_OFF : ORGS_ON,
    respond = respondWith(current),
    confirms,
    mode = "human",
  }: RunOptions = {},
) {
  const platform = fakePlatform({
    env: {
      CLERK_CONFIG_DIR: CONFIG_DIR,
      CLERK_PLATFORM_API_URL: PLAPI_URL,
      CLERK_BACKEND_API_URL: BAPI_URL,
      ...(apiKey && { CLERK_PLATFORM_API_KEY: "ak_test_key" }),
    },
    files: {
      [CONFIG_PATH]: JSON.stringify({ profiles }),
      ...(envFile !== undefined && { [`${CWD}/.env`]: envFile }),
    },
    respond,
    confirms,
    spawn: notARepo,
  });
  const program = command === "enable" ? orgsEnableProgram : orgsDisableProgram;
  const exit = yield* runCommand(program({ ...options, cwd: CWD }), platform.layer, mode);
  return { exit, requests: platform.requests, prompted: platform.prompted };
});

const reportedFailureOf = <A, E>(exit: Exit.Exit<A, E>) => toFailure(failureOf(exit));

const writesOf = (requests: ReadonlyArray<RecordedRequest>) =>
  requests.filter((r) => r.method !== "GET");

const sentSettings = (requests: ReadonlyArray<RecordedRequest>) =>
  JSON.parse(writesOf(requests)[0]!.body).organization_settings;

describe("clerk enable/disable orgs (Effect)", () => {
  describe("enable", () => {
    it.effect("asks, then patches organization_settings.enabled = true and shows next steps", () =>
      Effect.gen(function* () {
        const ui = yield* captureUi;
        const captured = yield* captureLog;
        const { exit, requests, prompted } = yield* run("enable", {}, { confirms: [true] });

        expect(Exit.isSuccess(exit)).toBe(true);
        expect(prompted).toEqual(["Proceed?"]);
        expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
          `GET ${CONFIG_URL}`,
          `PATCH ${CONFIG_URL}`,
        ]);
        expect(sentSettings(requests)).toEqual({ enabled: true });
        expect(captured.err).toContain("Enabling organizations on");
        expect(captured.err).toContain("Organizations enabled");
        expect(ui.out).toContain("Enabling organizations");
        expect(ui.out).toContain("clerk config schema --keys organization_settings");
      }),
    );

    it.effect("a declined prompt writes nothing and pauses", () =>
      Effect.gen(function* () {
        const ui = yield* captureUi;
        yield* captureLog;
        const { exit, requests } = yield* run("enable", {}, { confirms: [false] });

        expect(reportedFailureOf(exit)).toMatchObject({ kind: "abort" });
        expect(writesOf(requests)).toEqual([]);
        expect(ui.out).toContain("Paused");
      }),
    );

    it.effect("sends each option flag", () =>
      Effect.gen(function* () {
        yield* output;
        const { requests } = yield* run("enable", {
          forceSelection: true,
          domains: true,
          maxMembers: "10",
          yes: true,
        });

        expect(sentSettings(requests)).toEqual({
          enabled: true,
          force_organization_selection: true,
          domains_enabled: true,
          max_allowed_memberships: 10,
        });
      }),
    );

    it.effect("--auto-create enables both the umbrella and the nested auto-creation flag", () =>
      Effect.gen(function* () {
        yield* output;
        const { requests } = yield* run("enable", { autoCreate: true, yes: true });

        // FAPI only auto-creates organizations when BOTH the umbrella
        // organization_creation_defaults.enabled and the nested flag are true —
        // patching only the nested flag silently does nothing on instances where
        // the umbrella was never enabled.
        expect(sentSettings(requests).organization_creation_defaults).toEqual({
          enabled: true,
          automatic_organization_creation: { enabled: true },
        });
      }),
    );

    it.effect.each(["abc", "12abc", "0"])("rejects --max-members %s before any API call", (value) =>
      Effect.gen(function* () {
        yield* output;
        const { exit, requests } = yield* run("enable", { maxMembers: value });

        expect(reportedFailureOf(exit)).toMatchObject({
          message: `--max-members must be a positive integer (got "${value}").`,
          exitCode: EXIT_CODE.USAGE,
        });
        expect(requests).toEqual([]);
      }),
    );

    it.effect("--dry-run sends ?dry_run=true and skips the next steps", () =>
      Effect.gen(function* () {
        const ui = yield* captureUi;
        const captured = yield* captureLog;
        const { requests, prompted } = yield* run("enable", { dryRun: true });

        expect(prompted).toEqual([]);
        expect(writesOf(requests).map((r) => r.url)).toEqual([`${CONFIG_URL}?dry_run=true`]);
        expect(captured.err).toContain("[dry-run] Enabling organizations on");
        expect(captured.err).toContain("[dry-run] Validation passed — no changes applied");
        expect(ui.out).not.toContain("clerk config schema");
      }),
    );

    it.effect("reports no changes when organizations are already enabled", () =>
      Effect.gen(function* () {
        const ui = yield* captureUi;
        const captured = yield* captureLog;
        const { exit, requests } = yield* run("enable", {}, { current: ORGS_ON });

        expect(Exit.isSuccess(exit)).toBe(true);
        expect(writesOf(requests)).toEqual([]);
        expect(captured.err).toContain("No changes detected");
        expect(ui.out).not.toContain("clerk config schema");
      }),
    );

    it.effect("errors when no profile is linked", () =>
      Effect.gen(function* () {
        yield* output;
        const { exit } = yield* run("enable", {}, { profiles: {} });

        expect(reportedFailureOf(exit)).toMatchObject({
          message: expect.stringContaining("No Clerk project linked"),
        });
      }),
    );

    it.effect("an API error fails with the enable context", () =>
      Effect.gen(function* () {
        yield* output;
        const { exit } = yield* run(
          "enable",
          { yes: true },
          {
            respond: (request) =>
              request.method === "GET"
                ? jsonResponse(ORGS_OFF)
                : jsonResponse({ errors: [{ message: "nope" }] }, 422),
          },
        );

        expect(reportedFailureOf(exit)).toMatchObject({
          status: 422,
          context: "Failed to enable organizations",
        });
      }),
    );

    it.effect("agent mode skips the prompt and the frame", () =>
      Effect.gen(function* () {
        const ui = yield* captureUi;
        yield* captureLog;
        const { exit, requests, prompted } = yield* run("enable", {}, { mode: "agent" });

        expect(Exit.isSuccess(exit)).toBe(true);
        expect(prompted).toEqual([]);
        expect(sentSettings(requests)).toEqual({ enabled: true });
        expect(ui.out).toBe("");
      }),
    );
  });

  describe("disable", () => {
    it.effect("reads billing and org settings, then patches enabled = false", () =>
      Effect.gen(function* () {
        const ui = yield* captureUi;
        const captured = yield* captureLog;
        const { exit, requests } = yield* run("disable", {}, { confirms: [true] });

        expect(Exit.isSuccess(exit)).toBe(true);
        expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
          `GET ${CONFIG_URL}?keys=billing&keys=organization_settings`,
          `PATCH ${CONFIG_URL}`,
        ]);
        expect(sentSettings(requests)).toEqual({ enabled: false });
        expect(captured.err).toContain("Organizations disabled");
        expect(captured.err).not.toContain("stranded");
        expect(ui.out).toContain("Disabling organizations");
      }),
    );

    it.effect("reports no changes when organizations are already disabled", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        const { requests } = yield* run("disable", {}, { current: ORGS_OFF });

        expect(writesOf(requests)).toEqual([]);
        expect(captured.err).toContain("No changes detected");
      }),
    );

    it.effect("warns about stranded org billing before asking", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        const { requests, prompted } = yield* run(
          "disable",
          {},
          { current: { ...ORGS_ON, billing: { organization_enabled: true } }, confirms: [true] },
        );

        expect(prompted).toEqual(["Proceed?"]);
        expect(captured.err).toContain("Organization billing is currently enabled");
        expect(writesOf(requests)).toHaveLength(1);
      }),
    );

    it.effect("agent mode refuses when org billing is enabled and --yes is not set", () =>
      Effect.gen(function* () {
        yield* output;
        const { exit, requests } = yield* run(
          "disable",
          {},
          { current: { ...ORGS_ON, billing: { organization_enabled: true } }, mode: "agent" },
        );

        expect(reportedFailureOf(exit)).toMatchObject({
          message: expect.stringContaining("Organization billing is enabled"),
          code: ERROR_CODE.USAGE_ERROR,
          exitCode: EXIT_CODE.USAGE,
        });
        expect(writesOf(requests)).toEqual([]);
      }),
    );

    it.effect("agent mode with --yes still warns, then patches", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        const { exit, requests } = yield* run(
          "disable",
          { yes: true },
          { current: { ...ORGS_ON, billing: { organization_enabled: true } }, mode: "agent" },
        );

        expect(Exit.isSuccess(exit)).toBe(true);
        expect(captured.err).toContain("Organization billing is currently enabled");
        expect(sentSettings(requests)).toEqual({ enabled: false });
      }),
    );
  });

  describe("keyless target", () => {
    const envFile = `CLERK_SECRET_KEY=${SECRET_KEY}\n`;
    const keyless = { profiles: {}, envFile, apiKey: false } as const;

    const bapiLines = (requests: ReadonlyArray<RecordedRequest>) =>
      requests.map((r) => `${r.method} ${new URL(r.url).pathname}`);

    it.effect("enable applies organization settings without an account", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        const { exit, requests } = yield* run("enable", { yes: true, maxMembers: "7" }, keyless);

        expect(Exit.isSuccess(exit)).toBe(true);
        expect(bapiLines(requests)).toEqual([
          "GET /v1/instance/organization_settings",
          "PATCH /v1/instance/organization_settings",
        ]);
        expect(captured.err).toContain("this accountless application");
        expect(captured.err).toContain("Organizations enabled");
      }),
    );

    it.effect("disable skips the billing pre-flight and patches through the Backend API", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        const { exit, requests } = yield* run("disable", { yes: true }, keyless);

        expect(Exit.isSuccess(exit)).toBe(true);
        // Keyless has no account config document, so the org-billing
        // pre-flight is skipped: every request goes to the Backend API.
        const bapiOrigin = new URL(BAPI_URL).origin;
        expect(requests.every((r) => new URL(r.url).origin === bapiOrigin)).toBe(true);
        expect(bapiLines(requests)).toContain("PATCH /v1/instance/organization_settings");
        expect(captured.err).toContain("Organizations disabled");
      }),
    );

    it.effect("--dry-run sends nothing", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        const { exit, requests } = yield* run("enable", { dryRun: true }, keyless);

        expect(Exit.isSuccess(exit)).toBe(true);
        expect(writesOf(requests)).toEqual([]);
        expect(captured.err).toContain("[dry-run] Nothing sent — no changes applied");
      }),
    );
  });
});
