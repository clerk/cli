import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { captureLog, captureUi, runCommand } from "../../test/lib/effect.ts";
import { toFailure } from "../../lib/errors.ts";
import type { MultiselectOptions } from "../../lib/prompts.ts";
import { failureOf, fakePlatform, notARepo } from "../../test/lib/platform.ts";
import { securityFixProgram } from "./fix.ts";
import { INSECURE_CONFIG, SECURE_CONFIG } from "./fixtures.ts";
import { deepMerge } from "./merge.ts";
import { evaluate } from "./evaluate.ts";
import { formatScoreTransition } from "./format.ts";
import type { FixOptions, FixSummary } from "./types.ts";

/** The log output of a test, with ui output kept off the terminal. */
const output = Effect.gen(function* () {
  yield* captureUi;
  return yield* captureLog;
});

const CONFIG_DIR = "/fake-clerk";
const CWD = "/project";

/** Accepts whatever the caller preselected. */
const acceptPreselected = (config: MultiselectOptions<unknown>) => [
  ...(config.initialValues ?? []),
];

interface Captured {
  method: string;
  url: string;
  body: Record<string, unknown> | null;
}

type FetchImpl = (
  input: string,
  init: { method: string; body: string },
) => Response | Promise<Response>;

/**
 * A run of `clerk security fix` against the linked development instance. The
 * config API answers through `stubFetch` (serving {@link INSECURE_CONFIG}
 * until a test swaps it), the multiselect accepts what was preselected unless
 * `selections` scripts an answer, and a failed run fails with its error.
 */
const world = Effect.gen(function* () {
  const captured = yield* output;
  const requests: Captured[] = [];
  let currentFetch: FetchImpl;
  let mode: "human" | "agent" = "human";
  /** Answers for the next multiselects, in order. */
  const selections: unknown[][] = [];
  const multiselectCalls: MultiselectOptions<unknown>[] = [];

  /** Answers every request the run makes with `impl`. */
  const stubFetch = (impl: FetchImpl) => {
    currentFetch = impl;
  };

  const serve = (config: Record<string, unknown>) =>
    stubFetch(async (url, { method, body: text }) => {
      const body = text ? JSON.parse(text) : null;
      requests.push({ method, url, body });
      if (!url.includes("/config")) throw new Error(`Unexpected fetch: ${url}`);
      const result = method === "PATCH" ? deepMerge(config, body) : config;
      return new Response(JSON.stringify(result), { status: 200 });
    });
  serve(INSECURE_CONFIG);

  /** Runs the program against the linked dev instance; fails with its failure. */
  const run = Effect.fn("run")(function* (ids: string[] = [], options: FixOptions = {}) {
    const platform = fakePlatform({
      env: {
        CLERK_CONFIG_DIR: CONFIG_DIR,
        CLERK_PLATFORM_API_KEY: "test_key",
        CLERK_PLATFORM_API_URL: "https://test-api.clerk.com",
      },
      files: {
        [`${CONFIG_DIR}/config.json`]: JSON.stringify({
          profiles: {
            [CWD]: { workspaceId: "org_1", appId: "app_1", instances: { development: "ins_dev" } },
          },
        }),
      },
      respond: (request) =>
        currentFetch(request.url, { method: request.method, body: request.body }),
      spawn: notARepo,
      confirm: async () => true,
      multiselect: async (config) => {
        multiselectCalls.push(config);
        return selections.shift() ?? acceptPreselected(config);
      },
      select: async (config) => config.default,
    });
    const exit = yield* runCommand(
      securityFixProgram(ids, { ...options, cwd: CWD }),
      platform.layer,
      mode,
    );
    if (Exit.isFailure(exit)) {
      return yield* Effect.fail(failureOf(exit) ?? new Error(String(exit.cause)));
    }
  });

  return {
    captured,
    requests,
    selections,
    multiselectCalls,
    stubFetch,
    serve,
    run,
    setMode: (next: "human" | "agent") => {
      mode = next;
    },
    patches: () => requests.filter((r) => r.method === "PATCH"),
    readSummary: () => JSON.parse(captured.out) as FixSummary,
  };
});

type World = Effect.Success<typeof world>;

/** Asserts that `run` fails with an error `toThrow(expected)` accepts. */
const rejectsWith = (run: Effect.Effect<unknown, unknown>, expected: string | RegExp) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(run);
    expect(() => {
      throw error;
    }).toThrow(expected);
  });

