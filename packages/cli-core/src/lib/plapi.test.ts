import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Layer, Option } from "effect";
import { captureLog, runCommand, withLogLevel } from "../test/lib/effect.ts";
import { failureOf, fakeEnvironment, fakePlatform } from "../test/lib/platform.ts";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { Log } from "./log.ts";
import { ClerkHttpClient } from "./fetch.ts";
import { Credentials } from "./credentials.ts";
import {
  AuthRequiredError,
  PlapiRequestError,
  PlapiUnexpectedResponseError,
  toFailure,
} from "./errors.ts";
import { Plapi } from "./plapi.ts";

type Seen = { method: string; url: string; headers: Record<string, string>; body: string };

const BASE = "https://api.clerk.test";

const RAW_APPS = `[
  {
    "object": "application",
    "application_id": "app_abc123",
    "name": "My SaaS App",
    "logo_url": null,
    "instances": [
      {
        "object": "instance",
        "instance_id": "ins_dev1",
        "environment_type": "development",
        "publishable_key": "pk_test_xxx",
        "secret_key": "sk_test_xxx"
      }
    ]
  }
]`;

function setup(options: {
  apiKey?: string;
  token?: Effect.Effect<Option.Option<string>, AuthRequiredError>;
  response?: () => Response;
}) {
  const seen: Seen[] = [];
  let credentialsRead = 0;
  const client = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      const web = yield* Effect.orDie(HttpClientRequest.toWeb(request));
      const body = yield* Effect.promise(() => web.text());
      seen.push({ method: request.method, url: url.toString(), headers: request.headers, body });
      const response = options.response?.() ?? new Response(RAW_APPS);
      return HttpClientResponse.fromWeb(request, response);
    }),
  );
  const token = options.token ?? Effect.succeed(Option.none());
  const layer = Plapi.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ClerkHttpClient, ClerkHttpClient.of({ client: () => client })),
        Layer.succeed(
          Credentials,
          Credentials.of({
            validToken: Effect.suspend(() => {
              credentialsRead++;
              return token;
            }),
            hasStoredCredentials: Effect.die("unused"),
            hasAccountCredentials: Effect.die("unused"),
            storedSession: Effect.die("unused"),
          }),
        ),
        fakeEnvironment({
          plapiBaseUrl: BASE,
          platformApiKey: Option.fromNullishOr(options.apiKey),
          envName: "staging",
        }),
        Log.layer,
      ),
    ),
  );
  const run = <A, E>(program: Effect.Effect<A, E, Plapi>) =>
    Effect.exit(program.pipe(Effect.provide(layer)));
  return { seen, run, credentialsRead: () => credentialsRead };
}

const listApplications = Effect.gen(function* () {
  return yield* (yield* Plapi).listApplications;
});

const createApplication = (name: string) =>
  Effect.gen(function* () {
    return yield* (yield* Plapi).createApplication(name);
  });

const fetchApplication = (applicationId: string) =>
  Effect.gen(function* () {
    return yield* (yield* Plapi).fetchApplication(applicationId);
  });

const RAW_APP = `{
  "object": "application",
  "application_id": "app_abc123",
  "name": "My SaaS App",
  "logo_url": null,
  "instances": [
    {
      "object": "instance",
      "instance_id": "ins_dev1",
      "environment_type": "development",
      "publishable_key": "pk_test_xxx",
      "secret_key": "sk_test_xxx"
    }
  ]
}`;

