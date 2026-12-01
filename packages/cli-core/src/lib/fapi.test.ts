import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Exit } from "effect";
import { runCommand } from "../test/lib/effect.ts";
import {
  failureOf,
  fakePlatform,
  jsonResponse,
  type RecordedRequest,
} from "../test/lib/platform.ts";
import { ERROR_CODE } from "../startup/errors.ts";
import { FapiRequestError, FapiResponseError, InvalidKeyFormatError, toFailure } from "./errors.ts";
import { decodePublishableKey, Fapi } from "./fapi.ts";

const FAPI_HOST = "ideal-louse-61.clerk.accounts.dev";

function setup(respond?: (request: RecordedRequest) => Response | undefined) {
  const platform = fakePlatform({ respond });
  const run = <A, E>(program: (fapi: Fapi["Service"]) => Effect.Effect<A, E>) =>
    runCommand(Fapi.use(program), platform.layer, "human");
  return { run, requests: platform.requests };
}

describe("Fapi", () => {
  describe("bootstrapDevBrowser", () => {
    it.effect("POSTs to /v1/dev_browser and answers the token", () =>
      Effect.gen(function* () {
        const { run, requests } = setup(() => jsonResponse({ token: "jwt-abc" }));

        const exit = yield* run((fapi) => fapi.bootstrapDevBrowser(FAPI_HOST));

        expect(exit).toEqual(Exit.succeed("jwt-abc"));
        expect(requests).toHaveLength(1);
        expect(requests[0]!.method).toBe("POST");
        expect(requests[0]!.url).toBe(`https://${FAPI_HOST}/v1/dev_browser`);
        expect(requests[0]!.headers.authorization).toBeUndefined();
      }),
    );

    it.effect("fails with FapiResponseError when the body has no token", () =>
      Effect.gen(function* () {
        const { run } = setup(() => jsonResponse({}));

        const exit = yield* run((fapi) => fapi.bootstrapDevBrowser(FAPI_HOST));

        const error = failureOf(exit);
        expect(error).toBeInstanceOf(FapiResponseError);
        const legacy = toFailure(error);
        expect(legacy).toMatchObject({ kind: "cli", code: ERROR_CODE.FAPI_ERROR });
        expect(legacy.message).toBe("Dev browser response did not include a token.");
      }),
    );

    it.effect("fails with FapiResponseError when the body isn't JSON", () =>
      Effect.gen(function* () {
        const { run } = setup(() => new Response("<html>"));

        const exit = yield* run((fapi) => fapi.bootstrapDevBrowser(FAPI_HOST));

        expect(toFailure(failureOf(exit)).message).toBe(
          "FAPI returned non-JSON response from /v1/dev_browser.",
        );
      }),
    );
  });

  describe("userSettings", () => {
    const settings = { attributes: { email_address: { enabled: true, required: true } } };

    it.effect("GETs /v1/environment pinned to the clerk-js API version", () =>
      Effect.gen(function* () {
        const { run, requests } = setup(() => jsonResponse({ user_settings: settings }));

        const exit = yield* run((fapi) => fapi.userSettings(FAPI_HOST));

        expect(exit).toEqual(Exit.succeed(settings as never));
        const url = new URL(requests[0]!.url);
        expect(requests[0]!.method).toBe("GET");
        expect(url.origin + url.pathname).toBe(`https://${FAPI_HOST}/v1/environment`);
        expect(url.searchParams.get("_clerk_js_version")).toBe("6");
        expect(url.searchParams.has("__clerk_db_jwt")).toBe(false);
      }),
    );

    it.effect("passes the dev browser JWT", () =>
      Effect.gen(function* () {
        const { run, requests } = setup(() => jsonResponse({ user_settings: settings }));

        yield* run((fapi) => fapi.userSettings(FAPI_HOST, { jwt: "jwt-abc" }));

        expect(new URL(requests[0]!.url).searchParams.get("__clerk_db_jwt")).toBe("jwt-abc");
      }),
    );

    it.effect("fails with FapiResponseError when user_settings is missing", () =>
      Effect.gen(function* () {
        const { run } = setup(() => jsonResponse({}));

        const exit = yield* run((fapi) => fapi.userSettings(FAPI_HOST));

        expect(toFailure(failureOf(exit)).message).toBe(
          "FAPI environment response did not include user_settings.",
        );
      }),
    );
  });

  describe("failures", () => {
    it.effect("a non-ok status fails with FapiRequestError carrying the response headers", () =>
      Effect.gen(function* () {
        const { run } = setup(
          () =>
            new Response(JSON.stringify({ errors: [{ message: "slow down" }] }), {
              status: 429,
              headers: { "Retry-After": "7" },
            }),
        );

        const exit = yield* run((fapi) => fapi.userSettings(FAPI_HOST));

        const error = failureOf(exit);
        expect(error).toBeInstanceOf(FapiRequestError);
        const request = error as FapiRequestError;
        expect(request.status).toBe(429);
        expect(request.headers["retry-after"]).toBe("7");
        expect(request.url).toContain(`https://${FAPI_HOST}/v1/environment`);
      }),
    );

    it("reports FapiRequestError as an API error with its URL", () => {
      const legacy = toFailure(
        new FapiRequestError({
          status: 429,
          body: "{}",
          url: `https://${FAPI_HOST}/v1/environment`,
          headers: { "retry-after": "7" },
        }),
      );

      expect(legacy).toMatchObject({
        kind: "api",
        status: 429,
        url: `https://${FAPI_HOST}/v1/environment`,
      });
    });
  });

  describe("request", () => {
    it.effect("sends the request under /v1 with the clerk-js version and parses JSON", () =>
      Effect.gen(function* () {
        const { run, requests } = setup(() => jsonResponse({ ok: true }));

        const exit = yield* run((fapi) =>
          fapi.request({
            method: "POST",
            path: "client/sign_ins",
            fapiHost: FAPI_HOST,
            body: "{}",
          }),
        );

        expect(exit).toEqual(
          Exit.succeed({
            status: 200,
            headers: expect.objectContaining({ "content-type": "application/json" }),
            body: { ok: true },
            rawBody: '{"ok":true}',
          }),
        );
        const url = new URL(requests[0]!.url);
        expect(url.pathname).toBe("/v1/client/sign_ins");
        expect(url.searchParams.get("_clerk_js_version")).toBe("6");
        expect(requests[0]!.headers["content-type"]).toBe("application/json");
        expect(requests[0]!.body).toBe("{}");
      }),
    );

    it.effect("keeps a caller's clerk-js version and a non-JSON body as text", () =>
      Effect.gen(function* () {
        const { run, requests } = setup(() => new Response("plain"));

        const exit = yield* run((fapi) =>
          fapi.request({
            method: "GET",
            path: "/v1/environment?_clerk_js_version=5",
            fapiHost: FAPI_HOST,
          }),
        );

        expect(exit).toEqual(
          Exit.succeed({
            status: 200,
            headers: expect.any(Object),
            body: "plain",
            rawBody: "plain",
          }),
        );
        expect(new URL(requests[0]!.url).searchParams.getAll("_clerk_js_version")).toEqual(["5"]);
        expect(requests[0]!.headers["content-type"]).toBeUndefined();
      }),
    );
  });
});

