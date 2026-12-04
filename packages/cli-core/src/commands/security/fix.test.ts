import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { toFailure } from "../../lib/errors.ts";
import type { MultiselectOptions } from "../../lib/prompts.ts";
import { _setConfigDir } from "../../startup/config.ts";
import { _resetMode } from "../../startup/mode.ts";
import { runCommandEffect } from "../../test/lib/command.ts";
import { failureOf, fakePlatform, notARepo } from "../../test/lib/platform.ts";
import { captureUi, useCaptureLog } from "../../test/lib/stubs.ts";
import { securityFixProgram } from "./fix.ts";
import { INSECURE_CONFIG, SECURE_CONFIG } from "./fixtures.ts";
import { deepMerge } from "./merge.ts";
import type { FixOptions, FixSummary } from "./types.ts";

const CONFIG_DIR = "/fake-clerk";
const CWD = "/project";

/** Accepts whatever the caller preselected. */
const acceptPreselected = async (config: MultiselectOptions<unknown>) => [
  ...(config.initialValues ?? []),
];
const multiselect = mock(acceptPreselected);

interface Captured {
  method: string;
  url: string;
  body: Record<string, unknown> | null;
}

type FetchImpl = (
  input: string,
  init: { method: string; body: string },
) => Response | Promise<Response>;

