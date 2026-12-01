import { describe, expect, it, test } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { TestClock } from "effect/testing";
import { OPENAPI_SPEC_URLS } from "../../startup/constants.ts";
import { ERROR_CODE } from "../../startup/errors.ts";
import { toFailure } from "../../lib/errors.ts";
import { apiPlatform, cachedCatalog, catalogCachePath } from "../../test/lib/api.ts";
import { captureLog, captureUi, runCommand } from "../../test/lib/effect.ts";
import { asCliFailure, failureOf } from "../../test/lib/platform.ts";
import {
  parseSpec,
  loadCatalog,
  filterEndpoints,
  endpointsByTag,
  flattenSchema,
  formatType,
  firstSentence,
  resolveRef,
} from "./catalog.ts";

const MINIMAL_SPEC = `
openapi: "3.0.0"
info:
  title: Test API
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
        content:
          application/json:
            schema:
              type: object
  /users/{user_id}:
    get:
      tags: [Users]
      summary: Retrieve a user
      operationId: GetUser
      parameters:
        - name: user_id
          in: path
          description: The ID of the user
          required: true
    delete:
      tags: [Users]
      summary: Delete a user
      operationId: DeleteUser
      parameters:
        - name: user_id
          in: path
          required: true
  /organizations:
    get:
      tags: [Organizations]
      summary: List all organizations
      operationId: ListOrganizations
  /no-tag:
    get:
      summary: Endpoint without tags
      operationId: NoTag
`;

describe("parseSpec", () => {
  test("extracts endpoints from valid YAML", () => {
    const catalog = parseSpec(MINIMAL_SPEC);
    expect(catalog.endpoints.length).toBe(6);
    expect(catalog.endpoints[0]).toMatchObject({
      method: "GET",
      path: "/users",
      summary: "List all users",
      tag: "Users",
      operationId: "GetUserList",
    });
  });

  test("extracts path parameters", () => {
    const catalog = parseSpec(MINIMAL_SPEC);
    const getUser = catalog.endpoints.find((e) => e.operationId === "GetUser");
    expect(getUser!.pathParams).toEqual([{ name: "user_id", description: "The ID of the user" }]);
  });

  test("detects requestBody presence", () => {
    const catalog = parseSpec(MINIMAL_SPEC);
    const createUser = catalog.endpoints.find((e) => e.operationId === "CreateUser");
    expect(createUser!.hasRequestBody).toBe(true);

    const listUsers = catalog.endpoints.find((e) => e.operationId === "GetUserList");
    expect(listUsers!.hasRequestBody).toBe(false);
  });

  test("handles missing tags gracefully", () => {
    const catalog = parseSpec(MINIMAL_SPEC);
    const noTag = catalog.endpoints.find((e) => e.operationId === "NoTag");
    expect(noTag!.tag).toBe("Other");
  });

  test("lists the item fields of a body typed as a nullable array", () => {
    const catalog = parseSpec(`
openapi: "3.1.0"
paths:
  /items:
    post:
      requestBody:
        content:
          application/json:
            schema:
              type: [array, "null"]
              items:
                type: object
                required: [name]
                properties:
                  name: { type: string, description: The name }
`);
    expect(catalog.endpoints[0]!.requestBody).toEqual({
      contentType: "application/json",
      required: false,
      type: "array of object",
      fields: [{ name: "name", type: "string", required: true, description: "The name" }],
    });
  });

  test("produces sorted unique tags", () => {
    const catalog = parseSpec(MINIMAL_SPEC);
    expect(catalog.tags).toEqual(["Organizations", "Other", "Users"]);
  });

  test("sets fetchedAt timestamp", () => {
    expect(parseSpec(MINIMAL_SPEC, 1234).fetchedAt).toBe(1234);
  });

  test("handles path-level parameters", () => {
    const spec = `
openapi: "3.0.0"
info:
  title: Test
  version: "1.0"
paths:
  /items/{item_id}:
    parameters:
      - name: item_id
        in: path
        description: Item ID
    get:
      tags: [Items]
      summary: Get item
      operationId: GetItem
`;
    const catalog = parseSpec(spec);
    const getItem = catalog.endpoints.find((e) => e.operationId === "GetItem");
    expect(getItem!.pathParams).toEqual([{ name: "item_id", description: "Item ID" }]);
  });
});

