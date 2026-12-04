import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { captureLog, runCommand, withLogLevel } from "../../test/lib/effect.ts";
import { fakePlatform, jsonResponse, type RecordedRequest } from "../../test/lib/platform.ts";
import { applyConfigPatch } from "./apply-patch.ts";

const PLAPI_URL = "https://test-api.clerk.com";

const TARGET = {
  kind: "account",
  ctx: {
    appId: "app_1",
    appLabel: "app",
    instanceId: "ins_dev",
    instanceLabel: "development",
  },
  label: "development",
} as const;

describe("applyConfigPatch", () => {
  // `--verbose` output goes wherever an agent's or CI job's stderr goes, so a
  // credential Clerk echoes back in the write's response must not appear.
  it.effect("redacts secrets in the response it logs under --verbose", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const respond = (request: RecordedRequest) =>
        jsonResponse(
          request.method === "GET"
            ? { connection_oauth_google: { enabled: false } }
            : {
                connection_oauth_google: {
                  enabled: true,
                  client_id: "client.apps.googleusercontent.com",
                  client_secret: "FAKE_OAUTH_SECRET",
                },
              },
        );
      const platform = fakePlatform({
        env: { CLERK_PLATFORM_API_URL: PLAPI_URL, CLERK_PLATFORM_API_KEY: "ak_test_key" },
        respond,
      });
      yield* withLogLevel("debug");

      const exit = yield* runCommand(
        applyConfigPatch({
          target: TARGET,
          payload: {
            connection_oauth_google: { enabled: true, client_secret: "FAKE_OAUTH_SECRET" },
          },
          verb: "Updating",
          successMessage: "Updated",
          failureContext: "Failed to update",
          yes: true,
        }),
        platform.layer,
      );

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(captured.err).toContain('config: {"connection_oauth_google":{"enabled":true');
      expect(captured.err).toContain('"client_secret":"[REDACTED]"');
      // The request logger prints the raw body of a failed request only; this one succeeded.
      expect(captured.err).not.toContain("FAKE_OAUTH_SECRET");
    }),
  );

  it.effect("hands the response body to onWritten", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const written = { session: { lifetime: 3600 } };
      const platform = fakePlatform({
        env: { CLERK_PLATFORM_API_URL: PLAPI_URL, CLERK_PLATFORM_API_KEY: "ak_test_key" },
        respond: (request) =>
          jsonResponse(request.method === "GET" ? { session: { lifetime: 60 } } : written),
      });
      const seen: Record<string, unknown>[] = [];

      yield* runCommand(
        applyConfigPatch({
          target: TARGET,
          payload: written,
          verb: "Updating",
          successMessage: "Updated",
          failureContext: "Failed to update",
          yes: true,
          onWritten: (body) => seen.push(body),
        }),
        platform.layer,
      );

      expect(seen).toEqual([written]);
    }),
  );
});
