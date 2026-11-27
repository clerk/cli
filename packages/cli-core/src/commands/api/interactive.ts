/**
 * Interactive API request builder for `clerk api` (no args, human mode).
 */

import { Effect } from "effect";
import { UserAbortError } from "../../lib/errors.ts";
import { Log } from "../../lib/log.ts";
import { Prompts } from "../../lib/prompts.ts";
import { Mode } from "../../lib/mode.ts";
import { loadCatalog, endpointsByTag, type EndpointInfo } from "./catalog.ts";
import { type ApiOptions, type ApiOutcome, apiRequestProgram, prettyJson } from "./request.ts";

const AGENT_USAGE =
  "Interactive mode requires a TTY.\n\n" +
  "Usage:\n" +
  "  clerk api <endpoint>        Make an API request\n" +
  "  clerk api ls [filter]       List available endpoints\n" +
  "\nExample:\n" +
  "  clerk api /users\n" +
  "  clerk api ls users";

/**
 * The interactive request builder as an Effect program: pick an endpoint from
 * the catalog, fill its parameters and body, then send it.
 */
export const apiInteractiveProgram = Effect.fn("api.interactive")(function* (options: ApiOptions) {
  const log = yield* Log;
  if (!(yield* Mode).isHuman) {
    yield* log.info(AGENT_USAGE);
    return "success" as ApiOutcome;
  }
  const prompts = yield* Prompts;

  // 1. Load catalog and group by tag
  const catalog = yield* loadCatalog({ platform: options.platform });
  const grouped = endpointsByTag(catalog);

  // 2. Select category
  const tag = yield* prompts.select({
    message: "Select a category:",
    choices: catalog.tags.map((t) => ({
      name: `${t} (${grouped.get(t)!.length})`,
      value: t,
    })),
  });

  // 3. Select endpoint
  const endpoints = grouped.get(tag)!;
  const endpoint = yield* prompts.select<EndpointInfo>({
    message: "Select an endpoint:",
    choices: endpoints.map((e) => ({
      name: `${e.method.padEnd(7)} ${e.path.padEnd(40)} ${e.summary}`,
      value: e,
    })),
  });

  // 4. Fill path parameters
  let resolvedPath = endpoint.path;
  for (const param of endpoint.pathParams) {
    const value = yield* prompts.text({
      message: param.description ? `${param.name} (${param.description}):` : `${param.name}:`,
      validate: (v) => (v?.trim() ? undefined : `${param.name} is required`),
    });
    resolvedPath = resolvedPath.replace(`{${param.name}}`, value.trim());
  }

  // 5. Request body (if applicable)
  let body: string | undefined;
  if (endpoint.hasRequestBody) {
    const wantsBody = yield* prompts.confirm({
      message: "Provide a request body?",
      default: endpoint.method === "POST" || endpoint.method === "PUT",
    });

    if (wantsBody) {
      const bodyText = yield* prompts.editor({
        message: "Enter request body (JSON):",
        default: "{}",
        postfix: ".json",
        validate: (v) => {
          try {
            JSON.parse(v);
            return undefined;
          } catch {
            return "Invalid JSON";
          }
        },
      });
      body = bodyText.trim();
    }
  }

  // 6. Preview and confirm
  yield* log.info(`\n${endpoint.method} ${resolvedPath}`);
  if (body) yield* log.raw(prettyJson(body));

  if (!(yield* prompts.confirm({ message: "Execute this request?" }))) {
    return yield* new UserAbortError();
  }

  // 7. Delegate to the request program
  return yield* apiRequestProgram(
    resolvedPath,
    {
      ...options,
      method: endpoint.method,
      data: body,
      yes: true, // skip double-confirmation
    },
    // The endpoint is the catalog's, so a bare 404 is recorded as the CLI's.
    // A typed parameter goes into the route as typed, so a malformed value
    // (a slash, a dot segment) can be misfiled the same way; accepted as rare.
    { userSuppliedPath: false },
  );
});
