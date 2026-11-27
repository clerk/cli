/**
 * `clerk api <endpoint>`: one request to the Backend, Platform, or Frontend
 * API, with the response printed as received.
 */

import { Effect, FileSystem, Stdio, Stream } from "effect";
import type { HttpClientError, HttpMethod } from "effect/http";
import { resolveBapiSecretKey } from "../../lib/bapi-command.ts";
import { Bapi } from "../../lib/bapi.ts";
import { Environment } from "../../lib/environment.ts";
import { ERROR_CODE, parseApiBody } from "../../startup/errors.ts";
import {
  type BapiRequestError,
  type FapiRequestError,
  InputFileError,
  type PlapiRequestError,
  UsageError,
  UserAbortError,
} from "../../lib/errors.ts";
import { Fapi } from "../../lib/fapi.ts";
import { normalizeApiPath, type PassthroughResponse } from "../../lib/fetch.ts";
import { checkJsonBody, type JsonBodyRequest, type JsonBodySource } from "../../lib/json-body.ts";
import { Log } from "../../lib/log.ts";
import { Plapi, type PlapiFailure } from "../../lib/plapi.ts";
import { answeredByYes, Prompts } from "../../lib/prompts.ts";
import { Telemetry } from "../../lib/telemetry.ts";
import { Output } from "../../lib/ui.ts";
import { Mode } from "../../lib/mode.ts";
import { resolveFapiHost } from "./fapi.ts";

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
  /** The directory to resolve the target from; defaults to the process's. */
  cwd?: string;
}

/**
 * How a request ended: `failed` when the API answered non-2xx, which the
 * command reports itself and exits 1 for.
 */
export type ApiOutcome = "success" | "failed";

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Sends one request to the resolved API, answering the whole response.
 */
type SendRequest = (
  method: HttpMethod.HttpMethod,
  path: string,
  body: string | undefined,
) => Effect.Effect<
  PassthroughResponse,
  PlapiFailure | BapiRequestError | FapiRequestError | HttpClientError.HttpClientError
>;

/** Validate fapi flag combinations and emit warnings for ignored flags. */
const validateFapiOptions = Effect.fn("api.validateFapiOptions")(function* (options: ApiOptions) {
  if (options.platform) {
    return yield* new UsageError({ message: "--fapi and --platform cannot be combined." });
  }
  if (options.secretKey) {
    yield* (yield* Log).warn("--secret-key is ignored when --fapi is set.");
  }
});

/** Resolve the API surface (base URL + request executor) from the flags. */
const resolveApiTarget = Effect.fn("api.resolveTarget")(function* (options: ApiOptions) {
  const cwd = options.cwd ?? process.cwd();

  if (options.fapi) {
    const fapiHost = yield* resolveFapiHost({ app: options.app, instance: options.instance, cwd });
    const fapi = yield* Fapi;
    return {
      baseUrl: `https://${fapiHost}`,
      send: ((method, path, body) => fapi.request({ method, path, fapiHost, body })) as SendRequest,
    };
  }

  const environment = yield* Environment;

  if (options.platform) {
    const plapi = yield* Plapi;
    return {
      baseUrl: environment.plapiBaseUrl,
      send: ((method, path, body) => plapi.passthrough(method, path, body)) as SendRequest,
    };
  }

  const secretKey = yield* resolveBapiSecretKey({
    app: options.app,
    instance: options.instance,
    secretKey: options.secretKey,
    cwd,
  });
  const bapi = yield* Bapi;
  return {
    baseUrl: environment.bapiBaseUrl,
    send: ((method, path, body) => bapi.passthrough(method, path, secretKey, body)) as SendRequest,
  };
});

/**
 * `raw`, or a usage error saying why it isn't JSON the API would accept.
 */
const checkedBody = (raw: string, source: JsonBodySource, request: JsonBodyRequest) => {
  const rejection = checkJsonBody(raw, source, request);
  return rejection ? Effect.fail(new UsageError(rejection)) : Effect.succeed(raw);
};

/**
 * Resolve the request body from `-d`, `--file`, or piped stdin, and parse-check
 * it before it can reach the API. The request's targeting flags ride along only
 * so the error's suggested command hits the same endpoint; the secret key is
 * deliberately not among them, since the suggestion is printed.
 */
const resolveBody = Effect.fn("api.resolveBody")(function* (options: ApiOptions, endpoint: string) {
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
    return yield* checkedBody(options.data, { kind: "data" }, request);
  }

  if (options.file) {
    const path = options.file;
    const fs = yield* FileSystem.FileSystem;
    if (!(yield* fs.exists(path).pipe(Effect.orElseSucceed(() => false)))) {
      return yield* new UsageError({
        message: `File not found: ${path}`,
        code: ERROR_CODE.FILE_NOT_FOUND,
      });
    }
    const text = yield* fs
      .readFileString(path)
      .pipe(Effect.mapError((cause) => new InputFileError({ path, cause })));
    return yield* checkedBody(text, { kind: "file", path }, request);
  }

  // Read from stdin if piped. A non-TTY stdin is not proof of a pipe — CI
  // jobs, cron, and `< /dev/null` look the same and yield nothing — so nothing
  // (or only whitespace) on stdin means no body rather than an empty one. What
  // does arrive is forwarded untrimmed, like a --file body.
  if (!(yield* Prompts).stdinIsTerminal) {
    const stdio = yield* Stdio.Stdio;
    const text = yield* Stream.mkString(Stream.decodeText(stdio.stdin)).pipe(Effect.orDie);
    if (text.trim()) return yield* checkedBody(text, { kind: "stdin" }, request);
  }

  return undefined;
});