describe("filterEndpoints", () => {
  const catalog = parseSpec(MINIMAL_SPEC);

  test("returns all endpoints when no keyword", () => {
    expect(filterEndpoints(catalog)).toEqual(catalog.endpoints);
    expect(filterEndpoints(catalog, undefined)).toEqual(catalog.endpoints);
  });

  test("filters by path", () => {
    const results = filterEndpoints(catalog, "user");
    expect(results.length).toBe(4);
    expect(results.every((e) => e.path.includes("user"))).toBe(true);
  });

  test("filters by summary", () => {
    const results = filterEndpoints(catalog, "retrieve");
    expect(results.length).toBe(1);
    expect(results[0]!.operationId).toBe("GetUser");
  });

  test("filters by tag", () => {
    const results = filterEndpoints(catalog, "organizations");
    expect(results.length).toBe(1);
    expect(results[0]!.tag).toBe("Organizations");
  });

  test("is case-insensitive", () => {
    const results = filterEndpoints(catalog, "USER");
    expect(results.length).toBe(4);
  });

  test("returns empty array when no matches", () => {
    expect(filterEndpoints(catalog, "zzzzz")).toEqual([]);
  });
});

describe("endpointsByTag", () => {
  test("groups endpoints correctly", () => {
    const catalog = parseSpec(MINIMAL_SPEC);
    const grouped = endpointsByTag(catalog);
    expect(grouped.get("Users")!.length).toBe(4);
    expect(grouped.get("Organizations")!.length).toBe(1);
    expect(grouped.get("Other")!.length).toBe(1);
  });
});

describe("loadCatalog", () => {
  const HOUR = 60 * 60 * 1000;

  /** The `log.*` output of a test, with `ui.*` output kept off the terminal. */
  const output = Effect.gen(function* () {
    yield* captureUi;
    return yield* captureLog;
  });

  function setup(options: { files?: Record<string, string>; respond?: () => Response } = {}) {
    const platform = apiPlatform({
      files: options.files ?? {},
      respond: options.respond ?? (() => new Response(MINIMAL_SPEC)),
    });
    const run = (loadOptions?: { platform?: boolean }, now = 0) =>
      runCommand(
        Effect.gen(function* () {
          yield* TestClock.setTime(now);
          return yield* loadCatalog(loadOptions);
        }),
        platform.layer,
        "agent",
      );
    return { run, platform };
  }

  it.effect("fetches and caches on first load", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, platform } = setup();

      const exit = yield* run();

      expect(platform.requests.map((r) => r.url)).toEqual([OPENAPI_SPEC_URLS.bapi]);
      expect(Exit.isSuccess(exit) && exit.value.endpoints.length).toBe(6);
      expect(JSON.parse(platform.files[catalogCachePath()]!).endpoints).toHaveLength(6);
    }),
  );

  it.effect("uses cache when fresh", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, platform } = setup({ files: cachedCatalog(MINIMAL_SPEC, { fetchedAt: 0 }) });

      const exit = yield* run(undefined, HOUR - 1);

      expect(platform.requests).toHaveLength(0);
      expect(Exit.isSuccess(exit) && exit.value.endpoints.length).toBe(6);
    }),
  );

  it.effect("a corrupt cache is a miss and is re-fetched", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, platform } = setup({ files: { [catalogCachePath()]: "{not json" } });

      const exit = yield* run(undefined, HOUR);

      expect(platform.requests.map((r) => r.url)).toEqual([OPENAPI_SPEC_URLS.bapi]);
      expect(Exit.isSuccess(exit) && exit.value.endpoints.length).toBe(6);
      expect(JSON.parse(platform.files[catalogCachePath()]!).fetchedAt).toBe(HOUR);
    }),
  );

  it.effect("re-fetches when cache is expired", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, platform } = setup({ files: cachedCatalog(MINIMAL_SPEC, { fetchedAt: 0 }) });

      const exit = yield* run(undefined, 25 * HOUR);

      expect(platform.requests).toHaveLength(1);
      expect(Exit.isSuccess(exit) && exit.value.fetchedAt).toBe(25 * HOUR);
    }),
  );

  it.effect("returns stale cache on network failure", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { run } = setup({
        files: cachedCatalog(MINIMAL_SPEC, { fetchedAt: 0 }),
        respond: () => {
          throw new Error("Network error");
        },
      });

      const exit = yield* run(undefined, 25 * HOUR);

      expect(Exit.isSuccess(exit) && exit.value.endpoints.length).toBe(6);
      expect(captured.err).toContain("Unable to refresh");
    }),
  );

  it.effect("returns stale cache on an error status", () =>
    Effect.gen(function* () {
      const captured = yield* output;
      const { run } = setup({
        files: cachedCatalog(MINIMAL_SPEC, { fetchedAt: 0 }),
        respond: () => new Response("nope", { status: 503 }),
      });

      const exit = yield* run(undefined, 25 * HOUR);

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(captured.err).toContain("Unable to refresh");
    }),
  );

  it.effect("errors when offline with no cache", () =>
    Effect.gen(function* () {
      yield* output;
      const { run } = setup({ respond: () => new Response("nope", { status: 503 }) });

      const exit = yield* run();

      const error = asCliFailure(toFailure(failureOf(exit)));
      expect(error.code).toBe(ERROR_CODE.CATALOG_ERROR);
      expect(error.message).toBe(
        "Unable to fetch API catalog. Check your network connection.\n" +
          `  URL: ${OPENAPI_SPEC_URLS.bapi}\n` +
          "  HTTP 503",
      );
    }),
  );

  it.effect("uses platform URL and cache file when platform flag set", () =>
    Effect.gen(function* () {
      yield* output;
      const { run, platform } = setup();

      yield* run({ platform: true });

      expect(platform.requests.map((r) => r.url)).toEqual([OPENAPI_SPEC_URLS.platform]);
      expect(platform.files[catalogCachePath(true)]).toBeDefined();
      expect(platform.files[catalogCachePath()]).toBeUndefined();
    }),
  );
});

