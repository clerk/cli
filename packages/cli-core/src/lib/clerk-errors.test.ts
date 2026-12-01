/**
 * What each command group reports when Clerk answers with an error, or with
 * something it can't read: the exit code, the agent-mode output, and the
 * requests made. `clerk-errors.expected.json` was recorded with the CLI's
 * hand-built clients; re-record with `CLERK_RECORD_CLERK_ERRORS=1` only for
 * an intended user-visible change.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { agentsMcpCheckProgram } from "../commands/agents/mcp/check.ts";
import { agentsMcpConfigureProgram } from "../commands/agents/mcp/configure.ts";
import { appsCreateProgram } from "../commands/apps/create.ts";
import { appsListProgram } from "../commands/apps/list.ts";
import { configPullProgram } from "../commands/config/pull.ts";
import { configPatchProgram } from "../commands/config/push.ts";
import { deployStatusProgram } from "../commands/deploy/status-command.ts";
import { doctorProgram } from "../commands/doctor/doctor.ts";
import { impersonateProgram } from "../commands/impersonate/impersonate.ts";
import { revokeProgram } from "../commands/impersonate/revoke.ts";
import { whoamiProgram } from "../commands/whoami/whoami.ts";
import { linkProgram } from "../commands/link/link.ts";
import { logsSchemaProgram } from "../commands/logs/schema.ts";
import { exportClerkProgram } from "../commands/migrate/export/clerk.ts";
import { importUsers } from "../commands/migrate/import-users.ts";
import { startRun } from "../commands/migrate/lib/run-store.ts";
import { drive, realFileSystem } from "../commands/migrate/test-helpers.ts";
import { undoProgram } from "../commands/migrate/undo.ts";
import { openDashboardProgram } from "../commands/open/dashboard.ts";
import { resolveUsersInstanceContext } from "../commands/users/interactive/instance-context.ts";
import { searchUsers } from "../commands/users/interactive/pick-user.ts";
import { usersCreateProgram } from "../commands/users/create.ts";
import { usersListProgram } from "../commands/users/list.ts";
import { reportError } from "../cli-program.ts";
import { CommandFailure } from "../startup/failure.ts";
import { BAPI_URL, DEV_INSTANCE, LINKED_PROFILE } from "../test/lib/api.ts";
import { captureLogOnly, forceMode, preserveExitCode } from "../test/lib/effect.ts";
import {
  fakeClerk,
  type Scenario,
  scenarios,
  SECRET_KEY,
  unchecked,
} from "../test/lib/fake-clerk.ts";
import {
  fakePlatform,
  jsonResponse,
  notARepo,
  type RecordedRequest,
  reportedFailureOf,
  SESSION_KEYCHAIN_KEY,
  storedSession,
} from "../test/lib/platform.ts";
import { Log } from "./log.ts";
import { Plapi } from "./plapi.ts";
import type { MainServices } from "./runtime.ts";
import expected from "./clerk-errors.expected.json";

const secretKey = SECRET_KEY;
const app = "app_1";

const impersonate = impersonateProgram(
  unchecked({ user: "user_1", secretKey, yes: true, print: true }),
);
const revokeByUser = revokeProgram(
  unchecked({ actorTokenId: "act_1", user: "user_1", secretKey, yes: true }),
);
const mcpConfigure = agentsMcpConfigureProgram(
  "https://mcp.test/mcp",
  unchecked({ app, yes: true }),
  process.cwd(),
);

// One user with a second email, whose lines and result are printed.
const importOneUser = Effect.gen(function* () {
  const log = yield* Log;
  const result = yield* importUsers({
    users: [unchecked({ userId: "u1", email: ["a@x.dev", "b@x.dev"] })],
    secretKey,
    limits: { instanceType: "dev", rateLimit: 10_000, concurrencyLimit: 1 },
    record: (line) => log.data(JSON.stringify(line)),
  });
  yield* log.data(JSON.stringify(result));
});

// A temp dir holding one finished import run to undo.
let runsDir: string;
const undoRun = Effect.gen(function* () {
  const started = yield* startRun(runsDir, {
    kind: "import",
    target: { instanceId: "ins_1", env: "development" },
    source: "clerk",
  });
  yield* started.append({ sourceId: "a", status: "created", clerkId: "user_a" });
  const { id } = yield* started.finish();
  yield* undoProgram(id, { secretKey, runsDir, cwd: runsDir, yes: true });
});

const COMMANDS: Record<string, Effect.Effect<unknown, unknown, MainServices>> = {
  "apps list": appsListProgram(unchecked({})),
  "apps create": appsCreateProgram("My App", unchecked({})),
  "config pull": configPullProgram(unchecked({ app })),
  "config patch": configPatchProgram(
    unchecked({ app, json: '{"session":{"lifetime":1}}', yes: true }),
  ),
  "deploy status": deployStatusProgram(unchecked({ app })),
  link: linkProgram(unchecked({ app })),
  "agents mcp check": agentsMcpCheckProgram(undefined, unchecked({ app }), process.cwd()),
  "init: native settings": Effect.flatMap(Plapi, (api) => api.getNativeSettings(app, "ins_dev")),
  "init: iOS registrations": Effect.flatMap(Plapi, (api) =>
    api.listIOSApplications(app, "ins_dev"),
  ),
  "users list": usersListProgram(unchecked({ secretKey })),
  "users create": usersCreateProgram(unchecked({ secretKey, email: "a@x.dev", yes: true })),
  "impersonate revoke": revokeProgram(unchecked({ actorTokenId: "act_1", secretKey, yes: true })),
  "init: OAuth resources": Effect.flatMap(Plapi, (api) => api.listOAuthResources(app, "ins_dev")),
  whoami: whoamiProgram(),
  "logs schema": logsSchemaProgram(undefined, { secretKey }),
  "migrate export": exportClerkProgram(unchecked({ secretKey, output: "/out/users.json" })),
  doctor: doctorProgram(unchecked({ json: true })),
  impersonate,
  "impersonate revoke: session list": revokeByUser,
  "impersonate revoke: session": revokeByUser,
  "open dashboard": openDashboardProgram(undefined, unchecked({ print: true })),
  "users picker": searchUsers(secretKey, { email: "a@x.dev" }, 10),
  "users instance context": resolveUsersInstanceContext(
    unchecked({ secretKey, instance: "ins_1", cwd: process.cwd() }),
  ),
  "agents mcp configure: settings": mcpConfigure,
  "agents mcp configure: create": mcpConfigure,
  "agents mcp configure: mark": mcpConfigure,
  "deploy: create instance": Effect.flatMap(Plapi, (api) =>
    api.createProductionInstance(app, {
      domain: "example.com",
      environment_type: "production",
      clone_instance_id: "ins_dev",
    }),
  ),
  "deploy: domains": Effect.flatMap(Plapi, (api) => api.listApplicationDomains(app)),
  "deploy: DNS check": Effect.flatMap(Plapi, (api) =>
    api.triggerApplicationDomainDNSCheck(app, "dmn_1"),
  ),
  "migrate import: create identifier": importOneUser,
  "migrate import: check identifier": importOneUser,
  "migrate undo": undoRun,
};

/** The answer to a request made on the way to the one under test, else `undefined`. */
type Before = (request: RecordedRequest, route: string) => Response | undefined;

