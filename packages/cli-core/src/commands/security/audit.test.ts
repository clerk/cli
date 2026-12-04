import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Exit } from "effect";
import { _setConfigDir, type Profile } from "../../startup/config.ts";
import { _resetMode } from "../../startup/mode.ts";
import { runCommandEffect } from "../../test/lib/command.ts";
import {
  failureOf,
  fakePlatform,
  jsonResponse,
  notARepo,
  type RecordedRequest,
} from "../../test/lib/platform.ts";
import { captureUi, useCaptureLog } from "../../test/lib/stubs.ts";
import { securityAuditProgram } from "./audit.ts";
import { INSECURE_CONFIG, INSECURE_OAUTH_CONFIG } from "./fixtures.ts";
import type { AuditOptions, AuditReport } from "./types.ts";

const CONFIG_DIR = "/fake-clerk";
const CONFIG_PATH = `${CONFIG_DIR}/config.json`;
const CWD = "/project";

const MOCK_APP = {
  application_id: "app_1",
  name: "My App",
  instances: [
    { instance_id: "ins_dev", environment_type: "development", publishable_key: "pk_test_dev" },
    { instance_id: "ins_prod", environment_type: "production", publishable_key: "pk_live_prod" },
  ],
};

const LINKED: Profile = {
  workspaceId: "org_1",
  appId: "app_1",
  instances: { development: "ins_dev", production: "ins_prod" },
};

interface RunOptions {
  readonly linked?: boolean;
  readonly config?: Record<string, unknown>;
  readonly mode?: "human" | "agent";
  readonly env?: Record<string, string>;
}

const respondWith =
  (config: Record<string, unknown>) =>
  (request: RecordedRequest): Response | undefined => {
    const { pathname } = new URL(request.url);
    if (pathname.endsWith("/config")) return jsonResponse(config);
    if (pathname === "/v1/platform/applications/app_1") return jsonResponse(MOCK_APP);
    return undefined;
  };

async function run(
  options: AuditOptions = {},
  { linked = false, config = INSECURE_CONFIG, mode = "human", env = {} }: RunOptions = {},
) {
  const platform = fakePlatform({
    env: {
      CLERK_PLATFORM_API_KEY: "test_key",
      CLERK_PLATFORM_API_URL: "https://test-api.clerk.com",
      ...env,
    },
    files: { [CONFIG_PATH]: JSON.stringify({ profiles: linked ? { [CWD]: LINKED } : {} }) },
    respond: respondWith(config),
    spawn: notARepo,
  });
  const exit = await runCommandEffect(
    securityAuditProgram({ ...options, cwd: CWD }),
    platform.layer,
    mode,
  );
  return { exit, requests: platform.requests };
}

const messageOf = <A, E>(exit: Exit.Exit<A, E>) =>
  (failureOf(exit) as { message?: string } | undefined)?.message;

