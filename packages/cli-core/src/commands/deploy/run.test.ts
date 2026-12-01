import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { type CapturedOutput, captureLog, runCommand } from "../../test/lib/effect.ts";
import { captureTelemetryPayload } from "../../test/lib/stubs.ts";
import {
  failureOf,
  fakePlatform,
  jsonResponse,
  notARepo,
  type RecordedRequest,
} from "../../test/lib/platform.ts";
import type { SelectOptions, TextOptions } from "../../lib/prompts.ts";
import type { Profile } from "../../startup/config.ts";
import {
  ERROR_CODE,
  EXIT_CODE,
  UserAbortError as StartupUserAbortError,
} from "../../startup/errors.ts";
import { toFailure } from "../../lib/errors.ts";
import { CommandFailure, type Failure } from "../../startup/failure.ts";
import { _setCliPrefix } from "../../lib/cli-invocation.ts";
import { deployProgram } from "./run.ts";
import { deployStatusExitCode, deployStatusProgram } from "./status-command.ts";

// The test process isn't a clerk install, so commands would start with bun
// and the test runner. Tests that cover the prefix pass one explicitly.
_setCliPrefix("clerk");

/** A reported failure, with the fields any kind may carry readable without narrowing. */
type ReportedFailure = Failure & { code?: string | null; exitCode?: number };

const CONFIG_DIR = "/fake-clerk";
const CONFIG_PATH = `${CONFIG_DIR}/config.json`;
const CWD = "/project";
const PLAPI_URL = "https://test-api.clerk.com";
const APP_PATH = "/v1/platform/applications/app_xyz789";

const PROFILE: Profile = {
  workspaceId: "workspace_123",
  appId: "app_xyz789",
  appName: "my-saas-app",
  instances: { development: "ins_dev_123" },
};

function stripAnsi(value: string): string {
  return value.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g"), "");
}

/**
 * Captured wizard output with the gutter and wrap continuations folded back
 * into sentences, for asserting on what a line says rather than how it wraps.
 */
function flat(value: string): string {
  return stripAnsi(value).replace(/\n│?[ \t]*/g, " ");
}

type DomainStatus = Record<string, unknown>;

function domainStatus({
  status,
  dns,
  ssl,
  mail,
}: {
  status: "complete" | "incomplete";
  dns?: boolean;
  ssl?: boolean;
  mail?: boolean;
}): DomainStatus {
  return {
    status,
    ...(dns === undefined ? {} : { dns: { status: dns ? "complete" : "not_started", cnames: {} } }),
    ...(ssl === undefined
      ? {}
      : { ssl: { status: ssl ? "complete" : "not_started", required: true, failure_hints: [] } }),
    ...(mail === undefined
      ? {}
      : { mail: { status: mail ? "complete" : "not_started", required: true } }),
  };
}

const COMPLETE = domainStatus({ status: "complete", dns: true, ssl: true, mail: true });
const ALL_PENDING = domainStatus({ status: "incomplete", dns: false, ssl: false, mail: false });

const oauthSchema = (properties: Record<string, unknown>) => ({
  type: "object",
  description: "OAuth SSO connection configuration",
  properties: {
    enabled: { type: "boolean", default: false },
    authenticatable: { type: "boolean", default: true },
    block_email_subaddresses: { type: "boolean", default: false },
    ...properties,
  },
});

const basicOAuthSchema = oauthSchema({
  client_id: { type: "string", description: "OAuth client ID" },
  client_secret: {
    type: "string",
    description: "OAuth client secret",
    "x-clerk-sensitive": true,
  },
});

const appleOAuthSchema = oauthSchema({
  client_id: { type: "string", description: "Apple Services ID" },
  client_secret: {
    type: "string",
    description: "Apple Private Key",
    "x-clerk-sensitive": true,
  },
  key_id: { type: "string", description: "Apple Key ID" },
  team_id: { type: "string", description: "Apple Team ID" },
  bundle_id: {
    type: "string",
    description: "iOS app Bundle ID for native Sign in with Apple",
  },
});
const linearOAuthSchema = oauthSchema({
  client_id: { type: "string", description: "Linear OAuth client ID" },
  client_secret: {
    type: "string",
    description: "Linear OAuth client secret",
    "x-clerk-sensitive": true,
  },
  actor: {
    type: "string",
    description: "Linear OAuth actor",
    enum: ["user", "application"],
    default: "user",
  },
});

const schemaResponse = (properties: Record<string, unknown>) => ({
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties,
});

function schemaForEnabledOAuth(config: Record<string, unknown>) {
  const properties: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config)) {
    if (!key.startsWith("connection_oauth_")) continue;
    if (!value || typeof value !== "object") continue;
    if ((value as Record<string, unknown>).enabled !== true) continue;
    properties[key] = key === "connection_oauth_apple" ? appleOAuthSchema : basicOAuthSchema;
  }
  return schemaResponse(properties);
}

const GOOGLE_CONFIGURED = {
  connection_oauth_google: {
    enabled: true,
    client_id: "google-client-id.apps.googleusercontent.com",
    client_secret: "REDACTED",
  },
};
type CnameTarget = { host: string; value: string; required: boolean };
// Names under hosting providers' shared domains, where only the provider can
// add DNS records. The Platform API creates production on them anyway.
const HOSTING_DOMAINS = [
  "my-app.replit.app",
  "abc123-00-xyz.riker.replit.dev",
  "my-app.onrender.com",
  "my-app.railway.app",
  "my-app.up.railway.app",
  "my-app.emergent.host",
  "my-app.emergentagent.com",
  "my-app.preview.emergentagent.com",
  "my-app.web.app",
  "my-app.firebaseapp.com",
  "my-backend--my-project.us-central1.hosted.app",
  "my-app.workers.dev",
  "my-app.github.io",
  "my-app.lovable.app",
  "my-app.bolt.host",
  "my-app.base44.app",
];

const HOSTING_DOMAIN_REASON =
  "`clerk deploy` sets up production through DNS records, so it needs a domain you can add them to.";

const productionInstanceExists = () =>
  jsonResponse({ errors: [{ code: "production_instance_exists", message: "exists" }] }, 409);

const resourceNotFound = () =>
  jsonResponse({ errors: [{ code: "resource_not_found", message: "not found" }] }, 404);

/** A create response for an instance that has an id but no domain yet. */
const createdWithoutDomain = () =>
  jsonResponse({
    object: "instance",
    id: "ins_prod_mock",
    environment_type: "production",
    active_domain: null,
    publishable_key: "pk_live_test",
    created_at: 1770000000000,
    updated_at: 1770000000000,
  });

/** A create response whose instance has no id, so it names no instance. */
const createdWithoutId = (domain: string) =>
  jsonResponse({
    object: "instance",
    id: "",
    environment_type: "production",
    active_domain: productionDomain({ name: domain }),
    publishable_key: "pk_live_test",
    created_at: 1770000000000,
    updated_at: 1770000000000,
  });

/** The development-only application, as Clerk lists it with no production instance. */
const developmentOnlyApplication = () =>
  jsonResponse({
    application_id: "app_xyz789",
    name: "my-saas-app",
    instances: [
      {
        instance_id: "ins_dev_123",
        environment_type: "development",
        publishable_key: "pk_test_123",
      },
    ],
  });

/** The linked profile, with a production id left in it. */
const profileFiles = (production: string) => ({
  [CONFIG_PATH]: JSON.stringify({
    profiles: { [CWD]: { ...PROFILE, instances: { ...PROFILE.instances, production } } },
  }),
});
const productionDomain = (options: {
  id?: string;
  name?: string;
  frontendApiUrl?: string;
  cnameTargets?: readonly CnameTarget[];
}) => {
  const name = options.name ?? "example.com";
  return {
    object: "domain",
    id: options.id ?? "dmn_prod_mock",
    name,
    is_satellite: false,
    is_provider_domain: false,
    frontend_api_url: options.frontendApiUrl ?? `https://clerk.${name}`,
    accounts_portal_url: `https://accounts.${name}`,
    development_origin: "",
    cname_targets: options.cnameTargets ?? [
      { host: `clerk.${name}`, value: "frontend-api.clerk.services", required: true },
    ],
    created_at: "2026-05-06T00:00:00Z",
    updated_at: "2026-05-06T00:00:00Z",
  };
};

const serverError = () =>
  new Response(JSON.stringify({ errors: [{ code: "server_error", message: "boom" }] }), {
    status: 500,
  });

/** A status read that never answers, so the run can be interrupted on it. */
const HANG = "hang" as const;

interface Scenario {
  /** A production instance that already exists when the run starts. */
  readonly production?: {
    readonly instanceId?: string;
    readonly domain?: string;
    readonly cnameTargets?: readonly CnameTarget[];
  };
  /**
   * The application read from which the existing production instance is
   * visible (1-based); earlier reads list development only.
   */
  readonly productionVisibleFrom?: number;
  /** The production domain list, instead of the production instance's domain. */
  readonly domains?: unknown[];
  readonly developmentConfig?: Record<string, unknown>;
  readonly productionConfig?: Record<string, unknown>;
  readonly schema?: Record<string, unknown>;
  /** Domain status reads, in order; the last one repeats. */
  readonly statuses?: ReadonlyArray<DomainStatus | Response | typeof HANG>;
  readonly trigger?: () => Response;
  /**
   * The create call's answer; by default it creates `ins_prod_mock` on the
   * domain. It gets the server's state, so it can make an instance appear.
   */
  readonly create?: (domain: string, state: DeployServerState) => Response;
  readonly createdFrontendApiUrl?: string;
  readonly createdCnameTargets?: readonly CnameTarget[];
  readonly iosApplications?: unknown;
  readonly nativeSettings?: unknown;
  /** Answers every application read instead of the scenario. */
  readonly application?: () => Response;
}

/**
 * A Platform API with the linked application. Creating the production
 * instance and saving OAuth credentials change what later reads return, so a
 * second run over the same server resumes the deploy the first one left.
 */
function deployServer(scenario: Scenario = {}) {
  const developmentConfig = scenario.developmentConfig ?? {
    connection_oauth_google: { enabled: true },
  };
  const state = {
    production: scenario.production
      ? {
          instanceId: scenario.production.instanceId ?? "ins_prod_mock",
          domain: productionDomain({
            name: scenario.production.domain,
            cnameTargets: scenario.production.cnameTargets,
          }),
        }
      : undefined,
    productionConfig: structuredClone(
      scenario.productionConfig ?? {
        connection_oauth_google: { enabled: false, client_id: "", client_secret: "" },
      },
    ) as Record<string, Record<string, unknown>>,
    applicationReads: 0,
    statusReads: 0,
    hung: false,
    creates: [] as unknown[],
    patches: [] as { instanceId: string; body: unknown }[],
  };

  async function respond(request: RecordedRequest): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === APP_PATH) {
      state.applicationReads++;
      if (scenario.application) return scenario.application();
      const visible =
        state.production && state.applicationReads >= (scenario.productionVisibleFrom ?? 1);
      return jsonResponse({
        application_id: "app_xyz789",
        name: "my-saas-app",
        instances: [
          {
            instance_id: "ins_dev_123",
            environment_type: "development",
            publishable_key: "pk_test_123",
          },
          ...(visible
            ? [
                {
                  instance_id: state.production!.instanceId,
                  environment_type: "production",
                  publishable_key: "pk_live_123",
                },
              ]
            : []),
        ],
      });
    }
    if (request.method === "POST" && path === `${APP_PATH}/instances`) {
      const body = JSON.parse(request.body) as { domain: string };
      state.creates.push(body);
      if (scenario.create) return scenario.create(body.domain, state);
      const domain = productionDomain({
        name: body.domain,
        frontendApiUrl: scenario.createdFrontendApiUrl,
        cnameTargets: scenario.createdCnameTargets ?? [
          { host: `clerk.${body.domain}`, value: "frontend-api.clerk.services", required: true },
          { host: `accounts.${body.domain}`, value: "accounts.clerk.services", required: true },
          {
            host: `clkmail.${body.domain}`,
            value: `mail.${body.domain}.nam1.clerk.services`,
            required: true,
          },
        ],
      });
      state.production = { instanceId: "ins_prod_mock", domain };
      return jsonResponse({
        object: "instance",
        id: "ins_prod_mock",
        environment_type: "production",
        active_domain: domain,
        publishable_key: "pk_live_test",
        secret_key: "sk_live_test",
        created_at: 1770000000000,
        updated_at: 1770000000000,
      });
    }
    if (path === `${APP_PATH}/domains`) {
      const data = scenario.domains ?? (state.production ? [state.production.domain] : []);
      return jsonResponse({ data, total_count: data.length });
    }
    if (path.endsWith("/config/schema")) {
      return jsonResponse(scenario.schema ?? schemaForEnabledOAuth(developmentConfig));
    }
    if (path === `${APP_PATH}/instances/ins_dev_123/config`) {
      return jsonResponse(developmentConfig);
    }
    const prodConfig = path.match(
      /^\/v1\/platform\/applications\/app_xyz789\/instances\/(.+)\/config$/,
    );
    if (prodConfig) {
      if (request.method === "PATCH") {
        const body = JSON.parse(request.body) as Record<string, Record<string, unknown>>;
        state.patches.push({ instanceId: prodConfig[1]!, body });
        for (const [key, value] of Object.entries(body)) {
          state.productionConfig[key] = { ...state.productionConfig[key], ...value };
        }
      }
      return jsonResponse(state.productionConfig);
    }
    if (path.endsWith("/native_settings")) {
      return jsonResponse(
        scenario.nativeSettings ?? { object: "native_settings", api_enabled: true },
      );
    }
    if (path.endsWith("/native_applications/ios")) {
      return jsonResponse(scenario.iosApplications ?? []);
    }
    if (request.method === "POST" && path.endsWith("/dns_check")) {
      return scenario.trigger?.() ?? jsonResponse(COMPLETE);
    }
    if (path.endsWith("/status")) {
      const statuses = scenario.statuses ?? [COMPLETE];
      const next = statuses[Math.min(state.statusReads++, statuses.length - 1)]!;
      if (next === HANG) {
        state.hung = true;
        return new Promise<Response>(() => {});
      }
      return next instanceof Response ? next.clone() : jsonResponse(next);
    }
    return new Response("not found", { status: 404 });
  }
  return { state, respond };
}

type DeployServer = ReturnType<typeof deployServer>;
type DeployServerState = DeployServer["state"];
/** A queued answer that cancels the prompt, as Ctrl-C does. */
const ABORT = Symbol("abort");
interface Answers {
  readonly mode?: "human" | "agent";
  readonly confirms?: ReadonlyArray<boolean | typeof ABORT>;
  readonly selects?: ReadonlyArray<unknown>;
  readonly texts?: ReadonlyArray<string | typeof ABORT>;
  readonly passwords?: ReadonlyArray<string>;
  /** Paths whose writes fail. */
  readonly unwritable?: ReadonlyArray<string>;
  /** `clerk deploy`'s flags. */
  readonly options?: { readonly domain?: string; readonly yes?: boolean };
  /** Runs `clerk deploy status` instead of `clerk deploy`. */
  readonly status?: boolean;
}