describe("Plapi", () => {
  describe("auth token", () => {
    it.effect("CLERK_PLATFORM_API_KEY wins over stored credentials", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* withLogLevel("debug");
        const { seen, run, credentialsRead } = setup({
          apiKey: "ak_env",
          token: Effect.succeed(Option.some("oat_stored")),
        });

        yield* run(listApplications);

        expect(seen[0]!.headers.authorization).toBe("Bearer ak_env");
        expect(credentialsRead()).toBe(0);
        expect(captured.err).toContain(
          `plapi: using CLERK_PLATFORM_API_KEY for auth (env=staging, target=${BASE})`,
        );
      }),
    );

    it.effect("a secret key in CLERK_PLATFORM_API_KEY fails with InvalidKeyFormatError", () =>
      Effect.gen(function* () {
        const { seen, run } = setup({ apiKey: "sk_test_oops" });

        const error = failureOf(yield* run(listApplications));

        expect(error).toMatchObject({ _tag: "InvalidKeyFormatError" });
        expect(error).toHaveProperty(
          "message",
          "Expected a Platform API key (ak_...), but received a secret key (sk_...).\n" +
            "Get the correct key from: https://dashboard.clerk.com/last-active?path=api-keys",
        );
        expect(seen).toHaveLength(0);
      }),
    );

    it.effect("falls back to the stored OAuth token", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        yield* withLogLevel("debug");
        const { seen, run } = setup({ token: Effect.succeed(Option.some("oat_stored")) });

        yield* run(listApplications);

        expect(seen[0]!.headers.authorization).toBe("Bearer oat_stored");
        expect(captured.err).toContain(
          `plapi: using OAuth token from credential store for auth (env=staging, target=${BASE})`,
        );
      }),
    );

    it.effect("no API key and no stored credentials fails with AuthRequiredError", () =>
      Effect.gen(function* () {
        const { seen, run } = setup({});

        const error = failureOf(yield* run(listApplications));

        expect(error).toMatchObject({
          _tag: "AuthRequiredError",
          reason: "not_logged_in",
          message: "Not authenticated. Run `clerk auth login` or set CLERK_PLATFORM_API_KEY",
          docsUrl: "https://clerk.com/docs/guides/development/clerk-environment-variables",
        });
        expect(seen).toHaveLength(0);
      }),
    );

    it.effect("a session-expired credential failure propagates", () =>
      Effect.gen(function* () {
        const { run } = setup({
          token: Effect.fail(
            new AuthRequiredError({ reason: "session_expired", message: undefined }),
          ),
        });

        expect(failureOf(yield* run(listApplications))).toMatchObject({
          _tag: "AuthRequiredError",
          reason: "session_expired",
        });
      }),
    );
  });

  describe("listApplications", () => {
    it.effect("GETs the applications endpoint with JSON accept", () =>
      Effect.gen(function* () {
        const { seen, run } = setup({ apiKey: "ak_env" });

        yield* run(listApplications);

        expect(seen[0]!.url).toBe(`${BASE}/v1/platform/applications`);
        expect(seen[0]!.headers.accept).toBe("application/json");
      }),
    );

    it.effect("keeps unknown fields and their order, so JSON output is unchanged", () =>
      Effect.gen(function* () {
        const { run } = setup({ apiKey: "ak_env" });

        const exit = yield* run(listApplications);

        expect(Exit.isSuccess(exit)).toBe(true);
        const apps = Exit.isSuccess(exit) ? exit.value : [];
        expect(JSON.stringify(apps, null, 2)).toBe(JSON.stringify(JSON.parse(RAW_APPS), null, 2));
      }),
    );

    it.effect("a non-ok response fails with PlapiRequestError", () =>
      Effect.gen(function* () {
        const body = '{"errors":[{"message":"Unauthorized","code":"unauthorized"}]}';
        const { run } = setup({
          apiKey: "ak_env",
          response: () => new Response(body, { status: 401 }),
        });

        expect(failureOf(yield* run(listApplications))).toMatchObject({
          _tag: "PlapiRequestError",
          status: 401,
          body,
          url: `${BASE}/v1/platform/applications`,
        });
      }),
    );

    it.effect.each([
      ["a non-array body", '{"data":[]}'],
      ["an application without an id", '[{"name":"x","instances":[]}]'],
      [
        "an instance without an id",
        '[{"application_id":"app_1","instances":[{"environment_type":"development"}]}]',
      ],
    ])("%s fails with PlapiResponseError", ([_label, raw]) =>
      Effect.gen(function* () {
        const { run } = setup({
          apiKey: "ak_env",
          response: () => new Response(raw),
        });

        expect(failureOf(yield* run(listApplications))).toMatchObject({
          _tag: "PlapiResponseError",
          url: `${BASE}/v1/platform/applications`,
        });
      }),
    );

    // The Platform API spec marks only `instance_id` and `environment_type`
    // required on an instance.
    it.effect("an instance without a publishable key is accepted as sent", () =>
      Effect.gen(function* () {
        const raw =
          '[{"application_id":"app_1","instances":[{"instance_id":"ins_1","environment_type":"development"}]}]';
        const { run } = setup({ apiKey: "ak_env", response: () => new Response(raw) });

        expect(yield* run(listApplications)).toEqual(Exit.succeed(JSON.parse(raw)));
      }),
    );

    it.effect("a wrongly typed field fails naming the field", () =>
      Effect.gen(function* () {
        const { run } = setup({
          apiKey: "ak_env",
          response: () =>
            new Response(
              '[{"application_id":"app_1","instances":[{"instance_id":"ins_1","environment_type":"development","publishable_key":7}]}]',
            ),
        });

        const failure = failureOf(yield* run(listApplications));
        expect(failure).toMatchObject({ _tag: "PlapiResponseError" });
        expect((failure as { detail: string }).detail).toContain(
          '[0]["instances"][0]["publishable_key"]',
        );
      }),
    );
  });

  describe("createApplication", () => {
    it.effect("POSTs the name and CLI attribution as JSON", () =>
      Effect.gen(function* () {
        const { seen, run } = setup({
          apiKey: "ak_env",
          response: () => new Response('{"application_id":"app_new","name":"My App"}'),
        });

        yield* run(createApplication("My App"));

        expect(seen[0]).toMatchObject({
          method: "POST",
          url: `${BASE}/v1/platform/applications`,
          body: '{"name":"My App","from_source":"cli"}',
        });
        expect(seen[0]!.headers["content-type"]).toBe("application/json");
        expect(seen[0]!.headers.accept).toBe("application/json");
      }),
    );

    it.effect("keeps the parsed response", () =>
      Effect.gen(function* () {
        const raw = '{"object":"application","application_id":"app_new","name":"My App"}';
        const { run } = setup({
          apiKey: "ak_env",
          response: () => new Response(raw),
        });

        expect(yield* run(createApplication("My App"))).toEqual(Exit.succeed(JSON.parse(raw)));
      }),
    );

    it.effect("malformed instances fail with PlapiResponseError", () =>
      Effect.gen(function* () {
        const { run } = setup({
          apiKey: "ak_env",
          response: () => new Response('{"application_id":"app_new","instances":"none"}'),
        });

        expect(failureOf(yield* run(createApplication("My App")))).toMatchObject({
          _tag: "PlapiResponseError",
          url: `${BASE}/v1/platform/applications`,
        });
      }),
    );

    it.effect("a response without an application ID fails with PlapiResponseError", () =>
      Effect.gen(function* () {
        const { run } = setup({
          apiKey: "ak_env",
          response: () => new Response('{"name":"My App"}'),
        });

        expect(failureOf(yield* run(createApplication("My App")))).toMatchObject({
          _tag: "PlapiResponseError",
          url: `${BASE}/v1/platform/applications`,
        });
      }),
    );

    it.effect("a non-ok response fails with PlapiRequestError", () =>
      Effect.gen(function* () {
        const body = '{"errors":[{"message":"Unprocessable Entity"}]}';
        const { run } = setup({
          apiKey: "ak_env",
          response: () => new Response(body, { status: 422 }),
        });

        expect(failureOf(yield* run(createApplication("My App")))).toMatchObject({
          _tag: "PlapiRequestError",
          status: 422,
          body,
          url: `${BASE}/v1/platform/applications`,
        });
      }),
    );
  });

  describe("fetchApplication", () => {
    it.effect("GETs the application with its secret keys", () =>
      Effect.gen(function* () {
        const { seen, run } = setup({
          apiKey: "ak_env",
          response: () => new Response(RAW_APP),
        });

        yield* run(fetchApplication("app_abc123"));

        const url = `${BASE}/v1/platform/applications/app_abc123?include_secret_keys=true`;
        expect(seen[0]).toMatchObject({ method: "GET", url, body: "" });
        expect(seen[0]!.headers.accept).toBe("application/json");
        expect(seen[0]!.headers).not.toHaveProperty("content-type");
      }),
    );

    it.effect("leaves the secret keys out when asked", () =>
      Effect.gen(function* () {
        const { seen, run } = setup({
          apiKey: "ak_env",
          response: () => new Response(RAW_APP),
        });

        yield* run(
          Effect.gen(function* () {
            return yield* (yield* Plapi).fetchApplication("app_abc123", {
              includeSecretKeys: false,
            });
          }),
        );

        expect(seen[0]!.url).toBe(
          `${BASE}/v1/platform/applications/app_abc123?include_secret_keys=false`,
        );
      }),
    );

    it.effect("keeps unknown fields and their order, so JSON output is unchanged", () =>
      Effect.gen(function* () {
        const { run } = setup({
          apiKey: "ak_env",
          response: () => new Response(RAW_APP),
        });

        const exit = yield* run(fetchApplication("app_abc123"));

        expect(Exit.isSuccess(exit)).toBe(true);
        const app = Exit.isSuccess(exit) ? exit.value : undefined;
        expect(JSON.stringify(app, null, 2)).toBe(JSON.stringify(JSON.parse(RAW_APP), null, 2));
      }),
    );

    it.effect("a non-ok response fails with PlapiRequestError", () =>
      Effect.gen(function* () {
        const { run } = setup({
          apiKey: "ak_env",
          response: () => new Response("Service Unavailable", { status: 503 }),
        });

        expect(failureOf(yield* run(fetchApplication("app_abc123")))).toMatchObject({
          _tag: "PlapiRequestError",
          status: 503,
          url: `${BASE}/v1/platform/applications/app_abc123?include_secret_keys=true`,
        });
      }),
    );

    it.effect("a malformed body fails with PlapiResponseError", () =>
      Effect.gen(function* () {
        const { run } = setup({
          apiKey: "ak_env",
          response: () => new Response('{"application_id":"app_abc123"}'),
        });

        expect(failureOf(yield* run(fetchApplication("app_abc123")))).toMatchObject({
          _tag: "PlapiResponseError",
          url: `${BASE}/v1/platform/applications/app_abc123?include_secret_keys=true`,
        });
      }),
    );
  });
});