const SPEC = {
  components: {
    schemas: {
      Name: { type: "string", description: "A name" },
      Alias: { $ref: "#/components/schemas/Name" },
      Loop: { $ref: "#/components/schemas/Loop" },
      Base: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
      Mixin: {
        properties: { tag: { type: "string" } },
        required: ["tag"],
      },
      Derived: {
        allOf: [{ $ref: "#/components/schemas/Base" }, { $ref: "#/components/schemas/Mixin" }],
        properties: { extra: { type: "integer" } },
        description: "Derived",
      },
    },
  },
};

describe("resolveRef", () => {
  test.each([
    {
      label: "a schema without $ref as is",
      schema: { type: "integer" },
      expected: { type: "integer" },
    },
    {
      label: "a local $ref",
      schema: { $ref: "#/components/schemas/Name" },
      expected: { type: "string", description: "A name" },
    },
    {
      label: "a chain of $refs",
      schema: { $ref: "#/components/schemas/Alias" },
      expected: { type: "string", description: "A name" },
    },
    {
      label: "a missing $ref target as empty",
      schema: { $ref: "#/components/schemas/Nope" },
      expected: {},
    },
    { label: "a non-object as empty", schema: "string", expected: {} },
    { label: "undefined as empty", schema: undefined, expected: {} },
    {
      label: "a self-referencing $ref by stopping",
      schema: { $ref: "#/components/schemas/Loop" },
      expected: { $ref: "#/components/schemas/Loop" },
    },
  ])("resolves $label", ({ schema, expected }) => {
    expect(resolveRef(SPEC, schema)).toEqual(expected);
  });
});