const answer = (route: string, expected: string, body: unknown) =>
  route === expected ? jsonResponse(body) : undefined;

const instance: Before = (_, route) =>
  answer(route, "GET /v1/instance", { id: "ins_1", environment_type: "development" });

const oauthState =
  (resources: ReadonlyArray<unknown>): Before =>
  (_, route) => {
    if (route.startsWith("GET ") && route.endsWith("/oauth_application_settings")) {
      return jsonResponse({});
    }
    if (route.startsWith("GET ") && route.endsWith("/oauth_resources")) {
      return jsonResponse({ data: resources, total_count: resources.length });
    }
    return undefined;
  };

const settingsPatched: Before = (_, route) =>
  route.startsWith("PATCH ") && route.endsWith("/oauth_application_settings")
    ? jsonResponse({ aud_claim_enabled: true, client_id_metadata_documents_advertised: true })
    : undefined;

const LEGACY_RESOURCE = {
  id: "res_1",
  uri: "https://mcp.test/mcp",
  name: "mcp.test/mcp",
  mcp_server: false,
  scopes: [],
};

const tokenAccepted: Before = (request, route) =>
  instance(request, route) ??
  (route === "POST /v1/actor_tokens/act_1/revoke"
    ? new Response(JSON.stringify({ errors: [{ code: "accepted", message: "accepted" }] }), {
        status: 400,
      })
    : undefined);

const BEFORE: Record<string, Before> = {
  "impersonate revoke: session list": tokenAccepted,
  "impersonate revoke: session": (request, route) =>
    tokenAccepted(request, route) ??
    answer(route, "GET /v1/sessions", [
      { id: "sess_1", actor: { sub: "cli:op@example.com", iss: "cli" } },
    ]),
  "agents mcp configure: create": (request, route) =>
    oauthState([])(request, route) ?? settingsPatched(request, route),
  "agents mcp configure: mark": (request, route) =>
    oauthState([LEGACY_RESOURCE])(request, route) ?? settingsPatched(request, route),
  "agents mcp configure: settings": oauthState([]),
  "migrate import: create identifier": (_, route) =>
    answer(route, "POST /v1/users", { id: "user_1" }),
  "migrate import: check identifier": (_, route) =>
    answer(route, "POST /v1/users", { id: "user_1" }) ??
    (route === "POST /v1/email_addresses"
      ? scenarios.validation([{ code: "form_identifier_exists", message: "taken" }])(_)
      : undefined),
  "migrate undo": (request, route) =>
    instance(request, route) ??
    answer(route, "GET /v1/users", [{ id: "user_a", created_at: 0, external_id: "a" }]),
};

// `impersonate` needs a login email before it calls the Backend API.
const SIGNED_IN = (command: string) => command.startsWith("impersonate");

const LINKS_CWD = new Set(["deploy status"]);

