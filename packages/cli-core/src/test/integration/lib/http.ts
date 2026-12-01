/**
 * HTTP for the integration harness: route-based responses, custom handlers,
 * and a request log under a single `http` namespace.
 *
 * The harness hands {@link http.fetch} to the integration platform's HTTP
 * client, so Effect commands reach it through their layer. Only the
 * Effect-free startup code (the telemetry send and the update check), which
 * calls the global `fetch`, needs the harness to stub that global as well.
 */

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

let currentRoutePatterns: string[] = [];
const matchedRoutes = new Set<string>();
let installed: Fetch = async () => {
  throw new Error("http.fetch called before the integration harness reset it");
};

/**
 * Assert that every route from the current (or just-replaced) mock was
 * matched at least once. Resets tracking state after assertion.
 *
 * Empty route sets (from `http.mock()` with no args) are exempt since
 * they act as "no fetches allowed" guards, not route expectations.
 */
function assertRoutesConsumed() {
  if (currentRoutePatterns.length === 0) return;

  const unmatched = currentRoutePatterns.filter((p) => !matchedRoutes.has(p));
  currentRoutePatterns = [];
  matchedRoutes.clear();

  if (unmatched.length > 0) {
    throw new Error(
      `${unmatched.length} fetch route(s) were registered but never matched: ` +
        `${unmatched.map((p) => `"${p}"`).join(", ")}. ` +
        `Remove unused routes or verify the command makes the expected requests.`,
    );
  }
}

function recordRequest(input: string | URL | Request, init?: RequestInit) {
  const url = input.toString();
  const method = init?.method ?? "GET";
  const body = (init?.body as string) ?? null;
  http.requests.push({ method, url, body });
  return { url, method, body };
}

/**
 * Unified HTTP namespace. Co-locates request logging, route-based
 * responses, and custom handlers.
 *
 * - **`http.requests`** — logged requests from the current phase.
 * - **`http.mock(routes)`** — answer requests from a route map.
 * - **`http.stub(fn)`** — answer requests with a custom handler.
 * - **`http.handler`** — the handler answering now, to delegate to from a stub.
 * - **`http.fetch`** — what every request the command makes goes through.
 * - **`http.reset()`** — clear state and install a guard (the harness calls it).
 * - **`http.assertRoutesConsumed()`** — assert all routes were hit (the harness calls it).
 */
export const http = {
  requests: [] as Array<{ method: string; url: string; body: string | null }>,

  /**
   * Answer requests from a route map. Clears {@link http.requests} first.
   *
   * Routes are matched by substring — if the request URL contains the route key,
   * the corresponding value is returned as a JSON response with status 200.
   * Unmatched requests throw an error to catch missing route mocks.
   *
   * When called with no arguments (or an empty map), every request throws —
   * this is the default installed by {@link http.reset} to catch unmocked calls.
   */
  mock(routes: Record<string, unknown> = {}) {
    assertRoutesConsumed();
    http.requests.length = 0;
    matchedRoutes.clear();
    currentRoutePatterns = Object.keys(routes);
    const sortedRoutes = Object.entries(routes).sort((a, b) => b[0].length - a[0].length);
    installed = async (input, init) => {
      const { url, method } = recordRequest(input, init);

      for (const [pattern, response] of sortedRoutes) {
        if (url.includes(pattern)) {
          matchedRoutes.add(pattern);
          return new Response(JSON.stringify(response), { status: 200 });
        }
      }
      throw new Error(
        `Unmocked fetch route: ${method} ${url}. ` + `Add a matching route pattern to http.mock().`,
      );
    };
  },

  /**
   * Answer requests with a custom handler, logging each one.
   * Clears {@link http.requests} and route tracking state first.
   *
   * The callback receives the resolved URL string and the original `RequestInit`.
   */
  stub(fn: (url: string, init?: RequestInit) => Promise<Response>) {
    assertRoutesConsumed();
    http.requests.length = 0;
    matchedRoutes.clear();
    currentRoutePatterns = [];
    installed = async (input, init) => {
      const { url } = recordRequest(input, init);
      return fn(url, init);
    };
  },

  /**
   * The handler answering requests now. A stub that changes a few responses
   * captures it before calling {@link http.stub} and delegates the rest.
   */
  get handler(): Fetch {
    return installed;
  },

  /** Answers a request with whichever handler is installed when it is made. */
  fetch: ((input, init) => installed(input, init)) as Fetch,

  /**
   * Reset state and install a guard that throws on any unmocked request.
   */
  reset() {
    http.requests.length = 0;
    currentRoutePatterns = [];
    matchedRoutes.clear();
    http.mock();
  },

  /**
   * Assert that all registered routes from the current mock phase were consumed.
   */
  assertRoutesConsumed,
};
