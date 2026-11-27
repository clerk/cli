import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Exit } from "effect";
import { _setConfigDir } from "../../startup/config.ts";
import { toFailure } from "../../lib/errors.ts";
import { _resetMode } from "../../startup/mode.ts";
import {
  API_CONFIG_DIR,
  apiPlatform,
  type ApiPlatformOptions,
  apiRequests,
  BAPI_URL,
  cachedCatalog,
  catalogCachePath,
  MINIMAL_SPEC,
} from "../../test/lib/api.ts";
import { OPENAPI_SPEC_URLS } from "../../startup/constants.ts";
import { runCommandEffect } from "../../test/lib/command.ts";
import { failureOf, jsonResponse, type RecordedRequest } from "../../test/lib/platform.ts";
import { captureTelemetryPayload, useCaptureLog } from "../../test/lib/stubs.ts";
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
    return runCommandEffect(apiProgram(undefined, undefined, {}), platform.layer, mode);
  };
  return { run, platform, sent: () => apiRequests(platform.requests) };
}

describe("api interactive builder", () => {
  const captured = useCaptureLog();

  beforeEach(() => {
    _setConfigDir(API_CONFIG_DIR);
  });

  afterEach(() => {
    _setConfigDir(undefined);
    _resetMode();
    process.exitCode = 0;
  });

  test("shows help and returns in agent mode", async () => {
    const { run, sent, platform } = setup();

    const exit = await run([], "agent");

    expect(exit).toEqual(Exit.succeed("success"));
    expect(captured.err).toContain("Interactive mode requires a TTY");
    expect(platform.prompted).toEqual([]);
    expect(sent()).toHaveLength(0);
  });

  test("completes full flow for GET endpoint (no body, no params)", async () => {
    const { run, sent, platform } = setup({ confirms: [true] });

    const exit = await run(["Users", LIST_USERS]);

    expect(exit).toEqual(Exit.succeed("success"));
    expect(platform.prompted).toEqual([
      "Select a category:",
      "Select an endpoint:",
      "Execute this request?",
    ]);
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toMatchObject({ method: "GET", url: `${BAPI_URL}/v1/users` });
  });

  test("a corrupt catalog cache is a miss: the catalog is fetched again", async () => {
    const { run, sent } = setup({
      confirms: [true],
      files: { [catalogCachePath()]: "{not json" },
      reply: (request) =>
        request.url === OPENAPI_SPEC_URLS.bapi
          ? new Response(MINIMAL_SPEC)
          : jsonResponse({ data: [] }),
    });

    const exit = await run(["Users", LIST_USERS]);

    expect(exit).toEqual(Exit.succeed("success"));
    expect(sent().map((request) => request.url)).toEqual([
      OPENAPI_SPEC_URLS.bapi,
      `${BAPI_URL}/v1/users`,
    ]);
  });

  test("prompts for path parameters", async () => {
    const { run, sent } = setup({ texts: [" user_abc123 "], confirms: [true] });

    await run(["Users", GET_USER]);

    expect(sent()[0]!.url).toBe(`${BAPI_URL}/v1/users/user_abc123`);
  });

  test("writes the body in the editor and sends it", async () => {
    const { run, sent, platform } = setup({
      confirms: [true, true],
      env: { CLERK_SECRET_KEY: "sk_test_123", EDITOR: "vi" },
      spawn: ({ args }) => {
        platform.files[args.at(-1)!] = '{"first_name":"Alice"}\n';
        return {};
      },
    });

    await run(["Users", CREATE_USER]);

    expect(platform.prompted).toContain("Provide a request body?");
    expect(platform.spawned[0]!.command).toBe("vi");
    expect(platform.spawned[0]!.args.at(-1)).toEndWith(".json");
    expect(captured.err).toContain(JSON.stringify({ first_name: "Alice" }, null, 2));
    expect(sent()[0]).toMatchObject({ method: "POST", body: '{"first_name":"Alice"}' });
  });

  test("sends no body when the user declines one", async () => {
    const { run, sent, platform } = setup({ confirms: [false, true] });

    await run(["Users", CREATE_USER]);

    expect(platform.spawned).toHaveLength(0);
    expect(sent()[0]).toMatchObject({ method: "POST", body: "" });
  });

  test("aborts when user declines confirmation", async () => {
    const { run, sent } = setup({ confirms: [false] });

    const exit = await run(["Users", LIST_USERS]);

    expect(toFailure(failureOf(exit))).toMatchObject({ kind: "abort" });
    expect(sent()).toHaveLength(0);
  });

  // The builder hands the catalog's path to the request program; what
  // telemetry records for a bare 404 on it is the seam this pins, end to end.
  describe("telemetry", () => {
    let configDir: string;
    beforeEach(async () => {
      configDir = await mkdtemp(join(tmpdir(), "clerk-api-interactive-"));
      _setConfigDir(configDir);
    });
    afterEach(async () => {
      _setConfigDir(undefined);
      await rm(configDir, { recursive: true, force: true });
    });

    test("a bare 404 on a catalog endpoint is recorded as the CLI's failure", async () => {
      const { run } = setup({
        confirms: [true],
        reply: () => new Response("404 page not found", { status: 404 }),
      });

      const { payload } = await captureTelemetryPayload("api", async () => {
        await run(["Users", LIST_USERS]);
      });

      expect(payload.outcome).toBe("error");
      expect(payload.exit_code).toBe(1);
      expect(payload.error_code).toBe("cli_endpoint_not_found");
    });

    test("a coded 404 on a catalog endpoint keeps its Clerk code", async () => {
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

      const { payload } = await captureTelemetryPayload("api", async () => {
        await run(["Users", GET_USER]);
      });

      expect(payload.outcome).toBe("error");
      expect(payload.exit_code).toBe(1);
      expect(payload.error_code).toBe("resource_not_found");
    });
  });
});
