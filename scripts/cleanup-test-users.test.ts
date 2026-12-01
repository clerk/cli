import { describe, expect, test } from "vitest";
import { plapiGet } from "./cleanup-test-users.ts";

describe("cleanup-test-users", () => {
  test("retries transient Platform API failures before returning JSON", async () => {
    let attempts = 0;
    const fetch = async (): Promise<Response> => {
      attempts++;
      if (attempts === 1) {
        return new Response("temporary failure", { status: 500 });
      }

      return Response.json({ instances: [] });
    };

    const result = await plapiGet("/v1/platform/applications/app_123", "ak_test", {
      delayMs: 0,
      fetch,
    });

    expect(result).toEqual({ instances: [] });
    expect(attempts).toBe(2);
  });
});
