import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { captureUi, useCaptureLog } from "../../test/lib/stubs.ts";
import { runCommandEffect } from "../../test/lib/command.ts";
import {
  fakePlatform,
  jsonResponse,
  type RecordedRequest,
  SESSION_KEYCHAIN_KEY,
  storedSession,
  failureOf,
} from "../../test/lib/platform.ts";
import { _resetMode } from "../../startup/mode.ts";
import type { Application } from "../../lib/plapi.ts";
import { appsCreateProgram } from "./create.ts";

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
  return runCommandEffect(appsCreateProgram(name, options), platform.layer, mode).then((exit) => ({
    exit,
    requests: platform.requests.map(describeRequest),
  }));
}

describe("apps create (Effect)", () => {
  const captured = useCaptureLog();
  let uiCapture: ReturnType<typeof captureUi>;

  beforeEach(() => {
    uiCapture = captureUi();
    uiCapture.install();
  });

  afterEach(() => {
    uiCapture.teardown();
    _resetMode();
  });

  test("creates the application, then fetches it", async () => {
    const { requests } = await runCreate("My SaaS App", {});

    expect(requests).toEqual([
      'POST /v1/platform/applications {"name":"My SaaS App","from_source":"cli"}',
      "GET /v1/platform/applications/app_abc123?include_secret_keys=true",
    ]);
  });

  describe("human output", () => {
    test("shows created app name and id", async () => {
      await runCreate("My SaaS App", {});

      expect(captured.err).toContain("Created");
      expect(captured.err).toContain("My SaaS App");
      expect(captured.err).toContain("app_abc123");
    });

    test("falls back to app id when name is absent", async () => {
      await runCreate(
        "Some Name",
        {},
        {
          created: jsonResponse({ application_id: "app_noname" }),
          fetched: jsonResponse({
            application_id: "app_noname",
            instances: [
              { instance_id: "ins_1", environment_type: "development", publishable_key: "pk_test" },
            ],
          }),
        },
      );

      expect(Bun.stripANSI(captured.err)).toContain("Created app_noname app_noname");
    });

    test("does not show secret keys", async () => {
      await runCreate("My SaaS App", {});

      const all = captured.err + captured.out + uiCapture.out;
      expect(all).not.toContain("sk_test_xxx");
      expect(all).not.toContain("sk_live_xxx");
    });

    test("shows next steps on stderr", async () => {
      await runCreate("My SaaS App", {});

      expect(uiCapture.out).toContain("Next steps");
      expect(uiCapture.out).toContain("clerk link --app app_abc123");
      expect(uiCapture.out).toContain("clerk env pull");
      expect(captured.out).toBe("");
    });
  });

  describe("JSON output", () => {
    test("outputs JSON when --json flag is set", async () => {
      await runCreate("My SaaS App", { json: true });

      const parsed = JSON.parse(captured.out);
      expect(parsed.application_id).toBe("app_abc123");
      expect(parsed.name).toBe("My SaaS App");
      expect(parsed.instances).toHaveLength(2);
    });

    test("outputs JSON in agent mode", async () => {
      await runCreate("My SaaS App", {}, { mode: "agent" });

      const parsed = JSON.parse(captured.out);
      expect(parsed.application_id).toBe("app_abc123");
    });

    test("does not show next steps", async () => {
      await runCreate("My SaaS App", {}, { mode: "agent" });

      const err = captured.err + uiCapture.out;
      expect(err).not.toContain("clerk link");
      expect(err).not.toContain("clerk env pull");
    });

    test("strips secret_key from JSON", async () => {
      await runCreate("My SaaS App", { json: true });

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
    });
  });

  describe("error handling", () => {
    test("propagates a create failure with its context, without fetching", async () => {
      const { exit, requests } = await runCreate(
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
    });

    test("propagates a fetch failure after create, with its context", async () => {
      const { exit, requests } = await runCreate(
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
      expect(uiCapture.out).toContain("Failed");
    });
  });
});