describe("security fix", () => {
  let requests: Captured[];
  let currentFetch: FetchImpl;
  let mode: "human" | "agent";
  const captured = useCaptureLog();
  let uiCapture: ReturnType<typeof captureUi>;

  /** Answers every request the run makes with `impl`. */
  function stubFetch(impl: FetchImpl): void {
    currentFetch = impl;
  }

  function serve(config: Record<string, unknown>) {
    stubFetch(async (url, { method, body: text }) => {
      const body = text ? JSON.parse(text) : null;
      requests.push({ method, url, body });
      if (!url.includes("/config")) throw new Error(`Unexpected fetch: ${url}`);
      const result = method === "PATCH" ? deepMerge(config, body) : config;
      return new Response(JSON.stringify(result), { status: 200 });
    });
  }

  const readSummary = () => JSON.parse(captured.out) as FixSummary;

  /** Runs the program against the linked dev instance; rejects with its failure. */
  async function run(ids: string[] = [], options: FixOptions = {}) {
    const platform = fakePlatform({
      env: {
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
      multiselect,
      select: async (config) => config.default,
    });
    const exit = await runCommandEffect(
      securityFixProgram(ids, { ...options, cwd: CWD }),
      platform.layer,
      mode,
    );
    if (exit._tag === "Failure") throw failureOf(exit) ?? new Error(String(exit.cause));
  }

  const patches = () => requests.filter((r) => r.method === "PATCH");

  beforeEach(() => {
    _setConfigDir(CONFIG_DIR);
    uiCapture = captureUi();
    uiCapture.install();
    mode = "human";
    requests = [];
    multiselect.mockReset();
    multiselect.mockImplementation(acceptPreselected);
    serve(INSECURE_CONFIG);
  });

  afterEach(() => {
    uiCapture.teardown();
    _setConfigDir(undefined);
    _resetMode();
  });

  describe("argument validation", () => {
    test("breach detection leaves sign-in enforcement as a separate recommendation", async () => {
      await run(["breach-detection"], { yes: true, json: true });
      expect(patches()[0]!.body).toEqual({ auth_password: { disable_hibp: false } });
      const summary = readSummary();
      expect(summary.remaining).not.toContain("breach-detection");
      expect(summary.remaining).toContain("breach-detection-sign-in");
    });

    test("same-client protection can be fixed for email-link sign-in without email sign-up", async () => {
      serve(
        deepMerge(INSECURE_CONFIG, {
          auth_email: {
            used_for_sign_up: false,
            used_for_sign_in: true,
            sign_in_strategies: ["email_link"],
          },
        }),
      );
      await run(["email-link-same-client"], { yes: true, json: true });
      expect(patches()[0]!.body).toEqual({
        auth_attack_protection: { email_link_require_same_client: true },
      });
      const summary = readSummary();
      expect(summary.applied).toEqual(["email-link-same-client"]);
      expect(summary.skipped).toEqual([]);
    });

    test("agent mode requires ids or --all", async () => {
      mode = "agent";
      await expect(run()).rejects.toThrow("Pass one or more check ids, or --all");
      expect(requests).toHaveLength(0);
    });

    test("human mode with no ids opens a picker preselecting the critical and recommended gaps", async () => {
      await run([], { yes: true, json: true });
      const summary = readSummary();
      expect(summary.applied).toContain("user-lockout");
      expect(summary.applied).not.toContain("mfa");
      expect(summary.applied).not.toContain("block-email-subaddresses");
      expect(summary.remaining).toContain("block-email-subaddresses");
      expect(summary.remaining).toContain("mfa");
    });

    test("human mode picker on a secure instance has nothing to offer", async () => {
      serve(SECURE_CONFIG);
      await run([], { yes: true });
      expect(captured.err).toContain("Nothing to fix");
      expect(patches()).toHaveLength(0);
    });

    test.each([false, true])(
      "interactive MFA selection requires a separate enrollment choice (required=%s)",
      async (required) => {
        multiselect.mockResolvedValueOnce(["mfa"]);
        multiselect.mockResolvedValueOnce(required ? ["mfa-required"] : []);
        await run([], { factors: ["authenticator"], yes: true, json: true });

        expect(multiselect).toHaveBeenCalledTimes(2);
        expect(multiselect.mock.calls[1]![0]).toMatchObject({
          initialValues: [],
          required: false,
          options: [{ value: "mfa-required" }],
        });
        expect(patches()[0]!.body).toEqual({
          auth_multi_factor: {
            authenticator_app: { enabled: true },
            ...(required && { required_for_sign_up: true }),
          },
        });
        const summary = readSummary();
        expect(summary.applied.includes("mfa-required")).toBe(required);
        expect(summary.remaining.includes("mfa-required")).toBe(!required);
      },
    );

    const PHONE_ONLY = deepMerge(INSECURE_CONFIG, {
      auth_email: { used_for_sign_up: false, used_for_sign_in: false },
    });

    test("email-link sign-in also requires links to open on the same device", async () => {
      serve(PHONE_ONLY);
      await run(["passwordless-auth"], { strategy: "email-link", yes: true, json: true });
      expect(patches()[0]!.body).toEqual({
        auth_email: { used_for_sign_in: true, sign_in_strategies: ["email_link"] },
        auth_attack_protection: { email_link_require_same_client: true },
      });
      const summary = readSummary();
      expect(summary.applied).toEqual(["passwordless-auth"]);
      expect(summary.remaining).not.toContain("email-link-same-client");
    });

    test("email-code sign-in also verifies the email at sign-up", async () => {
      await run(["passwordless-auth"], { strategy: "email-code", yes: true, json: true });
      expect(patches()[0]!.body).toEqual({
        auth_email: {
          used_for_sign_in: true,
          sign_in_strategies: ["email_code"],
          verify_at_sign_up: true,
          verification_strategies: ["email_link"],
        },
      });
      expect(readSummary().remaining).not.toContain("email-verification");
    });

    test("explicit ids never grow, even when they unblock another check", async () => {
      await run(["mfa"], { factors: ["authenticator"], yes: true, json: true });
      expect(patches()[0]!.body).not.toHaveProperty("auth_multi_factor.required_for_sign_in");
      const summary = readSummary();
      expect(summary.applied).toEqual(["mfa"]);
      expect(summary.remaining).toContain("mfa-required");
    });

    test("rejects ids together with --all", async () => {
      await expect(run(["user-lockout"], { all: true })).rejects.toThrow("not both");
    });

    test("rejects unknown ids and lists the valid ones", async () => {
      await expect(run(["nope"])).rejects.toThrow(
        /Unknown check: nope.*Valid ids: bot-protection/s,
      );
      expect(requests).toHaveLength(0);
    });

    test("agent mode requires --yes", async () => {
      mode = "agent";
      await expect(run(["user-lockout"])).rejects.toThrow("Pass --yes");
      expect(requests).toHaveLength(0);
    });

    test("a blocked id without its prerequisite is reported before anything is written", async () => {
      await expect(run(["mfa-required", "user-lockout"], { yes: true })).rejects.toThrow(
        /manual change:.*mfa-required: Make "Two-factor authentication" available first/s,
      );
      expect(patches()).toHaveLength(0);
    });
  });

  test("applies one merged patch for several ids", async () => {
    await run(["user-lockout", "lockout-threshold", "device-trust"], { yes: true });
    expect(patches()).toHaveLength(1);
    expect(patches()[0]!.body).toEqual({
      auth_attack_protection: { user_lockout: { enabled: true, max_attempts: 10 } },
      auth_password: { device_trust: { enabled: true } },
    });
    // Catalog order: prerequisites and critical checks first.
    expect(captured.err).toContain("Applied: user-lockout, device-trust, lockout-threshold");
  });

  test("--all fixes the critical and recommended gaps and leaves good-to-have alone", async () => {
    await run([], { all: true, yes: true, json: true });
    const body = patches()[0]!.body!;
    expect(body.auth_password).toMatchObject({ min_length: 8 });
    expect(body).not.toHaveProperty("auth_multi_factor");
    expect(body).not.toHaveProperty("session_settings");
    const summary = readSummary();
    expect(summary.remaining.sort()).toEqual([
      "block-disposable-email",
      "block-email-subaddresses",
      "email-link-same-client",
      "mfa",
      "mfa-required",
      "session-lifetime",
    ]);
  });

  test("--all --good-to-have fixes every unmet recommendation with a patch", async () => {
    await run([], { all: true, goodToHave: true, yes: true });
    const body = patches()[0]!.body!;
    expect(body).toHaveProperty("session_settings");
    expect(body).toHaveProperty("auth_access_control");

    const { evaluate } = await import("./evaluate.ts");
    const projected = deepMerge(INSECURE_CONFIG, body);
    const remaining = evaluate(
      { config: projected, environmentType: "development" },
      { appId: "app_1", instanceId: "ins_dev", environmentType: "development", label: "" },
    ).filter((f) => f.status !== "met");
    // Enabling passkeys also satisfies the passwordless check.
    expect(remaining.map((f) => f.id).sort()).toEqual(["mfa", "mfa-required"]);
  });

  test("--dry-run sends the patch with dry_run=true", async () => {
    await run(["user-lockout"], { dryRun: true });
    expect(patches()).toHaveLength(1);
    expect(patches()[0]!.url).toContain("dry_run=true");
    expect(captured.err).toContain("[dry-run]");
  });

  test("met ids are skipped and nothing is sent", async () => {
    serve(SECURE_CONFIG);
    await run(["user-lockout"], { yes: true });
    expect(patches()).toHaveLength(0);
    expect(captured.err).toMatch(/Skipping .*user-lockout.*: already met/);
    expect(captured.err).toContain("Nothing to fix");
  });

  test("not applicable ids are skipped", async () => {
    serve({ ...INSECURE_CONFIG, auth_phone: { used_for_sign_up: false } });
    await run(["phone-verification"], { yes: true });
    expect(captured.err).toMatch(/Skipping .*phone-verification.*: not applicable/);
  });

  test("agent mode prints a JSON summary with the score change on stdout", async () => {
    mode = "agent";
    await run(["user-lockout", "bot-protection"], { yes: true });
    const summary = readSummary();
    expect(summary).toMatchObject({
      changed: true,
      dryRun: false,
      applied: ["bot-protection", "user-lockout"],
      skipped: [],
    });
    expect(summary.score.after.met).toBe(summary.score.before.met + 2);
    expect(summary.remaining).not.toContain("user-lockout");
    expect(summary.remaining).toContain("device-trust");
    expect(captured.err).toContain("Grade");
  });

  test("--json prints the summary in human mode too", async () => {
    await run(["user-lockout"], { yes: true, json: true });
    expect(readSummary().applied).toEqual(["user-lockout"]);
  });

  test("the after-score comes from the server's response, not the local projection", async () => {
    // A server that ignores the patch must not be reported as an improvement.
    stubFetch(async (input, init) => {
      requests.push({ method: init.method, url: input, body: null });
      return new Response(JSON.stringify(INSECURE_CONFIG), { status: 200 });
    });
    await run(["user-lockout"], { yes: true, json: true });
    const summary = readSummary();
    expect(summary.score.after).toEqual(summary.score.before);
    expect(summary.remaining).toContain("user-lockout");
  });

  test("dry-run scores the server's `after` envelope layered over the fetched document", async () => {
    // The Platform API answers a dry-run with only the touched sections.
    stubFetch(async (input, init) => {
      const method = init.method;
      const body = init.body ? JSON.parse(init.body) : null;
      requests.push({ method, url: input, body });
      if (method !== "PATCH") return new Response(JSON.stringify(INSECURE_CONFIG), { status: 200 });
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
    await run(["user-lockout"], { dryRun: true, json: true });
    const summary = readSummary();
    expect(summary.score.after.met).toBe(summary.score.before.met + 1);
    expect(summary.score.after.total).toBe(summary.score.before.total);
    expect(summary.remaining).not.toContain("user-lockout");
  });

  test("a partial PATCH response is merged over the fetched document", async () => {
    stubFetch(async (input, init) => {
      const method = init.method;
      const body = init.body ? JSON.parse(init.body) : null;
      requests.push({ method, url: input, body });
      const doc =
        method === "PATCH"
          ? { auth_password: deepMerge(INSECURE_CONFIG, body).auth_password }
          : INSECURE_CONFIG;
      return new Response(JSON.stringify(doc), { status: 200 });
    });
    await run(["device-trust"], { yes: true, json: true });
    const summary = readSummary();
    expect(summary.score.after.total).toBe(summary.score.before.total);
    expect(summary.score.after.met).toBe(summary.score.before.met + 1);
  });

  test("--all with --dry-run reports the projected score", async () => {
    await run([], { all: true, goodToHave: true, dryRun: true, json: true });
    const summary = readSummary();
    expect(summary.dryRun).toBe(true);
    expect(summary.changed).toBe(true);
    expect(summary.remaining.sort()).toEqual(["mfa", "mfa-required"]);
    expect(captured.err).toContain("[dry-run] projected");
  });

  test("agent mode summary for nothing to fix", async () => {
    mode = "agent";
    serve(SECURE_CONFIG);
    await run(["user-lockout"], { yes: true });
    const summary = readSummary();
    expect(summary).toMatchObject({
      changed: false,
      applied: [],
      skipped: [{ id: "user-lockout", reason: "met" }],
      dryRun: false,
      remaining: [],
    });
    expect(summary.score.after).toEqual(summary.score.before);
  });

  test("a manual id in the selection points at the fixable subset", async () => {
    let error: unknown;
    await run(["mfa-required", "user-lockout", "device-trust"], { yes: true }).catch(
      (e) => (error = e),
    );
    const { examples } = error as { examples: Array<{ command: string }> };
    expect(examples[0]!.command).toBe(
      "clerk security fix user-lockout device-trust --app app_1 --instance ins_dev",
    );
  });

  test("requires MFA enrollment even when sign-in second-factor verification is enabled", async () => {
    serve(
      deepMerge(SECURE_CONFIG, {
        auth_multi_factor: { required_for_sign_in: true, required_for_sign_up: false },
      }),
    );
    await run(["mfa-required"], { yes: true, json: true });
    expect(patches()[0]!.body).toEqual({
      auth_multi_factor: { required_for_sign_up: true },
    });
    expect(readSummary().remaining).not.toContain("mfa-required");
  });

  test.each([true, false])(
    "sign-in breach fix enables HIBP when enforcement is %s",
    async (enforce) => {
      serve(
        deepMerge(SECURE_CONFIG, {
          auth_password: { disable_hibp: true, enforce_hibp_on_sign_in: enforce },
        }),
      );
      await run(["breach-detection-sign-in"], { yes: true, json: true });
      expect(patches()[0]!.body).toEqual({
        auth_password: { disable_hibp: false, enforce_hibp_on_sign_in: true },
      });
      const summary = readSummary();
      expect(summary.remaining).not.toContain("breach-detection-sign-in");
      expect(summary.remaining).not.toContain("breach-detection");
    },
  );

  describe("decisions", () => {
    test("passwordless fix remains available with a connection-only OAuth provider", async () => {
      serve(
        deepMerge(INSECURE_CONFIG, {
          connection_oauth_google: { enabled: true, authenticatable: false },
        }),
      );
      await run(["passwordless-auth"], { strategy: "email-code", yes: true });
      expect(patches()[0]!.body).toMatchObject({
        auth_email: { used_for_sign_in: true, sign_in_strategies: ["email_code"] },
      });
    });

    test.each([false, true])("rejects backup codes alone before writing (all=%s)", async (all) => {
      await expect(
        run(all ? [] : ["mfa"], {
          all,
          factors: ["backup-code"],
          yes: true,
        }),
      ).rejects.toThrow("Backup codes require another second factor");
      expect(patches()).toHaveLength(0);
    });

    test("accepts SMS with backup codes", async () => {
      await run(["mfa"], { factors: ["sms,backup-code"], yes: true });
      expect(patches()[0]!.body).toEqual({
        auth_multi_factor: { backup_code: { enabled: true } },
        auth_phone: { used_for_second_factor: true, second_factor_strategies: ["phone_code"] },
      });
    });

    test("--factors applies the chosen second factors", async () => {
      await run(["mfa"], { factors: ["authenticator,sms"], yes: true, json: true });
      expect(patches()[0]!.body).toEqual({
        auth_multi_factor: { authenticator_app: { enabled: true } },
        auth_phone: { used_for_second_factor: true, second_factor_strategies: ["phone_code"] },
      });
      const summary = readSummary();
      expect(summary.decisions).toEqual({ mfa: ["authenticator", "sms"] });
      expect(summary.remaining).not.toContain("mfa");
    });

    test("--factors may be repeated", async () => {
      await run(["mfa"], { factors: ["authenticator", "backup-code"], yes: true, json: true });
      expect(readSummary().decisions.mfa).toEqual(["authenticator", "backup-code"]);
    });

    test("rejects an unknown factor", async () => {
      await expect(run(["mfa"], { factors: ["totp"], yes: true })).rejects.toThrow(
        "Unknown --factors value for mfa: totp. Choose from authenticator, backup-code, sms.",
      );
      expect(patches()).toHaveLength(0);
    });

    test("agent mode without --factors is a usage error with the suggested command", async () => {
      mode = "agent";
      let error: unknown;
      await run(["mfa"], { yes: true }).catch((e) => (error = e));
      const { message, examples } = error as {
        message: string;
        examples: Array<{ command: string }>;
      };
      expect(message).toContain("mfa needs --factors (authenticator, backup-code, sms)");
      expect(examples[0]!.command).toBe(
        "clerk security fix mfa --factors authenticator,backup-code --app app_1 --instance ins_dev --yes",
      );
      expect(patches()).toHaveLength(0);
    });

    test("human mode asks for the factors, preselecting the suggestion", async () => {
      await run(["mfa"], { yes: true, json: true });
      expect(patches()[0]!.body).toEqual({
        auth_multi_factor: { authenticator_app: { enabled: true }, backup_code: { enabled: true } },
      });
    });

    test("--strategy applies a single passwordless method", async () => {
      await run(["passwordless-auth"], { strategy: "passkey", yes: true, json: true });
      expect(patches()[0]!.body).toEqual({ auth_passkey: { used_for_sign_in: true } });
    });

    test("human mode asks for the strategy, defaulting to an identifier already collected", async () => {
      await run(["passwordless-auth"], { yes: true, json: true });
      expect(patches()[0]!.body).toMatchObject({
        auth_email: { used_for_sign_in: true, sign_in_strategies: ["email_code"] },
      });
    });

    test("fixing mfa in the same call unblocks mfa-required, prerequisite first", async () => {
      await run(["mfa-required", "mfa"], { factors: ["authenticator"], yes: true, json: true });
      expect(patches()[0]!.body).toEqual({
        auth_multi_factor: { authenticator_app: { enabled: true }, required_for_sign_up: true },
      });
      const summary = readSummary();
      expect(summary.applied).toEqual(["mfa", "mfa-required"]);
      expect(summary.remaining).not.toContain("mfa-required");
    });

    test("--all --good-to-have with --factors includes mfa and what it unblocks", async () => {
      await run([], {
        all: true,
        goodToHave: true,
        factors: ["authenticator", "backup-code"],
        yes: true,
        json: true,
      });
      const summary = readSummary();
      expect(summary.applied).toContain("mfa");
      expect(summary.applied).toContain("mfa-required");
      expect(summary.remaining).toEqual([]);
      expect(summary.score.after.grade).toBe("A");
    });
  });

  describe("score line", () => {
    test("shows an arrow only when the grade changes", async () => {
      const { formatScoreTransition } = await import("./format.ts");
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

    function serveRejectingWrites() {
      stubFetch(async (input, init) => {
        const method = init.method;
        requests.push({ method, url: input, body: null });
        if (method === "PATCH") return new Response(PLAN_402, { status: 402 });
        return new Response(JSON.stringify(INSECURE_CONFIG), { status: 200 });
      });
    }

    test("a 402 names the gated checks and offers the rest", async () => {
      serveRejectingWrites();
      let error: unknown;
      await run(["passkeys", "user-lockout"], { yes: true }).catch((e) => (error = e));
      const e = error as { code: string; message: string; examples: Array<{ command: string }> };
      expect(toFailure(error)).toMatchObject({ code: "plan_insufficient" });
      expect(e.message).toBe("passkeys needs a plan that includes app:passkey.");
      expect(e.examples[0]!.command).toBe(
        "clerk security fix user-lockout --app app_1 --instance ins_dev",
      );
    });

    test("the subset command keeps decision flags", async () => {
      serveRejectingWrites();
      let error: unknown;
      await run(["passkeys", "mfa"], { factors: ["authenticator"], yes: true }).catch(
        (e) => (error = e),
      );
      const e = error as { examples: Array<{ command: string }> };
      expect(e.examples[0]!.command).toBe(
        "clerk security fix mfa --factors authenticator --app app_1 --instance ins_dev",
      );
    });

    test.each([false, true])(
      "passkey strategy is excluded from plan-error retries (other fixes=%s)",
      async (otherFixes) => {
        serveRejectingWrites();
        let error: unknown;
        await run(["passwordless-auth", ...(otherFixes ? ["user-lockout"] : [])], {
          strategy: "passkey",
          yes: true,
        }).catch((e) => (error = e));
        const e = error as { message: string; examples?: Array<{ command: string }> };
        expect(e.message).toBe("passwordless-auth needs a plan that includes app:passkey.");
        expect(e.examples?.map((example) => example.command)).toEqual(
          otherFixes
            ? ["clerk security fix user-lockout --app app_1 --instance ins_dev"]
            : undefined,
        );
      },
    );

    test("a free passwordless strategy remains in the retry when passkeys are rejected", async () => {
      serveRejectingWrites();
      let error: unknown;
      await run(["passwordless-auth", "passkeys"], {
        strategy: "email-code",
        yes: true,
      }).catch((e) => (error = e));
      const e = error as { examples: Array<{ command: string }> };
      expect(e.examples[0]!.command).toBe(
        "clerk security fix passwordless-auth --strategy email-code --app app_1 --instance ins_dev",
      );
    });

    test.each([false, true])(
      "MFA plan failure omits dependent enrollment from the retry (other fixes=%s)",
      async (otherFixes) => {
        stubFetch(async (_url, init) => {
          if (init.method === "PATCH") {
            return new Response(PLAN_402.replace("app:passkey", "app:mfa_totp"), { status: 402 });
          }
          return new Response(JSON.stringify(INSECURE_CONFIG), { status: 200 });
        });
        let error: unknown;
        await run(["mfa-required", "mfa", ...(otherFixes ? ["user-lockout"] : [])], {
          factors: ["authenticator"],
          yes: true,
        }).catch((e) => (error = e));
        const e = error as { code: string; examples?: Array<{ command: string }> };
        expect(toFailure(error)).toMatchObject({ code: "plan_insufficient" });
        if (otherFixes) {
          expect(e.examples?.map((example) => example.command)).toEqual([
            "clerk security fix user-lockout --app app_1 --instance ins_dev",
          ]);
          serve(INSECURE_CONFIG);
          await run(["user-lockout"], { yes: true });
          expect(patches()).toHaveLength(1);
        } else {
          expect(e.examples).toBeUndefined();
        }
      },
    );

    test("mfa is gated by the chosen factors, not every MFA feature", async () => {
      stubFetch(async (_url, init) => {
        if (init.method === "PATCH") {
          return new Response(PLAN_402.replace("app:passkey", "app:mfa_backup_code"), {
            status: 402,
          });
        }
        return new Response(JSON.stringify(INSECURE_CONFIG), { status: 200 });
      });
      let error: unknown;
      await run(["mfa", "mfa-required", "user-lockout"], {
        factors: ["authenticator"],
        yes: true,
      }).catch((e) => (error = e));
      const e = error as { message: string; examples?: unknown };
      expect(e.message).toBe("This change needs a plan that includes app:mfa_backup_code.");
      // Nothing was dropped, so the retry would be the same failing command.
      expect(e.examples).toBeUndefined();
    });

    test("no example when every selected check is gated", async () => {
      serveRejectingWrites();
      let error: unknown;
      await run(["passkeys"], { yes: true }).catch((e) => (error = e));
      expect((error as { examples?: unknown }).examples).toBeUndefined();
    });

    test("other API errors pass through untouched", async () => {
      stubFetch(async (input, init) => {
        const method = init.method;
        requests.push({ method, url: input, body: null });
        if (method === "PATCH")
          return new Response('{"errors":[{"code":"boom"}]}', { status: 500 });
        return new Response(JSON.stringify(INSECURE_CONFIG), { status: 200 });
      });
      let error: unknown;
      await run(["user-lockout"], { yes: true }).catch((e) => (error = e));
      // The API failure reaches the handler as the plain `Failure` it renders.
      expect(toFailure(error)).toMatchObject({
        kind: "api",
        code: "boom",
      });
    });
  });

  describe("custom flow warning", () => {
    test("names the checks a custom flow must accommodate before confirming", async () => {
      await run(["bot-protection", "user-lockout"], { yes: true });
      expect(captured.err).toContain("custom flows must be updated");
      expect(captured.err).toContain(
        "bot-protection: Custom sign-up flows must render the CAPTCHA widget",
      );
      expect(captured.err).not.toContain("user-lockout:");
    });

    test("stays silent when nothing affects flows", async () => {
      await run(["user-lockout"], { yes: true });
      expect(captured.err).not.toContain("custom flows");
    });
  });
});
