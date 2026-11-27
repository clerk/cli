import type { Program } from "../../cli-program.ts";
import { getAuthToken } from "../../lib/plapi.ts";
import { getBapiBaseUrl, getPlapiBaseUrl } from "../../lib/environment.ts";
import { normalizeBapiPath, resolveBapiSecretKey } from "../../lib/bapi-command.ts";
import { type ApiResponse } from "../../lib/fetch.ts";
import { bapiRequest } from "../../lib/bapi.ts";
import { fapiRequest } from "../../lib/fapi.ts";
import { resolveFapiHost } from "./fapi.ts";
import { ApiError, ERROR_CODE, throwUsageError, throwUserAbort } from "../../lib/errors.ts";
import { declareSoftExitError } from "../../lib/telemetry.ts";
import { validateJsonBody } from "../../lib/json-body.ts";
import { isHuman } from "../../startup/mode.ts";
import { confirm } from "../../lib/prompts.ts";
import { withSpinner, intro, outro, pausedOutro } from "../../lib/spinner.ts";
import { closeStatusForError } from "../../lib/signals.ts";
import { isInsideGutter, log } from "../../lib/log.ts";

export interface ApiOptions {
  method?: string;
  data?: string;
  file?: string;
  include?: boolean;
  app?: string;
  secretKey?: string;
  instance?: string;
  platform?: boolean;
  fapi?: boolean;
  dryRun?: boolean;
  yes?: boolean;
}

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

type RunRequest = (req: { method: string; path: string; body?: string }) => Promise<ApiResponse>;

/** Validate fapi flag combinations and emit warnings for ignored flags. */
function validateFapiOptions(options: ApiOptions): void {
  if (options.platform) {
    throwUsageError("--fapi and --platform cannot be combined.", undefined, ERROR_CODE.USAGE_ERROR);
  }
  if (options.secretKey) {
    log.warn("--secret-key is ignored when --fapi is set.");
  }
}

/** Resolve the API surface (base URL + request executor) from the flags. */
async function resolveApiTarget(
  options: ApiOptions,
): Promise<{ baseUrl: string; runRequest: RunRequest }> {
  if (options.fapi) {
    const fapiHost = await resolveFapiHost(options);
    const baseUrl = `https://${fapiHost}`;
    return { baseUrl, runRequest: async (req) => fapiRequest({ ...req, fapiHost }) };
  }

  if (options.platform) {
    const secretKey = await getAuthToken();
    const baseUrl = getPlapiBaseUrl();
    return { baseUrl, runRequest: async (req) => bapiRequest({ ...req, secretKey, baseUrl }) };
  }

  const secretKey = await resolveBapiSecretKey(options);
  const baseUrl = getBapiBaseUrl();
  return { baseUrl, runRequest: async (req) => bapiRequest({ ...req, secretKey, baseUrl }) };
}

/**
 * `userSuppliedPath` says who wrote the request path, for telemetry's 404
 * classification. The default is the command line, so the person; a caller
 * that builds its own path passes false.
 */
