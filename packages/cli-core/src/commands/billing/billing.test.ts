import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Exit } from "effect";
import { captureUi, useCaptureLog } from "../../test/lib/stubs.ts";
import { runCommandEffect } from "../../test/lib/command.ts";
import {
  failureOf,
  fakePlatform,
  jsonResponse,
  notARepo,
  type ProcessResult,
  type RecordedRequest,
  type SpawnedCommand,
} from "../../test/lib/platform.ts";
import { _resetMode } from "../../startup/mode.ts";
import { _setConfigDir, type Profile } from "../../startup/config.ts";
import { toFailure } from "../../lib/errors.ts";
import { ERROR_CODE, EXIT_CODE } from "../../startup/errors.ts";
import { billingDisableProgram, billingEnableProgram } from "./billing.ts";

const CONFIG_DIR = "/fake-clerk";
const CONFIG_PATH = `${CONFIG_DIR}/config.json`;
const CWD = "/project";
const BIN = "/usr/bin";
const PLAPI_URL = "https://test-api.clerk.com";
const CONFIG_URL = `${PLAPI_URL}/v1/platform/applications/app_1/instances/ins_dev/config`;
const SKILL_PROMPT =
  "Install the `clerk-billing` agent skill? (gives AI agents Clerk billing context)";

const devProfile: Profile = {
  workspaceId: "org_1",
  appId: "app_1",
  instances: { development: "ins_dev" },
};

const BILLING_OFF = {
  billing: { organization_enabled: false, user_enabled: false },
  organization_settings: { enabled: false },
};
const BILLING_ON = {
  billing: { organization_enabled: true, user_enabled: true },
  organization_settings: { enabled: true },
};

type BillingOptions = {
  for?: string[];
  yes?: boolean;
  dryRun?: boolean;
  skills?: boolean;
};

interface RunOptions {
  readonly profiles?: Record<string, Profile>;
  /** Contents of the project's `.env`. */
  readonly envFile?: string;
  /** Whether `CLERK_PLATFORM_API_KEY` is set. */
  readonly apiKey?: boolean;
  /** The account config document the GET answers with. */
  readonly current?: Record<string, unknown>;
  readonly respond?: (request: RecordedRequest) => Response | undefined;
  readonly confirms?: ReadonlyArray<boolean>;
  readonly mode?: "human" | "agent";
  /** Package runners on PATH. */
  readonly onPath?: ReadonlyArray<string>;
  /** Outcome of the `skills add` run. */
  readonly skillsAdd?: ProcessResult;
}

/**
 * Answers the account config API with `current`; a write echoes the merged
 * payload, so the write's success line reads as applied.
 */
const respondWith =
  (current: Record<string, unknown>) =>
  (request: RecordedRequest): Response | undefined => {
    if (!new URL(request.url).pathname.endsWith("/config")) return undefined;
    return jsonResponse(
      request.method === "GET" ? current : { ...current, ...JSON.parse(request.body) },
    );
  };

async function run(
  command: "enable" | "disable",
  options: BillingOptions,
  {
    profiles = { [CWD]: devProfile },
    envFile,
    apiKey = true,
    current = command === "enable" ? BILLING_OFF : BILLING_ON,
    respond = respondWith(current),
    confirms,
    mode = "human",
    onPath = ["bunx"],
    skillsAdd,
  }: RunOptions = {},
) {
  const runners = onPath.map((name) => `${BIN}/${name}`);
  const platform = fakePlatform({
    env: {
      PATH: BIN,
      CLERK_PLATFORM_API_URL: PLAPI_URL,
      ...(apiKey && { CLERK_PLATFORM_API_KEY: "ak_test_key" }),
    },
    files: {
      [CONFIG_PATH]: JSON.stringify({ profiles }),
      ...Object.fromEntries(runners.map((path) => [path, ""])),
      ...(envFile !== undefined && { [`${CWD}/.env`]: envFile }),
    },
    executables: runners,
    respond,
    confirms,
    spawn: (call: SpawnedCommand) => notARepo(call) ?? (isSkillsAdd(call) ? skillsAdd : undefined),
  });
  const program = command === "enable" ? billingEnableProgram : billingDisableProgram;
  const exit = await runCommandEffect(program({ ...options, cwd: CWD }), platform.layer, mode);
  return {
    exit,
    requests: platform.requests,
    prompted: platform.prompted,
    skillInstalls: platform.spawned.filter(isSkillsAdd),
  };
}

const isSkillsAdd = ({ args }: SpawnedCommand) => args.includes("skills") && args.includes("add");

const reportedFailureOf = <A, E>(exit: Exit.Exit<A, E>) => toFailure(failureOf(exit));

const writesOf = (requests: ReadonlyArray<RecordedRequest>) =>
  requests.filter((r) => r.method !== "GET");

const sentPayload = (requests: ReadonlyArray<RecordedRequest>) =>
  JSON.parse(writesOf(requests)[0]!.body);

