/**
 * A fake Clerk Platform and Backend API with named scenarios, over
 * {@link apiPlatform}: the real `ClerkHttpClient`, `Plapi`, and `Bapi` run on
 * it, and `platform.requests` records every request they send.
 */

import { apiPlatform, type ApiPlatformOptions } from "./api.ts";
import { jsonResponse, type RecordedRequest } from "./platform.ts";

/** Answers one request; `undefined` is a 404. */
export type Scenario = (request: RecordedRequest) => Response | undefined;

export interface ClerkApiError {
  readonly code: string;
  readonly message: string;
  readonly long_message?: string;
  readonly meta?: Record<string, unknown>;
}

const errors = (status: number, list: ReadonlyArray<ClerkApiError>, headers = {}) =>
  new Response(JSON.stringify({ errors: list, clerk_trace_id: "trace_1" }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

export const scenarios = {
  ok:
    (body: unknown): Scenario =>
    () =>
      jsonResponse(body),
  notFound: (): Scenario => () =>
    errors(404, [{ code: "resource_not_found", message: "not found" }]),
  validation:
    (
      list: ReadonlyArray<ClerkApiError> = [
        { code: "form_param_invalid", message: "is invalid", meta: { param_name: "name" } },
      ],
    ): Scenario =>
    () =>
      errors(422, list),
  rateLimited:
    (retryAfter: number): Scenario =>
    () =>
      errors(429, [{ code: "too_many_requests", message: "Too many requests" }], {
        "retry-after": String(retryAfter),
      }),
  /** A 5xx with the HTML body a proxy answers, not the API's error envelope. */
  serverError:
    (status: number): Scenario =>
    () =>
      new Response("<html>upstream error</html>", {
        status,
        headers: { "content-type": "text/html" },
      }),
  nonJson2xx: (): Scenario => () =>
    new Response("<html>sign in to the wifi</html>", {
      status: 200,
      headers: { "content-type": "text/html" },
    }),
  /** The next page on each request to a path; the last page repeats. */
  paginated: (pages: ReadonlyArray<unknown>): Scenario => {
    const served = new Map<string, number>();
    return (request) => {
      const { pathname } = new URL(request.url);
      const index = served.get(pathname) ?? 0;
      served.set(pathname, index + 1);
      return jsonResponse(pages[Math.min(index, pages.length - 1)]);
    };
  },
};

/** Command options, or other arguments, given without type checking. */
export const unchecked = <T>(value: T) => value as never;

export const PLATFORM_KEY = "ak_test";
export const SECRET_KEY = "sk_test_fake";

/** {@link apiPlatform} answering every request with `scenario`, signed in with a Platform API key. */
export const fakeClerk = (scenario: Scenario, options: Omit<ApiPlatformOptions, "respond"> = {}) =>
  apiPlatform({
    ...options,
    env: { CLERK_PLATFORM_API_KEY: PLATFORM_KEY, ...options.env },
    respond: scenario,
  });