function queue<A>(name: string, items: ReadonlyArray<A | typeof ABORT>) {
  const pending = [...items];
  return async (message: string): Promise<A> => {
    if (pending.length === 0) throw new Error(`unscripted ${name}: ${message}`);
    const next = pending.shift()!;
    if (next === ABORT) throw new StartupUserAbortError();
    return next;
  };
}

/** Real time for the fake HTTP client's promises to settle between clock ticks. */
const settle = Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 0)));

/**
 * Run `clerk deploy` over a fake platform, advancing the test clock a second
 * at a time until it finishes, or interrupting it once a status read hangs.
 * `files` carries the config a previous run left.
 */
const runDeploy = Effect.fn("runDeploy")(function* (
  server: DeployServer,
  answers: Answers = {},
  files: Record<string, string> = {
    [CONFIG_PATH]: JSON.stringify({ profiles: { [CWD]: PROFILE } }),
  },
) {
  const confirm = queue<boolean>("confirm", answers.confirms ?? []);
  const select = queue<unknown>("select", answers.selects ?? []);
  const text = queue<string>("text", answers.texts ?? []);
  const password = queue<string>("password", answers.passwords ?? []);
  const asked = { selects: [] as SelectOptions<unknown>[], texts: [] as TextOptions[] };
  const platform = fakePlatform({
    env: {
      CLERK_PLATFORM_API_URL: PLAPI_URL,
      CLERK_PLATFORM_API_KEY: "ak_test",
      CLERK_CONFIG_DIR: CONFIG_DIR,
    },
    files,
    respond: server.respond,
    spawn: notARepo,
    unwritable: answers.unwritable,
    confirm,
    select: async (options) => {
      asked.selects.push(options);
      return select(options.message);
    },
    text: async (options) => {
      asked.texts.push(options);
      return text(options.message);
    },
    password: async (options) => password(options.message),
  });

  const exit = yield* runCommand(
    Effect.gen(function* () {
      const program = answers.status
        ? deployStatusProgram({ cwd: CWD })
        : deployProgram({ cwd: CWD, ...answers.options });
      const fiber = yield* Effect.forkChild(program);
      while (fiber.pollUnsafe() === undefined) {
        if (server.state.hung) {
          yield* Fiber.interrupt(fiber);
          break;
        }
        yield* settle;
        yield* TestClock.adjust(1000);
      }
      return yield* Fiber.join(fiber);
    }),
    platform.layer,
    answers.mode ?? "human",
  );

  const failure = failureOf(exit);
  const profile = () =>
    (JSON.parse(platform.files[CONFIG_PATH] ?? "{}") as { profiles?: Record<string, Profile> })
      .profiles?.[CWD];
  return {
    exit,
    files: platform.files,
    requests: platform.requests,
    prompted: platform.prompted,
    spawned: platform.spawned,
    asked,
    profile,
    error: failure === undefined ? undefined : (toFailure(failure) as ReportedFailure),
  };
});

const pathOf = (request: RecordedRequest) => new URL(request.url).pathname;

const requestLines = (requests: ReadonlyArray<RecordedRequest>) =>
  requests.map((r) => `${r.method} ${pathOf(r)}`);

const statusReads = (requests: ReadonlyArray<RecordedRequest>) =>
  requestLines(requests).filter((line) => line.endsWith("/status"));

/** The production instance a first run creates, paused at the OAuth step. */
const DNS_HANDOFF: Answers = {
  confirms: [true, true, false],
  texts: ["example.com"],
  selects: ["skip"],
};
/** A first run that creates the instance, then a resume against the same server. */
const resumeAfterDnsHandoff = Effect.fn("resumeAfterDnsHandoff")(function* (
  captured: CapturedOutput,
  scenario: Scenario,
  answers: Answers,
) {
  const server = deployServer(scenario);
  const first = yield* runDeploy(server, DNS_HANDOFF);
  captured.clear();
  return yield* runDeploy(server, answers, first.files);
});

/** The `log.*` output of a test; the spinner and outro write through it too. */
const output = captureLog;

/**
 * `captureTelemetryPayload` around `run`, which gets a runner for this test's
 * effects: the shared capture takes a promise, and the runs inside it still
 * need the test's clock.
 */
const captureTelemetry = Effect.fn("captureTelemetry")(function* (
  command: string,
  run: (runEffect: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>) => Promise<void>,
  options: Parameters<typeof captureTelemetryPayload>[2],
) {
  const runEffect = Effect.runPromiseWith(yield* Effect.context<never>());
  return yield* Effect.promise(() =>
    captureTelemetryPayload(command, () => run(runEffect), options),
  );
});

