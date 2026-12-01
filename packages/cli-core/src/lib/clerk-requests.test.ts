/**
 * What each Platform and Backend API call puts on the wire: the method, path,
 * query (as a set), headers, and body the CLI's hand-built clients sent. Bodies
 * are compared as text, so key order counts; `reordered` declares the ones whose
 * keys now go out in the SDK's schema order.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { fetchAllClerkUsers } from "../commands/migrate/export/clerk.ts";
import { importUsers } from "../commands/migrate/import-users.ts";
import { fetchInstanceSettings, fetchUserCount } from "../commands/migrate/lib/clerk-config.ts";
import { startRun } from "../commands/migrate/lib/run-store.ts";
import { fetchInstanceIdentity } from "../commands/migrate/lib/target.ts";
import { lookupUsers } from "../commands/migrate/lib/user-lookup.ts";
import { drive, realFileSystem } from "../commands/migrate/test-helpers.ts";
import { undoProgram } from "../commands/migrate/undo.ts";
import { logsSchemaProgram } from "../commands/logs/schema.ts";
import { searchUsers } from "../commands/users/interactive/pick-user.ts";
import { usersListProgram } from "../commands/users/list.ts";
import { BAPI_URL, PLAPI_URL } from "../test/lib/api.ts";
import { captureLog } from "../test/lib/effect.ts";
import {
  fakeClerk,
  PLATFORM_KEY,
  type Scenario,
  scenarios,
  SECRET_KEY,
  unchecked,
} from "../test/lib/fake-clerk.ts";
import { fakePlatform, notARepo, type RecordedRequest } from "../test/lib/platform.ts";
import { createActorToken, revokeActorToken } from "./actor-tokens.ts";
import { Plapi } from "./plapi.ts";
import type { MainServices } from "./runtime.ts";
import { listUserSessions, revokeSession } from "./sessions.ts";

interface Shape {
  readonly method: string;
  /** Under `/v1`. */
  readonly path: string;
  readonly query?: ReadonlyArray<readonly [string, string]>;
  readonly body?: unknown;
  /** `body` in the key order sent now, where it is not the hand-built clients'. */
  readonly reordered?: unknown;
  /** Headers beyond `Authorization`, `Accept`, `User-Agent`, and the body's own. */
  readonly headers?: Record<string, string>;
}

interface Row {
  readonly name: string;
  readonly call: Effect.Effect<unknown, unknown, MainServices>;
  readonly sends: Shape;
  readonly answer?: Scenario;
}

const set = (query: ReadonlyArray<readonly [string, string]>) =>
  query.map(([key, value]) => `${key}=${value}`).toSorted();

function expectShape(
  requests: ReadonlyArray<RecordedRequest>,
  base: string,
  token: string,
  sends: Shape,
) {
  const matches = requests.filter(
    (sent) => sent.method === sends.method && new URL(sent.url).pathname === `/v1${sends.path}`,
  );
  expect(matches, requests.map((sent) => `${sent.method} ${sent.url}`).join("\n")).toHaveLength(1);
  const [request] = matches;
  const url = new URL(request!.url);
  expect(url.origin).toBe(base);
  expect(set([...url.searchParams])).toEqual(set(sends.query ?? []));
  // Every header, so one the client adds or drops fails here.
  expect(request!.headers).toEqual({
    authorization: `Bearer ${token}`,
    accept: "application/json",
    "user-agent": expect.stringMatching(/^Clerk-CLI/),
    ...(sends.body === undefined
      ? {}
      : { "content-type": "application/json", "content-length": expect.any(String) }),
    ...sends.headers,
  });
  expect(request!.body === "" ? undefined : JSON.parse(request!.body)).toEqual(sends.body);
  expect(request!.body).toBe(
    sends.body === undefined ? "" : JSON.stringify(sends.reordered ?? sends.body),
  );
  // `fetch` follows redirects, its default.
  expect(request!.redirect ?? "follow").toBe("follow");
}

const plapi = <A, E, R>(use: (api: Plapi["Service"]) => Effect.Effect<A, E, R>) =>
  Effect.flatMap(Plapi, use);

