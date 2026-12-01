import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { toFailure } from "../../lib/errors.ts";
import {
  apiPlatform,
  type ApiPlatformOptions,
  apiRequests,
  BAPI_URL,
  cachedCatalog,
  catalogCachePath,
  MINIMAL_SPEC,
} from "../../test/lib/api.ts";
import { OPENAPI_SPEC_URLS } from "../../startup/constants.ts";
import { captureLog, captureUi, runCommand } from "../../test/lib/effect.ts";
import { failureOf, jsonResponse, type RecordedRequest } from "../../test/lib/platform.ts";
import { captureTelemetryPayload } from "../../test/lib/stubs.ts";
import type { EndpointInfo } from "./catalog.ts";
import { apiProgram } from "./api.ts";

const LIST_USERS: EndpointInfo = {
  method: "GET",
  path: "/users",
  summary: "List all users",
  tag: "Users",
  operationId: "GetUserList",
  pathParams: [],
  hasRequestBody: false,
};

const GET_USER: EndpointInfo = {
  method: "GET",
  path: "/users/{user_id}",
  summary: "Retrieve a user",
  tag: "Users",
  operationId: "GetUser",
  pathParams: [{ name: "user_id", description: "The ID of the user" }],
  hasRequestBody: false,
};

const CREATE_USER: EndpointInfo = {
  method: "POST",
  path: "/users",
  summary: "Create a new user",
  tag: "Users",
  operationId: "CreateUser",
  pathParams: [],
  hasRequestBody: true,
};

function setup(
  options: ApiPlatformOptions & { reply?: (request: RecordedRequest) => Response } = {},
) {
  const { reply, ...platformOptions } = options;
  let selections: unknown[] = [];
  const platform = apiPlatform({
    env: { CLERK_SECRET_KEY: "sk_test_123" },
    files: cachedCatalog(),
    respond: (request) => (reply ? reply(request) : jsonResponse({ data: [] })),
    ...platformOptions,
    // The endpoint pickers answer with the catalog's own entries.
    select: async (question) => {
      const answer = selections.shift();
      const choice = question.choices.find((candidate) =>
        typeof answer === "string"
          ? candidate.value === answer
          : (candidate.value as EndpointInfo).operationId === (answer as EndpointInfo).operationId,
      );
      if (!choice) throw new Error(`unscripted prompt: ${question.message}`);
      return choice.value;
    },
  });
  const run = (picks: unknown[], mode: "human" | "agent" = "human") => {
    selections = [...picks];
    return runCommand(apiProgram(undefined, undefined, {}), platform.layer, mode);
  };
  return { run, platform, sent: () => apiRequests(platform.requests) };
}

/**
 * The `log.*` output of a test, with `ui.*` output kept off the terminal and
 * `process.exitCode`, which a failed request sets (`Telemetry.softFail`), put
 * back when the test ends.
 */
const output = Effect.gen(function* () {
  yield* Effect.acquireRelease(
    Effect.sync(() => process.exitCode),
    (code) =>
      Effect.sync(() => {
        process.exitCode = code ?? 0;
      }),
  );
  yield* captureUi;
  return yield* captureLog;
});