// What the warehouse sees for each way a deploy run can end. These assert the
// payload rather than the failure, because the error code and the pause step
// travel by different routes — the code on the error, the step through the
// telemetry context — and only the payload proves both arrive together.
describe("what telemetry records for each ending", () => {
  const deployTelemetry = Effect.fn("deployTelemetry")(function* (
    server: DeployServer,
    answers: Answers,
    files?: Record<string, string>,
  ) {
    let left: Record<string, string> = {};
    const exitCodeBefore = process.exitCode;
    const { payload, error } = yield* captureTelemetry(
      answers.status ? "deploy status" : "deploy",
      async (runEffect) => {
        const result = await runEffect(runDeploy(server, answers, files));
        left = result.files;
        // What the `deploy status` action does with the report.
        if (Exit.isSuccess(result.exit) && result.exit.value) {
          process.exitCode = deployStatusExitCode(result.exit.value);
        }
        const failure = failureOf(result.exit);
        if (failure) throw new CommandFailure(toFailure(failure));
      },
      { captureError: true },
    );
    // Bun ignores `process.exitCode = undefined`; only a number resets it.
    process.exitCode = exitCodeBefore ?? EXIT_CODE.SUCCESS;
    return {
      payload,
      error: (error as CommandFailure | undefined)?.failure as ReportedFailure | undefined,
      /** The files the run left, for a follow-up run over the same server. */
      files: left,
    };
  });

  /** A first run's DNS handoff, then the resume whose telemetry is captured. */
  const resumeTelemetry = Effect.fn("resumeTelemetry")(function* (answers: Answers) {
    const server = deployServer();
    const first = yield* runDeploy(server, DNS_HANDOFF);
    return yield* deployTelemetry(server, answers, first.files);
  });

  // The DNS handoff leaves a production instance behind, so these two are
  // resumes: the live read finds the domain verified and OAuth pending, which
  // is `oauth_pending` — the stage is the deploy's state, and the pause step
  // is where the user was.
  it.effect("a skipped OAuth provider is a paused deploy at the oauth step", () =>
    Effect.gen(function* () {
      yield* output;
      const { payload, error } = yield* resumeTelemetry({ selects: ["skip"] });

      expect(error?.message).toContain("Deploy paused at: Google OAuth credential setup");
      expect(payload.outcome).toBe("error");
      expect(payload.error_code).toBe(ERROR_CODE.DEPLOY_PAUSED);
      expect(payload.pause_step).toBe("oauth");
      expect(payload.stage).toBe("oauth_pending");
      expect(payload.exit_code).toBe(EXIT_CODE.GENERAL);
    }),
  );

  it.effect("Ctrl-C at the OAuth prompt is a cancelled deploy at the oauth step", () =>
    Effect.gen(function* () {
      yield* output;
      const { payload } = yield* resumeTelemetry({ selects: [ABORT] });

      expect(payload.outcome).toBe("abort");
      expect(payload.error_code).toBe(ERROR_CODE.DEPLOY_CANCELLED);
      expect(payload.pause_step).toBe("oauth");
      expect(payload.stage).toBe("oauth_pending");
      expect(payload.exit_code).toBe(EXIT_CODE.SIGINT);
    }),
  );

  // On a fresh deploy the DNS handoff comes before OAuth setup, so someone who
  // skips a provider has never had DNS checked: the deploy is at
  // `domain_pending`, whatever the wizard was doing.
  // A control-flow value of `oauth_pending` here would contradict what
  // `clerk deploy status` says about the same deploy a second later, and that
  // agreement is the invariant.
  it.effect("a fresh run that skips OAuth is at domain_pending, and `deploy status` agrees", () =>
    Effect.gen(function* () {
      yield* output;
      const server = deployServer({
        statuses: [ALL_PENDING],
        trigger: () => jsonResponse(ALL_PENDING),
      });
      const { payload, files } = yield* deployTelemetry(server, DNS_HANDOFF);

      expect(payload.error_code).toBe(ERROR_CODE.DEPLOY_PAUSED);
      expect(payload.pause_step).toBe("oauth");
      expect(payload.stage).toBe("domain_pending");
      // Nothing was read and nothing was saved, so no component is observed.
      expect(payload.components).toEqual({ dns: null, ssl: null, mail: null, oauth: null });

      // The same deploy, read back: instance present, DNS unverified, OAuth
      // unconfigured.
      const status = yield* deployTelemetry(server, { mode: "agent", status: true }, files);

      expect(status.payload.stage).toBe("domain_pending");
      expect(status.payload.outcome).toBe("incomplete");
      expect(status.payload.components).toEqual({
        dns: false,
        ssl: false,
        mail: false,
        oauth: false,
      });
    }),
  );

  it.effect("Ctrl-C at the DNS retry prompt is a cancelled deploy at the dns step", () =>
    Effect.gen(function* () {
      yield* output;
      const { payload } = yield* deployTelemetry(
        deployServer({
          production: { instanceId: "ins_prod_123" },
          productionConfig: GOOGLE_CONFIGURED,
          statuses: [ALL_PENDING],
        }),
        { confirms: [false], selects: ["check", ABORT] },
      );

      expect(payload.outcome).toBe("abort");
      expect(payload.error_code).toBe(ERROR_CODE.DEPLOY_CANCELLED);
      expect(payload.pause_step).toBe("dns");
      expect(payload.stage).toBe("domain_pending");
      expect(payload.exit_code).toBe(EXIT_CODE.SIGINT);
    }),
  );

  it.effect("Ctrl-C at the BIND zone export is a cancelled deploy at the dns step", () =>
    Effect.gen(function* () {
      yield* output;
      const { payload } = yield* deployTelemetry(deployServer(), {
        confirms: [true, true, ABORT],
        texts: ["example.com"],
      });

      expect(payload.outcome).toBe("abort");
      expect(payload.error_code).toBe(ERROR_CODE.DEPLOY_CANCELLED);
      expect(payload.pause_step).toBe("dns");
      expect(payload.stage).toBe("domain_pending");
      expect(payload.exit_code).toBe(EXIT_CODE.SIGINT);
    }),
  );

  // Every DNS component passed and the user has nothing left to do, so this
  // is a wait on Clerk rather than a step anyone stopped on.
  it.effect("waiting on Clerk after every component verified is finalizing, at no step", () =>
    Effect.gen(function* () {
      yield* output;
      const { payload } = yield* deployTelemetry(
        deployServer({
          production: { instanceId: "ins_prod_123" },
          developmentConfig: {},
          productionConfig: {},
          statuses: [domainStatus({ status: "incomplete", dns: true, ssl: true, mail: true })],
        }),
        { confirms: [false], selects: ["check"] },
      );

      expect(payload.error_code).toBe(ERROR_CODE.DEPLOY_FINALIZING);
      expect(payload.pause_step).toBeNull();
      expect(payload.stage).toBe("domain_pending");
      expect(payload.exit_code).toBe(EXIT_CODE.GENERAL);
    }),
  );

  // "skip" at DNS verification is a finished command, and a code here would
  // move real successes into the failure series.
  it.effect("choosing skip at DNS verification is a success with no code", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { payload, error } = yield* deployTelemetry(
        deployServer({ developmentConfig: {}, statuses: [ALL_PENDING] }),
        { confirms: [true, true, false], texts: ["example.com"], selects: ["skip"] },
      );

      expect(error).toBeUndefined();
      expect(stripAnsi(captured.err)).toContain("Skipping DNS verification for now.");
      expect(payload.outcome).toBe("success");
      expect(payload.exit_code).toBe(0);
      expect(payload.error_code).toBeNull();
      expect(payload.pause_step).toBeNull();
      expect(payload.stage).toBe("domain_pending");
    }),
  );

  it.effect("a failure that is not a pause keeps its own code", () =>
    Effect.gen(function* () {
      yield* output;
      const { payload } = yield* deployTelemetry(
        deployServer({ create: () => jsonResponse({ id: "ins_prod_mock", active_domain: null }) }),
        { confirms: [true, true], texts: ["example.com"] },
      );
      expect(payload.error_code).toBe(ERROR_CODE.DEPLOY_DOMAIN_MISSING);
      expect(payload.pause_step).toBeNull();
      // The instance exists and its domain does not: what `deploy status`
      // reports for that, not the `domain_pending` the wizard was heading for.
      expect(payload.stage).toBe("domain_provisioning");
    }),
  );

  /** A created instance with no ID to write to. */
  const createWithoutId = (domain: string) =>
    jsonResponse({
      object: "instance",
      id: "",
      environment_type: "production",
      active_domain: productionDomain({ name: domain }),
      publishable_key: "pk_live_test",
    });
  it.effect(
    "an unnameable production instance during OAuth setup is deploy_instance_unresolved",
    () =>
      Effect.gen(function* () {
        yield* output;
        const { payload } = yield* deployTelemetry(deployServer({ create: createWithoutId }), {
          confirms: [true, true, false],
          texts: ["example.com"],
        });

        expect(payload.error_code).toBe(ERROR_CODE.DEPLOY_INSTANCE_UNRESOLVED);
        expect(payload.exit_code).toBe(EXIT_CODE.USAGE);
        expect(payload.stage).toBe("domain_pending");
      }),
  );

  it.effect(
    "an unnameable production instance at the next steps is deploy_instance_unresolved",
    () =>
      Effect.gen(function* () {
        yield* output;
        const { payload } = yield* deployTelemetry(
          deployServer({ create: createWithoutId, developmentConfig: {}, statuses: [ALL_PENDING] }),
          { confirms: [true, true, false], texts: ["example.com"], selects: ["skip"] },
        );

        expect(payload.error_code).toBe(ERROR_CODE.DEPLOY_INSTANCE_UNRESOLVED);
        expect(payload.exit_code).toBe(EXIT_CODE.USAGE);
        expect(payload.stage).toBe("domain_pending");
      }),
  );
});
// Where each run left the deploy. `stage` is the state `clerk deploy status`
// would report at that moment, never the wizard's own position, and null when
// the run ended before any state was established.
describe("what telemetry records as the stage", () => {
  const noComponents = { dns: null, ssl: null, mail: null, oauth: null };

  const deployTelemetry = (server: DeployServer, answers: Answers) =>
    captureTelemetry(
      "deploy",
      async (runEffect) => {
        const result = await runEffect(runDeploy(server, answers));
        const failure = failureOf(result.exit);
        if (failure) throw new CommandFailure(toFailure(failure));
      },
      { captureError: true },
    );

  it.effect("declining the plan is a success at not_started", () =>
    Effect.gen(function* () {
      yield* output;
      const { payload } = yield* deployTelemetry(deployServer(), { confirms: [false] });

      expect(payload.outcome).toBe("success");
      expect(payload.exit_code).toBe(EXIT_CODE.SUCCESS);
      expect(payload.stage).toBe("not_started");
      expect(payload.components).toEqual(noComponents);
    }),
  );

  it.effect("declining instance creation is a success at not_started", () =>
    Effect.gen(function* () {
      yield* output;
      const { payload } = yield* deployTelemetry(deployServer(), {
        confirms: [true, false],
        texts: ["example.com"],
      });

      expect(payload.outcome).toBe("success");
      expect(payload.stage).toBe("not_started");
      expect(payload.components).toEqual(noComponents);
    }),
  );

  it.effect("Ctrl-C before the instance exists is an abort at not_started", () =>
    Effect.gen(function* () {
      yield* output;
      const { payload } = yield* deployTelemetry(deployServer(), { confirms: [ABORT] });
      expect(payload.outcome).toBe("abort");
      expect(payload.exit_code).toBe(EXIT_CODE.SUCCESS);
      expect(payload.error_code).toBeNull();
      expect(payload.stage).toBe("not_started");
      expect(payload.components).toEqual(noComponents);
    }),
  );

  // The stage comes from the create response, before the instance ID is
  // written to the local config, so a failed local write must not file the
  // deploy under provisioning.
  it.effect(
    "a failed local write after creation records the state the create response established",
    () =>
      Effect.gen(function* () {
        yield* output;
        const { payload } = yield* deployTelemetry(deployServer(), {
          confirms: [true, true],
          texts: ["example.com"],
          unwritable: [CONFIG_PATH],
        });

        expect(payload.outcome).toBe("error");
        expect(payload.stage).toBe("domain_pending");
      }),
  );

  /**
   * The create call answers that a production instance already exists, so
   * the wizard resumes it. The first application read saw no production
   * instance; every later read sees one.
   */
  const createConflict = (overrides: Scenario = {}) =>
    deployServer({
      production: { instanceId: "ins_prod_recovered" },
      productionVisibleFrom: 2,
      productionConfig: GOOGLE_CONFIGURED,
      create: () =>
        jsonResponse({ errors: [{ code: "production_instance_exists", message: "exists" }] }, 409),
      ...overrides,
    });
  const CONFLICT_ANSWERS: Answers = { confirms: [true, true], texts: ["example.com"] };

  it.effect("a create conflict whose resume cannot read the domain records no stage", () =>
    Effect.gen(function* () {
      yield* output;
      const { payload } = yield* deployTelemetry(createConflict({ statuses: [serverError()] }), {
        ...CONFLICT_ANSWERS,
        confirms: [true, true, false],
        selects: ["skip"],
      });

      expect(payload.outcome).toBe("success");
      expect(payload.stage).toBeNull();
    }),
  );

  it.effect("a create conflict whose refresh finds no instance records no stage", () =>
    Effect.gen(function* () {
      yield* output;
      const { payload } = yield* deployTelemetry(
        createConflict({ productionVisibleFrom: Number.POSITIVE_INFINITY }),
        CONFLICT_ANSWERS,
      );

      // Clerk said an instance exists but didn't return it, so the run
      // fails as unresolved rather than ending as a success.
      expect(payload.outcome).toBe("error");
      expect(payload.error_code).toBe(ERROR_CODE.DEPLOY_INSTANCE_UNRESOLVED);
      expect(payload.stage).toBeNull();
    }),
  );
  it.effect("a create conflict whose resume reads the deploy records what it observed", () =>
    Effect.gen(function* () {
      yield* output;
      const { payload } = yield* deployTelemetry(createConflict(), CONFLICT_ANSWERS);

      expect(payload.outcome).toBe("success");
      expect(payload.stage).toBe("complete");
      expect(payload.components).toEqual({ dns: true, ssl: true, mail: true, oauth: true });
    }),
  );

  it.effect("completing the last OAuth provider on a verified domain ends at complete", () =>
    Effect.gen(function* () {
      yield* output;
      const { payload } = yield* deployTelemetry(
        deployServer({ production: { instanceId: "ins_prod_123" } }),
        {
          selects: ["have-credentials"],
          texts: ["fake-client-id-12345"],
          passwords: ["fake-secret"],
        },
      );
      expect(payload.outcome).toBe("success");
      expect(payload.stage).toBe("complete");
      // The domain group from the live resume read; oauth from the save that
      // followed it, overriding the `false` the read observed.
      expect(payload.components).toEqual({ dns: true, ssl: true, mail: true, oauth: true });
    }),
  );

  // A save proves only the provider it saved, so a fresh run that pauses
  // mid-way has read nothing about OAuth.
  it.effect("a fresh run that saves one provider and skips the next observes nothing yet", () =>
    Effect.gen(function* () {
      yield* output;
      const { payload } = yield* deployTelemetry(
        deployServer({
          developmentConfig: {
            connection_oauth_google: { enabled: true },
            connection_oauth_github: { enabled: true },
          },
        }),
        {
          confirms: [true, true, false],
          texts: ["example.com", "fake-client-id-12345"],
          selects: ["have-credentials", "skip"],
          passwords: ["fake-secret"],
        },
      );

      expect(payload.error_code).toBe(ERROR_CODE.DEPLOY_PAUSED);
      expect(payload.pause_step).toBe("oauth");
      expect(payload.stage).toBe("domain_pending");
      expect(payload.components).toEqual(noComponents);
    }),
  );

  it.effect("a fresh run that saves every provider and skips DNS observes oauth alone", () =>
    Effect.gen(function* () {
      yield* output;
      const { payload } = yield* deployTelemetry(deployServer(), {
        confirms: [true, true, false],
        texts: ["example.com", "fake-client-id-12345"],
        selects: ["have-credentials", "skip"],
        passwords: ["fake-secret"],
      });
      expect(payload.outcome).toBe("success");
      expect(payload.stage).toBe("domain_pending");
      expect(payload.components).toEqual({ dns: null, ssl: null, mail: null, oauth: true });
    }),
  );

  it.effect("a failed poll after a live resume read keeps what the read observed", () =>
    Effect.gen(function* () {
      yield* output;
      const { payload, error } = yield* deployTelemetry(
        deployServer({
          production: { instanceId: "ins_prod_123" },
          productionConfig: GOOGLE_CONFIGURED,
          statuses: [
            domainStatus({ status: "incomplete", dns: false, ssl: true, mail: true }),
            serverError(),
          ],
        }),
        { confirms: [false], selects: ["check"] },
      );

      expect(error).toMatchObject({ failure: { kind: "api" } });
      expect(payload.stage).toBe("domain_pending");
      expect(payload.components).toEqual({ dns: false, ssl: true, mail: true, oauth: true });
    }),
  );

  // The only stage a resume can establish without a domain read: Clerk listed
  // no production domain, so the deploy is still provisioning one.
  it.effect("a resume with no production domain yet records domain_provisioning", () =>
    Effect.gen(function* () {
      yield* output;
      const { payload } = yield* deployTelemetry(
        deployServer({ production: { instanceId: "ins_prod_123" }, domains: [] }),
        {},
      );

      expect(payload.outcome).toBe("success");
      expect(payload.stage).toBe("domain_provisioning");
      expect(payload.components).toEqual(noComponents);
    }),
  );

  // The resume path substitutes "everything pending" when the domain-status
  // read fails, so the user can retry from the screen. That is not an
  // observation: recording `domain_pending` from it would file a network blip
  // as a DNS stall.
  it.effect("a resume whose domain read failed records no stage when DNS is then skipped", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const result = yield* deployTelemetry(
        deployServer({
          production: { instanceId: "ins_prod_123" },
          productionConfig: GOOGLE_CONFIGURED,
          statuses: [serverError()],
        }),
        { confirms: [false], selects: ["skip"] },
      );

      expect(result.payload.outcome).toBe("success");
      expect(result.payload.stage).toBeNull();
      // One observation, not four falses for a network blip.
      expect(result.payload.components).toEqual({ dns: null, ssl: null, mail: null, oauth: true });
      // And the user still gets the normal retry screen.
      expect(stripAnsi(captured.err)).toContain("Skipping DNS verification for now.");
    }),
  );

  it.effect("a resume whose domain read failed records what a later successful poll observes", () =>
    Effect.gen(function* () {
      yield* output;
      const { payload } = yield* deployTelemetry(
        deployServer({
          production: { instanceId: "ins_prod_123" },
          productionConfig: GOOGLE_CONFIGURED,
          statuses: [serverError(), COMPLETE],
        }),
        { confirms: [false], selects: ["check"] },
      );

      expect(payload.outcome).toBe("success");
      expect(payload.stage).toBe("complete");
      expect(payload.components).toEqual({ dns: true, ssl: true, mail: true, oauth: true });
    }),
  );

  // The stage is recorded per poll, not once the wait returns: the signal
  // handler reports a Ctrl-C with the stage as it stands at that moment.
  // Starting from a failed resume read, so the only way `domain_pending` can
  // get there is from the poll that completed before the interrupt.
  it.effect("Ctrl-C mid-poll records what the last completed poll observed", () =>
    Effect.gen(function* () {
      yield* output;
      const server = deployServer({
        production: { instanceId: "ins_prod_123" },
        productionConfig: GOOGLE_CONFIGURED,
        statuses: [serverError(), ALL_PENDING, HANG],
      });
      let interrupted = false;

      const { payload } = yield* captureTelemetry(
        "deploy",
        async (runEffect) => {
          const result = await runEffect(
            runDeploy(server, { confirms: [false], selects: ["check"] }),
          );
          interrupted = Exit.hasInterrupts(result.exit);
        },
        // What the signal handler reports a Ctrl-C as.
        { result: { outcome: "abort", exitCode: EXIT_CODE.SIGINT } },
      );

      expect(interrupted).toBe(true);
      expect(payload.stage).toBe("domain_pending");
    }),
  );

  it.effect("not linked fails before any state and records null", () =>
    Effect.gen(function* () {
      yield* output;
      const { payload } = yield* captureTelemetry(
        "deploy",
        async (runEffect) => {
          const result = await runEffect(runDeploy(deployServer(), {}, {}));
          const failure = failureOf(result.exit);
          if (failure) throw new CommandFailure(toFailure(failure));
        },
        { captureError: true },
      );

      expect(payload.error_code).toBe(ERROR_CODE.NOT_LINKED);
      expect(payload.stage).toBeNull();
    }),
  );
  it.effect("a failure before the wizard starts records null", () =>
    Effect.gen(function* () {
      yield* output;
      const { payload, error } = yield* deployTelemetry(
        deployServer({
          application: () => jsonResponse({ errors: [{ code: "authentication_invalid" }] }, 401),
        }),
        {},
      );

      expect(error).toMatchObject({ failure: { kind: "api" } });
      expect(payload.stage).toBeNull();
    }),
  );

  // The agent handoff is a successful command whatever the deploy's state, so
  // the stage is the only thing that says how far the deploy got.
  it.effect("agent mode with no production instance is a success at not_started", () =>
    Effect.gen(function* () {
      yield* output;
      const { payload } = yield* deployTelemetry(deployServer(), { mode: "agent" });

      expect(payload.outcome).toBe("success");
      expect(payload.exit_code).toBe(EXIT_CODE.SUCCESS);
      expect(payload.stage).toBe("not_started");
      expect(payload.components).toEqual(noComponents);
    }),
  );

  // Agent mode, same rule: a create that lost a race and whose refresh
  // lagged first sees the instance on its last read, and a failed write
  // of its id must not drop what that read observed.
  it.effect("agent mode records the last read's stage when saving the id fails", () =>
    Effect.gen(function* () {
      yield* output;
      const { payload, error } = yield* deployTelemetry(
        deployServer({
          production: {},
          productionVisibleFrom: 3,
          create: productionInstanceExists,
        }),
        { mode: "agent", options: { domain: "example.com" }, unwritable: [CONFIG_PATH] },
      );

      expect(error).toBeInstanceOf(CommandFailure);
      expect(payload.outcome).toBe("error");
      expect(payload.stage).toBe("oauth_pending");
    }),
  );

  // The read after the create fails, so the create response is the only
  // thing that can have recorded the stage.
  it.effect(
    "agent mode --domain records the created instance even when the read after it fails",
    () =>
      Effect.gen(function* () {
        yield* output;
        let reads = 0;
        const { payload, error } = yield* deployTelemetry(
          deployServer({
            application: () => (++reads === 1 ? developmentOnlyApplication() : serverError()),
          }),
          { mode: "agent", options: { domain: "example.com" } },
        );

        expect((error as CommandFailure).failure).toMatchObject({ kind: "api" });
        expect(payload.stage).toBe("domain_pending");
      }),
  );

  it.effect("agent mode --domain that finds an instance it cannot read records no stage", () =>
    Effect.gen(function* () {
      yield* output;
      const { payload } = yield* deployTelemetry(
        deployServer({ create: productionInstanceExists }),
        {
          mode: "agent",
          options: { domain: "example.com" },
        },
      );

      expect(payload.error_code).toBe(ERROR_CODE.DEPLOY_INSTANCE_UNRESOLVED);
      expect(payload.stage).toBeNull();
    }),
  );

  it.effect("agent mode --domain that fails to create stays at not_started", () =>
    Effect.gen(function* () {
      yield* output;
      const { payload } = yield* deployTelemetry(
        deployServer({
          create: () =>
            jsonResponse({ errors: [{ code: "unsupported_subscription_plan_features" }] }, 402),
        }),
        { mode: "agent", options: { domain: "example.com" } },
      );

      expect(payload.error_code).toBe(ERROR_CODE.PLAN_INSUFFICIENT);
      expect(payload.stage).toBe("not_started");
    }),
  );

  it.effect("agent mode on a finished deploy is a success at complete", () =>
    Effect.gen(function* () {
      yield* output;
      const { payload } = yield* deployTelemetry(
        deployServer({ production: {}, productionConfig: GOOGLE_CONFIGURED }),
        { mode: "agent" },
      );

      expect(payload.outcome).toBe("success");
      expect(payload.stage).toBe("complete");
    }),
  );
});
describe("agent mode", () => {
  it.effect("without --domain, not_started creates nothing and says how to create", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { prompted, requests } = yield* runDeploy(deployServer(), { mode: "agent" });

      const payload = JSON.parse(captured.out);
      expect(payload.state).toBe("not_started");
      expect(payload.nextAction).toContain("Ask the user which domain they own");
      // Clerk's list can trail a create, so `not_started` can follow one.
      expect(payload.nextAction).toContain(
        "If `clerk deploy --domain` just succeeded, Clerk may not list the instance yet: rerun it " +
          "with the same domain instead of asking the user for a new one.",
      );
      expect(payload.nextAction).toContain("clerk deploy --domain <domain>");
      expect(payload.nextAction).toContain("clerk deploy status");
      expect(prompted).toEqual([]);
      expect(requestLines(requests)).not.toContain(`POST ${APP_PATH}/instances`);
    }),
  );

  it.effect("a complete deploy prints a no-action handoff without writing anything", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { requests } = yield* runDeploy(
        deployServer({ production: {}, productionConfig: GOOGLE_CONFIGURED }),
        { mode: "agent" },
      );

      const payload = JSON.parse(captured.out);
      expect(payload.state).toBe("complete");
      expect(payload.complete).toBe(true);
      expect(captured.err).toBe("");
      const lines = requestLines(requests);
      expect(lines.filter((line) => line.endsWith("/dns_check"))).toEqual([]);
      expect(lines).not.toContain(`POST ${APP_PATH}/instances`);
      expect(lines.filter((line) => line.startsWith("PATCH"))).toEqual([]);
    }),
  );

  it.effect("a failed domain status read fails the run and prints nothing", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { error, requests, prompted } = yield* runDeploy(
        deployServer({ production: {}, statuses: [serverError()] }),
        { mode: "agent" },
      );
      expect(error).toMatchObject({ kind: "api" });
      expect(captured.out).toBe("");
      expect(requestLines(requests).filter((line) => line.endsWith("/dns_check"))).toEqual([]);
      expect(prompted).toEqual([]);
    }),
  );
  const agentDomain = (domain: string): Answers => ({ mode: "agent", options: { domain } });
  const creates = (requests: ReadonlyArray<RecordedRequest>) =>
    requestLines(requests).filter((line) => line === `POST ${APP_PATH}/instances`);

  it.effect("--domain creates the production instance and reports the DNS records to add", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { requests, prompted, profile } = yield* runDeploy(
        deployServer({
          statuses: [ALL_PENDING],
          createdCnameTargets: [
            { host: "clerk.example.com", value: "frontend-api.clerk.services", required: true },
          ],
        }),
        agentDomain("Example.com"),
      );

      const create = requests.find(
        (r) => r.method === "POST" && pathOf(r) === `${APP_PATH}/instances`,
      );
      expect(JSON.parse(create!.body)).toEqual({
        domain: "example.com",
        environment_type: "production",
        clone_instance_id: "ins_dev_123",
      });
      const payload = JSON.parse(captured.out);
      expect(payload.state).toBe("domain_pending");
      expect(payload.domain).toBe("example.com");
      expect(payload.productionInstanceId).toBe("ins_prod_mock");
      expect(payload.pendingDnsRecords).toEqual([
        {
          type: "CNAME",
          host: "clerk.example.com",
          value: "frontend-api.clerk.services",
          required: true,
        },
      ]);
      // `--instance prod` has to resolve for the commands the report names next.
      expect(profile()?.instances.production).toBe("ins_prod_mock");
      expect(prompted).toEqual([]);
    }),
  );

  it.effect("--domain resumes an existing deploy on that domain without creating", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { requests, profile } = yield* runDeploy(
        deployServer({ production: {} }),
        agentDomain("example.com"),
      );

      expect(creates(requests)).toEqual([]);
      expect(JSON.parse(captured.out).state).toBe("oauth_pending");
      expect(profile()?.instances.production).toBe("ins_prod_mock");
    }),
  );

  it.effect("--domain fails when the existing deploy is on another domain", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { error, requests } = yield* runDeploy(
        deployServer({ production: {} }),
        agentDomain("other.com"),
      );

      expect(error?.code).toBe(ERROR_CODE.PRODUCTION_INSTANCE_EXISTS);
      expect(error?.message).toContain(
        "already has a production instance on example.com, so --domain other.com was not applied",
      );
      expect(captured.out).toBe("");
      expect(creates(requests)).toEqual([]);
    }),
  );

  // While Clerk lists no production domain there is nothing to compare
  // --domain against. Only a run that created the instance knows it is on
  // the requested domain.
  // Its own code: the next step is to wait, not to ask the user about a
  // domain that may well be the right one.
  const uncheckedDomainMessage = (domain: string): string =>
    "This application already has a production instance, but Clerk hasn't returned its domain yet, " +
    `so --domain ${domain} could not be checked against it. ` +
    "This run did not change the instance's domain. Nothing was changed in Clerk. " +
    "Run `clerk deploy status` to see its domain once Clerk returns it.";

  // The same domain fails too: it can't be told apart from another one.
  it.effect.each(["other.com", "example.com"])(
    "--domain %s fails on a found instance whose domain is still provisioning",
    (domain) =>
      Effect.gen(function* () {
        const captured = yield* output;
        const { error, requests } = yield* runDeploy(
          deployServer({ production: {}, domains: [] }),
          agentDomain(domain),
        );

        expect(error?.code).toBe(ERROR_CODE.DEPLOY_DOMAIN_UNCHECKED);
        expect(error?.message).toBe(uncheckedDomainMessage(domain));
        expect(captured.out).toBe("");
        expect(creates(requests)).toEqual([]);
      }),
  );

  it.effect("--domain fails when a lost create race leaves a provisioning instance", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { error } = yield* runDeploy(
        deployServer({
          production: {},
          productionVisibleFrom: 2,
          domains: [],
          create: productionInstanceExists,
        }),
        agentDomain("other.com"),
      );

      expect(error?.code).toBe(ERROR_CODE.DEPLOY_DOMAIN_UNCHECKED);
      expect(error?.message).toBe(uncheckedDomainMessage("other.com"));
      expect(captured.out).toBe("");
    }),
  );

  it.effect("--domain reports provisioning when this run created the instance", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      yield* runDeploy(
        deployServer({
          domains: [],
          create: (_domain, state) => {
            state.production = { instanceId: "ins_prod_mock", domain: productionDomain({}) };
            return createdWithoutDomain();
          },
        }),
        agentDomain("other.com"),
      );

      const payload = JSON.parse(captured.out);
      expect(payload.state).toBe("domain_provisioning");
      expect(payload.productionInstanceId).toBe("ins_prod_mock");
    }),
  );

  it.effect("--domain resumes when the create loses a race to another one", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { profile } = yield* runDeploy(
        deployServer({
          production: {},
          productionVisibleFrom: 2,
          create: productionInstanceExists,
        }),
        agentDomain("example.com"),
      );

      expect(JSON.parse(captured.out).productionInstanceId).toBe("ins_prod_mock");
      expect(profile()?.instances.production).toBe("ins_prod_mock");
    }),
  );
  // The refresh right after the conflict can still lag while the read after
  // it finds the instance. Reporting success without saving it leaves
  // `--instance prod` unresolved for the commands the report names next.
  it.effect("--domain saves an instance a lost create race finds only on the last read", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { profile } = yield* runDeploy(
        deployServer({
          production: {},
          productionVisibleFrom: 3,
          create: productionInstanceExists,
        }),
        agentDomain("example.com"),
      );

      expect(JSON.parse(captured.out).productionInstanceId).toBe("ins_prod_mock");
      expect(profile()?.instances.production).toBe("ins_prod_mock");
    }),
  );

  // The application's instance list can trail the create. The id the create
  // returned is the instance either way.
  it.effect("--domain reports the instance it created before the application lists it", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { profile } = yield* runDeploy(
        deployServer({ productionVisibleFrom: Number.POSITIVE_INFINITY, statuses: [ALL_PENDING] }),
        agentDomain("example.com"),
      );

      const payload = JSON.parse(captured.out);
      expect(payload.state).toBe("domain_pending");
      expect(payload.productionInstanceId).toBe("ins_prod_mock");
      expect(profile()?.instances.production).toBe("ins_prod_mock");
    }),
  );

  // A production id left in the profile after its instance was deleted names
  // nothing. Clerk's list decides, so the report says to create again rather
  // than to wait for an instance that will never provision.
  it.effect.each([
    ["clerk deploy status", true],
    ["clerk deploy", false],
  ] as const)(
    "%s reads a deleted instance's leftover profile id as not_started",
    ([_name, status]) =>
      Effect.gen(function* () {
        const captured = yield* output;
        yield* runDeploy(
          deployServer({ domains: [] }),
          { mode: "agent", status },
          profileFiles("ins_deleted"),
        );

        const payload = JSON.parse(captured.out);
        expect(payload.state).toBe("not_started");
        expect(payload.productionInstanceId).toBeNull();
      }),
  );

  // The id this run's create returned only stands in while Clerk's list
  // shows none. Once it shows one, that is the instance the next commands
  // read.
  it.effect("--domain reports the instance Clerk lists over the one its create returned", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { profile } = yield* runDeploy(
        deployServer({
          create: (domain, state) => {
            state.production = {
              instanceId: "ins_listed",
              domain: productionDomain({ name: domain }),
            };
            return jsonResponse({
              object: "instance",
              id: "ins_prod_mock",
              environment_type: "production",
              active_domain: productionDomain({ name: domain }),
            });
          },
        }),
        agentDomain("example.com"),
      );

      expect(JSON.parse(captured.out).productionInstanceId).toBe("ins_listed");
      expect(profile()?.instances.production).toBe("ins_listed");
    }),
  );

  // An empty id names no instance, wherever it comes from.
  it.effect("--domain treats a create response without an id as no instance", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { error, profile } = yield* runDeploy(
        deployServer({ create: createdWithoutId }),
        agentDomain("example.com"),
      );

      expect(error?.code).toBe(ERROR_CODE.DEPLOY_INSTANCE_UNRESOLVED);
      expect(captured.out).toBe("");
      expect(profile()?.instances.production).toBeUndefined();
    }),
  );

  it.effect("--domain reads past a listed production entry without an id", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const server = deployServer();
      const listed = server.respond;
      const { requests } = yield* runDeploy(
        {
          ...server,
          respond: async (request) => {
            const response = await listed(request);
            if (pathOf(request) !== APP_PATH || server.state.production) return response;
            const body = (await response.json()) as { instances: unknown[] };
            return jsonResponse({
              ...body,
              instances: [
                ...body.instances,
                { instance_id: "", environment_type: "production", publishable_key: "pk_live_123" },
              ],
            });
          },
        },
        agentDomain("example.com"),
      );

      expect(creates(requests)).toHaveLength(1);
      expect(JSON.parse(captured.out).productionInstanceId).toBe("ins_prod_mock");
    }),
  );

  // An application has one production instance, so a create that succeeded
  // is on the requested domain, however Clerk then spells it.
  it.effect("--domain reports its own create without comparing the domain Clerk returns", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      yield* runDeploy(
        deployServer({
          create: (_domain, state) => {
            const domain = productionDomain({ name: "www.example.com" });
            state.production = { instanceId: "ins_prod_mock", domain };
            return jsonResponse({
              object: "instance",
              id: "ins_prod_mock",
              environment_type: "production",
              active_domain: domain,
            });
          },
        }),
        agentDomain("example.com"),
      );
      const payload = JSON.parse(captured.out);
      expect(payload.productionInstanceId).toBe("ins_prod_mock");
      expect(payload.domain).toBe("www.example.com");
    }),
  );

  // A resume still compares, ignoring only case and a trailing dot.
  it.effect.each(["example.com.", "Example.COM."])(
    "--domain resumes an existing instance whose domain Clerk spells %p",
    (spelling) =>
      Effect.gen(function* () {
        const captured = yield* output;
        const { requests } = yield* runDeploy(
          deployServer({ production: { domain: spelling } }),
          agentDomain("example.com"),
        );

        expect(creates(requests)).toEqual([]);
        expect(JSON.parse(captured.out).productionInstanceId).toBe("ins_prod_mock");
      }),
  );

  it.effect("a failed read after the create says the instance exists", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { error, profile } = yield* runDeploy(
        deployServer({ statuses: [serverError()] }),
        agentDomain("example.com"),
      );

      expect(error).toMatchObject({ kind: "api" });
      expect((error as { context?: string }).context).toContain("The production instance exists");
      expect((error as { context?: string }).context).toContain("clerk deploy status");
      expect(captured.out).toBe("");
      expect(profile()?.instances.production).toBe("ins_prod_mock");
    }),
  );

  // The deploy error mapping reads any 404 as the application being gone
  // and says to re-link. Here the application was read a moment ago and the
  // instance exists, so that would send the caller off to fix nothing.
  it.effect("a 404 on the read after the create says the instance was created", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { error, profile } = yield* runDeploy(
        deployServer({ statuses: [resourceNotFound()] }),
        agentDomain("example.com"),
      );
      expect(error?.code).toBe(ERROR_CODE.DEPLOY_INSTANCE_UNRESOLVED);
      // Just created by this run, so not deleted: no deleted-instance hint.
      expect(error?.message).toBe(
        "The production instance was created, but its status couldn't be read yet. " +
          "Run `clerk deploy status` to check it.",
      );
      expect(captured.out).toBe("");
      expect(profile()?.instances.production).toBe("ins_prod_mock");
    }),
  );
  it.effect("a 404 on the read of an instance it found says the instance exists", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { error, requests } = yield* runDeploy(
        deployServer({ production: {}, statuses: [resourceNotFound()] }),
        agentDomain("example.com"),
      );

      expect(error?.code).toBe(ERROR_CODE.DEPLOY_INSTANCE_UNRESOLVED);
      // A 404 there also follows a production instance deleted since, so the
      // message says how that case resolves.
      expect(error?.message).toBe(
        "The production instance exists, but its status couldn't be read yet. " +
          "Run `clerk deploy status` to check it. " +
          "If the production instance was deleted, `clerk deploy status` reports `not_started` once Clerk stops listing it; then run `clerk deploy --domain`.",
      );
      expect(creates(requests)).toEqual([]);
      expect(captured.out).toBe("");
    }),
  );
  it.effect("an instance Clerk says exists but does not return is an error, not not_started", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { error } = yield* runDeploy(
        deployServer({ create: productionInstanceExists }),
        agentDomain("example.com"),
      );

      expect(error?.code).toBe(ERROR_CODE.DEPLOY_INSTANCE_UNRESOLVED);
      expect(captured.out).toBe("");
    }),
  );

  // The create request is about the application itself, so its 404 keeps
  // the default reading: the application is gone.
  it.effect("a 404 on the create still says to re-link", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { error } = yield* runDeploy(
        deployServer({ create: resourceNotFound }),
        agentDomain("example.com"),
      );

      expect(error?.code).toBe(ERROR_CODE.NOT_LINKED);
      expect(captured.out).toBe("");
    }),
  );
  it.effect("a plan that cannot cover development's features fails without a report", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { error } = yield* runDeploy(
        deployServer({
          create: () =>
            jsonResponse(
              {
                errors: [
                  {
                    code: "unsupported_subscription_plan_features",
                    meta: { unsupported_features: ["custom_roles"] },
                  },
                ],
              },
              402,
            ),
        }),
        agentDomain("example.com"),
      );

      expect(error?.code).toBe(ERROR_CODE.PLAN_INSUFFICIENT);
      expect(captured.out).toBe("");
    }),
  );

  it.effect.each(["https://example.com", "my-app.vercel.app", "", ...HOSTING_DOMAINS])(
    "rejects --domain %p before reading anything",
    (domain) =>
      Effect.gen(function* () {
        yield* output;
        const { error, requests } = yield* runDeploy(deployServer(), agentDomain(domain));

        expect(error?.exitCode).toBe(EXIT_CODE.USAGE);
        expect(requests).toEqual([]);
      }),
  );

  it.effect("says why it refuses a hosting provider's domain", () =>
    Effect.gen(function* () {
      yield* output;
      const { error } = yield* runDeploy(deployServer(), agentDomain("my-app.replit.app"));

      expect(error?.message).toBe(
        `Invalid --domain "my-app.replit.app": my-app.replit.app looks like a hosting provider's domain (e.g. *.vercel.app, *.clerk.app). ${HOSTING_DOMAIN_REASON} See https://clerk.com/docs/guides/development/deployment/production`,
      );
    }),
  );
});