const APP = "/platform/applications/app_1";
const INSTANCE = `${APP}/instances/ins_1`;

const platformRows: ReadonlyArray<Row> = [
  {
    name: "listApplications",
    call: plapi((api) => api.listApplications),
    sends: { method: "GET", path: "/platform/applications" },
  },
  {
    name: "createApplication",
    call: plapi((api) => api.createApplication("My App")),
    sends: {
      method: "POST",
      path: "/platform/applications",
      body: { name: "My App", from_source: "cli" },
    },
  },
  {
    name: "fetchApplication",
    call: plapi((api) => api.fetchApplication("app_1")),
    sends: { method: "GET", path: APP, query: [["include_secret_keys", "true"]] },
  },
  {
    name: "fetchApplication without secret keys",
    call: plapi((api) => api.fetchApplication("app_1", { includeSecretKeys: false })),
    sends: { method: "GET", path: APP, query: [["include_secret_keys", "false"]] },
  },
  {
    name: "claimApplication",
    call: plapi((api) => api.claimApplication("claim_1", "My App")),
    sends: {
      method: "POST",
      path: "/platform/accountless_applications/claim",
      body: { token: "claim_1", name: "My App" },
    },
  },
  {
    name: "fetchInstanceConfig",
    call: plapi((api) => api.fetchInstanceConfig("app_1", "ins_1", ["a,b", "c"])),
    sends: {
      method: "GET",
      path: `${INSTANCE}/config`,
      query: [
        ["keys", "a"],
        ["keys", "b"],
        ["keys", "c"],
      ],
    },
  },
  {
    name: "fetchInstanceConfigSchema",
    call: plapi((api) => api.fetchInstanceConfigSchema("app_1", "ins_1")),
    sends: { method: "GET", path: `${INSTANCE}/config/schema` },
  },
  {
    name: "patchInstanceConfig",
    call: plapi((api) =>
      api.patchInstanceConfig(
        "app_1",
        "ins_1",
        { zz: null, auth_email: { used: false, list: [] } },
        { destructive: true, dryRun: true, ifMatch: "v1" },
      ),
    ),
    sends: {
      method: "PATCH",
      path: `${INSTANCE}/config`,
      query: [
        ["destructive", "true"],
        ["dry_run", "true"],
      ],
      headers: { "if-match": "v1" },
      body: { zz: null, auth_email: { used: false, list: [] } },
    },
  },
  {
    name: "putInstanceConfig",
    call: plapi((api) => api.putInstanceConfig("app_1", "ins_1", {})),
    sends: { method: "PUT", path: `${INSTANCE}/config`, body: {} },
  },
  {
    name: "createProductionInstance",
    call: plapi((api) =>
      api.createProductionInstance("app_1", {
        domain: "example.com",
        environment_type: "production",
        clone_instance_id: "ins_1",
      }),
    ),
    sends: {
      method: "POST",
      path: `${APP}/instances`,
      body: {
        domain: "example.com",
        environment_type: "production",
        clone_instance_id: "ins_1",
      },
    },
  },
  {
    name: "listApplicationDomains",
    call: plapi((api) => api.listApplicationDomains("app_1")),
    sends: { method: "GET", path: `${APP}/domains` },
  },
  {
    name: "getApplicationDomainStatus",
    call: plapi((api) => api.getApplicationDomainStatus("app_1", "dmn_1")),
    sends: { method: "GET", path: `${APP}/domains/dmn_1/status` },
  },
  {
    name: "triggerApplicationDomainDNSCheck",
    call: plapi((api) => api.triggerApplicationDomainDNSCheck("app_1", "dmn_1")),
    sends: { method: "POST", path: `${APP}/domains/dmn_1/dns_check` },
  },
  {
    name: "getNativeSettings",
    call: plapi((api) => api.getNativeSettings("app_1", "ins_1")),
    sends: { method: "GET", path: `${INSTANCE}/native_settings` },
  },
  {
    name: "enableNativeApi",
    call: plapi((api) => api.enableNativeApi("app_1", "ins_1")),
    sends: { method: "PATCH", path: `${INSTANCE}/native_settings`, body: { api_enabled: true } },
  },
  {
    name: "listIOSApplications",
    call: plapi((api) => api.listIOSApplications("app_1", "ins_1")),
    sends: { method: "GET", path: `${INSTANCE}/native_applications/ios` },
  },
  {
    name: "createIOSApplication",
    call: plapi((api) =>
      api.createIOSApplication(
        "app_1",
        "ins_1",
        { app_id_prefix: "ABCDE12345", bundle_id: "com.example.app" },
        "idem_1",
      ),
    ),
    sends: {
      method: "POST",
      path: `${INSTANCE}/native_applications/ios`,
      headers: { "idempotency-key": "idem_1" },
      body: { app_id_prefix: "ABCDE12345", bundle_id: "com.example.app" },
    },
  },
  {
    name: "listAndroidApplications",
    call: plapi((api) => api.listAndroidApplications("app_1", "ins_1")),
    sends: { method: "GET", path: `${INSTANCE}/native_applications/android` },
  },
  {
    name: "createAndroidApplication",
    call: plapi((api) =>
      api.createAndroidApplication(
        "app_1",
        "ins_1",
        { namespace: "android_app", package_name: "com.example.app", fingerprints: ["AA"] },
        "idem_2",
      ),
    ),
    sends: {
      method: "POST",
      path: `${INSTANCE}/native_applications/android`,
      headers: { "idempotency-key": "idem_2" },
      body: { namespace: "android_app", package_name: "com.example.app", fingerprints: ["AA"] },
    },
  },
  {
    name: "fetchOAuthApplicationSettings",
    call: plapi((api) => api.fetchOAuthApplicationSettings("app_1", "ins_1")),
    sends: { method: "GET", path: `${INSTANCE}/oauth_application_settings` },
  },
  {
    name: "patchOAuthApplicationSettings",
    call: plapi((api) =>
      api.patchOAuthApplicationSettings(
        "app_1",
        "ins_1",
        // The order `agents mcp configure` builds its patch in.
        { client_id_metadata_documents_advertised: true, aud_claim_enabled: true },
      ),
    ),
    sends: {
      method: "PATCH",
      path: `${INSTANCE}/oauth_application_settings`,
      body: { client_id_metadata_documents_advertised: true, aud_claim_enabled: true },
      reordered: { aud_claim_enabled: true, client_id_metadata_documents_advertised: true },
    },
  },
  {
    name: "listOAuthResources",
    call: plapi((api) => api.listOAuthResources("app_1", "ins_1")),
    sends: {
      method: "GET",
      path: `${INSTANCE}/oauth_resources`,
      query: [
        ["limit", "100"],
        ["offset", "0"],
      ],
    },
  },
  {
    name: "createOAuthResource",
    call: plapi((api) =>
      api.createOAuthResource("app_1", "ins_1", {
        uri: "https://mcp.test",
        name: "MCP",
        mcp_server: true,
      }),
    ),
    sends: {
      method: "POST",
      path: `${INSTANCE}/oauth_resources`,
      body: { uri: "https://mcp.test", name: "MCP", mcp_server: true },
    },
  },
  {
    name: "updateOAuthResource",
    call: plapi((api) => api.updateOAuthResource("app_1", "ins_1", "res_1", { mcp_server: false })),
    sends: {
      method: "PATCH",
      path: `${INSTANCE}/oauth_resources/res_1`,
      body: { mcp_server: false },
    },
  },
];

