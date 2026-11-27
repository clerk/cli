/**
 * OpenAPI spec catalog: fetching, parsing, caching, and querying.
 * Used by `clerk api ls` and the interactive request builder.
 */

import { Clock, Effect, FileSystem } from "effect";
import { HttpClientRequest } from "effect/http";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { CLERK_CACHE_DIR, CACHE_TTL_MS, OPENAPI_SPEC_URLS } from "../../startup/constants.ts";
import { errorMessage } from "../../startup/errors.ts";
import { ApiCatalogError } from "../../lib/errors.ts";
import { ClerkHttpClient, isOkStatus } from "../../lib/fetch.ts";
import { HostCapability } from "../../lib/host-execution.ts";
import { Log } from "../../lib/log.ts";
import { Output } from "../../lib/ui.ts";

// ── Types ──────────────────────────────────────────────────────────────────

export interface PathParam {
  name: string;
  description: string;
}

export interface EndpointInfo {
  method: string;
  path: string;
  summary: string;
  tag: string;
  operationId: string;
  pathParams: PathParam[];
  hasRequestBody: boolean;
  /** Absent when the operation takes no body, or its body declares no content type. */
  requestBody?: RequestBodyInfo;
}

export interface BodyField {
  name: string;
  /** Display type, such as `string`, `string[]`, `string | null` or `"api" | "mcp"`. */
  type: string;
  required: boolean;
  /** First sentence of the field's description, on one line. */
  description: string;
}

export interface RequestBodyInfo {
  contentType: string;
  required: boolean;
  /** Display type of the whole body: `object`, or `array of object` for a list of objects. */
  type: string;
  /** Top-level properties of the body, or of its items when the body is an array. */
  fields: BodyField[];
}

export interface Catalog {
  endpoints: EndpointInfo[];
  tags: string[];
  fetchedAt: number;
  /** Shape version of the cached catalog; a cache with another value is refetched. */
  format?: number;
}

/** Bump when the parsed catalog gains or changes fields, so old caches are refreshed. */
const CATALOG_FORMAT = 3;

// ── Cache I/O ──────────────────────────────────────────────────────────────

const CACHE_LABEL = "CLI cache directory";

function cacheFilePath(platform: boolean): string {
  return join(CLERK_CACHE_DIR, platform ? "plapi-catalog.json" : "bapi-catalog.json");
}

/** The cached catalog, or null when there is none or it can't be read. */
const readCache = Effect.fn("api.readCatalogCache")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* (yield* HostCapability)
    .homeFs(
      { operation: "read", target: path, label: CACHE_LABEL },
      Effect.gen(function* () {
        if (!(yield* fs.exists(path))) return null;
        const text = yield* fs.readFileString(path);
        // A corrupt cache (a write cut short) is a miss, not a defect.
        return yield* Effect.try({ try: () => JSON.parse(text) as Catalog, catch: () => null });
      }),
    )
    .pipe(Effect.orElseSucceed(() => null));
});

const writeCache = Effect.fn("api.writeCatalogCache")(function* (path: string, catalog: Catalog) {
  const fs = yield* FileSystem.FileSystem;
  yield* (yield* HostCapability).homeFs(
    { operation: "write", target: path, label: CACHE_LABEL },
    Effect.gen(function* () {
      yield* fs.makeDirectory(CLERK_CACHE_DIR, { recursive: true });
      yield* fs.writeFileString(path, JSON.stringify(catalog));
    }),
  );
});

// ── Spec parsing ───────────────────────────────────────────────────────────

const HTTP_METHODS = ["get", "post", "put", "patch", "delete"] as const;

type Schema = Record<string, any>;

/** How deep `$ref` chains and `allOf` nesting are followed before giving up. */
const MAX_SCHEMA_DEPTH = 20;
/** How deep `formatType` descends into items and alternatives before printing `object`. */
const MAX_TYPE_DEPTH = 10;