describe("a fresh deploy", () => {
  it.effect("creates the production instance by cloning development, without a preflight", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const server = deployServer();
      yield* runDeploy(server, DNS_HANDOFF);

      expect(server.state.creates).toEqual([
        { domain: "example.com", environment_type: "production", clone_instance_id: "ins_dev_123" },
      ]);
      expect(stripAnsi(captured.err)).not.toContain("Validating subscription compatibility");
      expect(captured.out).toBe("");
    }),
  );

  it.effect("checks for an existing production instance before reading development config", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      yield* runDeploy(deployServer(), DNS_HANDOFF);
      const err = stripAnsi(captured.err);

      const productionCheck = err.indexOf("Checking for production instance");
      expect(productionCheck).toBeGreaterThan(-1);
      expect(productionCheck).toBeLessThan(err.indexOf("Reading development configuration"));
    }),
  );

  it.effect(
    "plans the OAuth providers enabled in development and warns about unsupported ones",
    () =>
      Effect.gen(function* () {
        const captured = yield* output;
        const { requests } = yield* runDeploy(
          deployServer({
            developmentConfig: {
              connection_oauth_google: { enabled: true },
              connection_oauth_github: { enabled: true },
              connection_oauth_microsoft: { enabled: false },
              connection_oauth_unknown: { enabled: true },
              unrelated_key: "ignored",
            },
            schema: schemaResponse({
              connection_oauth_google: basicOAuthSchema,
              connection_oauth_github: basicOAuthSchema,
            }),
          }),
          DNS_HANDOFF,
        );
        const err = stripAnsi(captured.err);

        expect(requestLines(requests)).toContain(`GET ${APP_PATH}/instances/ins_dev_123/config`);
        expect(err).toContain("Configure Google OAuth credentials");
        expect(err).toContain("Configure GitHub OAuth credentials");
        expect(err).not.toContain("Configure Microsoft OAuth credentials");
        expect(err).toContain(
          "1 OAuth provider is enabled in development but not yet supported by automated `clerk deploy` setup.",
        );
        expect(err).not.toContain("unknown");
        expect(err).toContain("Configure them from the Clerk Dashboard before going live");
      }),
  );

  it.effect("warns when an enabled provider's schema is not usable", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      yield* runDeploy(
        deployServer({
          developmentConfig: { connection_oauth_discord: { enabled: true } },
          schema: schemaResponse({
            connection_oauth_discord: {
              type: "object",
              properties: { enabled: { type: "boolean" }, client_id: { type: "number" } },
            },
          }),
        }),
        { confirms: [true, true, false], texts: ["example.com"], selects: ["skip"] },
      );
      const err = stripAnsi(captured.err);

      expect(err).toContain(
        "1 OAuth provider is enabled in development but not yet supported by automated `clerk deploy` setup.",
      );
      expect(err).not.toContain("Discord");
    }),
  );

  it.effect("discovers every provider the schema supports, asking for their schemas by key", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { requests } = yield* runDeploy(
        deployServer({
          developmentConfig: {
            connection_oauth_google: { enabled: true },
            connection_oauth_coinbase: { enabled: true },
            connection_oauth_twitter: { enabled: true },
            connection_oauth_discord: { enabled: true },
            connection_oauth_microsoft: { enabled: false },
            unrelated_key: "ignored",
          },
        }),
        DNS_HANDOFF,
      );
      const err = stripAnsi(captured.err);

      const schemaRequest = requests.find((r) => r.url.includes("/config/schema"));
      expect(new URL(schemaRequest!.url).searchParams.getAll("keys")).toEqual([
        "connection_oauth_google",
        "connection_oauth_coinbase",
        "connection_oauth_twitter",
        "connection_oauth_discord",
      ]);
      expect(err).toContain("Configure Google OAuth credentials");
      expect(err).toContain("Configure Coinbase OAuth credentials");
      expect(err).toContain("Configure Twitter OAuth credentials");
      expect(err).toContain("Configure Discord OAuth credentials");
      expect(err).not.toContain("Configure Microsoft OAuth credentials");
      expect(err).not.toContain("not yet supported by automated `clerk deploy` setup");
    }),
  );

  it.effect("frames the wizard and confirms a concise plan", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { prompted } = yield* runDeploy(deployServer(), DNS_HANDOFF);
      const err = stripAnsi(captured.err);

      expect(prompted[0]).toBe("Proceed?");
      expect(err).toContain("clerk deploy will prepare my-saas-app for production");
      expect(err).toContain("[ ] Create production instance");
      expect(err).toContain("[ ] Verify DNS records");
      expect(err).toContain("[ ] Configure Google OAuth credentials");
      expect(flat(err)).toContain("on the Domains page in the Clerk Dashboard");
    }),
  );

  it.effect("asks directly for a production domain the user owns", () =>
    Effect.gen(function* () {
      yield* output;
      const { asked } = yield* runDeploy(deployServer(), DNS_HANDOFF);
      const domainPrompt = asked.texts[0]!;
      expect(domainPrompt.message).toContain("Production domain");
      expect(domainPrompt.validate?.("x.io")).toBeUndefined();
      expect(domainPrompt.validate?.("https://example.com")).toContain("without https://");
      expect(domainPrompt.validate?.("example..com")).toContain("Enter a valid domain");
      expect(domainPrompt.validate?.("example-.com")).toContain("Enter a valid domain");
      expect(domainPrompt.validate?.("-example.com")).toContain("Enter a valid domain");
      expect(domainPrompt.validate?.("demo.vercel.app")).toContain(HOSTING_DOMAIN_REASON);
      expect(domainPrompt.validate?.("demo.clerk.app")).toContain(HOSTING_DOMAIN_REASON);
    }),
  );

  it.effect.each(HOSTING_DOMAINS)("the domain prompt refuses %p", (domain) =>
    Effect.gen(function* () {
      yield* output;
      const { asked } = yield* runDeploy(deployServer(), DNS_HANDOFF);

      expect(asked.texts[0]!.validate?.(domain)).toContain(HOSTING_DOMAIN_REASON);
    }),
  );

  it.effect("trims the production domain before creating the instance", () =>
    Effect.gen(function* () {
      yield* output;
      const server = deployServer();
      yield* runDeploy(server, { ...DNS_HANDOFF, texts: [" example.com "] });

      expect(server.state.creates).toEqual([expect.objectContaining({ domain: "example.com" })]);
    }),
  );

  it.effect.each([
    ["at the plan", { confirms: [ABORT] }],
    ["at the domain prompt", { confirms: [true], texts: [ABORT] }],
  ] as const)("Ctrl-C %s pauses before any change is made", ([_label, answers]) =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { error, profile } = yield* runDeploy(deployServer(), answers);

      expect(error).toMatchObject({ kind: "abort" });
      expect(profile()?.instances.production).toBeUndefined();
      const err = stripAnsi(captured.err);
      expect(err).toContain("Paused");
      expect(err).toContain("Run `clerk deploy` again");
      expect(err).not.toContain("Done");
    }),
  );

  it.effect("declining instance creation does not create one", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const server = deployServer();
      const { error } = yield* runDeploy(server, {
        confirms: [true, false],
        texts: ["example.com"],
      });
      const err = stripAnsi(captured.err);

      expect(error).toBeUndefined();
      expect(flat(err)).toContain(
        "Clerk will use these subdomains for example.com. You'll add DNS records for them after the instance is created. The exact list is printed once the instance exists:",
      );
      expect(err).toContain("No production instance was created.");
      expect(err).toMatch(/└\s+Cancelled/);
      expect(server.state.creates).toEqual([]);
    }),
  );

  it.effect("an instance created without a domain fails with deploy_domain_missing", () =>
    Effect.gen(function* () {
      yield* output;
      const { error } = yield* runDeploy(
        deployServer({ create: () => jsonResponse({ id: "ins_prod_mock", active_domain: null }) }),
        { confirms: [true, true], texts: ["example.com"] },
      );

      expect(error).toMatchObject({ kind: "cli" });
      expect(error?.code).toBe(ERROR_CODE.DEPLOY_DOMAIN_MISSING);
      // Rerunning right away can't help: until Clerk returns the domain,
      // `clerk deploy --domain` refuses with `deploy_domain_unchecked`, and a
      // bare `clerk deploy` has nothing to resume.
      expect(error?.message).toBe(
        "The production instance was created, but Clerk did not return its domain yet. " +
          "Run `clerk deploy status` to check it, and run `clerk deploy` again once it shows the domain.",
      );
    }),
  );

  it.effect("hands the DNS records over before OAuth without asking to verify them", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { prompted } = yield* runDeploy(deployServer(), DNS_HANDOFF);
      const err = stripAnsi(captured.err);

      // A blank line separates the domain the user just typed from this screen.
      expect(err).toMatch(/│[ \t]*\n│[ \t]+Clerk will use these subdomains for example\.com\./);
      expect(err).toContain("clkmail.example.com");
      expect(err).toContain("This will create a Clerk production instance");
      expect(err).toContain("Add the following records at your DNS provider");
      expect(err).toContain("propagation and SSL issuance");
      expect(flat(err)).toContain(
        "Next you'll set up OAuth, then this command checks that these records have taken effect at your DNS provider",
      );
      expect(err).toContain("Configure Google OAuth for production");
      expect(prompted).toEqual([
        "Proceed?",
        "Production domain (e.g. example.com)",
        "Create production instance?",
        "Export DNS records as a BIND zone file?",
        "Google OAuth",
      ]);
    }),
  );
  it.effect("names the Clerk production instance and where it lives once created", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      yield* runDeploy(deployServer({ createdCnameTargets: [] }), {
        confirms: [true, true],
        texts: ["example.com"],
        selects: ["skip"],
      });

      expect(stripAnsi(captured.err)).toMatch(
        /Clerk production instance created\. Manage it in the Dashboard:\n│ {4}https:\/\/dashboard\.clerk\.com\/apps\/app_xyz789\/instances\/ins_prod_mock/,
      );
    }),
  );

  it.effect("Ctrl-C at the DNS handoff pauses at DNS verification", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { error } = yield* runDeploy(deployServer(), {
        confirms: [true, true, ABORT],
        texts: ["example.com"],
      });

      expect(error?.message).toContain("Deploy paused at: DNS verification");
      expect(error?.message).toContain("Run `clerk deploy` again");
      expect(error?.exitCode).toBe(EXIT_CODE.SIGINT);
      const err = stripAnsi(captured.err);
      expect(err).toContain("Paused");
      expect(err).not.toContain("Done");
    }),
  );

  const VERIFY_AFTER_OAUTH: Answers = {
    confirms: [true, true, false],
    texts: ["example.com", "google-client-id.apps.googleusercontent.com"],
    selects: ["have-credentials", "check"],
    passwords: ["google-secret"],
  };

  it.effect("verifies DNS by triggering a check and polling the domain status until complete", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { requests, profile } = yield* runDeploy(
        deployServer({ statuses: [ALL_PENDING, COMPLETE] }),
        VERIFY_AFTER_OAUTH,
      );
      const err = stripAnsi(captured.err);

      const lines = requestLines(requests);
      const trigger = lines.indexOf(`POST ${APP_PATH}/domains/dmn_prod_mock/dns_check`);
      expect(trigger).toBeGreaterThan(-1);
      expect(trigger).toBeLessThan(lines.indexOf(`GET ${APP_PATH}/domains/dmn_prod_mock/status`));
      expect(statusReads(requests)).toHaveLength(2);
      expect(err).toContain("DNS verified for example.com");
      expect(err).not.toContain("Mail sender verified");
      expect(err).not.toContain("SSL certificate issued for example.com");
      expect(err).toContain("Production ready at https://example.com");
      expect(err).toMatch(/└\s+Success/);
      expect(profile()?.instances.production).toBe("ins_prod_mock");
    }),
  );

  it.effect("prints the production next steps after a successful deploy", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      yield* runDeploy(deployServer(), VERIFY_AFTER_OAUTH);
      const err = stripAnsi(captured.err);

      expect(err).toContain("Next steps");
      expect(err).toContain("clerk env pull --instance ins_prod_mock --print");
      expect(err).not.toContain("replace your pk_test_");
      expect(err).toContain("Update env vars on your hosting provider");
      expect(err).toContain("Also copy the other Clerk variables from your env file");
      expect(flat(err)).toContain("sign up at https://example.com to confirm it works");
      expect(err).toContain("Manage this instance in the Clerk Dashboard");
      expect(err).toContain(
        "https://dashboard.clerk.com/apps/app_xyz789/instances/ins_prod_mock/domains",
      );
      expect(err).toContain("Production keys only work on your production domain");
    }),
  );

  it.effect("polls five more times with one shared budget before verifying", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { requests } = yield* runDeploy(
        deployServer({
          statuses: [ALL_PENDING, ALL_PENDING, ALL_PENDING, ALL_PENDING, ALL_PENDING, COMPLETE],
        }),
        VERIFY_AFTER_OAUTH,
      );

      expect(statusReads(requests)).toHaveLength(6);
      expect(stripAnsi(captured.err)).toContain("DNS verified for example.com");
    }),
  );

  it.effect("after the retries run out, the user can skip verification and still finish", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { requests, error } = yield* runDeploy(deployServer({ statuses: [ALL_PENDING] }), {
        ...VERIFY_AFTER_OAUTH,
        selects: ["have-credentials", "check", "skip"],
      });
      const err = stripAnsi(captured.err);

      expect(error).toBeUndefined();
      expect(statusReads(requests)).toHaveLength(6);
      expect(err).toContain("Propagation usually takes minutes");
      expect(err).toContain("DNS and email DNS records not found yet for example.com");
      // The footer, not the Next steps block, carries the change-domain URL.
      expect(flat(err)).toContain(
        "change the domain in the Clerk Dashboard: https://dashboard.clerk.com/apps/app_xyz789/instances/ins_prod_mock/domains",
      );
      expect(err).not.toContain("still pending");
      expect(err).toContain("DNS: pending");
      // First hand-over uses the plain heading; the reprint after a failed check hedges.
      expect(err.match(/Add the following records at your DNS provider:/g)).toHaveLength(1);
      expect(
        err.match(/Add the following records at your DNS provider if you haven't already:/g),
      ).toHaveLength(1);
      expect(err).toContain("Host:  clerk.example.com");
      expect(err).toContain("Value: frontend-api.clerk.services");
      expect(err).toContain("Skipping DNS verification for now.");
      expect(err).toContain("Saved Google OAuth credentials");
      expect(err).toMatch(/└\s+Not verified/);
    }),
  );

  it.effect("does not reprint DNS records when only SSL remains pending", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      yield* runDeploy(
        deployServer({
          statuses: [domainStatus({ status: "incomplete", dns: true, ssl: false, mail: true })],
        }),
        { ...VERIFY_AFTER_OAUTH, selects: ["have-credentials", "check", "skip"] },
      );
      const err = stripAnsi(captured.err);

      expect(err).toContain("DNS: ✓  SSL: pending  Email DNS: ✓");
      expect(err).toContain("SSL certificate still pending for example.com");
      expect(err).not.toContain("not found yet");
      expect(err.match(/Add the following records at your DNS provider:/g)).toHaveLength(1);
      expect(err).not.toContain("if you haven't already:");
    }),
  );

  it.effect("without a record list or providers, points straight at the DNS check", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      yield* runDeploy(
        deployServer({ developmentConfig: {}, createdCnameTargets: [], statuses: [ALL_PENDING] }),
        { confirms: [true, true], texts: ["example.com"], selects: ["skip"] },
      );
      const err = stripAnsi(captured.err);

      expect(flat(err)).toContain("add them at your DNS provider, then choose Check DNS now below");
      expect(err).toContain("Next, this command checks that they have taken effect.");
      expect(err).not.toContain("set up OAuth");
    }),
  );

  it.effect(
    "says the record list is missing before and after the check when Clerk returned none",
    () =>
      Effect.gen(function* () {
        const captured = yield* output;
        yield* runDeploy(deployServer({ createdCnameTargets: [], statuses: [ALL_PENDING] }), {
          confirms: [true, true],
          texts: ["example.com", "google-client-id.apps.googleusercontent.com"],
          selects: ["have-credentials", "check", "skip"],
          passwords: ["google-secret"],
        });
        const err = stripAnsi(captured.err);
        expect(flat(err)).toContain(
          "DNS and email DNS records for example.com are not verified yet, but Clerk didn't return the list to add.",
        );
        expect(flat(err)).toContain("and add them at your DNS provider:");
        expect(flat(err)).toContain(
          "Next you'll set up OAuth, then this command checks that they have taken effect.",
        );
        expect(err).not.toContain("Check DNS now below");
        expect(err).not.toContain("Configure DNS for");
        expect(err).toContain("DNS and email DNS records not found yet for example.com.");
        expect(err).toContain("Clerk didn't return the list of records to add.");
        expect(flat(err)).toContain(
          "Find them on the Domains page in the Clerk Dashboard, add them, then choose Check again below.",
        );
        // The URL line belongs to the footer, so it precedes the skip.
        expect(err).toMatch(
          /already created\.\n│ {4}https:\/\/dashboard\.clerk\.com\/apps\/app_xyz789\/instances\/ins_prod_mock\/domains\n[\s\S]*Skipping DNS verification/,
        );
        expect(err).not.toContain("Add the following records at your DNS provider");
      }),
  );

  it.effect("a create conflict resumes the existing deploy and links its instance", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const server = deployServer({
        production: { instanceId: "ins_prod_recovered" },
        productionVisibleFrom: 2,
        productionConfig: GOOGLE_CONFIGURED,
        create: () =>
          jsonResponse(
            { errors: [{ code: "production_instance_exists", message: "exists" }] },
            409,
          ),
      });

      const { error, profile } = yield* runDeploy(server, {
        confirms: [true, true],
        texts: ["example.com"],
      });
      const err = stripAnsi(captured.err);

      expect(error).toBeUndefined();
      expect(err).toContain("A production instance already exists");
      expect(err).toContain("Resuming the existing deploy");
      expect(err).toContain("Production ready at https://example.com");
      expect(server.state.applicationReads).toBeGreaterThanOrEqual(2);
      expect(profile()?.instances.production).toBe("ins_prod_recovered");
    }),
  );

  it.effect.each([
    [402, "unsupported_subscription_plan_features", ERROR_CODE.PLAN_INSUFFICIENT],
    [400, "home_url_taken", ERROR_CODE.HOME_URL_TAKEN],
  ] as const)("a %d %s create fails with its deploy code", ([status, code, expected]) =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { error } = yield* runDeploy(
        deployServer({ create: () => jsonResponse({ errors: [{ code, message: code }] }, status) }),
        { confirms: [true, true], texts: ["example.com"] },
      );

      expect(error?.code).toBe(expected);
      expect(stripAnsi(captured.err)).toMatch(/└\s+Failed/);
    }),
  );

  // A domain typed at the prompt is checked like --domain when the create
  // loses a race: the wizard must not carry on into another domain's setup.
  const typedDomainLosesRace = (options: { provisioning: boolean }) =>
    deployServer({
      production: {},
      productionVisibleFrom: 2,
      ...(options.provisioning ? { domains: [] } : {}),
      create: productionInstanceExists,
    });

  it.effect("a typed domain that loses a create race to another domain is refused", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const server = typedDomainLosesRace({ provisioning: false });
      const { error, asked } = yield* runDeploy(server, {
        confirms: [true, true],
        texts: ["other.com"],
      });

      expect(error?.code).toBe(ERROR_CODE.PRODUCTION_INSTANCE_EXISTS);
      expect(error?.message).toBe(
        "This application already has a production instance on example.com, so the domain you " +
          "entered, other.com, was not applied. Run `clerk deploy` again to continue with " +
          "example.com, or change the domain in the Clerk Dashboard.",
      );
      expect(asked.selects).toEqual([]);
      expect(server.state.patches).toEqual([]);
      // Refused, so it never says it is resuming.
      expect(stripAnsi(captured.err)).not.toContain("Resuming the existing deploy");
    }),
  );

  it.effect("a typed domain that matches the instance another run made resumes it", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      yield* runDeploy(typedDomainLosesRace({ provisioning: false }), {
        confirms: [true, true],
        texts: ["example.com"],
        selects: ["skip"],
      });

      expect(stripAnsi(captured.err)).toContain(
        "A production instance already exists for this application. Resuming the existing deploy.",
      );
    }),
  );

  it.effect("a typed domain can't be checked while the winning instance's domain provisions", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { error } = yield* runDeploy(typedDomainLosesRace({ provisioning: true }), {
        confirms: [true, true],
        texts: ["other.com"],
      });

      expect(error?.code).toBe(ERROR_CODE.DEPLOY_DOMAIN_UNCHECKED);
      expect(error?.message).toBe(
        "This application already has a production instance, but Clerk hasn't returned its domain " +
          "yet, so the domain you entered, other.com, could not be checked against it. " +
          "This run did not change the instance's domain. Nothing was changed in Clerk. " +
          "Run `clerk deploy status` to see its domain once Clerk returns it.",
      );
      expect(stripAnsi(captured.err)).not.toContain("Resuming the existing deploy");
    }),
  );

  // A create that loses a race to another one but whose refresh can't find
  // that instance knows nothing about it, so it can't report success or
  // check --domain against it.
  it.effect("a create conflict whose refresh finds no instance fails as unresolved", () =>
    Effect.gen(function* () {
      yield* output;
      const { error } = yield* runDeploy(deployServer({ create: productionInstanceExists }), {
        options: { domain: "other.com", yes: true },
      });

      expect(error?.code).toBe(ERROR_CODE.DEPLOY_INSTANCE_UNRESOLVED);
    }),
  );

  // A 404 on the DNS check after this run's own create can't mean the
  // instance was deleted, so the message leaves out the deleted-instance hint;
  // after a resume it keeps it.
  const domainStatusUnreadable =
    "The production instance exists, but Clerk couldn't read its domain status yet. " +
    "Run `clerk deploy status` again shortly.";

  it.effect("a DNS-check 404 after its own create leaves out the deleted-instance hint", () =>
    Effect.gen(function* () {
      yield* output;
      const { error, requests } = yield* runDeploy(
        // No OAuth setup, so DNS comes next.
        deployServer({ developmentConfig: {}, trigger: resourceNotFound }),
        { options: { domain: "example.com", yes: true }, confirms: [false], selects: ["check"] },
      );

      expect(requestLines(requests)).toContain(`POST ${APP_PATH}/instances`);
      expect(error?.code).toBe(ERROR_CODE.DEPLOY_INSTANCE_UNRESOLVED);
      expect(error?.message).toBe(domainStatusUnreadable);
    }),
  );

  it.effect("a DNS-check 404 on a resumed deploy keeps the deleted-instance hint", () =>
    Effect.gen(function* () {
      yield* output;
      const { error, requests } = yield* runDeploy(
        deployServer({
          production: {},
          productionConfig: GOOGLE_CONFIGURED,
          statuses: [ALL_PENDING],
          trigger: resourceNotFound,
        }),
        { confirms: [false], selects: ["check"] },
        profileFiles("ins_prod_mock"),
      );

      expect(requestLines(requests)).not.toContain(`POST ${APP_PATH}/instances`);
      expect(error?.code).toBe(ERROR_CODE.DEPLOY_INSTANCE_UNRESOLVED);
      expect(error?.message).toBe(
        `${domainStatusUnreadable} If the production instance was deleted, \`clerk deploy status\` reports \`not_started\` once Clerk stops listing it; then run \`clerk deploy --domain\`.`,
      );
    }),
  );

  // As in agent mode, an empty id from the create names no instance, so
  // the profile isn't given one that `--instance prod` resolves to nothing.
  it.effect("a create response without an id saves no production id", () =>
    Effect.gen(function* () {
      yield* output;
      const { error, profile } = yield* runDeploy(deployServer({ create: createdWithoutId }), {
        confirms: [true, true, false],
        texts: ["example.com"],
      });

      expect(error?.code).toBe(ERROR_CODE.DEPLOY_INSTANCE_UNRESOLVED);
      expect(profile()?.instances.production).toBeUndefined();
    }),
  );

  // The wizard names the instance only from this run's create or Clerk's
  // list, never from a production id left in the profile by an instance
  // since deleted.
  it.effect("a create without an id never falls back to a leftover profile id", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { error } = yield* runDeploy(
        deployServer({
          // No OAuth setup, so it reaches the next steps.
          developmentConfig: {},
          application: developmentOnlyApplication,
          statuses: [ALL_PENDING],
          create: createdWithoutId,
        }),
        { confirms: [true, true, false], texts: ["example.com"], selects: ["skip"] },
        profileFiles("ins_deleted"),
      );

      expect(error?.code).toBe(ERROR_CODE.DEPLOY_INSTANCE_UNRESOLVED);
      expect(captured.err).not.toContain("ins_deleted");
    }),
  );

  it.effect("a create that returns no domain says to wait for it before rerunning", () =>
    Effect.gen(function* () {
      yield* output;
      const { error } = yield* runDeploy(deployServer({ create: createdWithoutDomain }), {
        options: { domain: "example.com", yes: true },
      });
      expect(error?.code).toBe(ERROR_CODE.DEPLOY_DOMAIN_MISSING);
      expect(error?.message).toBe(
        "The production instance was created, but Clerk did not return its domain yet. " +
          "Run `clerk deploy status` to check it, and run `clerk deploy` again once it shows the domain.",
      );
    }),
  );

  it.effect("--domain and --yes skip the domain prompt and both confirmations", () =>
    Effect.gen(function* () {
      yield* output;
      const { prompted, asked, requests } = yield* runDeploy(deployServer(), {
        options: { domain: "example.com", yes: true },
        // The zone-file offer, then pause at OAuth.
        confirms: [false],
        selects: ["skip"],
      });

      expect(asked.texts).toEqual([]);
      expect(prompted).not.toContain("Proceed?");
      expect(prompted).not.toContain("Create production instance?");
      expect(prompted).toContain("Export DNS records as a BIND zone file?");
      const create = requests.find(
        (r) => r.method === "POST" && pathOf(r) === `${APP_PATH}/instances`,
      );
      expect(JSON.parse(create!.body)).toMatchObject({ domain: "example.com" });
    }),
  );

  it.effect("--domain fails when resuming a deploy on another domain", () =>
    Effect.gen(function* () {
      yield* output;
      const server = deployServer({ production: {} });
      const { error, asked } = yield* runDeploy(
        server,
        { options: { domain: "other.com" } },
        profileFiles("ins_prod_mock"),
      );

      expect(error?.message).toContain("already has a production instance on example.com");
      expect(asked.selects).toEqual([]);
      expect(server.state.patches).toEqual([]);
    }),
  );

  // Same rule as agent mode: with no domain from Clerk there is nothing to
  // check --domain against, so the wizard refuses it rather than exiting 0
  // as if it had been applied. The same domain can't be told apart either.
  it.effect.each(["other.com", "example.com"])(
    "--domain %s fails on an existing instance whose domain is still provisioning",
    (domain) =>
      Effect.gen(function* () {
        yield* output;
        const { error, requests } = yield* runDeploy(
          deployServer({ production: {}, domains: [] }),
          { options: { domain } },
          profileFiles("ins_prod_mock"),
        );
        expect(error?.code).toBe(ERROR_CODE.DEPLOY_DOMAIN_UNCHECKED);
        expect(error?.message).toContain(`so --domain ${domain} could not be checked against it.`);
        expect(requestLines(requests)).not.toContain(`POST ${APP_PATH}/instances`);
      }),
  );

  describe("not_linked message names the app the folder runs on", () => {
    const INIT_APP =
      "This folder holds a claim token a signed-out `clerk init` wrote to `.clerk/keyless.json`. " +
      "If no account owns that application yet, `clerk link` claims it into your account. " +
      "Run `clerk link` to link this folder, then rerun `clerk deploy`.";
    const SDK_APP =
      "This folder holds a claim link a Clerk SDK wrote to `.clerk/.tmp/keyless.json`. " +
      "If no account owns that application yet, a person must run `clerk open` to claim it in the Dashboard. " +
      "Then run `clerk link` and choose it (agents: `clerk auth login` if needed, then `clerk apps list --json` and `clerk link --app <app_id>`), " +
      "then rerun `clerk deploy`.";
    const PLAIN =
      "No Clerk project linked to this directory. Run `clerk link`, then rerun `clerk deploy`.";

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
      ["init_app", "agent", INIT_APP],
      ["sdk_app", "agent", SDK_APP],
      ["plain", "agent", PLAIN],
      ["init_app", "human", INIT_APP],
      ["sdk_app", "human", SDK_APP],
      ["plain", "human", PLAIN],
    ] as const)("%s folder in %s mode", ([state, mode, expected]) =>
      Effect.gen(function* () {
        yield* output;
        const server = deployServer();
        const { error } = yield* runDeploy(server, { mode }, unlinkedFolder(state));
        expect(error).toMatchObject({
          kind: "cli",
          code: ERROR_CODE.NOT_LINKED,
          message: expected,
        });
        expect(server.state.applicationReads).toBe(0);
      }),
    );
  });

  it.effect("an unlinked directory fails with not_linked before reading the application", () =>
    Effect.gen(function* () {
      yield* output;
      const server = deployServer();
      const { error } = yield* runDeploy(server, {}, {});

      expect(error).toMatchObject({ kind: "cli" });
      expect(error?.code).toBe(ERROR_CODE.NOT_LINKED);
      expect(error?.message).toContain("No Clerk project linked");
      expect(server.state.applicationReads).toBe(0);
    }),
  );
});