const LOGS_VERSION = { "clerk-api-version": "2026-08-20" };

const backendRows: ReadonlyArray<Row> = [
  {
    name: "getInstance",
    call: fetchInstanceIdentity(SECRET_KEY),
    sends: { method: "GET", path: "/instance" },
  },
  {
    name: "listDomains",
    call: fetchInstanceSettings(SECRET_KEY),
    sends: { method: "GET", path: "/domains" },
  },
  {
    name: "getUsersCount",
    call: fetchUserCount(SECRET_KEY),
    sends: { method: "GET", path: "/users/count" },
  },
  {
    name: "createActorToken",
    call: createActorToken(SECRET_KEY, {
      userId: "user_1",
      actor: { sub: "user_2", iss: "cli" },
      expiresInSeconds: 60,
    }),
    sends: {
      method: "POST",
      path: "/actor_tokens",
      body: { user_id: "user_1", actor: { sub: "user_2", iss: "cli" }, expires_in_seconds: 60 },
    },
  },
  {
    name: "revokeActorToken",
    call: revokeActorToken(SECRET_KEY, "act_1"),
    sends: { method: "POST", path: "/actor_tokens/act_1/revoke" },
  },
  {
    name: "getSessionList",
    call: listUserSessions(SECRET_KEY, { userId: "user_1", status: "active" }),
    sends: {
      method: "GET",
      path: "/sessions",
      query: [
        ["user_id", "user_1"],
        ["status", "active"],
      ],
    },
  },
  {
    name: "revokeSession",
    call: revokeSession(SECRET_KEY, "sess_1"),
    sends: { method: "POST", path: "/sessions/sess_1/revoke" },
  },
  {
    name: "getUserList (users list)",
    call: usersListProgram(
      unchecked({
        secretKey: SECRET_KEY,
        limit: 2,
        offset: 4,
        query: " ada ",
        orderBy: "-created_at",
        emailAddress: ["a@x.dev,b@x.dev"],
        userId: ["user_1"],
      }),
    ),
    sends: {
      method: "GET",
      path: "/users",
      query: [
        ["limit", "3"],
        ["offset", "4"],
        ["query", "ada"],
        ["order_by", "-created_at"],
        ["email_address", "a@x.dev"],
        ["email_address", "b@x.dev"],
        ["user_id", "user_1"],
      ],
    },
  },
  {
    name: "getUserList (user picker)",
    call: searchUsers(SECRET_KEY, { email: "a@x.dev" }, 10),
    sends: {
      method: "GET",
      path: "/users",
      query: [
        ["email_address", "a@x.dev"],
        ["limit", "10"],
      ],
    },
  },
  {
    name: "getUserList (migrate export)",
    call: fetchAllClerkUsers({ secretKey: SECRET_KEY }),
    sends: {
      method: "GET",
      path: "/users",
      query: [
        ["limit", "500"],
        ["order_by", "+created_at"],
      ],
    },
  },
  {
    name: "getUserList (migrate lookup)",
    call: lookupUsers({
      filter: "external_id",
      values: ["u1", "u2"],
      secretKey: SECRET_KEY,
      schedule: unchecked((effect: unknown) => effect),
    }),
    sends: {
      method: "GET",
      path: "/users",
      query: [
        ["limit", "100"],
        ["external_id", "+u1"],
        ["external_id", "+u2"],
      ],
    },
  },
  {
    name: "listLogTypes",
    call: logsSchemaProgram(undefined, { secretKey: SECRET_KEY }),
    sends: { method: "GET", path: "/logs/types", headers: LOGS_VERSION },
  },
  {
    name: "getLogSchema",
    call: logsSchemaProgram("user.created", { secretKey: SECRET_KEY }),
    sends: {
      method: "GET",
      path: "/logs/schemas",
      query: [["type", "user.created"]],
      headers: LOGS_VERSION,
    },
  },
];