describe("Plapi instance config", () => {
  const CONFIG_URL = `${BASE}/v1/platform/applications/app_1/instances/ins_dev/config`;
  const RAW_CONFIG = '{"session":{"lifetime":604800},"sign_up":{"mode":"public"}}';

  function run<A, E>(
    program: (plapi: Plapi["Service"]) => Effect.Effect<A, E>,
    respond: () => Response = () => new Response(RAW_CONFIG),
  ) {
    const platform = fakePlatform({
      env: { CLERK_PLATFORM_API_URL: BASE, CLERK_PLATFORM_API_KEY: "ak_env" },
      respond,
    });
    return Effect.map(runCommand(Plapi.use(program), platform.layer, "human"), (exit) => ({
      exit,
      requests: platform.requests,
    }));
  }

  describe("fetchInstanceConfig", () => {
    it.effect("GETs the instance's config document, kept as parsed", () =>
      Effect.gen(function* () {
        const { exit, requests } = yield* run((plapi) =>
          plapi.fetchInstanceConfig("app_1", "ins_dev"),
        );

        expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([`GET ${CONFIG_URL}`]);
        expect(requests[0]!.headers.authorization).toBe("Bearer ak_env");
        expect(Exit.isSuccess(exit) && JSON.stringify(exit.value)).toBe(RAW_CONFIG);
      }),
    );

    it.effect("sends each key as its own `keys` param, splitting commas and trimming", () =>
      Effect.gen(function* () {
        const { requests } = yield* run((plapi) =>
          plapi.fetchInstanceConfig("app_1", "ins_dev", ["session, auth_email", "sign_up"]),
        );

        expect(requests[0]!.url).toBe(`${CONFIG_URL}?keys=session&keys=auth_email&keys=sign_up`);
      }),
    );

    it.effect("a non-ok response fails with PlapiRequestError", () =>
      Effect.gen(function* () {
        const { exit } = yield* run(
          (plapi) => plapi.fetchInstanceConfig("app_1", "ins_dev"),
          () => new Response("Unauthorized", { status: 401 }),
        );

        expect(failureOf(exit)).toMatchObject({
          _tag: "PlapiRequestError",
          status: 401,
          body: "Unauthorized",
          url: CONFIG_URL,
        });
      }),
    );

    it.effect("a body that isn't an object fails with PlapiResponseError", () =>
      Effect.gen(function* () {
        const { exit } = yield* run(
          (plapi) => plapi.fetchInstanceConfig("app_1", "ins_dev"),
          () => new Response("[]"),
        );

        expect(failureOf(exit)).toMatchObject({ _tag: "PlapiResponseError", url: CONFIG_URL });
      }),
    );
  });

  describe("fetchInstanceConfigSchema", () => {
    const SCHEMA_URL = `${CONFIG_URL}/schema`;
    const RAW_SCHEMA = '{"type":"object","properties":{"session":{"type":"object"}}}';

    it.effect("GETs the instance's config schema, kept as parsed", () =>
      Effect.gen(function* () {
        const { exit, requests } = yield* run(
          (plapi) => plapi.fetchInstanceConfigSchema("app_1", "ins_dev"),
          () => new Response(RAW_SCHEMA),
        );

        expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([`GET ${SCHEMA_URL}`]);
        expect(Exit.isSuccess(exit) && JSON.stringify(exit.value)).toBe(RAW_SCHEMA);
      }),
    );

    it.effect("sends each key as its own `keys` param", () =>
      Effect.gen(function* () {
        const { requests } = yield* run(
          (plapi) => plapi.fetchInstanceConfigSchema("app_1", "ins_dev", ["session,auth_email"]),
          () => new Response(RAW_SCHEMA),
        );

        expect(requests[0]!.url).toBe(`${SCHEMA_URL}?keys=session&keys=auth_email`);
      }),
    );

    it.effect("a non-ok response fails with PlapiRequestError", () =>
      Effect.gen(function* () {
        const { exit } = yield* run(
          (plapi) => plapi.fetchInstanceConfigSchema("app_1", "ins_dev"),
          () => new Response("nope", { status: 500 }),
        );

        expect(failureOf(exit)).toMatchObject({
          _tag: "PlapiRequestError",
          status: 500,
          url: SCHEMA_URL,
        });
      }),
    );
  });

  describe.each([
    ["patchInstanceConfig", "PATCH"],
    ["putInstanceConfig", "PUT"],
  ] as Array<["patchInstanceConfig" | "putInstanceConfig", string]>)("%s", (name, method) => {
    it.effect(`${method}s the payload as JSON and keeps the response as parsed`, () =>
      Effect.gen(function* () {
        const { exit, requests } = yield* run((plapi) =>
          plapi[name]("app_1", "ins_dev", { session: { lifetime: 3600 } }),
        );

        expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([`${method} ${CONFIG_URL}`]);
        expect(requests[0]!.headers["content-type"]).toBe("application/json");
        expect(requests[0]!.headers.authorization).toBe("Bearer ak_env");
        expect(requests[0]!.headers["if-match"]).toBeUndefined();
        expect(JSON.parse(requests[0]!.body)).toEqual({ session: { lifetime: 3600 } });
        expect(Exit.isSuccess(exit) && JSON.stringify(exit.value)).toBe(RAW_CONFIG);
      }),
    );

    it.effect("sends destructive, dry_run, and If-Match when asked", () =>
      Effect.gen(function* () {
        const { requests } = yield* run((plapi) =>
          plapi[name]("app_1", "ins_dev", {}, { destructive: true, dryRun: true, ifMatch: "v7" }),
        );

        const url = new URL(requests[0]!.url);
        expect(`${url.origin}${url.pathname}`).toBe(CONFIG_URL);
        // The API reads the query as a set, so its order is not pinned.
        expect([...url.searchParams].toSorted(([a], [b]) => a.localeCompare(b))).toEqual([
          ["destructive", "true"],
          ["dry_run", "true"],
        ]);
        expect(requests[0]!.headers["if-match"]).toBe("v7");
      }),
    );

    it.effect("a non-ok response fails with PlapiRequestError", () =>
      Effect.gen(function* () {
        const { exit } = yield* run(
          (plapi) => plapi[name]("app_1", "ins_dev", {}),
          () => new Response('{"errors":[]}', { status: 422 }),
        );

        expect(failureOf(exit)).toMatchObject({
          _tag: "PlapiRequestError",
          status: 422,
          body: '{"errors":[]}',
          url: CONFIG_URL,
        });
      }),
    );

    it.effect("a body that isn't an object fails with PlapiResponseError", () =>
      Effect.gen(function* () {
        const { exit } = yield* run(
          (plapi) => plapi[name]("app_1", "ins_dev", {}),
          () => new Response("[]"),
        );

        expect(failureOf(exit)).toMatchObject({ _tag: "PlapiResponseError", url: CONFIG_URL });
      }),
    );
  });
});