const SCENARIOS: Record<string, () => Scenario> = {
  notFound: () => scenarios.notFound(),
  validation: () => scenarios.validation(),
  rateLimited: () => scenarios.rateLimited(1),
  "serverError 500": () => scenarios.serverError(500),
  "serverError 599": () => scenarios.serverError(599),
  nonJson2xx: () => scenarios.nonJson2xx(),
  "empty 2xx": () => () => new Response("", { status: 200 }),
  "unexpected 2xx": () => scenarios.ok({}),
  "paginated, then a failure": () => {
    const first = scenarios.paginated([{ data: [{ id: "res_1" }], total_count: 2 }]);
    let calls = 0;
    return (request) => (calls++ === 0 ? first(request) : scenarios.serverError(502)(request));
  },
};

// A migrate run's ID has the local time and a random suffix, and its dir is a temp dir.
const stable = (text: string) =>
  text.replace(/\d{8}-\d{6}-[0-9a-f]{4}/g, "<run>").replaceAll(runsDir, "<dir>");

const report = (command: string, scenario: string) =>
  Effect.gen(function* () {
    yield* preserveExitCode;
    yield* forceMode("agent");
    const captured = yield* captureLogOnly;
    // Applications resolve, so the scenario answers the command's own calls.
    const cwd = process.cwd();
    const answerWith = SCENARIOS[scenario]!();
    const signedIn = SIGNED_IN(command);
    const scripted: Scenario = (request) => {
      const { pathname } = new URL(request.url);
      if (signedIn && pathname.endsWith("/userinfo")) {
        return jsonResponse({ sub: "user_op", email: "op@example.com" });
      }
      return BEFORE[command]?.(request, `${request.method} ${pathname}`) ?? answerWith(request);
    };
    // A migrate run is read from disk.
    const onDisk =
      command === "migrate undo"
        ? {
            env: { CLERK_BACKEND_API_URL: BAPI_URL, CLERK_CONFIG_DIR: runsDir },
            fileSystem: realFileSystem(),
            spawn: notARepo,
          }
        : undefined;
    const options: Parameters<typeof fakeClerk>[1] = {
      ...(signedIn ? { keychain: { [SESSION_KEYCHAIN_KEY]: storedSession() } } : {}),
      apps: command === "link" ? {} : { app_1: [DEV_INSTANCE] },
      profiles: LINKS_CWD.has(command) ? { [cwd]: LINKED_PROFILE } : {},
      // `whoami` reads the project's own key when nobody is signed in.
      ...(command === "whoami"
        ? {
            env: { CLERK_PLATFORM_API_KEY: "" },
            files: { [`${cwd}/.env.local`]: `CLERK_SECRET_KEY=${SECRET_KEY}\n` },
          }
        : {}),
      ...(command === "open dashboard"
        ? {
            files: {
              [`${cwd}/.env.local`]: `CLERK_SECRET_KEY=${SECRET_KEY}\n`,
              [`${cwd}/.clerk/.tmp/keyless.json`]: JSON.stringify({
                claimUrl: "https://dashboard.test/claim",
              }),
            },
          }
        : {}),
    };
    const platform = onDisk
      ? fakePlatform({ ...onDisk, respond: scripted })
      : fakeClerk(scripted, options);
    process.exitCode = 0;
    const exit = yield* drive(COMMANDS[command]!, platform.layer, { mode: "agent" });
    yield* forceMode("agent");
    const code = Exit.isFailure(exit)
      ? reportError(new CommandFailure(reportedFailureOf(exit)), false)
      : Number(process.exitCode ?? 0);
    return {
      exit: code,
      stdout: stable(captured.out),
      stderr: stable(captured.err),
      // The query's order is not part of the contract.
      requests: platform.requests.map(
        (request) => `${request.method} ${new URL(request.url).pathname}`,
      ),
    };
  });

const cases = Object.keys(COMMANDS).flatMap((command) =>
  Object.keys(SCENARIOS).map((scenario) => ({ command, scenario })),
);

describe("a Clerk API answer a command can't use", () => {
  beforeEach(() => {
    runsDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clerk-errors-")));
  });

  if (process.env.CLERK_RECORD_CLERK_ERRORS === "1") {
    it.effect(
      "records the reports",
      () =>
        Effect.gen(function* () {
          const recorded: Record<string, unknown> = {};
          for (const { command, scenario } of cases) {
            runsDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clerk-errors-")));
            recorded[`${command} / ${scenario}`] = yield* Effect.scoped(report(command, scenario));
          }
          yield* Effect.promise(async () =>
            Bun.write(
              new URL("./clerk-errors.expected.json", import.meta.url),
              `${JSON.stringify(recorded, null, 2)}\n`,
            ),
          );
        }),
      60_000,
    );
    return;
  }

  it("has a recording for every case", () => {
    expect(Object.keys(expected).toSorted()).toEqual(
      cases.map(({ command, scenario }) => `${command} / ${scenario}`).toSorted(),
    );
  });

  it.effect.each(cases)("$command / $scenario", ({ command, scenario }) =>
    Effect.gen(function* () {
      const actual = yield* report(command, scenario);
      expect(actual).toEqual(expected[`${command} / ${scenario}` as keyof typeof expected]);
    }),
  );
});