/** `text` pretty-printed if it is JSON, otherwise as is. */
export function prettyJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

const printHeaders = Effect.fn("api.printHeaders")(function* (
  status: number,
  headers: Readonly<Record<string, string>>,
) {
  const log = yield* Log;
  yield* log.raw(`HTTP ${status}`);
  const lines: string[] = [];
  new Headers(headers).forEach((value, key) => {
    lines.push(`${key}: ${value}`);
  });
  for (const line of lines) yield* log.raw(line);
  yield* log.blank;
});

/**
 * Print a non-2xx response as the API sent it and fail the run without
 * failing the program.
 */
const reportFailure = Effect.fn("api.reportFailure")(function* (
  error: BapiRequestError | PlapiRequestError | FapiRequestError,
  options: ApiOptions,
  userSuppliedPath: boolean,
) {
  const log = yield* Log;
  if (options.include && error.headers) yield* printHeaders(error.status, error.headers);
  yield* log.data(prettyJson(error.body));
  // A 404 can mean either "no such endpoint" or "endpoint exists, resource
  // doesn't", so the wording stays conditional. A parsed Clerk error code is
  // evidence the request reached the API and was rejected semantically, so we
  // skip the hint there to keep it off the common resource-not-found path —
  // a heuristic, not a guarantee. FAPI has no endpoint catalog to search.
  if (
    error.status === 404 &&
    parseApiBody(error.status, error.body).code === null &&
    !options.fapi
  ) {
    const scope = options.platform ? " --platform" : "";
    yield* log.info(
      `If the endpoint path was a guess, search with: clerk api ls <keyword>${scope}`,
    );
  }
  // Handled here, so telemetry never sees the throw it would classify.
  yield* (yield* Telemetry).softFail(error, { userSuppliedPath });
  return "failed" as ApiOutcome;
});

/**
 * `clerk api <endpoint>` as an Effect program. `userSuppliedPath` says who
 * wrote the request path, for telemetry's 404 classification. The default is
 * the command line, so the person; a caller that builds its own path passes
 * false.
 */
export const apiRequestProgram = Effect.fn("api.request")(function* (
  endpoint: string,
  options: ApiOptions,
  { userSuppliedPath = true }: { userSuppliedPath?: boolean } = {},
) {
  const log = yield* Log;

  // 1. Resolve the request body
  const body = yield* resolveBody(options, endpoint);

  // 2. Determine HTTP method. Any token is forwarded as given (upper-cased),
  // not only the methods Effect's `HttpMethod` names: `-X PROPFIND` is sent.
  const method = (options.method ?? (body ? "POST" : "GET")).toUpperCase() as HttpMethod.HttpMethod;

  // 3. Dry run — for --fapi, skip host resolution to avoid a real Platform API round-trip
  if (options.dryRun) {
    if (options.fapi) {
      yield* validateFapiOptions(options);
      yield* log.info(`[dry-run] ${method} <fapi-host>${normalizeApiPath(endpoint)}`);
    } else {
      const { baseUrl } = yield* resolveApiTarget(options);
      yield* log.info(`[dry-run] ${method} ${baseUrl}${normalizeApiPath(endpoint)}`);
    }
    if (body) yield* log.data(prettyJson(body));
    return "success" as ApiOutcome;
  }

  // 4. Resolve the request target (base URL + executor)
  if (options.fapi) yield* validateFapiOptions(options);
  const { send } = yield* resolveApiTarget(options);

  // 5. Confirmation for mutating methods
  if (MUTATING_METHODS.has(method)) {
    // Agent mode proceeds without asking, as `--yes` does.
    const answered = options.yes || (yield* Mode).isAgent;
    if (!answered) {
      yield* log.info(`\nAbout to ${method} ${endpoint}`);
      if (body) yield* log.raw(prettyJson(body));
    }
    const proceed = yield* (yield* Prompts).confirm({
      message: "Proceed?",
      answeredBy: answeredByYes(answered),
    });
    if (!proceed) return yield* new UserAbortError();
  }

  // 6. Execute request. A non-2xx response is printed here, the raw body on
  // stdout for piping, rather than propagated to the global error handler.
  return yield* (yield* Output)
    .withSpinner("Executing request...", send(method, endpoint, body))
    .pipe(
      Effect.flatMap((response) =>
        Effect.gen(function* () {
          if (options.include) yield* printHeaders(response.status, response.headers);
          yield* log.data(
            typeof response.body === "string"
              ? response.body
              : JSON.stringify(response.body, null, 2),
          );
          return "success" as ApiOutcome;
        }),
      ),
      Effect.catchTags({
        BapiRequestError: (error) => reportFailure(error, options, userSuppliedPath),
        PlapiRequestError: (error) => reportFailure(error, options, userSuppliedPath),
        FapiRequestError: (error) => reportFailure(error, options, userSuppliedPath),
      }),
    );
});