describe("Plapi deploy endpoints", () => {
  const APP_URL = `${BASE}/v1/platform/applications/app_1`;

  function run<A, E>(
    program: (plapi: Plapi["Service"]) => Effect.Effect<A, E>,
    respond: () => Response,
  ) {
    const platform = fakePlatform({
      env: { CLERK_PLATFORM_API_URL: BASE, CLERK_PLATFORM_API_KEY: "ak_env" },
      respond,
    });
    return Effect.map(runCommand(Plapi.use(program), platform.layer, "human"), (exit) => ({
      exit,
      requests: platform.requests,
    }));
  }

  const requestLines = (requests: ReadonlyArray<{ method: string; url: string }>) =>
    requests.map((r) => `${r.method} ${r.url}`);

  describe("createProductionInstance", () => {
    const RAW_INSTANCE =
      '{"object":"instance","id":"ins_prod","environment_type":"production","active_domain":{"object":"domain","id":"dmn_1","name":"example.com","is_satellite":false,"frontend_api_url":"https://clerk.example.com"},"publishable_key":"pk_live_x"}';
    const PARAMS = {
      domain: "example.com",
      environment_type: "production",
      clone_instance_id: "ins_dev",
    } as const;

    it.effect("POSTs the domain and the instance to clone, kept as parsed", () =>
      Effect.gen(function* () {
        const { exit, requests } = yield* run(
          (plapi) => plapi.createProductionInstance("app_1", PARAMS),
          () => new Response(RAW_INSTANCE),
        );

        expect(requestLines(requests)).toEqual([`POST ${APP_URL}/instances`]);
        expect(JSON.parse(requests[0]!.body)).toEqual(PARAMS);
        expect(Exit.isSuccess(exit) && JSON.stringify(exit.value)).toBe(RAW_INSTANCE);
      }),
    );

    it.effect("an instance without a domain is accepted", () =>
      Effect.gen(function* () {
        const { exit } = yield* run(
          (plapi) => plapi.createProductionInstance("app_1", PARAMS),
          () => new Response('{"id":"ins_prod","active_domain":null}'),
        );

        expect(Exit.isSuccess(exit) && JSON.stringify(exit.value)).toBe(
          '{"id":"ins_prod","active_domain":null}',
        );
      }),
    );

    it.effect("a 409 fails with PlapiRequestError carrying the Clerk code", () =>
      Effect.gen(function* () {
        const { exit } = yield* run(
          (plapi) => plapi.createProductionInstance("app_1", PARAMS),
          () =>
            new Response('{"errors":[{"code":"production_instance_exists","message":"exists"}]}', {
              status: 409,
            }),
        );

        expect(failureOf(exit)).toMatchObject({
          _tag: "PlapiRequestError",
          status: 409,
          code: "production_instance_exists",
        });
      }),
    );

    it.effect("a body without an instance ID fails with PlapiResponseError", () =>
      Effect.gen(function* () {
        const { exit } = yield* run(
          (plapi) => plapi.createProductionInstance("app_1", PARAMS),
          () => new Response('{"active_domain":null}'),
        );

        expect(failureOf(exit)).toMatchObject({ _tag: "PlapiResponseError" });
      }),
    );
  });

  describe("listApplicationDomains", () => {
    const RAW_DOMAINS =
      '{"data":[{"object":"domain","id":"dmn_1","name":"example.com","is_satellite":false,"cname_targets":[{"host":"clerk.example.com","value":"frontend-api.clerk.services","required":true}]}],"total_count":1}';

    it.effect("GETs the application's domains, kept as parsed", () =>
      Effect.gen(function* () {
        const { exit, requests } = yield* run(
          (plapi) => plapi.listApplicationDomains("app_1"),
          () => new Response(RAW_DOMAINS),
        );

        expect(requestLines(requests)).toEqual([`GET ${APP_URL}/domains`]);
        expect(Exit.isSuccess(exit) && JSON.stringify(exit.value)).toBe(RAW_DOMAINS);
      }),
    );

    it.effect("a body without a domain list fails with PlapiResponseError", () =>
      Effect.gen(function* () {
        const { exit } = yield* run(
          (plapi) => plapi.listApplicationDomains("app_1"),
          () => new Response("{}"),
        );

        expect(failureOf(exit)).toMatchObject({ _tag: "PlapiResponseError" });
      }),
    );

    // `is_satellite` is optional in the Platform API spec.
    it.effect("a domain without is_satellite is accepted as sent", () =>
      Effect.gen(function* () {
        const raw =
          '{"data":[{"object":"domain","id":"dmn_1","name":"example.com"}],"total_count":1}';
        const { exit } = yield* run(
          (plapi) => plapi.listApplicationDomains("app_1"),
          () => new Response(raw),
        );

        expect(Exit.isSuccess(exit) && JSON.stringify(exit.value)).toBe(raw);
      }),
    );
  });

  describe("getApplicationDomainStatus", () => {
    const RAW_STATUS =
      '{"status":"incomplete","dns":{"status":"not_started"},"ssl":{"status":"complete","required":true}}';

    it.effect("GETs the domain's status, kept as parsed", () =>
      Effect.gen(function* () {
        const { exit, requests } = yield* run(
          (plapi) => plapi.getApplicationDomainStatus("app_1", "dmn_1"),
          () => new Response(RAW_STATUS),
        );

        expect(requestLines(requests)).toEqual([`GET ${APP_URL}/domains/dmn_1/status`]);
        expect(Exit.isSuccess(exit) && JSON.stringify(exit.value)).toBe(RAW_STATUS);
      }),
    );

    it.effect("a non-ok response fails with PlapiRequestError", () =>
      Effect.gen(function* () {
        const { exit } = yield* run(
          (plapi) => plapi.getApplicationDomainStatus("app_1", "dmn_1"),
          () => new Response("boom", { status: 500 }),
        );

        expect(failureOf(exit)).toMatchObject({ _tag: "PlapiRequestError", status: 500 });
      }),
    );

    it.effect("a body without an aggregate status fails with PlapiResponseError", () =>
      Effect.gen(function* () {
        const { exit } = yield* run(
          (plapi) => plapi.getApplicationDomainStatus("app_1", "dmn_1"),
          () => new Response('{"dns":{"status":"complete"}}'),
        );

        expect(failureOf(exit)).toMatchObject({ _tag: "PlapiResponseError" });
      }),
    );
  });

  describe("triggerApplicationDomainDNSCheck", () => {
    it.effect("POSTs the DNS check without a body", () =>
      Effect.gen(function* () {
        const { exit, requests } = yield* run(
          (plapi) => plapi.triggerApplicationDomainDNSCheck("app_1", "dmn_1"),
          () => new Response('{"status":"incomplete","domain_id":"dmn_1","last_run_at":null}'),
        );

        expect(Exit.isSuccess(exit)).toBe(true);
        expect(requestLines(requests)).toEqual([`POST ${APP_URL}/domains/dmn_1/dns_check`]);
        expect(requests[0]!.body).toBe("");
      }),
    );

    it.effect("a 409 fails with PlapiRequestError carrying the Clerk code", () =>
      Effect.gen(function* () {
        const { exit } = yield* run(
          (plapi) => plapi.triggerApplicationDomainDNSCheck("app_1", "dmn_1"),
          () => new Response('{"errors":[{"code":"conflict"}]}', { status: 409 }),
        );

        const error = failureOf(exit);
        expect(error).toMatchObject({ _tag: "PlapiRequestError", status: 409 });
        expect(error instanceof PlapiRequestError && error.code).toBe("conflict");
      }),
    );
  });

  describe("getNativeSettings", () => {
    const SETTINGS_URL = `${APP_URL}/instances/ins_prod/native_settings`;

    it.effect("GETs the instance's Native API settings", () =>
      Effect.gen(function* () {
        const { exit, requests } = yield* run(
          (plapi) => plapi.getNativeSettings("app_1", "ins_prod"),
          () => new Response('{"object":"native_settings","api_enabled":true,"extra":1}'),
        );

        expect(requestLines(requests)).toEqual([`GET ${SETTINGS_URL}`]);
        expect(exit).toEqual(Exit.succeed({ object: "native_settings", api_enabled: true }));
      }),
    );

    it.effect("encodes the application and instance IDs into the path", () =>
      Effect.gen(function* () {
        const { requests } = yield* run(
          (plapi) => plapi.getNativeSettings("app/1", "ins 2"),
          () => new Response('{"object":"native_settings","api_enabled":false}'),
        );

        expect(requests[0]!.url).toBe(
          `${BASE}/v1/platform/applications/app%2F1/instances/ins%202/native_settings`,
        );
      }),
    );

    it.effect("an unexpected body fails with PlapiUnexpectedResponseError", () =>
      Effect.gen(function* () {
        const { exit } = yield* run(
          (plapi) => plapi.getNativeSettings("app_1", "ins_prod"),
          () => new Response('{"object":"native_settings"}'),
        );

        const error = failureOf(exit);
        expect(error).toMatchObject({
          _tag: "PlapiUnexpectedResponseError",
          resource: "Native API settings",
        });
        expect(toFailure(error)).toMatchObject({
          message: "Clerk returned an unexpected Native API settings response.",
          code: "plapi_unexpected_response",
        });
      }),
    );
  });

  describe("listIOSApplications", () => {
    const IOS_URL = `${APP_URL}/instances/ins_prod/native_applications/ios`;

    it.effect("GETs the instance's iOS registrations", () =>
      Effect.gen(function* () {
        const { exit, requests } = yield* run(
          (plapi) => plapi.listIOSApplications("app_1", "ins_prod"),
          () =>
            new Response(
              '[{"object":"ios_application","id":"ios_1","app_id_prefix":"ABCDE12345","bundle_id":"com.example.app","created_at":1}]',
            ),
        );

        expect(requestLines(requests)).toEqual([`GET ${IOS_URL}`]);
        expect(exit).toEqual(
          Exit.succeed([
            {
              object: "ios_application",
              id: "ios_1",
              app_id_prefix: "ABCDE12345",
              bundle_id: "com.example.app",
            },
          ]),
        );
      }),
    );

    it.effect("a body that isn't a list fails with PlapiUnexpectedResponseError", () =>
      Effect.gen(function* () {
        const { exit } = yield* run(
          (plapi) => plapi.listIOSApplications("app_1", "ins_prod"),
          () => new Response("{}"),
        );

        expect(failureOf(exit)).toMatchObject({
          _tag: "PlapiUnexpectedResponseError",
          resource: "iOS registrations",
        });
      }),
    );

    it.effect("a malformed registration fails with PlapiUnexpectedResponseError", () =>
      Effect.gen(function* () {
        const { exit } = yield* run(
          (plapi) => plapi.listIOSApplications("app_1", "ins_prod"),
          () => new Response('[{"object":"ios_application","id":"ios_1"}]'),
        );

        expect(failureOf(exit)).toMatchObject({
          _tag: "PlapiUnexpectedResponseError",
          resource: "iOS registration",
        });
      }),
    );
  });

  describe("enableNativeApi", () => {
    const SETTINGS_URL = `${APP_URL}/instances/ins_prod/native_settings`;

    it.effect("PATCHes api_enabled and answers the resulting settings", () =>
      Effect.gen(function* () {
        const { exit, requests } = yield* run(
          (plapi) => plapi.enableNativeApi("app_1", "ins_prod"),
          () => new Response('{"object":"native_settings","api_enabled":true}'),
        );

        expect(requestLines(requests)).toEqual([`PATCH ${SETTINGS_URL}`]);
        expect(JSON.parse(requests[0]!.body)).toEqual({ api_enabled: true });
        expect(exit).toEqual(Exit.succeed({ object: "native_settings", api_enabled: true }));
      }),
    );

    it.effect("an unexpected body fails with PlapiUnexpectedResponseError", () =>
      Effect.gen(function* () {
        const { exit } = yield* run(
          (plapi) => plapi.enableNativeApi("app_1", "ins_prod"),
          () => new Response("{}"),
        );

        expect(failureOf(exit)).toMatchObject({
          _tag: "PlapiUnexpectedResponseError",
          resource: "Native API settings",
        });
      }),
    );
  });

  describe("createIOSApplication", () => {
    const IOS_URL = `${APP_URL}/instances/ins_prod/native_applications/ios`;
    const params = { app_id_prefix: "ABCDE12345", bundle_id: "com.example.app" };

    it.effect("POSTs the registration with its Idempotency-Key", () =>
      Effect.gen(function* () {
        const { exit, requests } = yield* run(
          (plapi) => plapi.createIOSApplication("app_1", "ins_prod", params, "ios-init-abc"),
          () =>
            new Response(
              `{"object":"ios_application","id":"ios_1",${JSON.stringify(params).slice(1)}`,
            ),
        );

        expect(requestLines(requests)).toEqual([`POST ${IOS_URL}`]);
        expect(requests[0]!.headers["idempotency-key"]).toBe("ios-init-abc");
        expect(JSON.parse(requests[0]!.body)).toEqual(params);
        expect(exit).toEqual(Exit.succeed({ object: "ios_application", id: "ios_1", ...params }));
      }),
    );

    it.effect("a malformed registration fails with PlapiUnexpectedResponseError", () =>
      Effect.gen(function* () {
        const { exit } = yield* run(
          (plapi) => plapi.createIOSApplication("app_1", "ins_prod", params, "ios-init-abc"),
          () => new Response('{"object":"ios_application"}'),
        );

        expect(failureOf(exit)).toMatchObject({
          _tag: "PlapiUnexpectedResponseError",
          resource: "iOS registration",
        });
      }),
    );
  });

  describe("listAndroidApplications", () => {
    const ANDROID_URL = `${APP_URL}/instances/ins_prod/native_applications/android`;
    const registration = {
      object: "android_application",
      id: "android_1",
      namespace: "android_app",
      package_name: "com.example.app",
      fingerprints: ["AA:BB"],
    } as const;

    it.effect("GETs the instance's Android registrations", () =>
      Effect.gen(function* () {
        const { exit, requests } = yield* run(
          (plapi) => plapi.listAndroidApplications("app_1", "ins_prod"),
          () => new Response(JSON.stringify([{ ...registration, created_at: 1 }])),
        );

        expect(requestLines(requests)).toEqual([`GET ${ANDROID_URL}`]);
        expect(exit).toEqual(Exit.succeed([registration]));
      }),
    );

    it.effect("a body that isn't a list fails with PlapiUnexpectedResponseError", () =>
      Effect.gen(function* () {
        const { exit } = yield* run(
          (plapi) => plapi.listAndroidApplications("app_1", "ins_prod"),
          () => new Response("{}"),
        );

        expect(failureOf(exit)).toMatchObject({
          _tag: "PlapiUnexpectedResponseError",
          resource: "Android registrations",
        });
      }),
    );

    it.effect(
      "a registration with a non-string fingerprint fails with PlapiUnexpectedResponseError",
      () =>
        Effect.gen(function* () {
          const { exit } = yield* run(
            (plapi) => plapi.listAndroidApplications("app_1", "ins_prod"),
            () => new Response(JSON.stringify([{ ...registration, fingerprints: [1] }])),
          );

          expect(failureOf(exit)).toMatchObject({
            _tag: "PlapiUnexpectedResponseError",
            resource: "Android registration",
          });
        }),
    );
  });

  describe("createAndroidApplication", () => {
    const ANDROID_URL = `${APP_URL}/instances/ins_prod/native_applications/android`;
    const params = {
      namespace: "android_app" as const,
      package_name: "com.example.app",
      fingerprints: ["AA:BB"],
    };

    it.effect("POSTs the registration with its Idempotency-Key", () =>
      Effect.gen(function* () {
        const { exit, requests } = yield* run(
          (plapi) =>
            plapi.createAndroidApplication("app_1", "ins_prod", params, "android-init-abc"),
          () =>
            new Response(
              JSON.stringify({ object: "android_application", id: "android_1", ...params }),
            ),
        );

        expect(requestLines(requests)).toEqual([`POST ${ANDROID_URL}`]);
        expect(requests[0]!.headers["idempotency-key"]).toBe("android-init-abc");
        expect(JSON.parse(requests[0]!.body)).toEqual(params);
        expect(exit).toEqual(
          Exit.succeed({ object: "android_application", id: "android_1", ...params }),
        );
      }),
    );

    it.effect("a malformed registration fails with PlapiUnexpectedResponseError", () =>
      Effect.gen(function* () {
        const { exit } = yield* run(
          (plapi) =>
            plapi.createAndroidApplication("app_1", "ins_prod", params, "android-init-abc"),
          () => new Response('{"object":"android_application"}'),
        );

        expect(failureOf(exit)).toMatchObject({
          _tag: "PlapiUnexpectedResponseError",
          resource: "Android registration",
        });
      }),
    );
  });
});