/** Follow local `$ref`s (`#/components/...`) until a concrete schema is reached. */
export function resolveRef(spec: Schema, schema: unknown, depth = 0): Schema {
  if (!schema || typeof schema !== "object") return {};
  const ref = (schema as Schema).$ref;
  if (typeof ref !== "string" || depth > MAX_SCHEMA_DEPTH) return schema as Schema;
  const target = ref
    .replace(/^#\//, "")
    .split("/")
    .reduce<unknown>((node, key) => (node as Schema | undefined)?.[key], spec);
  return resolveRef(spec, target, depth + 1);
}

/**
 * Resolve a schema and merge its `allOf` parts into one set of properties and
 * required names. A property several parts define becomes an `allOf` of its
 * definitions, so each part's constraints (such as an `enum`) survive.
 */
export function flattenSchema(spec: Schema, schema: unknown, depth = 0): Schema {
  const resolved = resolveRef(spec, schema);
  if (!Array.isArray(resolved.allOf) || depth > MAX_SCHEMA_DEPTH) return resolved;
  const parts = resolved.allOf.map((part: unknown) => flattenSchema(spec, part, depth + 1));
  const merged = [...parts, { ...resolved, allOf: undefined }];
  return {
    ...Object.assign({}, ...merged),
    properties: merged
      .flatMap((p) => Object.entries<unknown>(p.properties ?? {}))
      .reduce<Schema>(
        (acc, [name, prop]) => ({
          ...acc,
          [name]: name in acc ? { allOf: [acc[name], prop] } : prop,
        }),
        {},
      ),
    required: merged.flatMap((p) => (Array.isArray(p.required) ? p.required : [])),
  };
}

/** Whether a schema's `type`, a name or a 3.1 type list, includes `name`. */
function hasType(schema: Schema, name: string): boolean {
  return Array.isArray(schema.type) ? schema.type.includes(name) : schema.type === name;
}

/** A schema's type as `api ls` prints it, such as `string | null` or `("a" | "b")[]`. */
export function formatType(spec: Schema, schema: unknown, depth = 0): string {
  if (depth > MAX_TYPE_DEPTH) return "object";
  const s = flattenSchema(spec, schema);
  // A 3.1 type list that already has "null" doesn't need 3.0's `nullable` too.
  const nullable = s.nullable === true && !hasType(s, "null") ? " | null" : "";
  if (Array.isArray(s.enum) && s.enum.length > 0) {
    return s.enum.map((v: unknown) => JSON.stringify(v)).join(" | ") + nullable;
  }
  const alternatives = s.oneOf ?? s.anyOf;
  if (Array.isArray(alternatives)) {
    const types = alternatives.map((alt: unknown) => formatType(spec, alt, depth + 1));
    return [...new Set(types)].join(" | ") + nullable;
  }
  const types: unknown[] = Array.isArray(s.type) ? s.type : s.type ? [s.type] : [];
  if (types.length === 0) return (s.properties ? "object" : "any") + nullable;
  // Format an "array" member with its items, so ["array", "null"] reads `string[] | null`.
  const member = (type: unknown) => {
    if (type !== "array") return String(type);
    const items = formatType(spec, s.items, depth + 1);
    return items.includes(" | ") ? `(${items})[]` : `${items}[]`;
  };
  return types.map(member).join(" | ") + nullable;
}

/** Abbreviations whose period does not end a sentence. */
const ABBREVIATIONS = /(?:^|[\s(])(?:e\.g|i\.e|etc|vs|approx)\.$/i;

/**
 * The first sentence of a description, on one line. Specs wrap long
 * descriptions across lines mid-sentence, so the first paragraph is joined
 * before it is cut at the first sentence end.
 */
export function firstSentence(description: string): string {
  const paragraph = description
    .trim()
    .split(/\n\s*\n/)[0]!
    .replace(/\s+/g, " ");
  const end = /[.!?](?=\s)/g;
  for (let match = end.exec(paragraph); match; match = end.exec(paragraph)) {
    const sentence = paragraph.slice(0, match.index + 1);
    if (!ABBREVIATIONS.test(sentence)) return sentence;
  }
  return paragraph;
}

function bodyFields(spec: Schema, schema: Schema): BodyField[] {
  const required = new Set<string>(Array.isArray(schema.required) ? schema.required : []);
  return Object.entries<unknown>(schema.properties ?? {}).map(([name, prop]) => ({
    name,
    type: formatType(spec, prop),
    required: required.has(name),
    description: firstSentence(String(flattenSchema(spec, prop).description ?? "")),
  }));
}

/** Summarize an operation's request body, preferring its JSON content. */
function parseRequestBody(spec: Schema, requestBody: unknown): RequestBodyInfo | undefined {
  const body = resolveRef(spec, requestBody);
  const content = (body.content ?? {}) as Record<string, { schema?: unknown }>;
  const contentType = "application/json" in content ? "application/json" : Object.keys(content)[0];
  if (!contentType) return undefined;

  const schema = flattenSchema(spec, content[contentType]?.schema);
  const isArray = hasType(schema, "array");
  const fieldsSchema = isArray ? flattenSchema(spec, schema.items) : schema;
  return {
    contentType,
    required: body.required === true,
    type: isArray ? `array of ${formatType(spec, schema.items)}` : formatType(spec, schema),
    fields: bodyFields(spec, fieldsSchema),
  };
}

/** Parse an OpenAPI YAML string into a Catalog. Pure function, no I/O. */
export function parseSpec(yamlText: string, fetchedAt = Date.now()): Catalog {
  const spec = parseYaml(yamlText);
  const endpoints: EndpointInfo[] = [];

  for (const [path, pathItem] of Object.entries(spec.paths ?? {})) {
    const pathObj = pathItem as Record<string, unknown>;

    for (const method of HTTP_METHODS) {
      const operation = pathObj[method];
      if (!operation || typeof operation !== "object") continue;

      const op = operation as Record<string, unknown>;
      const tag = ((op.tags as string[]) ?? ["Other"])[0] ?? "Other";

      // Merge path-level and operation-level parameters
      const allParams = [
        ...((pathObj.parameters as unknown[]) ?? []),
        ...((op.parameters as unknown[]) ?? []),
      ];
      const pathParams: PathParam[] = allParams
        .filter((p: any) => p.in === "path")
        .map((p: any) => ({ name: p.name, description: p.description ?? "" }));

      endpoints.push({
        method: method.toUpperCase(),
        path,
        summary: (op.summary as string) ?? "",
        tag,
        operationId: (op.operationId as string) ?? "",
        pathParams,
        hasRequestBody: !!op.requestBody,
        requestBody: parseRequestBody(spec, op.requestBody),
      });
    }
  }

  const tags = [...new Set(endpoints.map((e) => e.tag))].sort();
  return { endpoints, tags, fetchedAt, format: CATALOG_FORMAT };
}

// ── Loading ────────────────────────────────────────────────────────────────

/**
 * The Backend API catalog, or the Platform API one with `platform`, from
 * the cache while it is fresh. A failed refresh falls back to a stale cache.
 */
export const loadCatalog = Effect.fn("api.loadCatalog")(function* (
  options: { platform?: boolean } = {},
) {
  const platform = options.platform ?? false;
  const path = cacheFilePath(platform);
  const now = yield* Clock.currentTimeMillis;

  // Check cache
  const cached = yield* readCache(path);
  if (cached && cached.format === CATALOG_FORMAT && now - cached.fetchedAt < CACHE_TTL_MS) {
    return cached;
  }

  // Fetch spec
  const url = platform ? OPENAPI_SPEC_URLS.platform : OPENAPI_SPEC_URLS.bapi;
  const client = (yield* ClerkHttpClient).client("api-catalog");
  const fetchSpec = Effect.gen(function* () {
    const response = yield* client.execute(HttpClientRequest.get(url));
    if (!isOkStatus(response)) {
      return yield* Effect.fail(new Error(`HTTP ${response.status}`));
    }
    const yamlText = yield* response.text;
    const parsed = yield* Effect.try({ try: () => parseSpec(yamlText, now), catch: (e) => e });
    yield* writeCache(path, parsed);
    return parsed;
  });

  return yield* (yield* Output).withSpinner("Fetching API catalog...", fetchSpec).pipe(
    Effect.catch((error) => {
      // Fall back to stale cache
      if (cached) {
        return Effect.as(
          Log.use((log) => log.warn("Unable to refresh API catalog, using cached version")),
          cached,
        );
      }
      return Effect.fail(new ApiCatalogError({ url, detail: errorMessage(error) }));
    }),
  );
});

// ── Querying ───────────────────────────────────────────────────────────────

export function filterEndpoints(catalog: Catalog, keyword?: string): EndpointInfo[] {
  if (!keyword) return catalog.endpoints;

  const lower = keyword.toLowerCase();
  return catalog.endpoints.filter(
    (e) =>
      e.path.toLowerCase().includes(lower) ||
      e.summary.toLowerCase().includes(lower) ||
      e.tag.toLowerCase().includes(lower) ||
      e.operationId.toLowerCase().includes(lower),
  );
}

export function endpointsByTag(catalog: Catalog): Map<string, EndpointInfo[]> {
  const map = new Map<string, EndpointInfo[]>();
  for (const tag of catalog.tags) {
    map.set(tag, []);
  }
  for (const endpoint of catalog.endpoints) {
    const list = map.get(endpoint.tag);
    if (list) {
      list.push(endpoint);
    } else {
      map.set(endpoint.tag, [endpoint]);
    }
  }
  return map;
}
