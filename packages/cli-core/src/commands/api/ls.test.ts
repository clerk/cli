import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { OPENAPI_SPEC_URLS } from "../../startup/constants.ts";
import { apiPlatform, cachedCatalog, catalogCachePath, MINIMAL_SPEC } from "../../test/lib/api.ts";
import { captureLog, captureUi, runCommand } from "../../test/lib/effect.ts";
import { apiProgram } from "./api.ts";

const LONG_PATH_SPEC = `
openapi: "3.0.0"
info:
  title: Test API
  version: "1.0"
paths:
  /organizations/{organization_id}/memberships/{user_id}:
    get:
      tags: [Organizations]
      summary: Get organization membership
      operationId: GetOrganizationMembership
`;

function runLs(
  filter: string | undefined,
  options: { platform?: boolean } = {},
  files: Record<string, string> = cachedCatalog(),
) {
  const platform = apiPlatform({
    files,
    respond: () => {
      throw new Error("Should not fetch");
    },
  });
  return runCommand(apiProgram("ls", filter, options), platform.layer, "agent");
}

/** The `log.*` output of a test, with `ui.*` output kept off the terminal. */
const output = Effect.gen(function* () {
  yield* captureUi;
  return yield* captureLog;
});

describe("api ls", () => {
  it.effect("prints all endpoints in table format", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const exit = yield* runLs(undefined);

      expect(exit).toEqual(Exit.succeed("success"));
      // Check that output contains method, path, and summary
      expect(captured.out).toContain("GET");
      expect(captured.out).toContain("/users");
      expect(captured.out).toContain("List all users");

      // Footer
      expect(captured.err).toContain("4 endpoints");
    }),
  );

  it.effect("filters endpoints by keyword", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      yield* runLs("organizations");

      expect(captured.out).toContain("/organizations");
      expect(captured.err).toContain('1 endpoint matching "organizations"');
    }),
  );

  it.effect("shows message when no matches", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      yield* runLs("zzzzz");

      expect(captured.out).toBe("");
      expect(captured.err).toContain('No endpoints matching "zzzzz"');
    }),
  );

  it.effect("uses platform catalog when --platform set", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      yield* runLs(
        undefined,
        { platform: true },
        cachedCatalog(LONG_PATH_SPEC, { platform: true }),
      );

      expect(captured.out).toContain("/organizations/{organization_id}/memberships/{user_id}");
    }),
  );

  it.effect("a corrupt cache is a miss: the catalog is fetched again", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const platform = apiPlatform({
        files: { [catalogCachePath()]: "{not json" },
        respond: () => new Response(MINIMAL_SPEC),
      });

      const exit = yield* runCommand(apiProgram("ls", undefined, {}), platform.layer, "agent");

      expect(exit).toEqual(Exit.succeed("success"));
      expect(platform.requests.map((r) => r.url)).toEqual([OPENAPI_SPEC_URLS.bapi]);
      expect(captured.out).toContain("List all users");
    }),
  );

  it.effect("long path (>=50 chars) is separated from summary by at least two spaces", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const longPath = "/organizations/{organization_id}/memberships/{user_id}";

      yield* runLs(undefined, {}, cachedCatalog(LONG_PATH_SPEC));

      expect(captured.out).toContain(`${longPath}  Get organization membership`);
    }),
  );
});

const BAPI_SPEC = `
openapi: "3.0.0"
info:
  title: Backend API
  version: "1.0"
paths:
  /users:
    get:
      tags: [Users]
      summary: List all users
      operationId: GetUserList
    post:
      tags: [Users]
      summary: Create a new user
      operationId: CreateUser
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              properties:
                email_address:
                  type: array
                  items:
                    type: string
                  description: Email addresses to add to the user.
                first_name:
                  type: string
                  nullable: true
                  description: The first name to assign to the user
                password:
                  type: string
                  description: |-
                    The plaintext password to give the user.
                    Must be at least 8 characters long.
              required: [password]
  /users/{user_id}:
    get:
      tags: [Users]
      summary: Retrieve a user
      operationId: GetUser
      parameters:
        - name: user_id
          in: path
  /users/{user_id}/logout:
    post:
      tags: [Users]
      summary: Log out a user
      operationId: LogoutUser
      requestBody:
        content:
          application/json:
            schema:
              type: object
  /invitations/bulk:
    post:
      tags: [Invitations]
      summary: Create multiple invitations
      operationId: CreateBulkInvitations
      requestBody:
        content:
          application/json:
            schema:
              type: array
              items:
                type: object
                properties:
                  email_address:
                    type: string
                  notify:
                    type: boolean
                required: [email_address]
`;

const PLATFORM_SPEC = `
openapi: "3.0.0"
info:
  title: Platform API
  version: "1.0"
paths:
  /platform/applications/{applicationID}/instances/{envOrInsID}/oauth_resources:
    get:
      tags: [OAuth Resources]
      summary: List OAuth resources
      operationId: PlatformListOAuthResources
    post:
      tags: [OAuth Resources]
      summary: Create an OAuth resource
      operationId: PlatformCreateOAuthResource
      requestBody:
        required: true
        content:
          application/json:
            schema:
              $ref: "#/components/schemas/PlatformCreateOAuthResourceRequest"
components:
  schemas:
    PlatformCreateOAuthResourceRequest:
      allOf:
        - $ref: "#/components/schemas/OAuthResourceBase"
        - type: object
          properties:
            mcp_server:
              type: boolean
              description: Whether the resource is an MCP server.
            kind:
              type: string
              enum: [api, mcp]
    OAuthResourceBase:
      type: object
      properties:
        uri:
          type: string
          description: The resource URI.
        name:
          type: string
      required: [uri]
`;

