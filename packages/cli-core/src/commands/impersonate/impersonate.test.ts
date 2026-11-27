import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Cause, Exit } from "effect";
import { runCommandEffect } from "../../test/lib/command.ts";
import {
  impersonatePlatform,
  type ImpersonatePlatformOptions,
  pathOf,
} from "../../test/lib/impersonate.ts";
import { failureOf, jsonResponse } from "../../test/lib/platform.ts";
import { useCaptureLog } from "../../test/lib/stubs.ts";
import { PROD_INSTANCE, USERS_CONFIG_DIR, USERS_CWD } from "../../test/lib/users.ts";
import { _resetMode } from "../../startup/mode.ts";
import { _setConfigDir } from "../../startup/config.ts";
import { BILLING_ERROR_REASON, ERROR_CODE } from "../../startup/errors.ts";
import {
  AuthRequiredError,
  BillingError,
  toFailure,
  UsageError,
  UserAbortError,
} from "../../lib/errors.ts";
import { impersonateProgram, type ImpersonateOptions } from "./impersonate.ts";

const SIGN_IN_URL = "https://example.clerk.accounts.dev/v1/tickets/accept?ticket=tkt_abc";
const BILLING_URL = "https://dashboard.clerk.com/settings/billing";
const CONFIRM_IMPERSONATE = "Impersonate user_2x9k on Linked App (development)?";
const CONFIRM_OPEN = "Press Enter to open in your browser (Ctrl+C to skip)";
const CONFIRM_UPGRADE = "Add more impersonations now?";

interface SetupOptions extends ImpersonatePlatformOptions {
  /** The response to BAPI `POST /v1/actor_tokens`. */
  readonly actorToken?: () => Response;
}

function setup(options: SetupOptions = {}) {
  const { actorToken = () => jsonResponse({ id: "act_1", url: SIGN_IN_URL }), ...rest } = options;
  const fake = impersonatePlatform({
    respond: (request) => (pathOf(request) === "/v1/actor_tokens" ? actorToken() : undefined),
    ...rest,
  });
  const { platform } = fake;
  const run = (runOptions: ImpersonateOptions, mode: "human" | "agent" = "human") =>
    runCommandEffect(impersonateProgram({ cwd: USERS_CWD, ...runOptions }), platform.layer, mode);
  const created = () =>
    platform.requests
      .filter((request) => pathOf(request) === "/v1/actor_tokens")
      .map((request) => JSON.parse(request.body) as unknown);
  return { ...fake, run, created };
}

const rejectWith = (status: number) => () =>
  jsonResponse(
    { errors: [{ message: "limit exceeded", meta: { limit: 100, used: 100 } }] },
    status,
  );

