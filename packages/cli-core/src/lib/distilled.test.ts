import { platformFromApiKey } from "@distilled.cloud/clerk/Credentials";
import * as Platform from "@distilled.cloud/clerk/unstable/platform";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Option, Redacted } from "effect";
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import { runOperation } from "./distilled.ts";
import { UsageError } from "./errors.ts";
import type { PlapiOperation } from "./plapi.ts";

const BASE = "https://api.clerk.test";

function setup(answering: (() => Response) | HttpClient.HttpClient) {
  const seen: { method: string; url: string; accept: string | undefined }[] = [];
  const client =
    typeof answering === "function"
      ? HttpClient.make((request, url) =>
          Effect.sync(() => {
            seen.push({
              method: request.method,
              url: url.toString(),
              accept: request.headers.accept,
            });
            return HttpClientResponse.fromWeb(request, answering());
          }),
        )
      : answering;
  const run = (operation: PlapiOperation) =>
    runOperation(operation, {
      client,
      credentials: platformFromApiKey({ apiKey: Redacted.make("ak_test"), apiBaseUrl: BASE }),
      onFailure: (response) => ({ failed: response }),
    });
  return { seen, run };
}

describe("runOperation", () => {
  it.effect("sends no traceparent header inside a span", () =>
    Effect.gen(function* () {
      const sent: Record<string, string>[] = [];
      const client = HttpClient.make((request) =>
        Effect.sync(() => {
          sent.push(request.headers);
          return HttpClientResponse.fromWeb(request, new Response("{}"));
        }),
      );
      const { run } = setup(client);

      yield* run(Platform.listApplications({})).pipe(Effect.withSpan("caller"));

      expect(sent).toHaveLength(1);
      expect(sent[0]).not.toHaveProperty("traceparent");
    }),
  );

  it.effect.each([
    { name: "to follow", caller: undefined, mode: "follow" },
    { name: "as the caller chose", caller: "error" as const, mode: "error" },
  ])("leaves redirects to fetch, $name", ({ caller, mode }) =>
    Effect.gen(function* () {
      let redirect: string | undefined;
      const client = HttpClient.make((request) =>
        Effect.gen(function* () {
          const init = yield* Effect.serviceOption(FetchHttpClient.RequestInit);
          redirect = Option.getOrUndefined(init)?.redirect;
          return HttpClientResponse.fromWeb(request, new Response("{}"));
        }),
      );
      const call = setup(client).run(Platform.listApplications({}));

      yield* caller
        ? Effect.provideService(call, FetchHttpClient.RequestInit, { redirect: caller })
        : call;

      expect(redirect).toBe(mode);
    }),
  );

  it.effect.each(["", ".", ".."])(
    "fails an ID of %j, which can't go in a path, with a UsageError",
    (applicationID) =>
      Effect.gen(function* () {
        const { seen, run } = setup(() => new Response("{}"));

        const error = yield* Effect.flip(run(Platform.getApplication({ applicationID })));

        expect(error).toBeInstanceOf(UsageError);
        expect((error as UsageError).message).toBe(
          `Invalid application ID value ${JSON.stringify(applicationID)}. Run \`clerk link\` if it came from this project's link.`,
        );
        expect(seen).toEqual([]);
      }),
  );

  it.effect("names a refused instance ID in words, not by its SDK member", () =>
    Effect.gen(function* () {
      const { run } = setup(() => new Response("{}"));

      const error = yield* Effect.flip(
        run(Platform.getConfig({ applicationID: "app_1", envOrInsID: ".." })),
      );

      expect((error as UsageError).message).toBe(
        'Invalid instance ID value "..". Run `clerk link` if it came from this project\'s link.',
      );
    }),
  );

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

      const error = yield* Effect.flip(setup(client).run(Platform.listApplications({})));

      expect(HttpClientError.isHttpClientError(error)).toBe(true);
    }),
  );
});