describe("flattenSchema", () => {
  test("merges allOf parts and the schema's own properties and required names", () => {
    const flat = flattenSchema(SPEC, { $ref: "#/components/schemas/Derived" });
    expect(Object.keys(flat.properties)).toEqual(["id", "tag", "extra"]);
    expect(flat.required).toEqual(["id", "tag"]);
    expect(flat.type).toBe("object");
    expect(flat.description).toBe("Derived");
  });

  test("combines a property several allOf parts define instead of replacing it", () => {
    const flat = flattenSchema(SPEC, {
      allOf: [
        { properties: { mode: { enum: ["api", "mcp"] } } },
        { properties: { mode: { type: "string", description: "The mode" } } },
      ],
    });
    expect(formatType(SPEC, flat.properties.mode)).toBe('"api" | "mcp"');
    expect(flattenSchema(SPEC, flat.properties.mode).description).toBe("The mode");
  });

  test.each([
    { label: "a schema without allOf", schema: { type: "string" }, expected: { type: "string" } },
    {
      label: "a $ref without allOf",
      schema: { $ref: "#/components/schemas/Base" },
      expected: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    },
  ])("returns $label as resolved", ({ schema, expected }) => {
    expect(flattenSchema(SPEC, schema)).toEqual(expected);
  });
});

describe("formatType", () => {
  test.each(
    [
      { schema: { type: "string" }, expected: "string" },
      { schema: { type: "string", nullable: true }, expected: "string | null" },
      { schema: { type: ["string", "null"] }, expected: "string | null" },
      { schema: { type: ["string", "null"], nullable: true }, expected: "string | null" },
      { schema: { $ref: "#/components/schemas/Alias" }, expected: "string" },
      { schema: { enum: ["a", "b"] }, expected: '"a" | "b"' },
      { schema: { enum: ["a"], nullable: true }, expected: '"a" | null' },
      {
        schema: { oneOf: [{ type: "string" }, { type: "integer" }] },
        expected: "string | integer",
      },
      { schema: { anyOf: [{ type: "string" }, { type: "string" }] }, expected: "string" },
      { schema: { type: "array", items: { type: "string" } }, expected: "string[]" },
      {
        schema: { type: "array", items: { oneOf: [{ type: "string" }, { type: "integer" }] } },
        expected: "(string | integer)[]",
      },
      {
        schema: { type: "array", items: { type: "string" }, nullable: true },
        expected: "string[] | null",
      },
      {
        schema: { type: ["array", "null"], items: { type: "string" } },
        expected: "string[] | null",
      },
      {
        schema: { type: ["array", "null"], items: { enum: ["a", "b"] } },
        expected: '("a" | "b")[] | null',
      },
      { schema: { $ref: "#/components/schemas/Derived" }, expected: "object" },
      { schema: { properties: { a: { type: "string" } } }, expected: "object" },
      { schema: {}, expected: "any" },
    ].map((c) => ({ ...c, json: JSON.stringify(c.schema) })),
  )("formats $json as $expected", ({ schema, expected }) => {
    expect(formatType(SPEC, schema)).toBe(expected);
  });
});

describe("firstSentence", () => {
  test.each([
    { name: "keeps a one-line description", text: "The name", expected: "The name" },
    {
      name: "joins a sentence the spec wrapped across lines",
      text: "The ID of the organization to which\nthe user will be added.\nMore detail.",
      expected: "The ID of the organization to which the user will be added.",
    },
    {
      name: "stops at the first paragraph",
      text: "Whether to notify\n\nDeprecated since 2024",
      expected: "Whether to notify",
    },
    {
      name: "does not cut at an abbreviation",
      text: "A provider, e.g. Google. Must be enabled.",
      expected: "A provider, e.g. Google.",
    },
    {
      name: "keeps a period inside a token",
      text: "A URL such as example.com/path. Optional.",
      expected: "A URL such as example.com/path.",
    },
    { name: "handles an empty description", text: "", expected: "" },
  ])("$name", ({ text, expected }) => {
    expect(firstSentence(text)).toBe(expected);
  });

  test("describes a body field by its whole first sentence", () => {
    const catalog = parseSpec(`
openapi: "3.0.0"
info: { title: Test, version: "1" }
paths:
  /users:
    post:
      requestBody:
        content:
          application/json:
            schema:
              type: object
              properties:
                external_id:
                  type: string
                  description: |-
                    The ID of the user in your own system,
                    stored for lookups. Must be unique.
      responses: {}
`);
    expect(catalog.endpoints[0]!.requestBody!.fields[0]!.description).toBe(
      "The ID of the user in your own system, stored for lookups.",
    );
  });
});
