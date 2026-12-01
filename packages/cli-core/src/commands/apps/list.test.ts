import { describe, expect, it } from "@effect/vitest";
import { captureLog, captureUi, runCommand } from "../../test/lib/effect.ts";
import { Exit, Effect } from "effect";
import { toFailure } from "../../lib/errors.ts";
import {
  failureOf,
  fakePlatform,
  jsonResponse,
  SESSION_KEYCHAIN_KEY,
  storedSession,
} from "../../test/lib/platform.ts";
import type { Application } from "../../lib/plapi.ts";
import { appsListProgram } from "./list.ts";

/** The log output of a test, with ui output kept off the terminal. */
const output = Effect.gen(function* () {
  yield* captureUi;
  return yield* captureLog;
});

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
  return runCommand(appsListProgram(options), platform.layer, mode).pipe(
    Effect.map((exit) => ({
      exit,
      requests: platform.requests,
    })),
  );
}

describe("apps list (Effect)", () => {
  describe("compact table (default)", () => {
    it.effect("lists apps with name, id, and environments", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        yield* runList({});

        const out = ui.out;
        expect(out).toContain("My SaaS App");
        expect(out).toContain("app_abc123");
        expect(out).toContain("development, production");
        expect(out).toContain("Side Project");
        expect(out).toContain("app_xyz789");
      }),
    );

    it.effect("shows app id as name when name is absent", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        yield* runList(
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

        expect(ui.out).toContain("app_noname");
      }),
    );

    it.effect("does not show secret keys", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        yield* runList({});

        const out = ui.out;
        expect(out).not.toContain("sk_test_xxx");
        expect(out).not.toContain("sk_live_xxx");
      }),
    );

    it.effect("shows count summary", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        yield* runList({});

        expect(ui.out).toContain("2 applications");
      }),
    );

    it.effect("shows singular count for one app", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        yield* runList({}, { apps: jsonResponse([mockApps[0]!]) });

        const out = ui.out;
        expect(out).toContain("1 application");
        expect(out).not.toContain("1 applications");
      }),
    );
  });

  describe("JSON output", () => {
    it.effect("outputs JSON when --json flag is set", () =>
      Effect.gen(function* () {
        const ui = yield* captureUi;
        const captured = yield* captureLog;
        yield* runList({ json: true });

        const parsed = JSON.parse(captured.out);
        expect(parsed).toHaveLength(2);
        expect(parsed[0].application_id).toBe("app_abc123");
        expect(parsed[0].name).toBe("My SaaS App");
        expect(ui.out).toBe("");
      }),
    );

    it.effect("outputs JSON in agent mode", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        yield* runList({}, { mode: "agent" });

        const parsed = JSON.parse(captured.out);
        expect(parsed).toHaveLength(2);
      }),
    );

    it.effect("strips secret_key from JSON", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        yield* runList({ json: true });

        expect(captured.out).not.toContain("sk_test_xxx");
        expect(captured.out).not.toContain("sk_live_xxx");
        expect(captured.out).not.toContain("secret_key");
      }),
    );
  });

  describe("empty state", () => {
    it.effect("shows helpful message when no apps found", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const ui = yield* captureUi;
        yield* runList({}, { apps: jsonResponse([]) });

        const out = ui.out;
        expect(out).toContain("No applications found");
        expect(out).toContain("dashboard.clerk.com");
      }),
    );

    it.effect("outputs empty JSON array when --json flag is set", () =>
      Effect.gen(function* () {
        const ui = yield* captureUi;
        const captured = yield* captureLog;
        yield* runList({ json: true }, { apps: jsonResponse([]) });

        const parsed = JSON.parse(captured.out);
        expect(parsed).toEqual([]);
        expect(ui.out).toBe("");
      }),
    );

    it.effect("outputs empty JSON array in agent mode", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        yield* runList({}, { mode: "agent", apps: jsonResponse([]) });

        const parsed = JSON.parse(captured.out);
        expect(parsed).toEqual([]);
      }),
    );
  });

  describe("requests", () => {
    it.effect("lists applications with the stored session's token", () =>
      Effect.gen(function* () {
        yield* output;
        const { requests } = yield* runList({});

        expect(requests).toHaveLength(1);
        expect(requests[0]).toMatchObject({
          method: "GET",
          headers: { authorization: "Bearer oat_test" },
        });
        expect(new URL(requests[0]!.url).pathname).toBe(APPLICATIONS_PATH);
      }),
    );
  });

  describe("errors", () => {
    it.effect("a PLAPI failure carries the Failed to list applications context", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        const { exit } = yield* runList(
          { json: true },
          { apps: new Response("", { status: 500 }) },
        );

        expect(Exit.isFailure(exit)).toBe(true);
        const error = Exit.isFailure(exit) ? exit.cause.reasons[0] : undefined;
        expect(error).toMatchObject({
          _tag: "Fail",
          error: { _tag: "PlapiRequestError", status: 500, context: "Failed to list applications" },
        });
        expect(captured.out).toBe("");
      }),
    );

    it.effect("a wrongly typed required field fails, naming the field", () =>
      Effect.gen(function* () {
        const captured = yield* output;
        const apps = jsonResponse([
          { application_id: "app_1", instances: [{ instance_id: 7, environment_type: "dev" }] },
        ]);
        const { exit } = yield* runList({ json: true }, { apps });

        expect(toFailure(failureOf(exit))).toMatchObject({
          code: "plapi_unexpected_response",
          message:
            'Failed to list applications: unexpected response from the Platform API (Expected string\n  at [0]["instances"][0]["instance_id"])',
        });
        expect(captured.out).toBe("");
      }),
    );
  });

  // The Platform API spec marks `publishable_key` optional on an instance.
  it.effect("--json lists an application whose instance has no publishable key", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const sparse = [
        {
          application_id: "app_1",
          name: "Sparse",
          instances: [{ instance_id: "ins_1", environment_type: "development" }],
        },
      ];
      const { exit } = yield* runList({ json: true }, { apps: jsonResponse(sparse) });

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(JSON.parse(captured.out)).toEqual(sparse);
    }),
  );
});