/** Output lines with trailing padding removed and runs of spaces collapsed. */
function lines(stdout: string): string[] {
  return stdout.split("\n").map((line) => line.trim().replace(/ {2,}/g, "  "));
}

/**
 * `api ls` over the fixture specs served at their published URLs, with no
 * cached catalog unless `files` has one.
 */
function runLsFetching(
  filter: string,
  options: { platform?: boolean; mode?: "human" | "agent"; files?: Record<string, string> } = {},
) {
  const platform = apiPlatform({
    files: options.files,
    respond: (request) => {
      if (request.url === OPENAPI_SPEC_URLS.bapi) return new Response(BAPI_SPEC);
      if (request.url === OPENAPI_SPEC_URLS.platform) return new Response(PLATFORM_SPEC);
      throw new Error(`Unexpected fetch: ${request.url}`);
    },
  });
  const run = runCommand(
    apiProgram("ls", filter, { platform: options.platform }),
    platform.layer,
    options.mode ?? "human",
  );
  return { platform, run };
}

describe("api ls <path> shows request body fields", () => {
  it.effect.each([{ mode: "human" as const }, { mode: "agent" as const }])(
    "prints Backend body fields with types and required markers ($mode mode)",
    ({ mode }) =>
      Effect.gen(function* () {
        const captured = yield* output;
        const { platform, run } = runLsFetching("/users", { mode });
        expect(yield* run).toEqual(Exit.succeed("success"));

        expect(platform.requests.map((r) => `${r.method} ${r.url}`)).toEqual([
          `GET ${OPENAPI_SPEC_URLS.bapi}`,
        ]);
        const out = lines(captured.out);
        const post = out.indexOf("POST  /users  Create a new user");
        expect(post).toBeGreaterThan(-1);
        expect(out.slice(post + 1, post + 5)).toEqual([
          "Body (application/json, required):",
          "email_address  string[]  Email addresses to add to the user.",
          "first_name  string | null  The first name to assign to the user",
          "password  string  required  The plaintext password to give the user.",
        ]);
      }),
  );

  it.effect("leaves endpoints without a body as a single row", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      yield* runLsFetching("/users").run;

      const out = lines(captured.out);
      const get = out.indexOf("GET  /users  List all users");
      expect(get).toBeGreaterThan(-1);
      expect(out[get + 1]).toBe("POST  /users  Create a new user");
      expect(out).toContain("GET  /users/{user_id}  Retrieve a user");
    }),
  );

  it.effect("keyword filters list rows only, without body fields", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      yield* runLsFetching("users").run;

      expect(captured.out).toContain("Create a new user");
      expect(captured.out).not.toContain("Body (");
    }),
  );

  it.effect("accepts a /v1-prefixed path", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      yield* runLsFetching("/v1/users").run;

      expect(lines(captured.out)).toContain("Body (application/json, required):");
    }),
  );

  it.effect("refetches a fresh catalog cached before body fields were kept", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const legacy = {
        endpoints: [
          {
            method: "POST",
            path: "/users",
            summary: "Create a new user",
            tag: "Users",
            operationId: "CreateUser",
            pathParams: [],
            hasRequestBody: true,
          },
        ],
        tags: ["Users"],
        fetchedAt: 0,
      };
      const { platform, run } = runLsFetching("/users", {
        files: { [catalogCachePath()]: JSON.stringify(legacy) },
      });
      yield* run;

      expect(platform.requests.map((r) => r.url)).toEqual([OPENAPI_SPEC_URLS.bapi]);
      expect(lines(captured.out)).toContain("Body (application/json, required):");
    }),
  );

  it.effect("marks a body that declares no fields", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      yield* runLsFetching("/users/{user_id}/logout").run;

      const out = lines(captured.out);
      const post = out.indexOf("POST  /users/{user_id}/logout  Log out a user");
      expect(post).toBeGreaterThan(-1);
      expect(out.slice(post + 1, post + 3)).toEqual(["Body (application/json):", "(no fields)"]);
    }),
  );

  it.effect("describes the items of an array body", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      yield* runLsFetching("/invitations/bulk").run;

      const out = lines(captured.out);
      const post = out.indexOf("POST  /invitations/bulk  Create multiple invitations");
      expect(post).toBeGreaterThan(-1);
      expect(out.slice(post + 1, post + 4)).toEqual([
        "Body (application/json, array of object):",
        "email_address  string  required",
        "notify  boolean",
      ]);
    }),
  );

  it.effect("prints Platform body fields resolved through $ref and allOf", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const path = "/platform/applications/{applicationID}/instances/{envOrInsID}/oauth_resources";
      const { platform, run } = runLsFetching(path, { platform: true });
      yield* run;

      expect(platform.requests.map((r) => `${r.method} ${r.url}`)).toEqual([
        `GET ${OPENAPI_SPEC_URLS.platform}`,
      ]);
      const out = lines(captured.out);
      const post = out.indexOf(`POST  ${path}  Create an OAuth resource`);
      expect(post).toBeGreaterThan(-1);
      expect(out.slice(post + 1, post + 6)).toEqual([
        "Body (application/json, required):",
        "uri  string  required  The resource URI.",
        "name  string",
        "mcp_server  boolean  Whether the resource is an MCP server.",
        'kind  "api" | "mcp"',
      ]);
    }),
  );
});