const linkedFiles = (extra: Record<string, string> = {}) => ({
  [CONFIG_PATH]: JSON.stringify({ profiles: { [CWD]: PROFILE } }),
  ...extra,
});
const P8 =
  "-----BEGIN PRIVATE KEY-----\nMIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQg\n-----END PRIVATE KEY-----\n";

describe("OAuth setup", () => {
  const GOOGLE_JSON = JSON.stringify({
    web: {
      client_id: "google-json-client.apps.googleusercontent.com",
      client_secret: "json-secret",
    },
  });

  it.effect("Google credentials can come from a downloaded JSON file", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const server = deployServer({ production: {} });
      const { asked, prompted } = yield* runDeploy(
        server,
        { selects: ["google-json"], texts: ["client_secret_google.json"] },
        linkedFiles({ [`${CWD}/client_secret_google.json`]: GOOGLE_JSON }),
      );

      expect(asked.selects[0]!.choices).toContainEqual({
        name: "Load credentials from a Google Cloud Console JSON file",
        value: "google-json",
      });
      expect(prompted).not.toContain("Google OAuth Client Secret");
      expect(server.state.patches).toEqual([
        {
          instanceId: "ins_prod_mock",
          body: {
            connection_oauth_google: {
              enabled: true,
              client_id: "google-json-client.apps.googleusercontent.com",
              client_secret: "json-secret",
            },
          },
        },
      ]);
      expect(stripAnsi(captured.err)).toContain("Saved Google OAuth credentials");
    }),
  );
  it.effect("the Google JSON path is asked for again until the file is a client download", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const server = deployServer({ production: {} });
      yield* runDeploy(
        server,
        {
          selects: ["google-json"],
          texts: ["", "df", "not-google.json", "client_secret_google.json"],
        },
        linkedFiles({
          [`${CWD}/not-google.json`]: JSON.stringify({ nope: true }),
          [`${CWD}/client_secret_google.json`]: JSON.stringify({
            installed: { client_id: "installed-client", client_secret: "installed-secret" },
          }),
        }),
      );
      const err = stripAnsi(captured.err);

      expect(err).toContain("Google OAuth JSON file path is required");
      expect(err).toContain("No file at df.");
      expect(err).toContain("That JSON file doesn't look like a Google OAuth client download");
      expect(server.state.patches[0]?.body).toEqual({
        connection_oauth_google: {
          enabled: true,
          client_id: "installed-client",
          client_secret: "installed-secret",
        },
      });
    }),
  );

  it.effect(
    "the Google walkthrough opens the guide, then asks again without another walkthrough",
    () =>
      Effect.gen(function* () {
        yield* output;
        const { asked, spawned } = yield* runDeploy(
          deployServer({ production: {} }),
          { selects: ["walkthrough", "google-json"], texts: ["client_secret_google.json"] },
          linkedFiles({ [`${CWD}/client_secret_google.json`]: GOOGLE_JSON }),
        );

        expect(spawned.flatMap((command) => command.args)).toContain(
          "https://clerk.com/docs/authentication/social-connections/google",
        );
        const oauthSelects = asked.selects.filter((s) => s.message === "Google OAuth");
        expect(oauthSelects).toHaveLength(2);
        expect(oauthSelects[1]!.choices.map((choice) => choice.value)).toEqual([
          "have-credentials",
          "google-json",
          "skip",
        ]);
      }),
  );

  it.effect(
    "other providers' walkthrough asks again without the walkthrough or the JSON import",
    () =>
      Effect.gen(function* () {
        const captured = yield* output;
        const server = deployServer({
          production: { instanceId: "ins_prod_github" },
          developmentConfig: { connection_oauth_github: { enabled: true } },
          productionConfig: {
            connection_oauth_github: { enabled: true, client_id: "", client_secret: "" },
          },
        });
        const { asked } = yield* runDeploy(server, {
          selects: ["walkthrough", "have-credentials"],
          texts: ["github-client-id"],
          passwords: ["github-secret"],
        });
        const err = stripAnsi(captured.err);

        const oauthSelects = asked.selects.filter((s) => s.message === "GitHub OAuth");
        expect(oauthSelects).toHaveLength(2);
        expect(oauthSelects[1]!.choices.map((choice) => choice.value)).toEqual([
          "have-credentials",
          "skip",
        ]);
        expect(server.state.patches).toEqual([
          {
            instanceId: "ins_prod_github",
            body: {
              connection_oauth_github: {
                enabled: true,
                client_id: "github-client-id",
                client_secret: "github-secret",
              },
            },
          },
        ]);
        expect(err).toContain("https://clerk.example.com/v1/oauth_callback");
        expect(err).not.toContain("https://accounts.example.com/v1/oauth_callback");
      }),
  );

  const WALKTHROUGH_ON_A_FRESH_DEPLOY: Answers = {
    confirms: [true, true],
    texts: ["example.com", "fake-client-id-12345"],
    selects: ["walkthrough", "have-credentials", "skip"],
    passwords: ["fake-secret"],
  };
  const FAPI_DOMAIN: Scenario = {
    createdFrontendApiUrl: "https://clerk-fapi.example.com",
    createdCnameTargets: [],
  };

  it.effect("the walkthrough prints the Frontend API redirect URI from the created domain", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      yield* runDeploy(deployServer(FAPI_DOMAIN), WALKTHROUGH_ON_A_FRESH_DEPLOY);
      const err = stripAnsi(captured.err);

      expect(err).toContain("https://clerk-fapi.example.com/v1/oauth_callback");
      expect(err).not.toContain("https://accounts.example.com/v1/oauth_callback");
    }),
  );
  it.effect("the Google walkthrough says the consent screen's app name is what users see", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      yield* runDeploy(deployServer(FAPI_DOMAIN), WALKTHROUGH_ON_A_FRESH_DEPLOY);
      const err = stripAnsi(captured.err);

      expect(flat(err)).toContain(
        "The consent screen's app name is what users see when they sign in with Google. Use the name you want them to see.",
      );
      // Wrapped inside the frame, continuation aligned under the text after the
      // TIP label.
      expect(err).toMatch(
        /TIP {8}The consent screen's app name is what users see when they sign in\n│ {13}with Google\. Use the name you want them to see\./,
      );
      expect(err).not.toContain('my-saas-app".');
      const tipAt = err.indexOf("The consent screen's app name is what users see");
      expect(err.indexOf("Authorized Redirect URI")).toBeLessThan(tipAt);
      expect(err.indexOf("IMPORTANT")).toBeLessThan(tipAt);
    }),
  );

  it.effect("Linear's actor is chosen from a select prompt", () =>
    Effect.gen(function* () {
      yield* output;
      const server = deployServer({
        production: {},
        developmentConfig: { connection_oauth_linear: { enabled: true } },
        productionConfig: { connection_oauth_linear: { enabled: true } },
        schema: schemaResponse({ connection_oauth_linear: linearOAuthSchema }),
      });
      yield* runDeploy(server, {
        selects: ["have-credentials", "application"],
        texts: ["linear-client-id"],
        passwords: ["linear-secret"],
      });

      expect(server.state.patches[0]?.body).toEqual({
        connection_oauth_linear: {
          enabled: true,
          client_id: "linear-client-id",
          client_secret: "linear-secret",
          actor: "application",
        },
      });
    }),
  );

  it.effect("the Apple .p8 path is asked for again until it names a PEM private key", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const server = deployServer({
        production: { instanceId: "ins_prod_apple" },
        developmentConfig: { connection_oauth_apple: { enabled: true } },
        productionConfig: {
          connection_oauth_apple: {
            enabled: true,
            client_id: "",
            team_id: "",
            key_id: "",
            client_secret: "",
          },
        },
      });
      const { requests } = yield* runDeploy(
        server,
        {
          selects: ["have-credentials"],
          texts: [
            "apple-services-id",
            "apple-team-id",
            "apple-key-id",
            "nope",
            "not-a-key.p8",
            "keys/AuthKey.p8",
          ],
        },
        linkedFiles({ [`${CWD}/not-a-key.p8`]: "not a real key", [`${CWD}/keys/AuthKey.p8`]: P8 }),
      );
      const err = stripAnsi(captured.err);
      expect(err).toContain("No file at nope.");
      expect(err).toContain("missing the -----BEGIN PRIVATE KEY----- framing");
      expect(server.state.patches[0]?.body).toEqual({
        connection_oauth_apple: {
          enabled: true,
          client_id: "apple-services-id",
          team_id: "apple-team-id",
          key_id: "apple-key-id",
          client_secret: P8,
        },
      });
      // Hosted Apple needs no native reads.
      expect(requests.some((r) => r.url.includes("native_"))).toBe(false);
    }),
  );

  it.effect("a saved provider's confirmation stays attached to it before the next provider", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const server = deployServer({
        production: { instanceId: "ins_prod_multi" },
        developmentConfig: {
          connection_oauth_apple: { enabled: true },
          connection_oauth_github: { enabled: true },
        },
        productionConfig: {
          connection_oauth_apple: {
            enabled: true,
            client_id: "",
            team_id: "",
            key_id: "",
            client_secret: "",
          },
          connection_oauth_github: { enabled: true, client_id: "", client_secret: "" },
        },
      });
      yield* runDeploy(
        server,
        {
          selects: ["have-credentials", "have-credentials"],
          texts: [
            "com.example.app",
            "TEAMID1234",
            "KEYID12345",
            "/keys/AuthKey.p8",
            "github-client-id",
          ],
          passwords: ["github-secret"],
        },
        linkedFiles({ "/keys/AuthKey.p8": P8 }),
      );

      expect(stripAnsi(captured.err)).toContain(
        "Saved Apple OAuth credentials\n│\n│  Configure GitHub OAuth for production",
      );
    }),
  );

  it.effect("saves credentials to the production instance from live deploy state", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const server = deployServer({
        production: { instanceId: "ins_prod_created_456" },
        productionConfig: {},
        statuses: [ALL_PENDING, COMPLETE],
      });
      yield* runDeploy(server, {
        confirms: [false],
        selects: ["have-credentials", "check"],
        texts: ["google-client-id.apps.googleusercontent.com"],
        passwords: ["google-secret"],
      });
      const err = stripAnsi(captured.err);

      expect(captured.err).toContain("\x1b[1mConfigure OAuth credentials for production\x1b[0m");
      expect(err).toContain("Configure Google OAuth for production");
      expect(err).toContain(
        "Production Google sign-in requires custom OAuth credentials from Google Cloud Console.",
      );
      expect(err).toContain(
        "Reference: https://clerk.com/docs/authentication/social-connections/google",
      );
      expect(server.state.patches).toEqual([
        {
          instanceId: "ins_prod_created_456",
          body: {
            connection_oauth_google: {
              enabled: true,
              client_id: "google-client-id.apps.googleusercontent.com",
              client_secret: "google-secret",
            },
          },
        },
      ]);
    }),
  );

  it.effect("Ctrl-C at a provider pauses at its credential setup", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { error } = yield* resumeAfterDnsHandoff(captured, {}, { selects: [ABORT] });

      expect(error?.message).toContain("Deploy paused at: Google OAuth credential setup");
      expect(error?.message).toContain("Run `clerk deploy` again");
      expect(error?.exitCode).toBe(EXIT_CODE.SIGINT);
      const err = stripAnsi(captured.err);
      expect(err).toContain("Paused");
      expect(err).not.toContain("Done");
    }),
  );

  it.effect("a skipped provider pauses, and the next run resumes at it", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const server = deployServer();
      const first = yield* runDeploy(server, DNS_HANDOFF);
      captured.clear();
      const paused = yield* runDeploy(server, { selects: ["skip"] }, first.files);
      expect(paused.error?.message).toContain("Deploy paused at: Google OAuth credential setup");
      expect(paused.error?.exitCode).toBe(EXIT_CODE.GENERAL);
      expect(stripAnsi(captured.err)).toMatch(/└\s+Paused/);

      captured.clear();
      const resumed = yield* runDeploy(
        server,
        {
          selects: ["have-credentials"],
          texts: ["google-client-id.apps.googleusercontent.com"],
          passwords: ["google-secret"],
        },
        paused.files,
      );
      const err = stripAnsi(captured.err);
      expect(resumed.profile()?.instances.production).toBe("ins_prod_mock");
      expect(err).toContain("Saved Google OAuth credentials");
      expect(err).toContain("Production ready at https://example.com");
    }),
  );

  it.effect("a resume skips the providers production already has credentials for", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const server = deployServer({
        developmentConfig: {
          connection_oauth_google: { enabled: true },
          connection_oauth_github: { enabled: true },
        },
        productionConfig: {
          connection_oauth_google: { enabled: false, client_id: "", client_secret: "" },
          connection_oauth_github: { enabled: true, client_id: "", client_secret: "" },
        },
      });
      const first = yield* runDeploy(server, {
        confirms: [true, true, false],
        texts: ["example.com", "google-client-id.apps.googleusercontent.com"],
        selects: ["have-credentials", "skip"],
        passwords: ["google-secret"],
      });
      expect(first.error?.message).toContain("Deploy paused at: GitHub OAuth credential setup");
      expect(first.error?.exitCode).toBe(EXIT_CODE.GENERAL);

      captured.clear();
      yield* runDeploy(
        server,
        {
          selects: ["have-credentials"],
          texts: ["github-client-id"],
          passwords: ["github-secret"],
        },
        first.files,
      );
      expect(server.state.patches.map((patch) => Object.keys(patch.body as object))).toEqual([
        ["connection_oauth_google"],
        ["connection_oauth_github"],
      ]);
      expect(stripAnsi(captured.err)).toContain("Production ready at https://example.com");
    }),
  );
});

