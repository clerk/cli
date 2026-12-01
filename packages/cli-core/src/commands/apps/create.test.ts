import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { captureLog, captureUi, runCommand } from "../../test/lib/effect.ts";
import {
  fakePlatform,
  jsonResponse,
  type RecordedRequest,
  SESSION_KEYCHAIN_KEY,
  storedSession,
  failureOf,
} from "../../test/lib/platform.ts";
import type { Application } from "../../lib/plapi.ts";
import { appsCreateProgram } from "./create.ts";

/** The log output of a test, with ui output kept off the terminal. */
const output = Effect.gen(function* () {
  yield* captureUi;
  return yield* captureLog;
});

const mockApp: Application = {
  application_id: "app_abc123",
  name: "My SaaS App",
  instances: [
    {
      instance_id: "ins_dev1",
      environment_type: "development",
      publishable_key: "pk_test_xxx",
      secret_key: "sk_test_xxx",
    },
    {
      instance_id: "ins_prod1",
      environment_type: "production",
      publishable_key: "pk_live_xxx",
      secret_key: "sk_live_xxx",
    },
  ],
};

const APPLICATIONS_PATH = "/v1/platform/applications";

/**
 * A request as `METHOD path?query`, followed by its body when it has one.
 */
const describeRequest = (request: RecordedRequest) => {
  const url = new URL(request.url);
  const line = `${request.method} ${url.pathname}${url.search}`;
  return request.body ? `${line} ${request.body}` : line;
};

function runCreate(
  name: string,
  options: { json?: boolean },
  {
    created = jsonResponse({ application_id: "app_abc123", name: "My SaaS App" }),
    fetched = jsonResponse(mockApp),
    mode = "human",
  }: {
    created?: Response;
    fetched?: Response;
    mode?: "human" | "agent";
  } = {},
) {
  const platform = fakePlatform({
    keychain: { [SESSION_KEYCHAIN_KEY]: storedSession() },
    respond: (request) => {
      const { pathname } = new URL(request.url);
      if (request.method === "POST" && pathname === APPLICATIONS_PATH) return created;
      if (request.method === "GET" && pathname.startsWith(`${APPLICATIONS_PATH}/`)) return fetched;
      return undefined;
    },
  });
  return runCommand(appsCreateProgram(name, options), platform.layer, mode).pipe(
    Effect.map((exit) => ({
      exit,
      requests: platform.requests.map(describeRequest),
    })),
  );
}

describe("apps create (Effect)", () => {
  it.effect("creates the application, then fetches it", () =>
    Effect.gen(function* () {
      yield* output;
      const { requests } = yield* runCreate("My SaaS App", {});

      expect(requests).toEqual([
        'POST /v1/platform/applications {"name":"My SaaS App","from_source":"cli"}',
        "GET /v1/platform/applications/app_abc123?include_secret_keys=true",
      ]);
    }),
  );

  describe("human output", () => {
    it.effect("shows created app name and id", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        yield* runCreate("My SaaS App", {});

        expect(captured.err).toContain("Created");
        expect(captured.err).toContain("My SaaS App");
        expect(captured.err).toContain("app_abc123");
      }),
    );

    it.effect("falls back to app id when name is absent", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        yield* runCreate(
          "Some Name",
          {},
          {
            created: jsonResponse({ application_id: "app_noname" }),
            fetched: jsonResponse({
              application_id: "app_noname",
              instances: [
                {
                  instance_id: "ins_1",
                  environment_type: "development",
                  publishable_key: "pk_test",
                },
              ],
            }),
          },
        );

        expect(Bun.stripANSI(captured.err)).toContain("Created app_noname app_noname");
      }),
    );

    it.effect("does not show secret keys", () =>
      Effect.gen(function* () {
        const ui = yield* captureUi;
        const captured = yield* captureLog;
        yield* runCreate("My SaaS App", {});

        const all = captured.err + captured.out + ui.out;
        expect(all).not.toContain("sk_test_xxx");
        expect(all).not.toContain("sk_live_xxx");
      }),
    );

    it.effect("shows next steps on stderr", () =>
      Effect.gen(function* () {
        const ui = yield* captureUi;
        const captured = yield* captureLog;
        yield* runCreate("My SaaS App", {});

        expect(ui.out).toContain("Next steps");
        expect(ui.out).toContain("clerk link --app app_abc123");
        expect(ui.out).toContain("clerk env pull");
        expect(captured.out).toBe("");
      }),
    );
  });

  describe("JSON output", () => {
    it.effect("outputs JSON when --json flag is set", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        yield* runCreate("My SaaS App", { json: true });

        const parsed = JSON.parse(captured.out);
        expect(parsed.application_id).toBe("app_abc123");
        expect(parsed.name).toBe("My SaaS App");
        expect(parsed.instances).toHaveLength(2);
      }),
    );

    it.effect("outputs JSON in agent mode", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        yield* runCreate("My SaaS App", {}, { mode: "agent" });

        const parsed = JSON.parse(captured.out);
        expect(parsed.application_id).toBe("app_abc123");
      }),
    );

    it.effect("does not show next steps", () =>
      Effect.gen(function* () {
        const ui = yield* captureUi;
        const captured = yield* captureLog;
        yield* runCreate("My SaaS App", {}, { mode: "agent" });

        const err = captured.err + ui.out;
        expect(err).not.toContain("clerk link");
        expect(err).not.toContain("clerk env pull");
      }),
    );

    it.effect("strips secret_key from JSON", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        yield* runCreate("My SaaS App", { json: true });

        const parsed = JSON.parse(captured.out);
        expect(parsed.instances).toEqual([
          {
            instance_id: "ins_dev1",
            environment_type: "development",
            publishable_key: "pk_test_xxx",
          },
          {
            instance_id: "ins_prod1",
            environment_type: "production",
            publishable_key: "pk_live_xxx",
          },
        ]);
      }),
    );
  });

  describe("error handling", () => {
    it.effect("propagates a create failure with its context, without fetching", () =>
      Effect.gen(function* () {
        yield* output;
        const { exit, requests } = yield* runCreate(
          "Bad App",
          {},
          { created: new Response("", { status: 422 }) },
        );

        expect(failureOf(exit)).toMatchObject({
          _tag: "PlapiRequestError",
          status: 422,
          context: "Failed to create application",
        });
        expect(requests).toEqual([
          'POST /v1/platform/applications {"name":"Bad App","from_source":"cli"}',
        ]);
      }),
    );

    it.effect("propagates a fetch failure after create, with its context", () =>
      Effect.gen(function* () {
        const ui = yield* captureUi;
        yield* captureLog;
        const { exit, requests } = yield* runCreate(
          "My SaaS App",
          {},
          { fetched: new Response("", { status: 503 }) },
        );

        expect(failureOf(exit)).toMatchObject({
          _tag: "PlapiRequestError",
          status: 503,
          context: "Failed to fetch application",
        });
        expect(requests).toEqual([
          'POST /v1/platform/applications {"name":"My SaaS App","from_source":"cli"}',
          "GET /v1/platform/applications/app_abc123?include_secret_keys=true",
        ]);
        expect(ui.out).toContain("Failed");
      }),
    );
  });
});