describe("api interactive builder", () => {
  it.effect("shows help and returns in agent mode", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { run, sent, platform } = setup();

      const exit = yield* run([], "agent");

      expect(exit).toEqual(Exit.succeed("success"));
      expect(captured.err).toContain("Interactive mode requires a TTY");
      expect(platform.prompted).toEqual([]);
      expect(sent()).toHaveLength(0);
    }),
  );

  it.effect("completes full flow for GET endpoint (no body, no params)", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, sent, platform } = setup({ confirms: [true] });

      const exit = yield* run(["Users", LIST_USERS]);

      expect(exit).toEqual(Exit.succeed("success"));
      expect(platform.prompted).toEqual([
        "Select a category:",
        "Select an endpoint:",
        "Execute this request?",
      ]);
      expect(sent()).toHaveLength(1);
      expect(sent()[0]).toMatchObject({ method: "GET", url: `${BAPI_URL}/v1/users` });
    }),
  );

  it.effect("a corrupt catalog cache is a miss: the catalog is fetched again", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, sent } = setup({
        confirms: [true],
        files: { [catalogCachePath()]: "{not json" },
        reply: (request) =>
          request.url === OPENAPI_SPEC_URLS.bapi
            ? new Response(MINIMAL_SPEC)
            : jsonResponse({ data: [] }),
      });

      const exit = yield* run(["Users", LIST_USERS]);

      expect(exit).toEqual(Exit.succeed("success"));
      expect(sent().map((request) => request.url)).toEqual([
        OPENAPI_SPEC_URLS.bapi,
        `${BAPI_URL}/v1/users`,
      ]);
    }),
  );

  it.effect("prompts for path parameters", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, sent } = setup({ texts: [" user_abc123 "], confirms: [true] });

      yield* run(["Users", GET_USER]);

      expect(sent()[0]!.url).toBe(`${BAPI_URL}/v1/users/user_abc123`);
    }),
  );

  it.effect("writes the body in the editor and sends it", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { run, sent, platform } = setup({
        confirms: [true, true],
        env: { CLERK_SECRET_KEY: "sk_test_123", EDITOR: "vi" },
        spawn: ({ args }) => {
          platform.files[args.at(-1)!] = '{"first_name":"Alice"}\n';
          return {};
        },
      });

      yield* run(["Users", CREATE_USER]);

      expect(platform.prompted).toContain("Provide a request body?");
      expect(platform.spawned[0]!.command).toBe("vi");
      expect(platform.spawned[0]!.args.at(-1)).toMatch(/\.json$/);
      expect(captured.err).toContain(JSON.stringify({ first_name: "Alice" }, null, 2));
      expect(sent()[0]).toMatchObject({ method: "POST", body: '{"first_name":"Alice"}' });
    }),
  );

  it.effect("sends no body when the user declines one", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, sent, platform } = setup({ confirms: [false, true] });

      yield* run(["Users", CREATE_USER]);

      expect(platform.spawned).toHaveLength(0);
      expect(sent()[0]).toMatchObject({ method: "POST", body: "" });
    }),
  );

  it.effect("aborts when user declines confirmation", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, sent } = setup({ confirms: [false] });

      const exit = yield* run(["Users", LIST_USERS]);

      expect(toFailure(failureOf(exit))).toMatchObject({ kind: "abort" });
      expect(sent()).toHaveLength(0);
    }),
  );

  // The builder hands the catalog's path to the request program; what
  // telemetry records for a bare 404 on it is the seam this pins, end to end.
  describe("telemetry", () => {
    // Telemetry reads and writes the CLI config (machine id, notice flag) in
    // the per-file `CLERK_CONFIG_DIR` that `test/setup.ts` creates. It is
    // Effect-free startup code that takes the run as a promise, so the
    // program runs on its own runtime inside it.
    const recorded = (run: Effect.Effect<unknown>) =>
      Effect.promise(() =>
        captureTelemetryPayload("api", async () => {
          await Effect.runPromise(run);
        }),
      );

    it.effect("a bare 404 on a catalog endpoint is recorded as the CLI's failure", () =>
      Effect.gen(function* () {
        yield* output;
        const { run } = setup({
          confirms: [true],
          reply: () => new Response("404 page not found", { status: 404 }),
        });

        const { payload } = yield* recorded(run(["Users", LIST_USERS]));

        expect(payload.outcome).toBe("error");
        expect(payload.exit_code).toBe(1);
        expect(payload.error_code).toBe("cli_endpoint_not_found");
      }),
    );

    it.effect("a coded 404 on a catalog endpoint keeps its Clerk code", () =>
      Effect.gen(function* () {
        yield* output;
        // A coded 404 names the resource, whoever wrote the path.
        const { run } = setup({
          texts: ["user_bad"],
          confirms: [true],
          reply: () =>
            jsonResponse(
              { errors: [{ code: "resource_not_found", message: "not found", long_message: "" }] },
              404,
            ),
        });

        const { payload } = yield* recorded(run(["Users", GET_USER]));

        expect(payload.outcome).toBe("error");
        expect(payload.exit_code).toBe(1);
        expect(payload.error_code).toBe("resource_not_found");
      }),
    );
  });
});