describe("native-only Sign in with Apple", () => {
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

  const nativeApple = (overrides: Scenario = {}) =>
    deployServer({
      production: { instanceId: "ins_prod_native_apple" },
      developmentConfig: { connection_oauth_apple: nativeConnection },
      productionConfig: { connection_oauth_apple: nativeConnection },
      ...overrides,
    });
  it.effect("needs no prompts once the production registration is ready", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const server = nativeApple({ iosApplications: [registration] });
      const { prompted, error } = yield* runDeploy(server);

      expect(error).toBeUndefined();
      expect(prompted).toEqual([]);
      expect(server.state.patches).toEqual([]);
      expect(stripAnsi(captured.err)).toContain("No deploy actions remain.");
    }),
  );

  it.effect("pauses with production guidance when the user declines web credentials", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const server = nativeApple();
      const { prompted, error } = yield* runDeploy(server, { confirms: [false] });

      expect(prompted).toEqual([
        "Apple has a native Bundle ID (com.example.native). Also configure Apple web sign-in credentials?",
      ]);
      expect(error?.message).toContain("Deploy paused at: Apple OAuth credential setup");
      expect(flat(captured.err)).toContain(
        "https://dashboard.clerk.com/apps/app_xyz789/instances/ins_prod_native_apple/native-applications",
      );
      expect(server.state.patches).toEqual([]);
    }),
  );

  it.effect("explains a production Apple connection cloned without its Bundle ID", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const server = nativeApple({
        productionConfig: { connection_oauth_apple: { enabled: true, authenticatable: true } },
      });
      const { error } = yield* runDeploy(server, { confirms: [false] });

      expect(error?.message).toContain("Deploy paused at: Apple OAuth credential setup");
      expect(flat(captured.err)).toContain("Production Sign in with Apple has no Bundle ID");
      expect(server.state.patches).toEqual([]);
    }),
  );

  it.effect("saves hosted credentials unchanged when the user adds web sign-in", () =>
    Effect.gen(function* () {
      yield* output;
      const key = "-----BEGIN PRIVATE KEY-----\nfixture\n-----END PRIVATE KEY-----\n";
      const server = nativeApple();
      yield* runDeploy(
        server,
        {
          confirms: [true],
          selects: ["have-credentials"],
          texts: ["services-id", "team-id", "key-id", "/keys/AuthKey.p8"],
        },
        linkedFiles({ "/keys/AuthKey.p8": key }),
      );

      expect(server.state.patches).toEqual([
        {
          instanceId: "ins_prod_native_apple",
          body: {
            connection_oauth_apple: {
              enabled: true,
              client_id: "services-id",
              team_id: "team-id",
              key_id: "key-id",
              client_secret: key,
            },
          },
        },
      ]);
    }),
  );
});
describe("resuming an existing deploy", () => {
  it.effect("is a no-op once the API reports the deploy complete", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const server = deployServer({
        production: { instanceId: "ins_prod_from_api" },
        productionConfig: GOOGLE_CONFIGURED,
      });
      const { prompted, profile } = yield* runDeploy(server);
      const err = stripAnsi(captured.err);

      expect(err).toContain("clerk deploy will prepare my-saas-app for production");
      expect(err).toContain("[x] Create production instance");
      expect(err).toContain("[x] Verify DNS records");
      expect(err).toContain("[x] Configure Google OAuth credentials");
      expect(err).toContain("No deploy actions remain.");
      expect(err).toMatch(/└\s+Success/);
      expect(prompted).toEqual([]);
      // The production instance the API reports is linked locally.
      expect(profile()?.instances.production).toBe("ins_prod_from_api");
    }),
  );

  it.effect("warns about unsupported providers before declaring nothing left to do", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      yield* runDeploy(
        deployServer({
          production: { instanceId: "ins_prod_unsupported" },
          developmentConfig: { connection_oauth_discord: { enabled: true } },
          productionConfig: { connection_oauth_discord: { enabled: true } },
          schema: schemaResponse({
            connection_oauth_discord: {
              type: "object",
              properties: { enabled: { type: "boolean" }, client_id: { type: "number" } },
            },
          }),
        }),
      );
      const err = stripAnsi(captured.err);
      const warning = err.indexOf(
        "1 OAuth provider is enabled in development but not yet supported by automated `clerk deploy` setup.",
      );

      expect(warning).toBeGreaterThan(-1);
      expect(warning).toBeLessThan(err.indexOf("No deploy actions remain."));
      expect(warning).toBeLessThan(err.indexOf("Production ready at https://example.com"));
      expect(err).not.toContain("Discord");
    }),
  );

  it.effect("treats redacted sensitive credentials as present", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { prompted } = yield* runDeploy(
        deployServer({
          production: { instanceId: "ins_prod_discord" },
          developmentConfig: { connection_oauth_discord: { enabled: true } },
          productionConfig: {
            connection_oauth_discord: {
              enabled: true,
              client_id: "discord-client-id",
              client_secret: "••••••••",
            },
          },
        }),
      );

      expect(stripAnsi(captured.err)).toContain("[x] Configure Discord OAuth credentials");
      expect(prompted).toEqual([]);
    }),
  );

  it.effect("resumes OAuth then DNS verification from live API state", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { asked } = yield* runDeploy(
        deployServer({
          production: { instanceId: "ins_prod_123" },
          productionConfig: {},
          statuses: [ALL_PENDING, COMPLETE],
        }),
        {
          confirms: [false],
          selects: ["have-credentials", "check"],
          texts: ["google-client-id.apps.googleusercontent.com"],
          passwords: ["google-secret"],
        },
      );
      const err = stripAnsi(captured.err);

      expect(err).toContain("[x] Create production instance");
      expect(err).toContain("[ ] Verify DNS records");
      expect(err).toContain("[ ] Configure Google OAuth credentials");
      expect(err).toContain("DNS verified for example.com");
      expect(asked.selects.find((s) => s.message === "DNS verification")?.choices).toEqual([
        { name: "Check DNS now", value: "check" },
        { name: "Skip DNS verification for now", value: "skip" },
      ]);
      expect(asked.texts[0]?.message).not.toContain("Production domain");
    }),
  );

  it.effect("can skip DNS verification after saving credentials", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const server = deployServer({
        production: { instanceId: "ins_prod_123" },
        productionConfig: {},
        statuses: [ALL_PENDING],
      });
      const { requests, error } = yield* runDeploy(server, {
        confirms: [false],
        selects: ["have-credentials", "skip"],
        texts: ["google-client-id.apps.googleusercontent.com"],
        passwords: ["google-secret"],
      });
      const err = stripAnsi(captured.err);
      expect(error).toBeUndefined();
      expect(err).toContain("Saved Google OAuth credentials");
      expect(err).toContain("Domain      Not yet verified");
      expect(err).not.toContain("Domain      Verified");
      // The closing word agrees with the status row instead of contradicting it.
      expect(err).toMatch(/└\s+Not verified/);
      expect(err).not.toMatch(/└\s+Success/);
      expect(statusReads(requests)).toHaveLength(1);
    }),
  );

  it.effect("a first run that skipped OAuth resumes and finishes", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const server = deployServer({ statuses: [ALL_PENDING, COMPLETE] });
      const first = yield* runDeploy(server, DNS_HANDOFF);
      expect(stripAnsi(captured.err)).toContain("Configure Google OAuth for production");
      captured.clear();
      const resumed = yield* runDeploy(
        server,
        {
          confirms: [false],
          selects: ["have-credentials", "check"],
          texts: ["google-client-id.apps.googleusercontent.com"],
          passwords: ["google-secret"],
        },
        first.files,
      );
      const err = stripAnsi(captured.err);

      expect(resumed.profile()?.instances.production).toBe("ins_prod_mock");
      expect(server.state.patches).toHaveLength(1);
      expect(err).toContain("DNS verified for example.com");
      expect(err).not.toContain("Issuing SSL certificates");
      expect(err).toContain("Production ready at https://example.com");
    }),
  );

  const pendingResume = (overrides: Scenario = {}) =>
    deployServer({
      production: { instanceId: "ins_prod_123" },
      developmentConfig: {},
      productionConfig: {},
      statuses: [ALL_PENDING],
      ...overrides,
    });

  it.effect("prints the records before the verification prompt", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      yield* runDeploy(pendingResume(), { confirms: [false], selects: ["skip"] });
      const err = stripAnsi(captured.err);

      const records = err.indexOf("Add the following records at your DNS provider");
      expect(records).toBeGreaterThan(-1);
      expect(records).toBeLessThan(err.indexOf("Skipping DNS verification for now."));
    }),
  );

  it.effect("writes the BIND zone file when the user accepts the export", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { files } = yield* runDeploy(pendingResume(), { confirms: [true], selects: ["skip"] });
      const err = stripAnsi(captured.err);

      const zone = files[`${CWD}/clerk-example.com.zone`];
      expect(zone).toContain("$ORIGIN example.com.");
      expect(zone).toContain("$TTL 300");
      expect(zone).toContain("IN\tCNAME");
      expect(err).toContain(`Wrote ${CWD}/clerk-example.com.zone`);
    }),
  );

  it.effect("writes no zone file when the user declines the export", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { files } = yield* runDeploy(pendingResume(), { confirms: [false], selects: ["skip"] });

      expect(files[`${CWD}/clerk-example.com.zone`]).toBeUndefined();
      expect(stripAnsi(captured.err)).not.toContain("Wrote ");
    }),
  );
  it.effect("offers no export when the domain has no records", () =>
    Effect.gen(function* () {
      yield* output;
      const { prompted } = yield* runDeploy(
        pendingResume({ production: { instanceId: "ins_prod_123", cnameTargets: [] } }),
        { selects: ["skip"] },
      );

      expect(prompted.some((message) => message.includes("BIND zone file"))).toBe(false);
    }),
  );

  const dnsVerifiedOnly = domainStatus({
    status: "incomplete",
    dns: true,
    ssl: false,
    mail: false,
  });

  it.effect("names the specific pending components when the retries run out", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      yield* runDeploy(pendingResume({ statuses: [dnsVerifiedOnly] }), {
        confirms: [false],
        selects: ["check", "skip"],
      });
      const err = stripAnsi(captured.err);

      expect(err).toContain("Email DNS records not found yet for example.com");
      expect(err).not.toContain("DNS and email DNS records");
    }),
  );

  const twoRecords: CnameTarget[] = [
    { host: "clerk.example.com", value: "frontend-api.clerk.services", required: true },
    { host: "clkmail.example.com", value: "mail.clerk.services", required: true },
  ];
  it.effect("prints only the records still outstanding, with the hedged heading", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      yield* runDeploy(
        pendingResume({
          production: { instanceId: "ins_prod_123", cnameTargets: twoRecords },
          statuses: [dnsVerifiedOnly],
        }),
        { confirms: [false], selects: ["skip"] },
      );
      const err = stripAnsi(captured.err);

      expect(err).toContain(
        "Add the following records at your DNS provider if you haven't already:",
      );
      expect(err).not.toMatch(/Add the following records at your DNS provider:/);
      expect(err).toContain("Host:  clkmail.example.com");
      expect(err).not.toContain("Host:  clerk.example.com");
      // OAuth ran before this screen on resume, so it is not "next".
      expect(flat(err)).toContain(
        "Next, this command checks that these records have taken effect at your DNS provider.",
      );
      expect(err).not.toContain("set up OAuth");
    }),
  );

  it.effect("exports every record even when the screen lists only the outstanding ones", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { files } = yield* runDeploy(
        pendingResume({
          production: { instanceId: "ins_prod_123", cnameTargets: twoRecords },
          statuses: [dnsVerifiedOnly],
        }),
        { confirms: [true], selects: ["skip"] },
      );

      expect(stripAnsi(captured.err)).not.toContain("Host:  clerk.example.com");
      const zone = files[`${CWD}/clerk-example.com.zone`];
      expect(zone).toContain("clerk.example.com");
      expect(zone).toContain("clkmail.example.com");
    }),
  );

  it.effect("still offers the export when only SSL is pending", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { files } = yield* runDeploy(
        pendingResume({
          statuses: [domainStatus({ status: "incomplete", dns: true, ssl: false, mail: true })],
        }),
        { confirms: [true], selects: ["skip"] },
      );
      const err = stripAnsi(captured.err);

      expect(files[`${CWD}/clerk-example.com.zone`]).toBeDefined();
      expect(err).toContain("Your DNS records for example.com are verified.");
      expect(flat(err)).toContain(
        "The SSL certificate is still pending; Clerk issues it automatically.",
      );
      expect(err).not.toContain("Configure DNS for");
      expect(err).not.toContain("Add the following records");
      expect(err).toContain("Domain      Not yet verified");
      expect(err).toMatch(/└\s+Not verified/);
    }),
  );

  const allVerifiedButIncomplete = domainStatus({
    status: "incomplete",
    dns: true,
    ssl: true,
    mail: true,
  });

  it.effect("while Clerk is finalizing, says so and does not promise a retry", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      yield* runDeploy(pendingResume({ statuses: [allVerifiedButIncomplete] }), {
        confirms: [false],
        selects: ["skip"],
      });
      const err = stripAnsi(captured.err);

      expect(flat(err)).toContain("Clerk is still finalizing production setup.");
      expect(flat(err)).toContain("run `clerk deploy` again in a few minutes");
      expect(err).not.toContain("check again");
    }),
  );

  it.effect("checking while Clerk is finalizing pauses rather than promising a retry", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { error } = yield* runDeploy(pendingResume({ statuses: [allVerifiedButIncomplete] }), {
        confirms: [false],
        selects: ["check"],
      });
      const err = stripAnsi(captured.err);
      expect(error?.message).toContain("Deploy paused at: DNS verification");
      expect(error?.exitCode).toBe(EXIT_CODE.GENERAL);
      expect(err).toContain(
        "Production setup for example.com is still finalizing on Clerk's side.",
      );
      expect(err).toMatch(/└\s+Paused/);
      expect(err).not.toContain("Production ready at");
    }),
  );

  it.effect("Ctrl-C at the retry prompt pauses at DNS verification", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { error } = yield* runDeploy(pendingResume(), {
        confirms: [false],
        selects: ["check", ABORT],
      });

      expect(error?.message).toContain("Deploy paused at: DNS verification");
      expect(error?.exitCode).toBe(EXIT_CODE.SIGINT);
      const err = stripAnsi(captured.err);
      expect(err).toContain("Paused");
      expect(err).not.toContain("Done");
    }),
  );

  it.effect("with no record list from Clerk, tells the user to find and add the records", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { prompted } = yield* runDeploy(
        pendingResume({
          production: { instanceId: "ins_prod_123", cnameTargets: [] },
          statuses: [dnsVerifiedOnly],
        }),
        { selects: ["skip"] },
      );
      const err = stripAnsi(captured.err);

      expect(flat(err)).toContain(
        "Email DNS records for example.com are not verified yet, but Clerk didn't return the list to add.",
      );
      expect(flat(err)).toContain("add them at your DNS provider, then choose Check DNS now below");
      expect(err).not.toContain("Add the following records");
      expect(prompted.some((message) => message.includes("BIND"))).toBe(false);
    }),
  );

  it.effect("treats absent components as pending", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      yield* runDeploy(
        pendingResume({
          statuses: [domainStatus({ status: "incomplete", ssl: true, mail: true })],
        }),
        { confirms: [false], selects: ["check", "skip"] },
      );
      const err = stripAnsi(captured.err);
      expect(err).toContain("DNS: pending  SSL: ✓  Email DNS: ✓");
      expect(err).toContain("DNS records not found yet for example.com");
      expect(err).not.toContain("Domain      Verified");
    }),
  );

  it.effect("a failed domain status read can be retried from the screen", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { error } = yield* runDeploy(pendingResume({ statuses: [serverError(), COMPLETE] }), {
        confirms: [false],
        selects: ["check"],
      });

      expect(error).toBeUndefined();
      expect(stripAnsi(captured.err)).toContain("DNS verified for example.com");
    }),
  );

  it.effect("with no production domain yet, says to run it again later", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { error } = yield* runDeploy(
        deployServer({ production: { instanceId: "ins_prod_123" }, domains: [] }),
      );
      const err = stripAnsi(captured.err);

      expect(error).toBeUndefined();
      expect(err).toContain(
        "A production instance exists, but Clerk did not return a production domain yet.",
      );
      expect(err).toMatch(/└\s+No deploy actions available/);
    }),
  );

  it.effect("Ctrl-C while polling closes paused with the resume hint", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { exit } = yield* runDeploy(
        deployServer({
          production: { instanceId: "ins_prod_123" },
          productionConfig: GOOGLE_CONFIGURED,
          statuses: [ALL_PENDING, HANG],
        }),
        { confirms: [false], selects: ["check"] },
      );

      expect(Exit.hasInterrupts(exit)).toBe(true);
      const err = stripAnsi(captured.err);
      expect(err).toContain("Paused");
      expect(err).toContain("Run `clerk deploy` again to continue from the current API state.");
    }),
  );
});
