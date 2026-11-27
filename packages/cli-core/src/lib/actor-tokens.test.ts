import { afterEach, describe, expect, test } from "bun:test";
import { type Effect, Exit } from "effect";
import { runCommandEffect } from "../test/lib/command.ts";
import {
  failureOf,
  fakePlatform,
  jsonResponse,
  type RecordedRequest,
} from "../test/lib/platform.ts";
import { _resetMode } from "../startup/mode.ts";
import { createActorToken, isActorTokenNotRevocable, revokeActorToken } from "./actor-tokens.ts";
import type { Bapi } from "./bapi.ts";
import { listUserSessions, revokeSession } from "./sessions.ts";

function setup(respond: (request: RecordedRequest) => Response | undefined) {
  const platform = fakePlatform({ respond });
  const run = <A, E>(program: Effect.Effect<A, E, Bapi>) =>
    runCommandEffect(program, platform.layer, "agent");
  const sent = () =>
    platform.requests.map((request) => ({
      method: request.method,
      path: new URL(request.url).pathname + new URL(request.url).search,
      auth: request.headers.authorization,
      body: request.body ? (JSON.parse(request.body) as unknown) : undefined,
    }));
  return { run, sent };
}

describe("actor tokens", () => {
  afterEach(() => {
    _resetMode();
  });

  test("create POSTs the snake_case actor-token contract and answers the token", async () => {
    const { run, sent } = setup(() =>
      jsonResponse({ id: "act_1", url: "https://example.com/ticket", object: "actor_token" }),
    );

    const exit = await run(
      createActorToken("sk_test_123", {
        userId: "user_2x9k",
        actor: { sub: "cli:admin@example.com", iss: "clerk-cli" },
        expiresInSeconds: 900,
      }),
    );

    expect(exit).toEqual(
      Exit.succeed({ id: "act_1", url: "https://example.com/ticket", object: "actor_token" }),
    );
    expect(sent()).toEqual([
      {
        method: "POST",
        path: "/v1/actor_tokens",
        auth: "Bearer sk_test_123",
        body: {
          user_id: "user_2x9k",
          actor: { sub: "cli:admin@example.com", iss: "clerk-cli" },
          expires_in_seconds: 900,
        },
      },
    ]);
  });

  test.each([
    ["a token without a url", () => jsonResponse({ id: "act_1" }), { id: "act_1" }],
    ["a body that isn't JSON", () => new Response("oops"), "oops"],
    ["a null body", () => jsonResponse(null), null],
  ])("create answers %s as BAPI sent it, unchecked", async (_, respond, expected) => {
    const { run } = setup(respond);

    const exit = await run(
      createActorToken("sk_test_123", {
        userId: "user_2x9k",
        actor: { sub: "cli:admin@example.com", iss: "clerk-cli" },
        expiresInSeconds: 3600,
      }),
    );

    expect(exit).toEqual(Exit.succeed(expected as never));
  });

  test.each([
    ["an empty body", () => new Response(""), ""],
    ["a body with the wrong types", () => jsonResponse({ id: 7 }), { id: 7 }],
  ])("revoke answers %s as BAPI sent it, unchecked", async (_, respond, expected) => {
    const { run } = setup(respond);

    const exit = await run(revokeActorToken("sk_test_123", "act_1"));

    expect(exit).toEqual(Exit.succeed(expected as never));
  });

  test("revoke POSTs to the revoke path and answers what BAPI echoes", async () => {
    const { run, sent } = setup(() => jsonResponse({ id: "act_1", status: "revoked" }));

    const exit = await run(revokeActorToken("sk_test_123", "act_1"));

    expect(exit).toEqual(Exit.succeed({ id: "act_1", status: "revoked" }));
    expect(sent()).toEqual([
      {
        method: "POST",
        path: "/v1/actor_tokens/act_1/revoke",
        auth: "Bearer sk_test_123",
        body: undefined,
      },
    ]);
  });

  test("an accepted token's 400 reads as not revocable; other failures don't", async () => {
    const accepted = await setup(() => jsonResponse({ errors: [] }, 400)).run(
      revokeActorToken("sk_test_123", "act_1"),
    );
    const missing = await setup(() => jsonResponse({ errors: [] }, 404)).run(
      revokeActorToken("sk_test_123", "act_1"),
    );

    expect(isActorTokenNotRevocable(failureOf(accepted))).toBe(true);
    expect(isActorTokenNotRevocable(failureOf(missing))).toBe(false);
  });
});

describe("sessions", () => {
  afterEach(() => {
    _resetMode();
  });

  test("list filters by user and status", async () => {
    const sessions = [{ id: "sess_1", actor: { sub: "cli:admin@example.com" } }];
    const { run, sent } = setup(() => jsonResponse(sessions));

    const exit = await run(
      listUserSessions("sk_test_123", { userId: "user_2x9k", status: "active" }),
    );

    expect(exit).toEqual(Exit.succeed(sessions));
    expect(sent()[0]!.path).toBe("/v1/sessions?user_id=user_2x9k&status=active");
  });

  test("list answers no sessions for a body that isn't an array", async () => {
    const { run } = setup(() => jsonResponse({ data: [] }));

    const exit = await run(listUserSessions("sk_test_123", { userId: "user_2x9k" }));

    expect(exit).toEqual(Exit.succeed([]));
  });

  test("revoke POSTs to the session's revoke path", async () => {
    const { run, sent } = setup(() => jsonResponse({ id: "sess_1", status: "revoked" }));

    await run(revokeSession("sk_test_123", "sess_1"));

    expect(sent().map(({ method, path }) => `${method} ${path}`)).toEqual([
      "POST /v1/sessions/sess_1/revoke",
    ]);
  });
});