describe("Platform API requests", () => {
  it.effect.each(platformRows)("$name", ({ call, sends, answer }) =>
    Effect.gen(function* () {
      yield* captureLog;
      const platform = fakeClerk(answer ?? scenarios.ok({}));
      // Only what was sent matters here, not what the answer decodes to.
      yield* drive(call, platform.layer, { mode: "agent" });
      expectShape(platform.requests, PLAPI_URL, PLATFORM_KEY, sends);
    }),
  );
});

describe("a Platform API URL with a path", () => {
  it.effect("sends API calls from the host's root", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const platform = fakeClerk(scenarios.ok({}), {
        env: { CLERK_PLATFORM_API_URL: `${PLAPI_URL}/proxy` },
      });
      yield* drive(
        plapi((api) => api.listApplications),
        platform.layer,
        { mode: "agent" },
      );
      expectShape(platform.requests, PLAPI_URL, PLATFORM_KEY, {
        method: "GET",
        path: "/platform/applications",
      });
    }),
  );
});

describe("Backend API requests", () => {
  it.effect.each(backendRows)("$name", ({ call, sends, answer }) =>
    Effect.gen(function* () {
      yield* captureLog;
      const platform = fakeClerk(answer ?? scenarios.ok({}));
      yield* drive(call, platform.layer, { mode: "agent" });
      expectShape(platform.requests, BAPI_URL, SECRET_KEY, sends);
    }),
  );
});

