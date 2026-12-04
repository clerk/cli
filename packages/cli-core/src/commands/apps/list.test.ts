import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Exit } from "effect";
import { captureUi, useCaptureLog } from "../../test/lib/stubs.ts";
import { runCommandEffect } from "../../test/lib/command.ts";
import { toFailure } from "../../lib/errors.ts";
import {
  failureOf,
  fakePlatform,
  jsonResponse,
  SESSION_KEYCHAIN_KEY,
  storedSession,
} from "../../test/lib/platform.ts";
import { _resetMode } from "../../startup/mode.ts";
import type { Application } from "../../lib/plapi.ts";
import { appsListProgram } from "./list.ts";

const mockApps: Application[] = [
  {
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
  },
  {
    application_id: "app_xyz789",
    name: "Side Project",
    instances: [
      {
        instance_id: "ins_dev2",
        environment_type: "development",
        publishable_key: "pk_test_yyy",
      },
    ],
  },
];

const APPLICATIONS_PATH = "/v1/platform/applications";

function runList(
  options: { json?: boolean },
  {
    apps = jsonResponse(mockApps),
    mode = "human",
  }: {
    apps?: Response;
    mode?: "human" | "agent";
  } = {},
) {
  const platform = fakePlatform({
    keychain: { [SESSION_KEYCHAIN_KEY]: storedSession() },
    respond: (request) =>
      request.method === "GET" && new URL(request.url).pathname === APPLICATIONS_PATH
        ? apps
        : undefined,
  });
  return runCommandEffect(appsListProgram(options), platform.layer, mode).then((exit) => ({
    exit,
    requests: platform.requests,
  }));
}

describe("apps list (Effect)", () => {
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

  const stdoutOut = () => uiCapture.out;

  describe("compact table (default)", () => {
    test("lists apps with name, id, and environments", async () => {
      await runList({});

      const out = stdoutOut();
      expect(out).toContain("My SaaS App");
      expect(out).toContain("app_abc123");
      expect(out).toContain("development, production");
      expect(out).toContain("Side Project");
      expect(out).toContain("app_xyz789");
    });

    test("shows app id as name when name is absent", async () => {
      await runList(
        {},
        {
          apps: jsonResponse([
            {
              application_id: "app_noname",
              instances: [
                {
                  instance_id: "ins_1",
                  environment_type: "development",
                  publishable_key: "pk_test",
                },
              ],
            },
          ]),
        },
      );

      expect(stdoutOut()).toContain("app_noname");
    });

    test("does not show secret keys", async () => {
      await runList({});

      const out = stdoutOut();
      expect(out).not.toContain("sk_test_xxx");
      expect(out).not.toContain("sk_live_xxx");
    });

    test("shows count summary", async () => {
      await runList({});

      expect(stdoutOut()).toContain("2 applications");
    });

    test("shows singular count for one app", async () => {
      await runList({}, { apps: jsonResponse([mockApps[0]!]) });

      const out = stdoutOut();
      expect(out).toContain("1 application");
      expect(out).not.toContain("1 applications");
    });
  });

  describe("JSON output", () => {
    test("outputs JSON when --json flag is set", async () => {
      await runList({ json: true });

      const parsed = JSON.parse(captured.out);
      expect(parsed).toHaveLength(2);
      expect(parsed[0].application_id).toBe("app_abc123");
      expect(parsed[0].name).toBe("My SaaS App");
      expect(stdoutOut()).toBe("");
    });

    test("outputs JSON in agent mode", async () => {
      await runList({}, { mode: "agent" });

      const parsed = JSON.parse(captured.out);
      expect(parsed).toHaveLength(2);
    });

    test("strips secret_key from JSON", async () => {
      await runList({ json: true });

      expect(captured.out).not.toContain("sk_test_xxx");
      expect(captured.out).not.toContain("sk_live_xxx");
      expect(captured.out).not.toContain("secret_key");
    });
  });

  describe("empty state", () => {
    test("shows helpful message when no apps found", async () => {
      await runList({}, { apps: jsonResponse([]) });

      const out = stdoutOut();
      expect(out).toContain("No applications found");
      expect(out).toContain("dashboard.clerk.com");
    });

    test("outputs empty JSON array when --json flag is set", async () => {
      await runList({ json: true }, { apps: jsonResponse([]) });

      const parsed = JSON.parse(captured.out);
      expect(parsed).toEqual([]);
      expect(stdoutOut()).toBe("");
    });

    test("outputs empty JSON array in agent mode", async () => {
      await runList({}, { mode: "agent", apps: jsonResponse([]) });

      const parsed = JSON.parse(captured.out);
      expect(parsed).toEqual([]);
    });
  });

  describe("requests", () => {
    test("lists applications with the stored session's token", async () => {
      const { requests } = await runList({});

      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        method: "GET",
        headers: { authorization: "Bearer oat_test" },
      });
      expect(new URL(requests[0]!.url).pathname).toBe(APPLICATIONS_PATH);
    });
  });

  describe("errors", () => {
    test("a PLAPI failure carries the Failed to list applications context", async () => {
      const { exit } = await runList({ json: true }, { apps: new Response("", { status: 500 }) });

      expect(Exit.isFailure(exit)).toBe(true);
      const error = Exit.isFailure(exit) ? exit.cause.reasons[0] : undefined;
      expect(error).toMatchObject({
        _tag: "Fail",
        error: { _tag: "PlapiRequestError", status: 500, context: "Failed to list applications" },
      });
      expect(captured.out).toBe("");
    });

    test("a wrongly typed required field fails, naming the field", async () => {
      const apps = jsonResponse([
        { application_id: "app_1", instances: [{ instance_id: 7, environment_type: "dev" }] },
      ]);
      const { exit } = await runList({ json: true }, { apps });

      expect(toFailure(failureOf(exit))).toMatchObject({
        code: "plapi_unexpected_response",
        message:
          'Failed to list applications: unexpected response from the Platform API (Expected string\n  at [0]["instances"][0]["instance_id"])',
      });
      expect(captured.out).toBe("");
    });
  });

  // The Platform API spec marks `publishable_key` optional on an instance.
  test("--json lists an application whose instance has no publishable key", async () => {
    const sparse = [
      {
        application_id: "app_1",
        name: "Sparse",
        instances: [{ instance_id: "ins_1", environment_type: "development" }],
      },
    ];
    const { exit } = await runList({ json: true }, { apps: jsonResponse(sparse) });

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(JSON.parse(captured.out)).toEqual(sparse);
  });
});