describe("security audit", () => {
  const captured = useCaptureLog();
  let uiCapture: ReturnType<typeof captureUi>;

  function report(): AuditReport {
    return JSON.parse(captured.out) as AuditReport;
  }

  beforeEach(() => {
    _setConfigDir(CONFIG_DIR);
    uiCapture = captureUi();
    uiCapture.install();
  });

  afterEach(() => {
    uiCapture.teardown();
    _setConfigDir(undefined);
    _resetMode();
  });

  test("errors when no profile is linked", async () => {
    const { exit } = await run();
    expect(failureOf(exit)).toMatchObject({ _tag: "NotLinkedError" });
    expect(messageOf(exit)).toContain("No Clerk project linked");
  });

  test("refuses an accountless target", async () => {
    const { exit, requests } = await run({}, { env: { CLERK_SECRET_KEY: "sk_test_local" } });
    expect(failureOf(exit)).toMatchObject({ _tag: "ClaimRequiredError" });
    expect(messageOf(exit)).toContain("claimed application");
    expect(requests).toHaveLength(0);
  });

  test("emits the JSON envelope with --json", async () => {
    const { exit } = await run({ json: true }, { linked: true });
    expect(Exit.isSuccess(exit)).toBe(true);

    const parsed = report();
    expect(parsed.instance).toEqual({
      appId: "app_1",
      instanceId: "ins_dev",
      environmentType: "development",
      label: "app_1 (development)",
    });
    expect(parsed.score.grade).toBe("F");
    expect(parsed.score.hasCriticalGap).toBe(true);
    expect(parsed.fixCommand).toStartWith("clerk security fix ");
    expect(parsed.fixCommand).not.toContain("--yes");
    expect(parsed.fixCommand).toContain("user-lockout");
    expect(parsed.fixCommand).not.toContain("block-email-subaddresses");

    const lockout = parsed.findings.find((f) => f.id === "user-lockout")!;
    expect(lockout.status).toBe("unmet");
    expect(lockout.patch).toEqual({ auth_attack_protection: { user_lockout: { enabled: true } } });
    expect(lockout.remedy).toBe(
      "Run `clerk security fix user-lockout --app app_1 --instance ins_dev`.",
    );
    expect(lockout.dashboardUrl).toContain("/apps/app_1/instances/ins_dev/user-authentication");
    expect(lockout.docsUrl).toBe("https://clerk.com/docs/guides/secure/user-lockout");

    const mfa = parsed.findings.find((f) => f.id === "mfa")!;
    expect(mfa.patch).toBeNull();
    expect(mfa.features).toEqual(["app:mfa_totp", "app:mfa_phone_code", "app:mfa_backup_code"]);
    expect(mfa.remedy).toContain(
      "clerk security fix mfa --factors authenticator,backup-code --app app_1 --instance ins_dev",
    );
    expect(mfa.decision?.flag).toBe("factors");
  });

  test("agent mode forces JSON, rewrites docs URLs, and adds --yes to the fix command", async () => {
    await run({}, { linked: true, mode: "agent" });

    const parsed = report();
    expect(parsed.fixCommand).toEndWith(" --yes");
    expect(parsed.findings[0]!.docsUrl).toEndWith(".md");
    expect(captured.err).not.toContain("Grade");
  });

  test("orders findings by severity then status", async () => {
    await run({ json: true }, { linked: true });
    const statuses = report().findings.map((f) => `${f.severity}:${f.status}`);
    const firstRecommended = statuses.findIndex((s) => s.startsWith("recommended"));
    expect(statuses.slice(0, firstRecommended).every((s) => s.startsWith("critical"))).toBe(true);
    const recommended = statuses.filter((s) => s.startsWith("recommended"));
    expect(recommended.indexOf("recommended:blocked")).toBeGreaterThan(
      recommended.lastIndexOf("recommended:unmet"),
    );
  });

  test("the --all hint names the decision checks it leaves out", async () => {
    await run({}, { linked: true });
    expect(uiCapture.out).toContain("Next steps");
    expect(uiCapture.out).toContain("add `--factors` and `--strategy` to include `mfa` and");
  });

  test("renders a grouped human report", async () => {
    await run({}, { linked: true });
    expect(captured.err).toContain("Grade F");
    expect(captured.err).toContain("Critical");
    expect(captured.err).toContain("Brute-force lockout");
    expect(captured.err).toContain("user-lockout");
    expect(captured.err).toContain("blocked:");
    expect(captured.err).toContain("Disabled");
    expect(captured.err).toContain("(asks --factors)");
    expect(captured.out).toBe("");
  });

  test("resolves the environment type for a literal instance id", async () => {
    await run(
      { json: true, instance: "ins_prod" },
      { linked: true, config: INSECURE_OAUTH_CONFIG },
    );
    const parsed = report();
    expect(parsed.instance.environmentType).toBe("production");
    expect(parsed.findings.some((f) => f.id === "oauth-custom-credentials")).toBe(true);
  });

  test("rejects a literal instance id the application does not own", async () => {
    const { exit } = await run({ json: true, instance: "ins_other" }, { linked: true });
    expect(messageOf(exit)).toContain("does not belong to application app_1");
  });

  test("targets an app directly with --app", async () => {
    await run({ json: true, app: "app_1", instance: "prod" });
    expect(report().instance.instanceId).toBe("ins_prod");
    expect(report().fixCommand).toContain(" --app app_1 --instance ins_prod");
    for (const finding of report().findings.filter((f) => f.remedy.includes("clerk "))) {
      expect(finding.remedy).toContain(" --app app_1 --instance ins_prod");
    }
  });
});