describe("decodePublishableKey", () => {
  const decode = (pk: string) => Effect.exit(decodePublishableKey(pk));

  it.effect("decodes a development publishable key", () =>
    Effect.gen(function* () {
      // base64("ideal-louse-61.clerk.accounts.dev$") = "aWRlYWwtbG91c2UtNjEuY2xlcmsuYWNjb3VudHMuZGV2JA"
      expect(yield* decode("pk_test_aWRlYWwtbG91c2UtNjEuY2xlcmsuYWNjb3VudHMuZGV2JA")).toStrictEqual(
        Exit.succeed({
          fapiHost: "ideal-louse-61.clerk.accounts.dev",
          instanceType: "development",
        }),
      );
    }),
  );

  it.effect("decodes a production publishable key", () =>
    Effect.gen(function* () {
      // base64("clerk.example.com$") = "Y2xlcmsuZXhhbXBsZS5jb20k"
      expect(yield* decode("pk_live_Y2xlcmsuZXhhbXBsZS5jb20k")).toStrictEqual(
        Exit.succeed({ fapiHost: "clerk.example.com", instanceType: "production" }),
      );
    }),
  );

  it.effect.each<[label: string, pk: string, detail: string]>([
    ["a missing prefix", "not_a_key", "missing pk_test_ or pk_live_ prefix."],
    // base64("clerk.example.com") = "Y2xlcmsuZXhhbXBsZS5jb20="
    ["no $ terminator", "pk_test_Y2xlcmsuZXhhbXBsZS5jb20=", "decoded host missing $ terminator."],
    [
      "a slash in the host",
      `pk_test_${btoa("clerk.example.com/path$")}`,
      "decoded host contains invalid characters.",
    ],
    [
      "an @ sign in the host",
      `pk_test_${btoa("user@clerk.example.com$")}`,
      "decoded host contains invalid characters.",
    ],
  ])("fails with InvalidKeyFormatError on %s", ([, pk, detail]) =>
    Effect.gen(function* () {
      expect(yield* decode(pk)).toStrictEqual(
        Exit.failCause(
          Cause.fail(
            new InvalidKeyFormatError({ message: `Invalid publishable key format: ${detail}` }),
          ),
        ),
      );
    }),
  );
});
