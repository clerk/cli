import { afterEach, describe, expect, mock, test } from "bun:test";
import { findStaleTestUsers, plapiGet } from "./cleanup-test-users.ts";

const originalFetch = globalThis.fetch;

describe("cleanup-test-users", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("retries transient Platform API failures before returning JSON", async () => {
    globalThis.fetch = mock(async () => {
      const attempts = (globalThis.fetch as unknown as ReturnType<typeof mock>).mock.calls.length;
      if (attempts === 1) {
        return new Response("temporary failure", { status: 500 });
      }

      return Response.json({ instances: [] });
    }) as unknown as typeof fetch;

    const result = await plapiGet("/v1/platform/applications/app_123", "ak_test", {
      delayMs: 0,
    });

    expect(result).toEqual({ instances: [] });
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });

  async function delaysFor(headers: Record<string, string>, delayMs: number): Promise<number[]> {
    let calls = 0;
    globalThis.fetch = mock(async () =>
      ++calls < 3 ? new Response("slow down", { status: 429, headers }) : Response.json({}),
    ) as unknown as typeof fetch;
    const delays: number[] = [];

    await plapiGet("/v1/platform/applications/app_123", "ak_test", {
      delayMs,
      sleep: async (ms) => void delays.push(ms),
    });

    return delays;
  }

  test.each([
    ["seconds", "7", [7000, 7000]],
    ["a past HTTP date", "Thu, 01 Jan 1970 00:00:00 GMT", [0, 0]],
    ["more than the cap", "3600", [60_000, 60_000]],
  ])("waits as long as Retry-After asks: %s", async (_name, header, expected) => {
    expect(await delaysFor({ "retry-after": header }, 0)).toEqual(expected);
  });

  test("backs off exponentially, with jitter, without Retry-After", async () => {
    const [first, second] = await delaysFor({}, 100);

    expect(first).toBeGreaterThanOrEqual(100);
    expect(first).toBeLessThan(200);
    expect(second).toBeGreaterThanOrEqual(200);
    expect(second).toBeLessThan(300);
  });

  const now = Date.UTC(2026, 0, 1, 12);
  const minutesAgo = (minutes: number) => now - minutes * 60_000;

  test.each([
    ["an old test user", "a+clerk_test@clerkcookie.com", minutesAgo(61), 1],
    ["a recent test user", "a+clerk_test@clerkcookie.com", minutesAgo(59), 0],
    ["an old real user", "a@example.com", minutesAgo(61), 0],
  ])("selects only stale test users: %s", (_name, email, createdAt, count) => {
    const user = {
      id: "user_1",
      created_at: createdAt,
      email_addresses: [{ email_address: email }],
    };

    expect(findStaleTestUsers([user], now)).toHaveLength(count);
  });
});
