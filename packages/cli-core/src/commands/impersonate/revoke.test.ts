import { describe, expect, it } from "@effect/vitest";
import { captureLog, runCommand } from "../../test/lib/effect.ts";
import { Cause, Exit, Effect } from "effect";
import {
  impersonatePlatform,
  type ImpersonatePlatformOptions,
  pathOf,
} from "../../test/lib/impersonate.ts";
import {
  asCliFailure,
  failureOf,
  jsonResponse,
  type RecordedRequest,
} from "../../test/lib/platform.ts";
import { PROD_INSTANCE, USERS_CWD } from "../../test/lib/users.ts";
import { ERROR_CODE } from "../../startup/errors.ts";
import { AuthRequiredError, ImpersonationError, toFailure, UsageError } from "../../lib/errors.ts";
import { revokeProgram, type RevokeOptions } from "./revoke.ts";

// BAPI rejects the revoke with 400 once the ticket was consumed — the token
// is `accepted` and the impersonation lives on as a session.
const SESSION_MINE = {
  id: "sess_mine",
  status: "active",
  actor: { sub: "cli:admin@example.com", iss: "clerk-cli" },
};
const SESSION_MINE_CTX = {
  id: "sess_ctx",
  status: "active",
  actor: { sub: "cli:admin@example.com+oncall", iss: "clerk-cli" },
};
const SESSION_OTHER_ACTOR = {
  id: "sess_other",
  status: "active",
  actor: { sub: "cli:someone-else@example.com", iss: "clerk-cli" },
};
const SESSION_NO_ACTOR = { id: "sess_plain", status: "active", actor: null };
const ALL_SESSIONS = [SESSION_MINE, SESSION_MINE_CTX, SESSION_OTHER_ACTOR, SESSION_NO_ACTOR];

interface SetupOptions extends ImpersonatePlatformOptions {
  /** The response to BAPI `POST /v1/actor_tokens/{id}/revoke`. */
  readonly tokenRevoke?: () => Response;
  /** The body of BAPI `GET /v1/sessions`. */
  readonly sessions?: unknown;
}

const accepted = () => jsonResponse({ errors: [{ message: "cannot revoke" }] }, 400);

function setup(options: SetupOptions = {}) {
  const {
    tokenRevoke = () => jsonResponse({ id: "act_1", status: "revoked" }),
    sessions = ALL_SESSIONS,
    ...rest
  } = options;
  const respond = (request: RecordedRequest) => {
    const path = pathOf(request);
    if (path === "/v1/actor_tokens/act_1/revoke") return tokenRevoke();
    if (path === "/v1/sessions") return jsonResponse(sessions);
    const sessionId = /^\/v1\/sessions\/([^/]+)\/revoke$/.exec(path)?.[1];
    if (sessionId) return jsonResponse({ id: sessionId, status: "revoked" });
    return undefined;
  };
  const fake = impersonatePlatform({ respond, ...rest });
  const run = (runOptions: Partial<RevokeOptions> = {}, mode: "human" | "agent" = "human") =>
    runCommand(
      revokeProgram({ actorTokenId: "act_1", cwd: USERS_CWD, ...runOptions }),
      fake.platform.layer,
      mode,
    );
  return { ...fake, run };
}