describe("impersonate", () => {
  const captured = useCaptureLog();

  beforeEach(() => {
    _setConfigDir(USERS_CONFIG_DIR);
  });

  afterEach(() => {
    _setConfigDir(undefined);
    _resetMode();
  });

  describe("login", () => {
    test("fails as not logged in before resolving any target", async () => {
      const { run, platform } = setup({ signedIn: false });

      const exit = await run({ user: "user_2x9k" });

      expect(failureOf(exit)).toEqual(
        new AuthRequiredError({ reason: "not_logged_in", message: undefined }),
      );
      expect(platform.requests).toEqual([]);
    });

    test("an unusable session reads as expired", async () => {
      const { run, created } = setup({ userInfo: () => jsonResponse({}, 401) });

      const exit = await run({ user: "user_2x9k" });

      expect(failureOf(exit)).toEqual(
        new AuthRequiredError({ reason: "session_expired", message: undefined }),
      );
      expect(created()).toEqual([]);
    });

    // OIDC only returns `email` under the `email` scope.
    test("a session whose userinfo has no email stamps the actor with the user ID", async () => {
      const { run, created } = setup({
        confirms: [true, false],
        userInfo: () => jsonResponse({ sub: "user_admin" }),
      });

      const exit = await run({ user: "user_2x9k" });

      expect(exit).toEqual(Exit.succeed(undefined));
      expect(created()).toMatchObject([
        { user_id: "user_2x9k", actor: { sub: "cli:user_admin", iss: "clerk-cli" } },
      ]);
    });
  });

  test("human mode: confirms, prints the URL verbatim, and offers to open it", async () => {
    const { run, platform, prompted, opened, created } = setup({ confirms: [true, true] });

    const exit = await run({ user: "user_2x9k" });

    expect(exit).toEqual(Exit.succeed(undefined));
    expect(prompted()).toEqual([CONFIRM_IMPERSONATE, CONFIRM_OPEN]);
    expect(created()).toEqual([
      {
        user_id: "user_2x9k",
        actor: { sub: "cli:admin@example.com", iss: "clerk-cli" },
        expires_in_seconds: 3600,
      },
    ]);
    const tokenRequest = platform.requests.find(
      (request) => pathOf(request) === "/v1/actor_tokens",
    );
    expect(tokenRequest?.headers.authorization).toBe("Bearer sk_test_dev");
    expect(captured.out).toBe(SIGN_IN_URL);
    expect(captured.err).toContain(
      "Revoke with: clerk imp revoke act_1 --user user_2x9k --app app_linked --instance ins_dev",
    );
    expect(opened()).toEqual([SIGN_IN_URL]);
  });

  test("declining the confirm prompt aborts without creating a token", async () => {
    const { run, created } = setup({ confirms: [false] });

    const exit = await run({ user: "user_2x9k" });

    expect(failureOf(exit)).toBeInstanceOf(UserAbortError);
    expect(created()).toEqual([]);
  });

  test("declining the open prompt leaves the browser closed", async () => {
    const { run, opened } = setup({ confirms: [true, false] });

    const exit = await run({ user: "user_2x9k" });

    expect(exit).toEqual(Exit.succeed(undefined));
    expect(opened()).toEqual([]);
  });

  test("--yes skips the confirm prompt", async () => {
    const { run, platform } = setup();

    await run({ user: "user_2x9k", yes: true, print: true });

    expect(platform.prompted).toEqual([]);
  });

  test("a production instance prints the guardrail warning before confirming", async () => {
    const { run } = setup({ apps: { app_linked: [PROD_INSTANCE] }, confirms: [true] });

    const exit = await run({
      user: "user_2x9k",
      print: true,
      app: "app_linked",
      instance: "production",
    });

    expect(exit).toEqual(Exit.succeed(undefined));
    expect(captured.err).toContain("production — signs you in as this user and bypasses their MFA");
  });

  test("a sk_live_ secret key without an instance label still prints the guardrail warning", async () => {
    const { run } = setup({ confirms: [true] });

    await run({ user: "user_2x9k", print: true, secretKey: "sk_live_123" });

    expect(captured.err).toContain("production — signs you in as this user and bypasses their MFA");
  });

  test("a development instance prints no guardrail warning", async () => {
    const { run } = setup({ confirms: [true] });

    await run({ user: "user_2x9k", print: true });

    expect(captured.err).not.toContain("bypasses their MFA");
  });

  test("--expires-in and --actor shape the token", async () => {
    const { run, created } = setup();

    await run({ user: "user_2x9k", expiresIn: 900, actor: "oncall", print: true, yes: true });

    expect(created()).toEqual([
      {
        user_id: "user_2x9k",
        actor: { sub: "cli:admin@example.com+oncall", iss: "clerk-cli" },
        expires_in_seconds: 900,
      },
    ]);
  });

  test("--print prints the URL only — no prompt, no browser", async () => {
    const { run, platform, opened } = setup();

    await run({ user: "user_2x9k", yes: true, print: true, open: true });

    expect(captured.out).toBe(SIGN_IN_URL);
    expect(opened()).toEqual([]);
    expect(platform.prompted).toEqual([]);
  });

  test("--open opens the browser immediately, skipping the prompt", async () => {
    const { run, platform, opened } = setup();

    await run({ user: "user_2x9k", yes: true, open: true });

    expect(opened()).toEqual([SIGN_IN_URL]);
    expect(platform.prompted).toEqual([]);
  });

  test("shows the URL to open by hand when the browser can't be launched", async () => {
    const { run } = setup({ browserFails: true });

    const exit = await run({ user: "user_2x9k", yes: true, open: true });

    expect(exit).toEqual(Exit.succeed(undefined));
    expect(captured.err).toContain("Could not open your browser automatically");
    expect(captured.err).toContain(SIGN_IN_URL);
  });

  test("non-TTY stdin in human mode behaves like --print and never prompts", async () => {
    const { run, platform, opened } = setup({ stdinIsTerminal: false });

    await run({ user: "user_2x9k", yes: true });

    expect(captured.out).toBe(SIGN_IN_URL);
    expect(opened()).toEqual([]);
    expect(platform.prompted).toEqual([]);
  });

  test("agent mode: emits structured JSON, never confirms, never opens a browser", async () => {
    const { run, platform, opened } = setup();

    await run({ user: "user_2x9k" }, "agent");

    expect(platform.prompted).toEqual([]);
    expect(opened()).toEqual([]);
    expect(JSON.parse(captured.out)).toEqual({
      url: SIGN_IN_URL,
      id: "act_1",
      userId: "user_2x9k",
      actor: { sub: "cli:admin@example.com", iss: "clerk-cli" },
      appId: "app_linked",
      appLabel: "Linked App",
      instanceId: "ins_dev",
      instanceLabel: "development",
      expiresInSeconds: 3600,
    });
  });

  describe("a token body without an id or url", () => {
    test.each([
      ["an object without them", () => jsonResponse({})],
      ["a body that isn't JSON", () => new Response("oops")],
    ])("agent mode prints the JSON without them for %s", async (_, actorToken) => {
      const { run } = setup({ actorToken });

      const exit = await run({ user: "user_2x9k" }, "agent");

      expect(exit).toEqual(Exit.succeed(undefined));
      expect(JSON.parse(captured.out)).toEqual({
        userId: "user_2x9k",
        actor: { sub: "cli:admin@example.com", iss: "clerk-cli" },
        appId: "app_linked",
        appLabel: "Linked App",
        instanceId: "ins_dev",
        instanceLabel: "development",
        expiresInSeconds: 3600,
      });
    });

    test("--print prints them as undefined", async () => {
      const { run } = setup({ actorToken: () => jsonResponse({}) });

      const exit = await run({ user: "user_2x9k", yes: true, print: true });

      expect(exit).toEqual(Exit.succeed(undefined));
      // The log writes `undefined` itself; outside a capture that is `undefined\n`.
      expect(captured.stdout).toEqual([undefined as never]);
      expect(captured.err).toContain("Revoke with: clerk imp revoke undefined --user user_2x9k");
    });

    test("a null body fails reading it", async () => {
      const { run } = setup({ actorToken: () => jsonResponse(null) });

      const exit = await run({ user: "user_2x9k" }, "agent");

      expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBeInstanceOf(TypeError);
      expect(captured.out).toBe("");
    });
  });

  describe("billing", () => {
    test("402 surfaces the add-on message with the billing page as docs URL", async () => {
      const { run } = setup({ actorToken: rejectWith(402) });

      const exit = await run({ user: "user_2x9k", print: true, yes: true });

      expect(failureOf(exit)).toEqual(
        new BillingError({
          message: "Impersonation is available as an add-on.",
          reason: BILLING_ERROR_REASON.PLAN_NOT_ENABLED,
          code: ERROR_CODE.IMPERSONATION_NOT_ENABLED,
          docsUrl: BILLING_URL,
        }),
      );
      expect(toFailure(failureOf(exit))).toMatchObject({
        kind: "cli",
        code: ERROR_CODE.IMPERSONATION_NOT_ENABLED,
        docsUrl: BILLING_URL,
      });
    });

    test("422 surfaces a numberless limit message with the billing page as docs URL", async () => {
      const { run } = setup({ actorToken: rejectWith(422) });

      const exit = await run({ user: "user_2x9k", print: true, yes: true });

      expect(failureOf(exit)).toEqual(
        new BillingError({
          message: "You've reached your impersonation limit this billing period.",
          reason: BILLING_ERROR_REASON.QUOTA_EXCEEDED,
          code: ERROR_CODE.IMPERSONATION_LIMIT_EXCEEDED,
          docsUrl: BILLING_URL,
        }),
      );
    });

    test("other failures keep the request context", async () => {
      const { run } = setup({ actorToken: rejectWith(500) });

      const exit = await run({ user: "user_2x9k", print: true, yes: true });

      expect(failureOf(exit)).toMatchObject({
        _tag: "BapiRequestError",
        status: 500,
        context: "Failed to create impersonation session",
      });
    });

    test("agent mode never prompts or opens a browser", async () => {
      const { run, platform, opened } = setup({ actorToken: rejectWith(422) });

      const exit = await run({ user: "user_2x9k" }, "agent");

      expect(failureOf(exit)).toBeInstanceOf(BillingError);
      expect(platform.prompted).toEqual([]);
      expect(opened()).toEqual([]);
    });

    test("--print never prompts or opens a browser", async () => {
      const { run, platform, opened } = setup({ actorToken: rejectWith(422) });

      const exit = await run({ user: "user_2x9k", print: true, yes: true });

      expect(failureOf(exit)).toBeInstanceOf(BillingError);
      expect(platform.prompted).toEqual([]);
      expect(opened()).toEqual([]);
    });

    test("--yes opens the billing page without prompting, then fails", async () => {
      const { run, platform, opened } = setup({ actorToken: rejectWith(422) });

      const exit = await run({ user: "user_2x9k", yes: true });

      expect(failureOf(exit)).toBeInstanceOf(BillingError);
      expect(platform.prompted).toEqual([]);
      expect(opened()).toEqual([BILLING_URL]);
    });

    test("a TTY prompts to upgrade and opens the billing page on yes", async () => {
      const { run, prompted, opened } = setup({
        actorToken: rejectWith(422),
        confirms: [true, true],
      });

      const exit = await run({ user: "user_2x9k" });

      expect(failureOf(exit)).toBeInstanceOf(BillingError);
      expect(prompted()).toEqual([CONFIRM_IMPERSONATE, CONFIRM_UPGRADE]);
      expect(opened()).toEqual([BILLING_URL]);
    });

    test("a TTY leaves the browser closed when the upgrade prompt is declined", async () => {
      const { run, opened } = setup({ actorToken: rejectWith(422), confirms: [true, false] });

      const exit = await run({ user: "user_2x9k" });

      expect(failureOf(exit)).toBeInstanceOf(BillingError);
      expect(opened()).toEqual([]);
    });

    test("non-TTY human mode never prompts to upgrade or opens a browser", async () => {
      const { run, prompted, opened } = setup({
        actorToken: rejectWith(422),
        confirms: [true],
        stdinIsTerminal: false,
      });

      const exit = await run({ user: "user_2x9k" });

      expect(failureOf(exit)).toBeInstanceOf(BillingError);
      expect(prompted()).toEqual([CONFIRM_IMPERSONATE]);
      expect(opened()).toEqual([]);
    });
  });

  describe("choosing the user", () => {
    const usersMatching =
      (...ids: string[]) =>
      () =>
        jsonResponse(ids.map((id) => ({ id, first_name: id })));
    const searched = (platform: ReturnType<typeof setup>["platform"]) =>
      platform.requests
        .filter((request) => pathOf(request) === "/v1/users")
        .map((request) => new URL(request.url).search);

    test("a user ID is used directly without searching", async () => {
      const { run, platform, created } = setup();

      await run({ user: "user_2x9k", yes: true, print: true });

      expect(searched(platform)).toEqual([]);
      expect(created()).toMatchObject([{ user_id: "user_2x9k" }]);
    });

    test("an email searches by exact email address", async () => {
      const { run, platform, created } = setup({ users: usersMatching("user_email") });

      await run({ user: "alice@example.com", yes: true, print: true });

      expect(searched(platform)).toEqual(["?email_address=alice%40example.com&limit=6"]);
      expect(created()).toMatchObject([{ user_id: "user_email" }]);
    });

    test("anything else searches by fuzzy query", async () => {
      const { run, platform, created } = setup({ users: usersMatching("user_alice") });

      await run({ user: "alice", yes: true, print: true });

      expect(searched(platform)).toEqual(["?query=alice&limit=6"]);
      expect(created()).toMatchObject([{ user_id: "user_alice" }]);
    });

    test("no match is a usage error naming the searched app and instance", async () => {
      const { run, created } = setup({ users: usersMatching() });

      const exit = await run({ user: "nobody", yes: true, print: true });

      expect(failureOf(exit)).toEqual(
        new UsageError({
          message: 'No user found matching "nobody" on Linked App (development).',
        }),
      );
      expect(created()).toEqual([]);
    });

    test("no match with --secret-key is a usage error without a scope", async () => {
      const { run, created } = setup({ users: usersMatching() });

      const exit = await run({
        user: "nobody@example.com",
        yes: true,
        print: true,
        secretKey: "sk_test_123",
      });

      expect(failureOf(exit)).toEqual(
        new UsageError({ message: 'No user found matching "nobody@example.com".' }),
      );
      expect(created()).toEqual([]);
    });

    test("several matches open the picker in human mode", async () => {
      const { run, platform, created } = setup({
        users: usersMatching("user_a", "user_b"),
        search: async () => "user_b",
      });

      await run({ user: "ali", yes: true, print: true });

      expect(platform.prompted).toEqual(['Multiple users match "ali" — pick one:']);
      expect(created()).toMatchObject([{ user_id: "user_b" }]);
    });

    test("several matches list the candidates in agent mode", async () => {
      const ids = ["user_1", "user_2", "user_3", "user_4", "user_5", "user_6"];
      const { run, created } = setup({ users: usersMatching(...ids) });

      const exit = await run({ user: "ali" }, "agent");

      expect(failureOf(exit)).toEqual(
        new UsageError({
          message:
            'Multiple users match "ali": user_1, user_2, user_3, user_4, user_5. Pass a specific user_id instead.',
        }),
      );
      expect(created()).toEqual([]);
    });

    test("no argument opens the picker in human mode", async () => {
      const { run, platform, created } = setup({ search: async () => "user_picked" });

      await run({ yes: true, print: true });

      expect(platform.prompted).toEqual(["Pick a user to impersonate:"]);
      expect(created()).toMatchObject([{ user_id: "user_picked" }]);
    });

    test("no argument is a usage error in agent mode", async () => {
      const { run, platform } = setup();

      const exit = await run({}, "agent");

      expect(failureOf(exit)).toEqual(
        new UsageError({
          message: "A user is required in agent mode. Pass it as a positional argument.",
        }),
      );
      expect(platform.prompted).toEqual([]);
    });
  });
});
