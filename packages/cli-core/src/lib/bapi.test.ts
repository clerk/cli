import { afterEach, describe, expect, test } from "bun:test";
import { Effect, Exit } from "effect";
import { runCommandEffect } from "../test/lib/command.ts";
import { failureOf, fakePlatform, type RecordedRequest } from "../test/lib/platform.ts";
import { useCaptureLog } from "../test/lib/stubs.ts";
import { _resetMode } from "../startup/mode.ts";
import { Bapi } from "./bapi.ts";
import { BapiRequestError, toFailure, withBapiContext } from "./errors.ts";
import { setLogLevel } from "../startup/log.ts";

const BAPI_URL = "https://test-bapi.clerk.com";
const SECRET_KEY = "sk_test_abc";

function setup(respond?: (request: RecordedRequest) => Response | undefined) {
  const platform = fakePlatform({ env: { CLERK_BACKEND_API_URL: BAPI_URL }, respond });
  const run = <A, E>(program: (bapi: Bapi["Service"]) => Effect.Effect<A, E>) =>
    runCommandEffect(Bapi.use(program), platform.layer, "human");
  return { run, requests: platform.requests };
}

describe("Bapi", () => {
  const captured = useCaptureLog();

  afterEach(() => {
    setLogLevel("info");
    _resetMode();
  });

  describe("request", () => {
    test.each(["GET", "POST", "PATCH", "PUT", "DELETE"] as const)(
      "sends %s to the path under /v1 with the secret key",
      async (method) => {
        const { run, requests } = setup(() => Response.json({ ok: true }));

        const exit = await run((bapi) => bapi.request(method, "/users", SECRET_KEY));

        expect(exit).toEqual(Exit.succeed({ ok: true }));
        expect(requests).toHaveLength(1);
        expect(requests[0]!.method).toBe(method);
        expect(requests[0]!.url).toBe(`${BAPI_URL}/v1/users`);
        expect(requests[0]!.headers.authorization).toBe(`Bearer ${SECRET_KEY}`);
        expect(requests[0]!.headers.accept).toBe("application/json");
      },
    );

    test.each([
      ["/users", "/v1/users"],
      ["users", "/v1/users"],
      ["/v1/users", "/v1/users"],
      ["v1", "/v1"],
      ["/v1", "/v1"],
    ])("sends %s to %s", async (path, expected) => {
      const { run, requests } = setup(() => Response.json({}));

      await run((bapi) => bapi.request("GET", path, SECRET_KEY));

      expect(requests[0]!.url).toBe(`${BAPI_URL}${expected}`);
    });

    test("encodes a body as JSON", async () => {
      const { run, requests } = setup(() => Response.json({}));

      await run((bapi) =>
        bapi.request("PATCH", "/instance", SECRET_KEY, { support_email: "a@b.com" }),
      );

      expect(JSON.parse(requests[0]!.body)).toEqual({ support_email: "a@b.com" });
      expect(requests[0]!.headers["content-type"]).toBe("application/json");
    });

    test("sends Clerk-API-Version only when apiVersion is set", async () => {
      const { run, requests } = setup(() => Response.json({}));

      await run((bapi) => bapi.get("/logs", SECRET_KEY));
      await run((bapi) => bapi.get("/logs", SECRET_KEY, { apiVersion: "2026-08-20" }));

      expect(requests.map((request) => request.headers["clerk-api-version"])).toEqual([
        undefined,
        "2026-08-20",
      ]);
    });

    test("sends no body or content type when there is none", async () => {
      const { run, requests } = setup(() => Response.json({}));

      await run((bapi) => bapi.request("DELETE", "/users/user_1", SECRET_KEY));

      expect(requests[0]!.body).toBe("");
      expect(requests[0]!.headers["content-type"]).toBeUndefined();
    });

    test("keeps a body that isn't JSON as text", async () => {
      const { run } = setup(() => new Response("plain text"));

      const exit = await run((bapi) => bapi.request("GET", "/health", SECRET_KEY));

      expect(exit).toEqual(Exit.succeed("plain text"));
    });

    // `PATCH /v1/instance` answers 204; the keyless config write reads the
    // empty text as "nothing came back to verify".
    test("answers an empty body with empty text", async () => {
      const { run } = setup(() => new Response(null, { status: 204 }));

      const exit = await run((bapi) =>
        bapi.request("PATCH", "/instance", SECRET_KEY, { test_mode: true }),
      );

      expect(exit).toEqual(Exit.succeed(""));
    });

    test("fails with BapiRequestError on a non-2xx response", async () => {
      const { run } = setup(
        () => new Response('{"errors":[]}', { status: 422, headers: { "Retry-After": "2" } }),
      );

      const exit = await run((bapi) => bapi.request("POST", "/users", SECRET_KEY, {}));

      const failure = failureOf(exit);
      expect(failure).toBeInstanceOf(BapiRequestError);
      expect(failure).toMatchObject({
        status: 422,
        body: '{"errors":[]}',
        url: `${BAPI_URL}/v1/users`,
      });
      // Keyed in lower case, as `Headers` reads them.
      expect((failure as BapiRequestError).headers?.["retry-after"]).toBe("2");
    });

    test("reports a failure as an API error, keeping its context", async () => {
      const { run } = setup(() => new Response("Not Found", { status: 404 }));

      const exit = await run((bapi) =>
        bapi
          .request("PATCH", "/instance/protect", SECRET_KEY, {})
          .pipe(withBapiContext("Failed to update protect")),
      );

      expect(toFailure(failureOf(exit))).toMatchObject({
        kind: "api",
        status: 404,
        body: "Not Found",
        context: "Failed to update protect",
      });
    });

    test("logs the request and a failed response under the bapi tag", async () => {
      setLogLevel("debug");
      const { run } = setup(() => new Response("nope", { status: 500 }));

      await run((bapi) => bapi.request("PATCH", "/instance", SECRET_KEY, {}));

      expect(captured.err).toContain(`bapi: PATCH ${BAPI_URL}/v1/instance`);
      expect(captured.err).toContain(`bapi: 500 PATCH ${BAPI_URL}/v1/instance — nope`);
    });
  });

  describe("get", () => {
    test("is a GET request", async () => {
      const { run, requests } = setup(() => Response.json({ id: "ins_1" }));

      const exit = await run((bapi) => bapi.get("/instance", SECRET_KEY));

      expect(exit).toEqual(Exit.succeed({ id: "ins_1" }));
      expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([`GET ${BAPI_URL}/v1/instance`]);
    });
  });

  describe("passthrough", () => {
    test("forwards a JSON body byte for byte and answers the status, headers, and body", async () => {
      const { run, requests } = setup(
        () => new Response('{"id":"user_1"}', { status: 201, headers: { "x-request-id": "r1" } }),
      );
      const raw = '{"first_name":  "Alice", "n": 12345678901234567890}';

      const exit = await run((bapi) => bapi.passthrough("POST", "users", SECRET_KEY, raw));

      expect(exit).toEqual(
        Exit.succeed({
          status: 201,
          headers: expect.objectContaining({ "x-request-id": "r1" }),
          body: { id: "user_1" },
          rawBody: '{"id":"user_1"}',
        }),
      );
      expect(requests[0]!.url).toBe(`${BAPI_URL}/v1/users`);
      expect(requests[0]!.body).toBe(raw);
      expect(requests[0]!.headers["content-type"]).toBe("application/json");
      expect(requests[0]!.headers.authorization).toBe(`Bearer ${SECRET_KEY}`);
    });

    test("does not double-prefix a path already under /v1", async () => {
      const { run, requests } = setup(() => Response.json({}));

      await run((bapi) => bapi.passthrough("GET", "/v1/users", SECRET_KEY));

      expect(requests[0]!.url).toBe(`${BAPI_URL}/v1/users`);
    });

    test("sends no content type without a body", async () => {
      const { run, requests } = setup(() => Response.json({}));

      await run((bapi) => bapi.passthrough("GET", "/users", SECRET_KEY));

      expect(requests[0]!.body).toBe("");
      expect(requests[0]!.headers["content-type"]).toBeUndefined();
    });

    test("answers a body that isn't JSON as text, raw and parsed alike", async () => {
      const { run } = setup(() => new Response("plain text"));

      const exit = await run((bapi) => bapi.passthrough("GET", "/health", SECRET_KEY));

      expect(exit).toEqual(
        Exit.succeed(
          expect.objectContaining({ status: 200, body: "plain text", rawBody: "plain text" }),
        ),
      );
    });

    test("fails with BapiRequestError carrying the response headers on a non-2xx", async () => {
      const { run } = setup(
        () => new Response("nope", { status: 400, headers: { "x-request-id": "r2" } }),
      );

      const exit = await run((bapi) => bapi.passthrough("GET", "/users", SECRET_KEY));

      const error = failureOf(exit) as BapiRequestError;
      expect(error).toBeInstanceOf(BapiRequestError);
      expect(error).toMatchObject({ status: 400, body: "nope", url: `${BAPI_URL}/v1/users` });
      expect(error.headers).toMatchObject({ "x-request-id": "r2" });
    });
  });
});
