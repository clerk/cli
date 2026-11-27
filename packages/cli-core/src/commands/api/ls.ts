/**
 * `clerk api ls [filter]` — list available API endpoints. A filter that is an
 * endpoint path (`/users`) also prints the request body fields of the
 * endpoints at exactly that path.
 */

import { Effect } from "effect";
import { Log } from "../../lib/log.ts";
import { loadCatalog, filterEndpoints, type EndpointInfo } from "./catalog.ts";

/**
 * `clerk api ls` as an Effect program.
 */
export const apiLsProgram = Effect.fn("api.ls")(function* (
  filter: string | undefined,
  options: { platform?: boolean },
) {
  const log = yield* Log;
  const catalog = yield* loadCatalog({ platform: options.platform });
  const path = filter?.startsWith("/") ? normalizeCatalogPath(filter) : undefined;
  const endpoints = filterEndpoints(catalog, path ?? filter);

  if (endpoints.length === 0) {
    return yield* log.info(
      filter
        ? `No endpoints matching "${filter}". Try a broader search term.`
        : "No endpoints found.",
    );
  }

  for (const line of formatTable(endpoints, path)) yield* log.data(line);

  const label = filter
    ? `${endpoints.length} endpoint${endpoints.length === 1 ? "" : "s"} matching "${filter}"`
    : `${endpoints.length} endpoint${endpoints.length === 1 ? "" : "s"}`;
  yield* log.info(`\n${label}`);
});

/**
 * Catalog paths carry no `/v1` prefix, while request paths may (see
 * `normalizeBapiPath`), so drop it along with a trailing slash.
 */
function normalizeCatalogPath(path: string): string {
  const stripped = path.replace(/^\/v1(?=\/|$)/, "").replace(/(.)\/+$/, "$1");
  return stripped || "/";
}

const METHOD_WIDTH = 8;

function formatTable(endpoints: EndpointInfo[], detailPath: string | undefined): string[] {
  const pathWidth = Math.min(Math.max(...endpoints.map((e) => e.path.length)) + 2, 50);

  return endpoints.flatMap((ep) => {
    const method = ep.method.padEnd(METHOD_WIDTH);
    // padEnd is a no-op once the path meets/exceeds pathWidth, so guarantee a
    // separator for over-long paths instead of gluing the summary onto them.
    const path = ep.path.length >= pathWidth ? `${ep.path}  ` : ep.path.padEnd(pathWidth);
    const row = `${method}${path}${ep.summary}`;
    return ep.path === detailPath ? [row, ...formatRequestBody(ep)] : [row];
  });
}

function formatRequestBody(ep: EndpointInfo): string[] {
  const body = ep.requestBody;
  if (!body) return [];

  const indent = " ".repeat(METHOD_WIDTH);
  const details = [body.contentType];
  if (body.type !== "object") details.push(body.type);
  if (body.required) details.push("required");
  const heading = `${indent}Body (${details.join(", ")}):`;
  if (body.fields.length === 0) return [heading, `${indent}  (no fields)`];

  const nameWidth = Math.max(...body.fields.map((f) => f.name.length)) + 2;
  const typeWidth = Math.max(...body.fields.map((f) => f.type.length)) + 2;
  return [
    heading,
    ...body.fields.map((field) => {
      const columns = [
        field.name.padEnd(nameWidth),
        field.type.padEnd(typeWidth),
        (field.required ? "required" : "").padEnd(10),
        field.description,
      ];
      return `${indent}  ${columns.join("")}`.trimEnd();
    }),
  ];
}