describe("Plapi typed calls", () => {
  it.effect("reads an empty 2xx body as null, an unexpected response", () =>
    Effect.gen(function* () {
      const { run } = setup({ apiKey: "ak_test", response: () => new Response("") });

      const exit = yield* run(Plapi.use((plapi) => plapi.getNativeSettings("app_1", "ins_dev")));

      expect(failureOf(exit)).toBeInstanceOf(PlapiUnexpectedResponseError);
    }),
  );
});

describe("Plapi passthrough", () => {
  it.effect(
    "sends the path under /v1 with the auth token and forwards the body byte for byte",
    () =>
      Effect.gen(function* () {
        const raw = '{"name":  "My App"}';
        const { seen, run } = setup({
          apiKey: "ak_env",
          response: () =>
            new Response('{"application_id":"app_1"}', {
              status: 201,
              headers: { "x-request-id": "r1" },
            }),
        });

        const exit = yield* run(
          Plapi.use((plapi) => plapi.passthrough("POST", "platform/applications", raw)),
        );

        expect(exit).toEqual(
          Exit.succeed({
            status: 201,
            headers: expect.objectContaining({ "x-request-id": "r1" }),
            body: { application_id: "app_1" },
            rawBody: '{"application_id":"app_1"}',
          }),
        );
        expect(seen[0]).toMatchObject({
          method: "POST",
          url: `${BASE}/v1/platform/applications`,
          body: raw,
        });
        expect(seen[0]!.headers.authorization).toBe("Bearer ak_env");
        expect(seen[0]!.headers["content-type"]).toBe("application/json");
      }),
  );

  it.effect("a non-ok response fails with PlapiRequestError carrying the headers", () =>
    Effect.gen(function* () {
      const { run } = setup({
        apiKey: "ak_env",
        response: () => new Response("nope", { status: 404, headers: { "x-request-id": "r2" } }),
      });

      const exit = yield* run(Plapi.use((plapi) => plapi.passthrough("GET", "/v1/platform/bogus")));

      const error = failureOf(exit) as PlapiRequestError;
      expect(error).toMatchObject({
        _tag: "PlapiRequestError",
        status: 404,
        body: "nope",
        url: `${BASE}/v1/platform/bogus`,
      });
      expect(error.headers).toMatchObject({ "x-request-id": "r2" });
    }),
  );
});