export async function api(
  endpoint: string | undefined,
  filter: string | undefined,
  options: ApiOptions,
  { userSuppliedPath = true }: { userSuppliedPath?: boolean } = {},
): Promise<void> {
  const nested = isInsideGutter();
  if (!nested) intro("Calling Clerk API");
  let closeStatus: "success" | "failed" | "paused" | undefined;

  try {
    // Route: no args → interactive builder
    if (!endpoint) {
      const { apiInteractive } = await import("./interactive.ts");
      await apiInteractive(options);
      return;
    }

    // Route: "ls" → list endpoints
    if (endpoint === "ls") {
      const { apiLs } = await import("./ls.ts");
      await apiLs(filter, options);
      return;
    }

    // 1. Resolve the request body
    const body = await resolveBody(options, endpoint);

    // 2. Determine HTTP method
    const method = (options.method ?? (body ? "POST" : "GET")).toUpperCase();

    // 3. Dry run — for --fapi, skip host resolution to avoid a real Platform API round-trip
    if (options.dryRun) {
      if (options.fapi) {
        validateFapiOptions(options);
        log.info(`[dry-run] ${method} <fapi-host>${normalizeBapiPath(endpoint)}`);
      } else {
        const { baseUrl } = await resolveApiTarget(options);
        log.info(`[dry-run] ${method} ${baseUrl}${normalizeBapiPath(endpoint)}`);
      }
      if (body) {
        prettyPrint(body);
      }
      return;
    }

    // 4. Resolve the request target (base URL + executor)
    if (options.fapi) {
      validateFapiOptions(options);
    }
    const { runRequest } = await resolveApiTarget(options);

    // 5. Confirmation for mutating methods
    if (MUTATING_METHODS.has(method) && isHuman() && !options.yes) {
      log.info(`\nAbout to ${method} ${endpoint}`);
      if (body) {
        prettyPrintToStderr(body);
      }
      const ok = await confirm({ message: "Proceed?" });
      if (!ok) {
        throwUserAbort();
      }
    }

    // 6. Execute request
    try {
      const response = await withSpinner("Executing request...", async () =>
        runRequest({ method, path: endpoint, body: body ?? undefined }),
      );

      if (options.include) {
        printHeaders(response.status, response.headers);
      }
      printBody(response.body);
      closeStatus = "success";
    } catch (error) {
      // Handle API errors locally to print the raw response body to stdout
      // (for piping), rather than propagating to the global error handler.
      if (error instanceof ApiError) {
        if (options.include && error.headers) {
          printHeaders(error.status, error.headers);
        }
        prettyPrint(error.body);
        // A 404 can mean either "no such endpoint" or "endpoint exists, resource
        // doesn't", so the wording stays conditional. A parsed Clerk error code is
        // evidence the request reached the API and was rejected semantically, so we
        // skip the hint there to keep it off the common resource-not-found path —
        // a heuristic, not a guarantee. FAPI has no endpoint catalog to search.
        if (error.status === 404 && error.code === null && !options.fapi) {
          const scope = options.platform ? " --platform" : "";
          log.info(`If the endpoint path was a guess, search with: clerk api ls <keyword>${scope}`);
        }
        // Handled here, so telemetry never sees the throw it would classify.
        declareSoftExitError(error, { userSuppliedPath });
        process.exitCode = 1;
        closeStatus = "failed";
        return;
      }
      throw error;
    }
  } catch (error) {
    closeStatus = closeStatusForError(error);
    throw error;
  } finally {
    if (!nested) {
      if (closeStatus === "paused") {
        pausedOutro();
      } else if (closeStatus === "failed") {
        await outro("Failed");
      } else {
        await outro();
      }
    }
  }
}

/**
 * Resolve the request body from `-d`, `--file`, or piped stdin, and parse-check
 * it before it can reach the API. The request's targeting flags ride along only
 * so the error's suggested command hits the same endpoint; the secret key is
 * deliberately not among them, since the suggestion is printed.
 */
async function resolveBody(options: ApiOptions, endpoint: string): Promise<string | null> {
  const request = {
    endpoint,
    method: options.method,
    fapi: options.fapi,
    platform: options.platform,
    app: options.app,
    instance: options.instance,
  };

  // Presence, not truthiness: an explicit `-d ""` is an empty body to reject,
  // not a request with no body.
  if (options.data !== undefined) {
    return validateJsonBody(options.data, { kind: "data" }, request);
  }

  if (options.file) {
    const file = Bun.file(options.file);
    if (!(await file.exists())) {
      throwUsageError(`File not found: ${options.file}`, undefined, ERROR_CODE.FILE_NOT_FOUND);
    }
    return validateJsonBody(await file.text(), { kind: "file", path: options.file }, request);
  }

  // Read from stdin if piped. A non-TTY stdin is not proof of a pipe — CI
  // jobs, cron, and `< /dev/null` look the same and yield nothing — so nothing
  // (or only whitespace) on stdin means no body rather than an empty one. What
  // does arrive is forwarded untrimmed, like a --file body.
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.from(chunk));
    }
    const text = Buffer.concat(chunks).toString("utf-8");
    if (text.trim()) return validateJsonBody(text, { kind: "stdin" }, request);
  }

  return null;
}

