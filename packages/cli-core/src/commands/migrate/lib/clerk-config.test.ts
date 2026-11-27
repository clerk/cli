import { afterEach, describe, expect, test } from "bun:test";
import { Exit } from "effect";
import type { UserSettingsJSON } from "../../../lib/fapi.ts";
import { _resetMode } from "../../../startup/mode.ts";
import { fakePlatform, jsonResponse, type RecordedRequest } from "../../../test/lib/platform.ts";
import { useCaptureLog } from "../../../test/lib/stubs.ts";
import { driveEffect } from "../test-helpers.ts";
import { enabledSocialProviders, fetchInstanceSettings, fetchUserCount } from "./clerk-config.ts";

const BAPI_URL = "https://api.clerk.test";

const USER_SETTINGS = {
  attributes: { email_address: { enabled: true, required: true } },
} as unknown as UserSettingsJSON;

const rateLimited = () =>
  new Response(JSON.stringify({ errors: [{ code: "too_many_requests", message: "slow" }] }), {
    status: 429,
    headers: { "Content-Type": "application/json", "Retry-After": "1" },
  });

afterEach(() => {
  _resetMode();
});

/** Routes the three hops: BAPI domains → FAPI dev browser → FAPI environment. */
const route =
  (domains: unknown) =>
  (request: RecordedRequest): Response | undefined => {
    if (request.url.includes("/v1/domains")) return jsonResponse({ data: domains });
    if (request.url.includes("/v1/dev_browser")) return jsonResponse({ token: "jwt" });
    if (request.url.includes("/v1/environment")) {
      return jsonResponse({ user_settings: USER_SETTINGS });
    }
    return undefined;
  };

const settingsFor = async (
  secretKey: string,
  respond: (request: RecordedRequest) => Response | undefined,
) => {
  const platform = fakePlatform({ env: { CLERK_BACKEND_API_URL: BAPI_URL }, respond });
  const exit = await driveEffect(fetchInstanceSettings(secretKey), platform.layer);
  return { exit, urls: platform.requests.map((request) => request.url) };
};

describe("fetchInstanceSettings", () => {
  useCaptureLog();

  test("reads settings off the primary domain's Frontend API", async () => {
    const { exit, urls } = await settingsFor(
      "sk_test_abc",
      route([{ is_satellite: false, frontend_api_url: "https://clerk.example.com" }]),
    );

    expect(exit).toEqual(Exit.succeed(USER_SETTINGS));
    expect(urls.some((url) => url.includes("clerk.example.com/v1/dev_browser"))).toBe(true);
    expect(urls.some((url) => url.includes("clerk.example.com/v1/environment"))).toBe(true);
  });

  test("prefers the primary domain over a satellite", async () => {
    const { urls } = await settingsFor(
      "sk_test_abc",
      route([
        { is_satellite: true, frontend_api_url: "https://satellite.example.com" },
        { is_satellite: false, frontend_api_url: "https://clerk.example.com" },
      ]),
    );

    // Compared as a parsed hostname rather than a substring: the satellite's
    // domain can appear anywhere in a URL — in a path or a query parameter —
    // so `includes` would pass a request that never went near that host, and
    // fail one that did.
    expect(urls.every((url) => new URL(url).hostname !== "satellite.example.com")).toBe(true);
  });

  test("skips the dev browser bootstrap for a production key", async () => {
    const { exit, urls } = await settingsFor(
      "sk_live_abc",
      route([{ is_satellite: false, frontend_api_url: "https://clerk.example.com" }]),
    );

    expect(exit).toEqual(Exit.succeed(USER_SETTINGS));
    expect(urls.some((url) => url.includes("/v1/dev_browser"))).toBe(false);
  });

  // A missing settings read lets the checks pass users the instance refuses.
  test("retries a rate-limited domains lookup", async () => {
    const routed = route([{ is_satellite: false, frontend_api_url: "https://clerk.example.com" }]);
    let domainCalls = 0;
    const { exit } = await settingsFor("sk_test_abc", (request) =>
      request.url.includes("/v1/domains") && ++domainCalls === 1 ? rateLimited() : routed(request),
    );

    expect(exit).toEqual(Exit.succeed(USER_SETTINGS));
    expect(domainCalls).toBe(2);
  });

  // `null` means "unknown", so callers degrade rather than treating a failed
  // lookup as "nothing is enabled".
  test("returns null when no domain names a Frontend API URL", async () => {
    const { exit } = await settingsFor("sk_test_abc", route([{ is_satellite: false }]));
    expect(exit).toEqual(Exit.succeed(null));
  });

  test.each([
    ["a null domain", [null]],
    ["a Frontend API URL that doesn't parse", [{ frontend_api_url: "not a url" }]],
  ])("returns null when the domains name %s", async (_, domains) => {
    const { exit, urls } = await settingsFor("sk_test_abc", route(domains));
    expect(exit).toEqual(Exit.succeed(null));
    expect(urls).toEqual([`${BAPI_URL}/v1/domains`]);
  });

  test("returns null when the domains lookup fails", async () => {
    const { exit } = await settingsFor("sk_test_abc", () => new Response("nope", { status: 401 }));
    expect(exit).toEqual(Exit.succeed(null));
  });
});

describe("fetchUserCount", () => {
  useCaptureLog();

  // A missing count checks a dev instance's quota as if it were empty.
  test("retries a rate-limited count", async () => {
    let calls = 0;
    const platform = fakePlatform({
      env: { CLERK_BACKEND_API_URL: BAPI_URL },
      respond: () =>
        ++calls === 1 ? rateLimited() : jsonResponse({ object: "total_count", total_count: 42 }),
    });

    const exit = await driveEffect(fetchUserCount("sk_test_abc"), platform.layer);

    expect(exit).toEqual(Exit.succeed(42));
    expect(calls).toBe(2);
  });

  test("returns null when the count cannot be read", async () => {
    const platform = fakePlatform({
      env: { CLERK_BACKEND_API_URL: BAPI_URL },
      respond: () => new Response("nope", { status: 500 }),
    });

    expect(await driveEffect(fetchUserCount("sk_test_abc"), platform.layer)).toEqual(
      Exit.succeed(null),
    );
  });
});

test("enabledSocialProviders counts the legacy Twitter strategy as X", () => {
  const enabled = enabledSocialProviders({
    social: { oauth_twitter: { enabled: true }, oauth_github: { enabled: false } },
  } as unknown as UserSettingsJSON);
  expect(enabled).toEqual(["oauth_twitter", "oauth_x"]);
});