describe("security fix", () => {
  describe("argument validation", () => {
    it.effect("breach detection leaves sign-in enforcement as a separate recommendation", () =>
      Effect.gen(function* () {
        const w = yield* world;
        yield* w.run(["breach-detection"], { yes: true, json: true });
        expect(w.patches()[0]!.body).toEqual({ auth_password: { disable_hibp: false } });
        const summary = w.readSummary();
        expect(summary.remaining).not.toContain("breach-detection");
        expect(summary.remaining).toContain("breach-detection-sign-in");
      }),
    );

    it.effect(
      "same-client protection can be fixed for email-link sign-in without email sign-up",
      () =>
        Effect.gen(function* () {
          const w = yield* world;
          w.serve(
            deepMerge(INSECURE_CONFIG, {
              auth_email: {
                used_for_sign_up: false,
                used_for_sign_in: true,
                sign_in_strategies: ["email_link"],
              },
            }),
          );
          yield* w.run(["email-link-same-client"], { yes: true, json: true });
          expect(w.patches()[0]!.body).toEqual({
            auth_attack_protection: { email_link_require_same_client: true },
          });
          const summary = w.readSummary();
          expect(summary.applied).toEqual(["email-link-same-client"]);
          expect(summary.skipped).toEqual([]);
        }),
    );

    it.effect("agent mode requires ids or --all", () =>
      Effect.gen(function* () {
        const w = yield* world;
        w.setMode("agent");
        yield* rejectsWith(w.run(), "Pass one or more check ids, or --all");
        expect(w.requests).toHaveLength(0);
      }),
    );

    it.effect(
      "human mode with no ids opens a picker preselecting the critical and recommended gaps",
      () =>
        Effect.gen(function* () {
          const w = yield* world;
          yield* w.run([], { yes: true, json: true });
          const summary = w.readSummary();
          expect(summary.applied).toContain("user-lockout");
          expect(summary.applied).not.toContain("mfa");
          expect(summary.applied).not.toContain("block-email-subaddresses");
          expect(summary.remaining).toContain("block-email-subaddresses");
          expect(summary.remaining).toContain("mfa");
        }),
    );

    it.effect("human mode picker on a secure instance has nothing to offer", () =>
      Effect.gen(function* () {
        const w = yield* world;
        w.serve(SECURE_CONFIG);
        yield* w.run([], { yes: true });
        expect(w.captured.err).toContain("Nothing to fix");
        expect(w.patches()).toHaveLength(0);
      }),
    );

    it.effect.each([false, true])(
      "interactive MFA selection requires a separate enrollment choice (required=%s)",
      (required) =>
        Effect.gen(function* () {
          const w = yield* world;
          w.selections.push(["mfa"]);
          w.selections.push(required ? ["mfa-required"] : []);
          yield* w.run([], { factors: ["authenticator"], yes: true, json: true });

          expect(w.multiselectCalls).toHaveLength(2);
          expect(w.multiselectCalls[1]).toMatchObject({
            initialValues: [],
            required: false,
            options: [{ value: "mfa-required" }],
          });
          expect(w.patches()[0]!.body).toEqual({
            auth_multi_factor: {
              authenticator_app: { enabled: true },
              ...(required && { required_for_sign_up: true }),
            },
          });
          const summary = w.readSummary();
          expect(summary.applied.includes("mfa-required")).toBe(required);
          expect(summary.remaining.includes("mfa-required")).toBe(!required);
        }),
    );

    const PHONE_ONLY = deepMerge(INSECURE_CONFIG, {
      auth_email: { used_for_sign_up: false, used_for_sign_in: false },
    });

    it.effect("email-link sign-in also requires links to open on the same device", () =>
      Effect.gen(function* () {
        const w = yield* world;
        w.serve(PHONE_ONLY);
        yield* w.run(["passwordless-auth"], { strategy: "email-link", yes: true, json: true });
        expect(w.patches()[0]!.body).toEqual({
          auth_email: { used_for_sign_in: true, sign_in_strategies: ["email_link"] },
          auth_attack_protection: { email_link_require_same_client: true },
        });
        const summary = w.readSummary();
        expect(summary.applied).toEqual(["passwordless-auth"]);
        expect(summary.remaining).not.toContain("email-link-same-client");
      }),
    );

    it.effect("email-code sign-in also verifies the email at sign-up", () =>
      Effect.gen(function* () {
        const w = yield* world;
        yield* w.run(["passwordless-auth"], { strategy: "email-code", yes: true, json: true });
        expect(w.patches()[0]!.body).toEqual({
          auth_email: {
            used_for_sign_in: true,
            sign_in_strategies: ["email_code"],
            verify_at_sign_up: true,
            verification_strategies: ["email_link"],
          },
        });
        expect(w.readSummary().remaining).not.toContain("email-verification");
      }),
    );

    it.effect("explicit ids never grow, even when they unblock another check", () =>
      Effect.gen(function* () {
        const w = yield* world;
        yield* w.run(["mfa"], { factors: ["authenticator"], yes: true, json: true });
        expect(w.patches()[0]!.body).not.toHaveProperty("auth_multi_factor.required_for_sign_in");
        const summary = w.readSummary();
        expect(summary.applied).toEqual(["mfa"]);
        expect(summary.remaining).toContain("mfa-required");
      }),
    );

    it.effect("rejects ids together with --all", () =>
      Effect.gen(function* () {
        const w = yield* world;
        yield* rejectsWith(w.run(["user-lockout"], { all: true }), "not both");
      }),
    );

    it.effect("rejects unknown ids and lists the valid ones", () =>
      Effect.gen(function* () {
        const w = yield* world;
        yield* rejectsWith(w.run(["nope"]), /Unknown check: nope.*Valid ids: bot-protection/s);
        expect(w.requests).toHaveLength(0);
      }),
    );

    it.effect("agent mode requires --yes", () =>
      Effect.gen(function* () {
        const w = yield* world;
        w.setMode("agent");
        yield* rejectsWith(w.run(["user-lockout"]), "Pass --yes");
        expect(w.requests).toHaveLength(0);
      }),
    );

    it.effect("a blocked id without its prerequisite is reported before anything is written", () =>
      Effect.gen(function* () {
        const w = yield* world;
        yield* rejectsWith(
          w.run(["mfa-required", "user-lockout"], { yes: true }),
          /manual change:.*mfa-required: Make "Two-factor authentication" available first/s,
        );
        expect(w.patches()).toHaveLength(0);
      }),
    );
  });

  it.effect("applies one merged patch for several ids", () =>
    Effect.gen(function* () {
      const w = yield* world;
      yield* w.run(["user-lockout", "lockout-threshold", "device-trust"], { yes: true });
      expect(w.patches()).toHaveLength(1);
      expect(w.patches()[0]!.body).toEqual({
        auth_attack_protection: { user_lockout: { enabled: true, max_attempts: 10 } },
        auth_password: { device_trust: { enabled: true } },
      });
      // Catalog order: prerequisites and critical checks first.
      expect(w.captured.err).toContain("Applied: user-lockout, device-trust, lockout-threshold");
    }),
  );

  it.effect("--all fixes the critical and recommended gaps and leaves good-to-have alone", () =>
    Effect.gen(function* () {
      const w = yield* world;
      yield* w.run([], { all: true, yes: true, json: true });
      const body = w.patches()[0]!.body!;
      expect(body.auth_password).toMatchObject({ min_length: 8 });
      expect(body).not.toHaveProperty("auth_multi_factor");
      expect(body).not.toHaveProperty("session_settings");
      const summary = w.readSummary();
      expect(summary.remaining.sort()).toEqual([
        "block-disposable-email",
        "block-email-subaddresses",
        "email-link-same-client",
        "mfa",
        "mfa-required",
        "session-lifetime",
      ]);
    }),
  );

  it.effect("--all --good-to-have fixes every unmet recommendation with a patch", () =>
    Effect.gen(function* () {
      const w = yield* world;
      yield* w.run([], { all: true, goodToHave: true, yes: true });
      const body = w.patches()[0]!.body!;
      expect(body).toHaveProperty("session_settings");
      expect(body).toHaveProperty("auth_access_control");

      const projected = deepMerge(INSECURE_CONFIG, body);
      const remaining = evaluate(
        { config: projected, environmentType: "development" },
        { appId: "app_1", instanceId: "ins_dev", environmentType: "development", label: "" },
      ).filter((f) => f.status !== "met");
      // Enabling passkeys also satisfies the passwordless check.
      expect(remaining.map((f) => f.id).sort()).toEqual(["mfa", "mfa-required"]);
    }),
  );

  it.effect("--dry-run sends the patch with dry_run=true", () =>
    Effect.gen(function* () {
      const w = yield* world;
      yield* w.run(["user-lockout"], { dryRun: true });
      expect(w.patches()).toHaveLength(1);
      expect(w.patches()[0]!.url).toContain("dry_run=true");
      expect(w.captured.err).toContain("[dry-run]");
    }),
  );

  it.effect("met ids are skipped and nothing is sent", () =>
    Effect.gen(function* () {
      const w = yield* world;
      w.serve(SECURE_CONFIG);
      yield* w.run(["user-lockout"], { yes: true });
      expect(w.patches()).toHaveLength(0);
      expect(w.captured.err).toMatch(/Skipping .*user-lockout.*: already met/);
      expect(w.captured.err).toContain("Nothing to fix");
    }),
  );

  it.effect("not applicable ids are skipped", () =>
    Effect.gen(function* () {
      const w = yield* world;
      w.serve({ ...INSECURE_CONFIG, auth_phone: { used_for_sign_up: false } });
      yield* w.run(["phone-verification"], { yes: true });
      expect(w.captured.err).toMatch(/Skipping .*phone-verification.*: not applicable/);
    }),
  );

  it.effect("agent mode prints a JSON summary with the score change on stdout", () =>
    Effect.gen(function* () {
      const w = yield* world;
      w.setMode("agent");
      yield* w.run(["user-lockout", "bot-protection"], { yes: true });
      const summary = w.readSummary();
      expect(summary).toMatchObject({
        changed: true,
        dryRun: false,
        applied: ["bot-protection", "user-lockout"],
        skipped: [],
      });
      expect(summary.score.after.met).toBe(summary.score.before.met + 2);
      expect(summary.remaining).not.toContain("user-lockout");
      expect(summary.remaining).toContain("device-trust");
      expect(w.captured.err).toContain("Grade");
    }),
  );

  it.effect("--json prints the summary in human mode too", () =>
    Effect.gen(function* () {
      const w = yield* world;
      yield* w.run(["user-lockout"], { yes: true, json: true });
      expect(w.readSummary().applied).toEqual(["user-lockout"]);
    }),
  );

  it.effect("the after-score comes from the server's response, not the local projection", () =>
    Effect.gen(function* () {
      const w = yield* world;
      // A server that ignores the patch must not be reported as an improvement.
      w.stubFetch(async (input, init) => {
        w.requests.push({ method: init.method, url: input, body: null });
        return new Response(JSON.stringify(INSECURE_CONFIG), { status: 200 });
      });
      yield* w.run(["user-lockout"], { yes: true, json: true });
      const summary = w.readSummary();
      expect(summary.score.after).toEqual(summary.score.before);
      expect(summary.remaining).toContain("user-lockout");
    }),
  );

  it.effect("dry-run scores the server's `after` envelope layered over the fetched document", () =>
    Effect.gen(function* () {
      const w = yield* world;
      // The Platform API answers a dry-run with only the touched sections.
      w.stubFetch(async (input, init) => {
        const method = init.method;
        const body = init.body ? JSON.parse(init.body) : null;
        w.requests.push({ method, url: input, body });
        if (method !== "PATCH")
          return new Response(JSON.stringify(INSECURE_CONFIG), { status: 200 });
        const touched = Object.keys(body);
        const pick = (doc: Record<string, unknown>) =>
          Object.fromEntries(touched.map((k) => [k, doc[k]]));
        const envelope = {
          config_version: "v1_x",
          dry_run: true,
          before: pick(INSECURE_CONFIG),
          after: pick(deepMerge(INSECURE_CONFIG, body)),
        };
        return new Response(JSON.stringify(envelope), { status: 200 });
      });
      yield* w.run(["user-lockout"], { dryRun: true, json: true });
      const summary = w.readSummary();
      expect(summary.score.after.met).toBe(summary.score.before.met + 1);
      expect(summary.score.after.total).toBe(summary.score.before.total);
      expect(summary.remaining).not.toContain("user-lockout");
    }),
  );

  it.effect("a partial PATCH response is merged over the fetched document", () =>
    Effect.gen(function* () {
      const w = yield* world;
      w.stubFetch(async (input, init) => {
        const method = init.method;
        const body = init.body ? JSON.parse(init.body) : null;
        w.requests.push({ method, url: input, body });
        const doc =
          method === "PATCH"
            ? { auth_password: deepMerge(INSECURE_CONFIG, body).auth_password }
            : INSECURE_CONFIG;
        return new Response(JSON.stringify(doc), { status: 200 });
      });
      yield* w.run(["device-trust"], { yes: true, json: true });
      const summary = w.readSummary();
      expect(summary.score.after.total).toBe(summary.score.before.total);
      expect(summary.score.after.met).toBe(summary.score.before.met + 1);
    }),
  );

  it.effect("--all with --dry-run reports the projected score", () =>
    Effect.gen(function* () {
      const w = yield* world;
      yield* w.run([], { all: true, goodToHave: true, dryRun: true, json: true });
      const summary = w.readSummary();
      expect(summary.dryRun).toBe(true);
      expect(summary.changed).toBe(true);
      expect(summary.remaining.sort()).toEqual(["mfa", "mfa-required"]);
      expect(w.captured.err).toContain("[dry-run] projected");
    }),
  );

  it.effect("agent mode summary for nothing to fix", () =>
    Effect.gen(function* () {
      const w = yield* world;
      w.setMode("agent");
      w.serve(SECURE_CONFIG);
      yield* w.run(["user-lockout"], { yes: true });
      const summary = w.readSummary();
      expect(summary).toMatchObject({
        changed: false,
        applied: [],
        skipped: [{ id: "user-lockout", reason: "met" }],
        dryRun: false,
        remaining: [],
      });
      expect(summary.score.after).toEqual(summary.score.before);
    }),
  );

  it.effect("a manual id in the selection points at the fixable subset", () =>
    Effect.gen(function* () {
      const w = yield* world;
      let error: unknown;
      yield* w
        .run(["mfa-required", "user-lockout", "device-trust"], { yes: true })
        .pipe(Effect.catch((e) => Effect.sync(() => (error = e))));
      const { examples } = error as { examples: Array<{ command: string }> };
      expect(examples[0]!.command).toBe(
        "clerk security fix user-lockout device-trust --app app_1 --instance ins_dev",
      );
    }),
  );

  it.effect("requires MFA enrollment even when sign-in second-factor verification is enabled", () =>
    Effect.gen(function* () {
      const w = yield* world;
      w.serve(
        deepMerge(SECURE_CONFIG, {
          auth_multi_factor: { required_for_sign_in: true, required_for_sign_up: false },
        }),
      );
      yield* w.run(["mfa-required"], { yes: true, json: true });
      expect(w.patches()[0]!.body).toEqual({
        auth_multi_factor: { required_for_sign_up: true },
      });
      expect(w.readSummary().remaining).not.toContain("mfa-required");
    }),
  );

  it.effect.each([true, false])(
    "sign-in breach fix enables HIBP when enforcement is %s",
    (enforce) =>
      Effect.gen(function* () {
        const w = yield* world;
        w.serve(
          deepMerge(SECURE_CONFIG, {
            auth_password: { disable_hibp: true, enforce_hibp_on_sign_in: enforce },
          }),
        );
        yield* w.run(["breach-detection-sign-in"], { yes: true, json: true });
        expect(w.patches()[0]!.body).toEqual({
          auth_password: { disable_hibp: false, enforce_hibp_on_sign_in: true },
        });
        const summary = w.readSummary();
        expect(summary.remaining).not.toContain("breach-detection-sign-in");
        expect(summary.remaining).not.toContain("breach-detection");
      }),
  );

  describe("decisions", () => {
    it.effect("passwordless fix remains available with a connection-only OAuth provider", () =>
      Effect.gen(function* () {
        const w = yield* world;
        w.serve(
          deepMerge(INSECURE_CONFIG, {
            connection_oauth_google: { enabled: true, authenticatable: false },
          }),
        );
        yield* w.run(["passwordless-auth"], { strategy: "email-code", yes: true });
        expect(w.patches()[0]!.body).toMatchObject({
          auth_email: { used_for_sign_in: true, sign_in_strategies: ["email_code"] },
        });
      }),
    );

    it.effect.each([false, true])("rejects backup codes alone before writing (all=%s)", (all) =>
      Effect.gen(function* () {
        const w = yield* world;
        yield* rejectsWith(
          w.run(all ? [] : ["mfa"], {
            all,
            factors: ["backup-code"],
            yes: true,
          }),
          "Backup codes require another second factor",
        );
        expect(w.patches()).toHaveLength(0);
      }),
    );

    it.effect("accepts SMS with backup codes", () =>
      Effect.gen(function* () {
        const w = yield* world;
        yield* w.run(["mfa"], { factors: ["sms,backup-code"], yes: true });
        expect(w.patches()[0]!.body).toEqual({
          auth_multi_factor: { backup_code: { enabled: true } },
          auth_phone: { used_for_second_factor: true, second_factor_strategies: ["phone_code"] },
        });
      }),
    );

    it.effect("--factors applies the chosen second factors", () =>
      Effect.gen(function* () {
        const w = yield* world;
        yield* w.run(["mfa"], { factors: ["authenticator,sms"], yes: true, json: true });
        expect(w.patches()[0]!.body).toEqual({
          auth_multi_factor: { authenticator_app: { enabled: true } },
          auth_phone: { used_for_second_factor: true, second_factor_strategies: ["phone_code"] },
        });
        const summary = w.readSummary();
        expect(summary.decisions).toEqual({ mfa: ["authenticator", "sms"] });
        expect(summary.remaining).not.toContain("mfa");
      }),
    );

    it.effect("--factors may be repeated", () =>
      Effect.gen(function* () {
        const w = yield* world;
        yield* w.run(["mfa"], { factors: ["authenticator", "backup-code"], yes: true, json: true });
        expect(w.readSummary().decisions.mfa).toEqual(["authenticator", "backup-code"]);
      }),
    );

    it.effect("rejects an unknown factor", () =>
      Effect.gen(function* () {
        const w = yield* world;
        yield* rejectsWith(
          w.run(["mfa"], { factors: ["totp"], yes: true }),
          "Unknown --factors value for mfa: totp. Choose from authenticator, backup-code, sms.",
        );
        expect(w.patches()).toHaveLength(0);
      }),
    );

    it.effect("agent mode without --factors is a usage error with the suggested command", () =>
      Effect.gen(function* () {
        const w = yield* world;
        w.setMode("agent");
        let error: unknown;
        yield* w
          .run(["mfa"], { yes: true })
          .pipe(Effect.catch((e) => Effect.sync(() => (error = e))));
        const { message, examples } = error as {
          message: string;
          examples: Array<{ command: string }>;
        };
        expect(message).toContain("mfa needs --factors (authenticator, backup-code, sms)");
        expect(examples[0]!.command).toBe(
          "clerk security fix mfa --factors authenticator,backup-code --app app_1 --instance ins_dev --yes",
        );
        expect(w.patches()).toHaveLength(0);
      }),
    );

    it.effect("human mode asks for the factors, preselecting the suggestion", () =>
      Effect.gen(function* () {
        const w = yield* world;
        yield* w.run(["mfa"], { yes: true, json: true });
        expect(w.patches()[0]!.body).toEqual({
          auth_multi_factor: {
            authenticator_app: { enabled: true },
            backup_code: { enabled: true },
          },
        });
      }),
    );

    it.effect("--strategy applies a single passwordless method", () =>
      Effect.gen(function* () {
        const w = yield* world;
        yield* w.run(["passwordless-auth"], { strategy: "passkey", yes: true, json: true });
        expect(w.patches()[0]!.body).toEqual({ auth_passkey: { used_for_sign_in: true } });
      }),
    );

    it.effect(
      "human mode asks for the strategy, defaulting to an identifier already collected",
      () =>
        Effect.gen(function* () {
          const w = yield* world;
          yield* w.run(["passwordless-auth"], { yes: true, json: true });
          expect(w.patches()[0]!.body).toMatchObject({
            auth_email: { used_for_sign_in: true, sign_in_strategies: ["email_code"] },
          });
        }),
    );

    it.effect("fixing mfa in the same call unblocks mfa-required, prerequisite first", () =>
      Effect.gen(function* () {
        const w = yield* world;
        yield* w.run(["mfa-required", "mfa"], {
          factors: ["authenticator"],
          yes: true,
          json: true,
        });
        expect(w.patches()[0]!.body).toEqual({
          auth_multi_factor: { authenticator_app: { enabled: true }, required_for_sign_up: true },
        });
        const summary = w.readSummary();
        expect(summary.applied).toEqual(["mfa", "mfa-required"]);
        expect(summary.remaining).not.toContain("mfa-required");
      }),
    );

    it.effect("--all --good-to-have with --factors includes mfa and what it unblocks", () =>
      Effect.gen(function* () {
        const w = yield* world;
        yield* w.run([], {
          all: true,
          goodToHave: true,
          factors: ["authenticator", "backup-code"],
          yes: true,
          json: true,
        });
        const summary = w.readSummary();
        expect(summary.applied).toContain("mfa");
        expect(summary.applied).toContain("mfa-required");
        expect(summary.remaining).toEqual([]);
        expect(summary.score.after.grade).toBe("A");
      }),
    );
  });

  describe("score line", () => {
    it("shows an arrow only when the grade changes", () => {
      const score = (grade: "C" | "B", met: number) => ({
        grade,
        percent: 0,
        met,
        total: 19,
        hasCriticalGap: true,
      });
      const strip = (s: string) => s.replace(new RegExp(String.raw`\x1b\[[0-9;]*m`, "g"), "");
      expect(strip(formatScoreTransition(score("C", 11), score("C", 13), false))).toBe(
        "Grade C · 13 of 19 recommendations met",
      );
      expect(strip(formatScoreTransition(score("C", 11), score("B", 16), true))).toBe(
        "[dry-run] projected Grade C → B · 16 of 19 recommendations met",
      );
    });
  });

  describe("plan gating", () => {
    const PLAN_402 = JSON.stringify({
      errors: [
        {
          code: "unsupported_subscription_plan_features",
          message: "Unsupported subscription plan features",
          meta: { unsupported_features: ["app:passkey"] },
        },
      ],
    });

    function serveRejectingWrites(w: World) {
      w.stubFetch(async (input, init) => {
        const method = init.method;
        w.requests.push({ method, url: input, body: null });
        if (method === "PATCH") return new Response(PLAN_402, { status: 402 });
        return new Response(JSON.stringify(INSECURE_CONFIG), { status: 200 });
      });
    }

    it.effect("a 402 names the gated checks and offers the rest", () =>
      Effect.gen(function* () {
        const w = yield* world;
        serveRejectingWrites(w);
        let error: unknown;
        yield* w
          .run(["passkeys", "user-lockout"], { yes: true })
          .pipe(Effect.catch((e) => Effect.sync(() => (error = e))));
        const e = error as { code: string; message: string; examples: Array<{ command: string }> };
        expect(toFailure(error)).toMatchObject({ code: "plan_insufficient" });
        expect(e.message).toBe("passkeys needs a plan that includes app:passkey.");
        expect(e.examples[0]!.command).toBe(
          "clerk security fix user-lockout --app app_1 --instance ins_dev",
        );
      }),
    );

    it.effect("the subset command keeps decision flags", () =>
      Effect.gen(function* () {
        const w = yield* world;
        serveRejectingWrites(w);
        let error: unknown;
        yield* w
          .run(["passkeys", "mfa"], { factors: ["authenticator"], yes: true })
          .pipe(Effect.catch((e) => Effect.sync(() => (error = e))));
        const e = error as { examples: Array<{ command: string }> };
        expect(e.examples[0]!.command).toBe(
          "clerk security fix mfa --factors authenticator --app app_1 --instance ins_dev",
        );
      }),
    );

    it.effect.each([false, true])(
      "passkey strategy is excluded from plan-error retries (other fixes=%s)",
      (otherFixes) =>
        Effect.gen(function* () {
          const w = yield* world;
          serveRejectingWrites(w);
          let error: unknown;
          yield* w
            .run(["passwordless-auth", ...(otherFixes ? ["user-lockout"] : [])], {
              strategy: "passkey",
              yes: true,
            })
            .pipe(Effect.catch((e) => Effect.sync(() => (error = e))));
          const e = error as { message: string; examples?: Array<{ command: string }> };
          expect(e.message).toBe("passwordless-auth needs a plan that includes app:passkey.");
          expect(e.examples?.map((example) => example.command)).toEqual(
            otherFixes
              ? ["clerk security fix user-lockout --app app_1 --instance ins_dev"]
              : undefined,
          );
        }),
    );

    it.effect("a free passwordless strategy remains in the retry when passkeys are rejected", () =>
      Effect.gen(function* () {
        const w = yield* world;
        serveRejectingWrites(w);
        let error: unknown;
        yield* w
          .run(["passwordless-auth", "passkeys"], {
            strategy: "email-code",
            yes: true,
          })
          .pipe(Effect.catch((e) => Effect.sync(() => (error = e))));
        const e = error as { examples: Array<{ command: string }> };
        expect(e.examples[0]!.command).toBe(
          "clerk security fix passwordless-auth --strategy email-code --app app_1 --instance ins_dev",
        );
      }),
    );

    it.effect.each([false, true])(
      "MFA plan failure omits dependent enrollment from the retry (other fixes=%s)",
      (otherFixes) =>
        Effect.gen(function* () {
          const w = yield* world;
          w.stubFetch(async (_url, init) => {
            if (init.method === "PATCH") {
              return new Response(PLAN_402.replace("app:passkey", "app:mfa_totp"), { status: 402 });
            }
            return new Response(JSON.stringify(INSECURE_CONFIG), { status: 200 });
          });
          let error: unknown;
          yield* w
            .run(["mfa-required", "mfa", ...(otherFixes ? ["user-lockout"] : [])], {
              factors: ["authenticator"],
              yes: true,
            })
            .pipe(Effect.catch((e) => Effect.sync(() => (error = e))));
          const e = error as { code: string; examples?: Array<{ command: string }> };
          expect(toFailure(error)).toMatchObject({ code: "plan_insufficient" });
          if (otherFixes) {
            expect(e.examples?.map((example) => example.command)).toEqual([
              "clerk security fix user-lockout --app app_1 --instance ins_dev",
            ]);
            w.serve(INSECURE_CONFIG);
            yield* w.run(["user-lockout"], { yes: true });
            expect(w.patches()).toHaveLength(1);
          } else {
            expect(e.examples).toBeUndefined();
          }
        }),
    );

    it.effect("mfa is gated by the chosen factors, not every MFA feature", () =>
      Effect.gen(function* () {
        const w = yield* world;
        w.stubFetch(async (_url, init) => {
          if (init.method === "PATCH") {
            return new Response(PLAN_402.replace("app:passkey", "app:mfa_backup_code"), {
              status: 402,
            });
          }
          return new Response(JSON.stringify(INSECURE_CONFIG), { status: 200 });
        });
        let error: unknown;
        yield* w
          .run(["mfa", "mfa-required", "user-lockout"], {
            factors: ["authenticator"],
            yes: true,
          })
          .pipe(Effect.catch((e) => Effect.sync(() => (error = e))));
        const e = error as { message: string; examples?: unknown };
        expect(e.message).toBe("This change needs a plan that includes app:mfa_backup_code.");
        // Nothing was dropped, so the retry would be the same failing command.
        expect(e.examples).toBeUndefined();
      }),
    );

    it.effect("no example when every selected check is gated", () =>
      Effect.gen(function* () {
        const w = yield* world;
        serveRejectingWrites(w);
        let error: unknown;
        yield* w
          .run(["passkeys"], { yes: true })
          .pipe(Effect.catch((e) => Effect.sync(() => (error = e))));
        expect((error as { examples?: unknown }).examples).toBeUndefined();
      }),
    );

    it.effect("other API errors pass through untouched", () =>
      Effect.gen(function* () {
        const w = yield* world;
        w.stubFetch(async (input, init) => {
          const method = init.method;
          w.requests.push({ method, url: input, body: null });
          if (method === "PATCH")
            return new Response('{"errors":[{"code":"boom"}]}', { status: 500 });
          return new Response(JSON.stringify(INSECURE_CONFIG), { status: 200 });
        });
        let error: unknown;
        yield* w
          .run(["user-lockout"], { yes: true })
          .pipe(Effect.catch((e) => Effect.sync(() => (error = e))));
        // The API failure reaches the handler as the plain `Failure` it renders.
        expect(toFailure(error)).toMatchObject({
          kind: "api",
          code: "boom",
        });
      }),
    );
  });

  describe("custom flow warning", () => {
    it.effect("names the checks a custom flow must accommodate before confirming", () =>
      Effect.gen(function* () {
        const w = yield* world;
        yield* w.run(["bot-protection", "user-lockout"], { yes: true });
        expect(w.captured.err).toContain("custom flows must be updated");
        expect(w.captured.err).toContain(
          "bot-protection: Custom sign-up flows must render the CAPTCHA widget",
        );
        expect(w.captured.err).not.toContain("user-lockout:");
      }),
    );

    it.effect("stays silent when nothing affects flows", () =>
      Effect.gen(function* () {
        const w = yield* world;
        yield* w.run(["user-lockout"], { yes: true });
        expect(w.captured.err).not.toContain("custom flows");
      }),
    );
  });
});