function printHeaders(status: number, headers: Headers): void {
  log.raw(`HTTP ${status}`);
  headers.forEach((value, key) => {
    log.raw(`${key}: ${value}`);
  });
  log.blank();
}

function printBody(body: unknown): void {
  if (typeof body === "string") {
    log.data(body);
  } else {
    log.data(JSON.stringify(body, null, 2));
  }
}

/** Pretty-print a string as JSON to stdout if possible, otherwise print raw. */
function prettyPrint(text: string): void {
  try {
    log.data(JSON.stringify(JSON.parse(text), null, 2));
  } catch {
    log.data(text);
  }
}

/** Pretty-print a string as JSON to stderr if possible, otherwise print raw. */
function prettyPrintToStderr(text: string): void {
  try {
    log.raw(JSON.stringify(JSON.parse(text), null, 2));
  } catch {
    log.raw(text);
  }
}

export function registerApi(program: Program): void {
  program
    .command("api")
    .summary("Call any Clerk API endpoint (200+; `clerk api ls` to browse)")
    .description(
      "Call any endpoint in the Clerk API directly.\n\n" +
        "The other commands cover common operations. This one reaches everything " +
        "else — invitations and waitlist entries, billing subscriptions and credits, " +
        "organization roles and permissions, enterprise SSO connections.",
    )
    .argument(
      "[endpoint]",
      "API endpoint path, 'ls' to list endpoints, or omit for interactive mode",
    )
    .argument(
      "[filter]",
      "Filter keyword, or an endpoint path to also show its request body fields (used with 'ls')",
    )
    .option("-X, --method <method>", "HTTP method (default: GET, or POST if body provided)")
    .option("-d, --data <json>", "JSON request body")
    .option("--file <path>", "Read request body from a file")
    .option("--include", "Show response headers")
    .option("--app <id>", "Application ID to target when resolving keys")
    .option("--secret-key <key>", "Override the secret key")
    .option("--instance <id>", "Instance to target (dev, prod, or instance ID)")
    .option(
      "--platform",
      "Use the Platform API (applications and instances) instead of the Backend API; has its own endpoint list",
    )
    .option(
      "--fapi",
      "Use the instance's public Frontend API (unauthenticated endpoints only; host derived from the publishable key)",
    )
    .option("--dry-run", "Show the request without executing it")
    .option("--yes", "Skip confirmation for mutating requests")
    .setExamples([
      { command: "clerk api ls", description: "List Backend API endpoints" },
      { command: "clerk api ls users", description: 'List Backend API endpoints matching "users"' },
      {
        command: "clerk api ls /users",
        description: "List the endpoints at /users with their request body fields",
      },
      {
        command: "clerk api ls --platform",
        description: "List Platform API endpoints (applications, instances)",
      },
      { command: "clerk api /users", description: "GET /v1/users" },
      {
        command: 'clerk api /users -d \'{"first_name":"Alice"}\'',
        description: "POST with a JSON body",
      },
      {
        command: "clerk api /users --file body.json",
        description:
          "POST a body from a file — no shell quoting, so it works the same in PowerShell and cmd.exe",
      },
      {
        command: "clerk api --fapi /environment --app <id> --instance dev",
        description: "GET the public FAPI environment payload",
      },
    ])
    // Wrapped because Commander passes the Command itself as a fourth argument,
    // which must not land in `api`'s caller options.
    .action(async (endpoint, filter, options) => api(endpoint, filter, options));
}
