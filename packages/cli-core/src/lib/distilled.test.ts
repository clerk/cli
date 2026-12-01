import { platformFromApiKey } from "@distilled.cloud/clerk/Credentials";
import * as Platform from "@distilled.cloud/clerk/unstable/platform";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import { runOperation } from "./distilled.ts";

const BASE = "https://api.clerk.test";

function setup(respond: () => Response) {
  const seen: { method: string; url: string; accept: string | undefined }[] = [];
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      seen.push({ method: request.method, url: url.toString(), accept: request.headers.accept });
      return HttpClientResponse.fromWeb(request, respond());
    }),
  );
  const run = (operation: Effect.Effect<unknown, unknown, Platform.ClerkPlatformOpContext>) =>
    runOperation(operation, {
      client,
      credentials: platformFromApiKey({ apiKey: Redacted.make("ak_test"), apiBaseUrl: BASE }),
      onFailure: (response) => ({ failed: response }),
    });
  return { seen, run };
}

describe("runOperation", () => {
  it.effect(
    "answers the body as the API sent it, in its order and with secrets in plain text",
    () =>
      Effect.gen(function* () {
        const raw = `{"zz":1,"application_id":"app_1","instances":[{"secret_key":"sk_test_1"}]}`;
        const { seen, run } = setup(() => new Response(raw));

        const response = yield* run(Platform.getApplication({ applicationID: "app_1" }));

        expect(response).toMatchObject({
          status: 200,
          url: `${BASE}/v1/platform/applications/app_1`,
          body: raw,
        });
        expect(seen).toEqual([
          {
            method: "GET",
            url: `${BASE}/v1/platform/applications/app_1`,
            accept: "application/json",
          },
        ]);
      }),
  );

  it.effect("fails a non-ok response with onFailure's error, without retrying", () =>
    Effect.gen(function* () {
      const body = `{"errors":[{"code":"unavailable","message":"try later"}]}`;
      const { seen, run } = setup(
        () => new Response(body, { status: 503, headers: { "retry-after": "1" } }),
      );

      const error = yield* Effect.flip(run(Platform.listApplications({})));

      expect(error).toMatchObject({
        failed: {
          status: 503,
          url: `${BASE}/v1/platform/applications`,
          body,
          headers: { "retry-after": "1" },
        },
      });
      expect(seen).toHaveLength(1);
    }),
  );

  it.effect("answers a 2xx body the SDK cannot decode", () =>
    Effect.gen(function* () {
      const { run } = setup(() => new Response("not json"));

      const response = yield* run(Platform.getApplication({ applicationID: "app_1" }));

      expect(response.body).toBe("not json");
    }),
  );

  it.effect("fails a transport failure with its HttpClientError", () =>
    Effect.gen(function* () {
      const client = HttpClient.make((request) =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, cause: new Error("offline") }),
          }),
        ),
      );

      const error = yield* Effect.flip(
        runOperation(Platform.listApplications({}), {
          client,
          credentials: platformFromApiKey({ apiKey: Redacted.make("ak_test"), apiBaseUrl: BASE }),
          onFailure: () => "unreachable",
        }),
      );

      expect(HttpClientError.isHttpClientError(error)).toBe(true);
    }),
  );
});
