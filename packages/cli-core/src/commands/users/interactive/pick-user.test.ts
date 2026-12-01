import { describe, expect, it } from "@effect/vitest";
import { captureLog, runCommand } from "../../../test/lib/effect.ts";
import { Exit, Effect } from "effect";
import {
  failureOf,
  fakePlatform,
  jsonResponse,
  type RecordedRequest,
} from "../../../test/lib/platform.ts";
import { NoInteractiveTerminalError } from "../../../lib/errors.ts";
import type { TerminalSearchOptions } from "../../../lib/prompts.ts";
import { pickUser, searchUsers } from "./pick-user.ts";

const BAPI_URL = "https://test-bapi.clerk.com";

const users = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    id: `user_${i}`,
    first_name: `User${i}`,
    email_addresses: [{ email_address: `u${i}@example.com` }],
  }));

function setup(
  respond: (request: RecordedRequest) => Response | undefined,
  search?: (options: TerminalSearchOptions<unknown>) => Promise<unknown>,
) {
  const platform = fakePlatform({ env: { CLERK_BACKEND_API_URL: BAPI_URL }, respond, search });
  return platform;
}

describe("searchUsers", () => {
  it.effect.each<[{ query: string } | { email: string }, string]>([
    [{ query: "ali" }, "query=ali&limit=6"],
    [{ query: "" }, "limit=6"],
    [{ email: "a@b.co" }, "email_address=a%40b.co&limit=6"],
  ])("filters %j as %s", ([filter, search]) =>
    Effect.gen(function* () {
      yield* captureLog;
      const platform = setup(() => jsonResponse(users(1)));

      const exit = yield* runCommand(searchUsers("sk_test_x", filter, 6), platform.layer, "human");

      expect(exit).toEqual(Exit.succeed(users(1)));
      expect(platform.requests[0]!.url).toBe(`${BAPI_URL}/v1/users?${search}`);
      expect(platform.requests[0]!.headers.authorization).toBe("Bearer sk_test_x");
    }),
  );

  it.effect("answers no users for a body that isn't a list", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const platform = setup(() => jsonResponse({ data: [] }));

      const exit = yield* runCommand(
        searchUsers("sk_test_x", { query: "" }, 6),
        platform.layer,
        "human",
      );

      expect(exit).toEqual(Exit.succeed([]));
    }),
  );
});

describe("pickUser", () => {
  it.effect("searches BAPI for each term and answers the picked user", () =>
    Effect.gen(function* () {
      yield* captureLog;
      let offered: unknown;
      const platform = setup(
        () => jsonResponse(users(1)),
        async (options) => {
          offered = await options.source("ali");
          return "user_0";
        },
      );

      const exit = yield* runCommand(
        pickUser({ secretKey: "sk_test_x", message: "Pick a user to open:" }),
        platform.layer,
        "human",
      );

      expect(exit).toEqual(Exit.succeed("user_0"));
      expect(platform.prompted).toEqual(["Pick a user to open:"]);
      expect(platform.requests[0]!.url).toBe(`${BAPI_URL}/v1/users?query=ali&limit=21`);
      expect(offered).toEqual([{ value: "user_0", name: "User0 (u0@example.com) — user_0" }]);
    }),
  );

  it.effect("ends an overflowing page with a refine-search hint", () =>
    Effect.gen(function* () {
      yield* captureLog;
      let offered: unknown[] = [];
      const platform = setup(
        () => jsonResponse(users(21)),
        async (options) => {
          offered = [...(await options.source(undefined))];
          return "user_0";
        },
      );

      yield* runCommand(pickUser({ secretKey: "sk_test_x" }), platform.layer, "human");

      expect(platform.prompted).toEqual(["Pick a user:"]);
      expect(offered).toHaveLength(21);
      expect(offered[19]).toMatchObject({ value: "user_19" });
      expect(offered[20]).toEqual({
        separator: "More results available, type to refine your search",
      });
    }),
  );

  it.effect("a failed search shows the BAPI error in the list", () =>
    Effect.gen(function* () {
      yield* captureLog;
      let rejection: unknown;
      const platform = setup(
        () => jsonResponse({ errors: [{ message: "forbidden" }] }, 403),
        async (options) => {
          rejection = await Promise.resolve(options.source("x")).catch((error) => error);
          return "user_0";
        },
      );

      yield* runCommand(pickUser({ secretKey: "sk_test_x" }), platform.layer, "human");

      // The list shows the rejection's message: BAPI's own.
      expect(rejection).toBeInstanceOf(Error);
      expect((rejection as Error).message).toBe("forbidden");
    }),
  );

  it.effect("fails without prompting in agent mode", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const platform = setup(() => jsonResponse(users(1)));

      const exit = yield* runCommand(pickUser({ secretKey: "sk_test_x" }), platform.layer, "agent");

      expect(failureOf(exit)).toBeInstanceOf(NoInteractiveTerminalError);
      expect(platform.requests).toHaveLength(0);
    }),
  );
});