describe("Backend API requests from migrate runs", () => {
  const realFs = realFileSystem();
  let dir: string;

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clerk-requests-")));
  });

  // The create answers a user; `attach` answers the identifier posted after it.
  const importWith = (attach: Scenario, phone = ["+15555550100", "+15555550101"]) =>
    Effect.gen(function* () {
      yield* captureLog;
      const platform = fakeClerk((request) => {
        const { pathname } = new URL(request.url);
        if (request.method === "POST" && pathname !== "/v1/users") return attach(request);
        return scenarios.ok({ id: "user_1" })(request);
      });
      yield* drive(
        importUsers({
          users: [
            unchecked({
              userId: "u1",
              email: ["a@x.dev", "b@x.dev"],
              phone,
            }),
          ],
          secretKey: SECRET_KEY,
          limits: { instanceType: "dev", rateLimit: 10_000, concurrencyLimit: 1 },
          record: () => Effect.void,
        }),
        platform.layer,
      );
      return platform.requests;
    });

  it.effect.each([
    {
      path: "/email_addresses",
      body: { user_id: "user_1", email_address: "b@x.dev", primary: false, verified: true },
      reordered: { user_id: "user_1", email_address: "b@x.dev", verified: true, primary: false },
    },
    {
      path: "/phone_numbers",
      body: { user_id: "user_1", phone_number: "+15555550101", primary: false, verified: true },
      reordered: {
        user_id: "user_1",
        phone_number: "+15555550101",
        verified: true,
        primary: false,
      },
    },
  ])("createEmailAddress and createPhoneNumber: $path", ({ path: route, body, reordered }) =>
    Effect.gen(function* () {
      const requests = yield* importWith(scenarios.ok({ id: "idn_1" }));
      expectShape(requests, BAPI_URL, SECRET_KEY, { method: "POST", path: route, body, reordered });
    }),
  );

  it.effect("getUser, after a refused attach", () =>
    Effect.gen(function* () {
      // One extra identifier, so one is refused and the user is read once.
      const requests = yield* importWith(
        scenarios.validation([{ code: "form_identifier_exists", message: "taken" }]),
        ["+15555550100"],
      );
      expectShape(requests, BAPI_URL, SECRET_KEY, { method: "GET", path: "/users/user_1" });
    }),
  );

  it.effect("deleteUser", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const run = yield* drive(
        Effect.gen(function* () {
          const started = yield* startRun(dir, {
            kind: "import",
            target: { instanceId: "ins_1", env: "development" },
            source: "clerk",
          });
          yield* started.append({ sourceId: "a", status: "created", clerkId: "user_a" });
          return yield* started.finish();
        }),
        fakePlatform({ fileSystem: realFs, spawn: notARepo }).layer,
        { mode: "agent" },
      );
      if (run._tag === "Failure") return yield* Effect.die(run.cause);
      const platform = fakePlatform({
        env: { CLERK_BACKEND_API_URL: BAPI_URL, CLERK_CONFIG_DIR: dir },
        fileSystem: realFs,
        spawn: notARepo,
        respond: (request) =>
          scenarios.ok(
            new URL(request.url).pathname === "/v1/instance"
              ? { id: "ins_1", environment_type: "development" }
              : [{ id: "user_a", created_at: 0, external_id: "a" }],
          )(request),
      });
      yield* drive(
        undoProgram(run.value.id, { secretKey: SECRET_KEY, runsDir: dir, cwd: dir, yes: true }),
        platform.layer,
        { mode: "agent" },
      );
      expectShape(platform.requests, BAPI_URL, SECRET_KEY, {
        method: "DELETE",
        path: "/users/user_a",
      });
    }),
  );
});