describe("clerk enable/disable billing (Effect)", () => {
  const captured = useCaptureLog();
  let uiCapture: ReturnType<typeof captureUi>;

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

  describe("--for", () => {
    test.each([
      ["no --for", undefined],
      ["variadic", ["orgs", "users"]],
      ["CSV", ["orgs,users"]],
      ["singular aliases", ["org", "user"]],
      ["padded duplicates", [" orgs , orgs , users "]],
    ])("%s targets both and cascades organizations", async (_name, targets) => {
      const { requests } = await run("enable", { for: targets, yes: true, skills: false });

      expect(sentPayload(requests)).toEqual({
        billing: { organization_enabled: true, user_enabled: true },
        organization_settings: { enabled: true },
      });
    });

    test("orgs alone cascades organizations", async () => {
      const { requests } = await run("enable", { for: ["orgs"], yes: true, skills: false });

      expect(sentPayload(requests)).toEqual({
        billing: { organization_enabled: true },
        organization_settings: { enabled: true },
      });
    });

    test("users alone leaves organizations alone", async () => {
      const { requests } = await run("enable", { for: ["users"], yes: true, skills: false });

      expect(sentPayload(requests)).toEqual({ billing: { user_enabled: true } });
    });

    test.each([
      [["foo"], 'Invalid --for value: "foo". Expected "orgs" and/or "users".'],
      [[","], '--for must include at least one of: "orgs", "users".'],
    ])("rejects %j before any API call", async (targets, message) => {
      const { exit, requests } = await run("enable", { for: targets });

      expect(reportedFailureOf(exit)).toMatchObject({
        message,
        code: ERROR_CODE.USAGE_ERROR,
        exitCode: EXIT_CODE.USAGE,
      });
      expect(requests).toEqual([]);
    });
  });

  describe("enable", () => {
    test("asks, patches, offers the skill, and shows next steps", async () => {
      const { exit, requests, prompted, skillInstalls } = await run(
        "enable",
        { for: ["orgs"] },
        { confirms: [true, true] },
      );

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(prompted).toEqual(["Proceed?", SKILL_PROMPT]);
      expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
        `GET ${CONFIG_URL}`,
        `PATCH ${CONFIG_URL}`,
      ]);
      expect(captured.err).toContain("Enabling billing for organizations on");
      expect(captured.err).toContain("Billing enabled for organizations");
      // A human hands off to the skills CLI's own prompts.
      expect(skillInstalls).toEqual([
        {
          command: "bunx",
          args: [
            "--package",
            "skills@latest",
            "--",
            "skills",
            "add",
            "clerk/skills",
            "--skill",
            "clerk-billing",
          ],
          cwd: CWD,
        },
      ]);
      expect(Bun.stripANSI(captured.err)).toContain("`clerk-billing` agent skill installed.");
      expect(uiCapture.out).toContain("Enabling billing");
      expect(uiCapture.out).toContain("clerk config schema --keys billing");
    });

    test("declining the skill still enables billing and shows next steps", async () => {
      const { exit, skillInstalls } = await run("enable", {}, { confirms: [true, false] });

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(skillInstalls).toEqual([]);
      expect(uiCapture.out).toContain("clerk config schema --keys billing");
    });

    test("a declined Proceed prompt writes nothing and pauses", async () => {
      const { exit, requests, skillInstalls } = await run("enable", {}, { confirms: [false] });

      expect(reportedFailureOf(exit)).toMatchObject({ kind: "abort" });
      expect(writesOf(requests)).toEqual([]);
      expect(skillInstalls).toEqual([]);
      expect(uiCapture.out).toContain("Paused");
    });

    test("--yes installs the skill unattended without asking", async () => {
      const { prompted, skillInstalls } = await run("enable", { yes: true });

      expect(prompted).toEqual([]);
      expect(skillInstalls[0]!.args).toEqual(expect.arrayContaining(["-y", "-g"]));
    });

    test("--no-skills skips the install", async () => {
      const { prompted, skillInstalls } = await run("enable", { yes: true, skills: false });

      expect(prompted).toEqual([]);
      expect(skillInstalls).toEqual([]);
      expect(uiCapture.out).toContain("clerk config schema --keys billing");
    });

    test("--dry-run sends ?dry_run=true and skips the skill and next steps", async () => {
      const { requests, prompted, skillInstalls } = await run("enable", {
        for: ["orgs"],
        dryRun: true,
      });

      expect(prompted).toEqual([]);
      expect(writesOf(requests).map((r) => r.url)).toEqual([`${CONFIG_URL}?dry_run=true`]);
      expect(captured.err).toContain("[dry-run] Enabling billing for organizations on");
      expect(skillInstalls).toEqual([]);
      expect(uiCapture.out).not.toContain("clerk config schema");
    });

    test("an already-enabled instance skips the skill and next steps", async () => {
      const { exit, requests, skillInstalls } = await run("enable", {}, { current: BILLING_ON });

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(writesOf(requests)).toEqual([]);
      expect(skillInstalls).toEqual([]);
      expect(captured.err).toContain("No changes detected");
      expect(uiCapture.out).not.toContain("clerk config schema --keys billing");
    });

    test("no runner on PATH warns and still finishes", async () => {
      const { exit, skillInstalls } = await run("enable", { yes: true }, { onPath: [] });

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(skillInstalls).toEqual([]);
      expect(captured.err).toContain("No package runner found on PATH");
      expect(uiCapture.out).toContain("clerk config schema --keys billing");
    });

    test("a failed skill install warns and still finishes", async () => {
      const { exit } = await run("enable", { yes: true }, { skillsAdd: { exitCode: 1 } });

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(Bun.stripANSI(captured.err)).toContain("`clerk-billing` installation failed.");
      expect(Bun.stripANSI(captured.err)).not.toContain("agent skill installed");
    });

    test("an API error fails with the enable context", async () => {
      const { exit, skillInstalls } = await run(
        "enable",
        { yes: true },
        {
          respond: (request) =>
            request.method === "GET"
              ? jsonResponse(BILLING_OFF)
              : jsonResponse({ errors: [{ message: "nope" }] }, 422),
        },
      );

      expect(reportedFailureOf(exit)).toMatchObject({
        status: 422,
        context: "Failed to enable billing",
      });
      expect(skillInstalls).toEqual([]);
    });

    test("agent mode skips every prompt and the frame, installing the skill unattended", async () => {
      const { exit, prompted, skillInstalls } = await run("enable", {}, { mode: "agent" });

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(prompted).toEqual([]);
      expect(skillInstalls[0]!.args).toEqual(expect.arrayContaining(["-y", "-g"]));
      expect(captured.err).toContain("Billing enabled for organizations and users");
      expect(uiCapture.out).toBe("");
    });
  });

  describe("disable", () => {
    test("asks, then turns billing off without touching organizations", async () => {
      const { exit, requests, prompted, skillInstalls } = await run(
        "disable",
        {},
        { confirms: [true] },
      );

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(prompted).toEqual(["Proceed?"]);
      expect(sentPayload(requests)).toEqual({
        billing: { organization_enabled: false, user_enabled: false },
      });
      expect(captured.err).toContain("Billing disabled for organizations and users");
      expect(skillInstalls).toEqual([]);
      expect(uiCapture.out).toContain("Disabling billing");
    });

    test.each([
      ["orgs", { organization_enabled: false }],
      ["users", { user_enabled: false }],
    ])("--for %s turns off only that target", async (target, billing) => {
      const { requests } = await run("disable", { for: [target], yes: true });

      expect(sentPayload(requests)).toEqual({ billing });
    });

    test("--dry-run sends ?dry_run=true", async () => {
      const { requests } = await run("disable", { dryRun: true });

      expect(writesOf(requests).map((r) => r.url)).toEqual([`${CONFIG_URL}?dry_run=true`]);
      expect(captured.err).toContain("[dry-run]");
    });

    test("agent mode skips the prompt and the frame", async () => {
      const { exit, prompted } = await run("disable", {}, { mode: "agent" });

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(prompted).toEqual([]);
      expect(uiCapture.out).toBe("");
    });
  });

  describe("keyless target", () => {
    const keyless = {
      profiles: {},
      envFile: "CLERK_SECRET_KEY=sk_test_keyless\n",
      apiKey: false,
    } as const;

    /** Answers GET /v1/instance with this `workspace_id`, or fails it. */
    const workspace =
      (workspaceId: string | null | "fail") =>
      (request: RecordedRequest): Response | undefined => {
        if (new URL(request.url).pathname !== "/v1/instance") return undefined;
        return workspaceId === "fail"
          ? new Response("{}", { status: 500 })
          : jsonResponse({ object: "instance", id: "ins_1", workspace_id: workspaceId });
      };

    test.each(["enable", "disable"] as const)(
      "%s explains that billing needs a claimed application",
      async (command) => {
        const { exit, requests } = await run(
          command,
          { for: ["users"], yes: true },
          { ...keyless, respond: workspace(null) },
        );

        expect(reportedFailureOf(exit)).toMatchObject({
          message: expect.stringContaining(
            "Billing can only be configured on a claimed application",
          ),
          code: ERROR_CODE.AUTH_REQUIRED,
        });
        // The refusal reads the instance once, to word itself; nothing else is sent.
        expect(requests.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
          "GET /v1/instance",
        ]);
      },
    );

    test("a claimed application is pointed at the account, not at claiming it", async () => {
      const { exit } = await run(
        "enable",
        { for: ["users"], yes: true },
        { ...keyless, respond: workspace("org_123") },
      );

      const { message } = reportedFailureOf(exit) as { message: string };
      expect(message).toContain(
        "This application belongs to a Clerk account, so a secret key can't configure billing.",
      );
      expect(message).toContain("A login alone isn't enough");
      expect(message).not.toContain("unclaimed");
    });

    test("covers both cases when Clerk can't say whether the application is claimed", async () => {
      const { exit } = await run(
        "enable",
        { for: ["users"], yes: true },
        { ...keyless, respond: workspace("fail") },
      );

      const { message } = reportedFailureOf(exit) as { message: string };
      expect(message).toContain("If this application is unclaimed, run `clerk auth login`");
      expect(message).toContain(
        "If it belongs to a Clerk account, a secret key can't configure billing.",
      );
    });
  });
});