describe("impersonate revoke", () => {
  it.effect("fails as not logged in before touching BAPI", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, bapiCalls } = setup({ signedIn: false });

      const exit = yield* run();

      expect(failureOf(exit)).toEqual(
        new AuthRequiredError({ reason: "not_logged_in", message: undefined }),
      );
      expect(bapiCalls()).toEqual([]);
    }),
  );

  it.effect("revokes the pending token with the resolved instance's secret key", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, platform, bapiCalls } = setup();

      const exit = yield* run();

      expect(exit).toEqual(Exit.succeed(undefined));
      expect(bapiCalls()).toEqual(["POST /v1/actor_tokens/act_1/revoke"]);
      const request = platform.requests.find((r) => pathOf(r) === "/v1/actor_tokens/act_1/revoke");
      expect(request?.headers.authorization).toBe("Bearer sk_test_dev");
    }),
  );

  it.effect("human mode: reports the revoked token", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { run } = setup();

      yield* run();

      expect(captured.err).toContain("Revoked actor token act_1.");
    }),
  );

  it.effect("agent mode: emits JSON with the token id and status", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { run } = setup();

      yield* run({}, "agent");

      expect(JSON.parse(captured.out)).toEqual({ id: "act_1", status: "revoked" });
    }),
  );

  it.effect(
    "agent mode: falls back to the requested id and `revoked` when BAPI echoes nothing",
    () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { run } = setup({ tokenRevoke: () => jsonResponse({}) });

        yield* run({}, "agent");

        expect(JSON.parse(captured.out)).toEqual({ id: "act_1", status: "revoked" });
      }),
  );

  it.effect.each<[string, () => Response, unknown]>([
    ["a body that isn't JSON", () => new Response("ok"), { id: "act_1", status: "revoked" }],
    ["an echo with the wrong types", () => jsonResponse({ id: 7 }), { id: 7, status: "revoked" }],
  ])("agent mode: prints %s the way BAPI sent it", ([, tokenRevoke, expected]) =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const { run } = setup({ tokenRevoke });

      const exit = yield* run({}, "agent");

      expect(exit).toEqual(Exit.succeed(undefined));
      expect(JSON.parse(captured.out)).toEqual(expected);
    }),
  );

  it.effect("agent mode: a null body fails reading it; human mode doesn't read it", () =>
    Effect.gen(function* () {
      const captured = yield* captureLog;
      const tokenRevoke = () => jsonResponse(null);

      const agent = yield* setup({ tokenRevoke }).run({}, "agent");
      const human = yield* setup({ tokenRevoke }).run();

      expect(Exit.isFailure(agent) && Cause.squash(agent.cause)).toBeInstanceOf(TypeError);
      expect(human).toEqual(Exit.succeed(undefined));
      expect(captured.err).toContain("Revoked actor token act_1.");
    }),
  );

  it.effect("targets --app and --instance", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, platform } = setup({ apps: { app_prod: [PROD_INSTANCE] } });

      yield* run({ app: "app_prod", instance: "production" });

      const request = platform.requests.find((r) => pathOf(r) === "/v1/actor_tokens/act_1/revoke");
      expect(request?.headers.authorization).toBe("Bearer sk_live_prod");
    }),
  );

  it.effect("rejects --user values that are not user IDs before calling BAPI", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, platform } = setup();

      const exit = yield* run({ user: "alice@example.com" });

      expect(failureOf(exit)).toEqual(
        new UsageError({
          message: "--user expects a user ID (user_...), got `alice@example.com`.",
        }),
      );
      expect(platform.requests).toEqual([]);
    }),
  );

  it.effect("other revoke failures keep their context and skip the sessions API", () =>
    Effect.gen(function* () {
      yield* captureLog;
      const { run, bapiCalls } = setup({
        tokenRevoke: () => jsonResponse({ errors: [{ message: "not found" }] }, 404),
      });

      const exit = yield* run({ user: "user_target" });

      expect(failureOf(exit)).toMatchObject({
        _tag: "BapiRequestError",
        status: 404,
        context: "Failed to revoke actor token act_1",
      });
      expect(bapiCalls()).toEqual(["POST /v1/actor_tokens/act_1/revoke"]);
    }),
  );

  describe("once the token was accepted", () => {
    it.effect(
      "without --user: explains the token was accepted, without touching the sessions API",
      () =>
        Effect.gen(function* () {
          yield* captureLog;
          const { run, bapiCalls } = setup({ tokenRevoke: accepted });

          const exit = yield* run();

          const error = failureOf(exit);
          expect(error).toBeInstanceOf(ImpersonationError);
          const reported = asCliFailure(toFailure(error));
          expect(reported.code).toBe(ERROR_CODE.ACTOR_TOKEN_ALREADY_ACCEPTED);
          expect(reported.message).toContain("Actor token act_1 was already accepted");
          expect(reported.examples).toEqual([
            {
              command: "clerk imp revoke act_1 --user <user_id>",
              description: "Revoke the impersonation session(s) created from this token",
            },
          ]);
          expect(bapiCalls()).toEqual(["POST /v1/actor_tokens/act_1/revoke"]);
        }),
    );

    it.effect("with --user: revokes the active sessions carrying the operator's actor stamp", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { run, bapiCalls } = setup({ tokenRevoke: accepted });

        const exit = yield* run({ user: "user_target" });

        expect(exit).toEqual(Exit.succeed(undefined));
        expect(bapiCalls()).toEqual([
          "POST /v1/actor_tokens/act_1/revoke",
          "GET /v1/sessions?user_id=user_target&status=active",
          "POST /v1/sessions/sess_mine/revoke",
          "POST /v1/sessions/sess_ctx/revoke",
        ]);
      }),
    );

    it.effect("human mode: warns about the accepted token and reports each revoked session", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { run } = setup({ tokenRevoke: accepted });

        yield* run({ user: "user_target" });

        expect(captured.err).toContain(
          "Token already accepted — an active impersonation session exists.",
        );
        expect(captured.err).toContain("Found session sess_mine (actor: cli:admin@example.com)");
        expect(captured.err).toContain("Revoked session sess_mine — impersonation ended.");
        expect(captured.err).toContain("Revoked session sess_ctx — impersonation ended.");
      }),
    );

    // OIDC only returns `email` under the `email` scope.
    it.effect(
      "with --user: matches the user-ID stamp when the userinfo response has no email",
      () =>
        Effect.gen(function* () {
          yield* captureLog;
          const { run, bapiCalls } = setup({
            tokenRevoke: accepted,
            userInfo: () => jsonResponse({ sub: "user_admin" }),
            sessions: [
              {
                id: "sess_id",
                status: "active",
                actor: { sub: "cli:user_admin", iss: "clerk-cli" },
              },
              SESSION_MINE,
            ],
          });

          const exit = yield* run({ user: "user_target" });

          expect(exit).toEqual(Exit.succeed(undefined));
          expect(bapiCalls()).toEqual([
            "POST /v1/actor_tokens/act_1/revoke",
            "GET /v1/sessions?user_id=user_target&status=active",
            "POST /v1/sessions/sess_id/revoke",
          ]);
        }),
    );

    it.effect("agent mode: emits JSON with the revoked session ids", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { run } = setup({ tokenRevoke: accepted });

        yield* run({ user: "user_target" }, "agent");

        expect(JSON.parse(captured.out)).toEqual({
          id: "act_1",
          status: "accepted",
          revokedSessionIds: ["sess_mine", "sess_ctx"],
        });
        expect(captured.err).not.toContain("Found session");
      }),
    );

    it.effect("fails when no active session carries the operator's actor stamp", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { run } = setup({
          tokenRevoke: accepted,
          sessions: [SESSION_OTHER_ACTOR, SESSION_NO_ACTOR],
        });

        const exit = yield* run({ user: "user_target" });

        expect(failureOf(exit)).toEqual(
          new ImpersonationError({
            message:
              "No active impersonation session on user_target was started by cli:admin@example.com. Nothing to revoke.",
            code: ERROR_CODE.IMPERSONATION_SESSION_NOT_FOUND,
          }),
        );
      }),
    );
  });
});
