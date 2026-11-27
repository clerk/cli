import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Exit } from "effect";
import { _resetMode } from "../../startup/mode.ts";
import { _setProfilesOverride, type EnvProfileConfig } from "../../startup/environment.ts";
import { ERROR_CODE, UserAbortError as StartupUserAbortError } from "../../startup/errors.ts";
import {
  InvalidEnvironmentError,
  NoInteractiveTerminalError,
  toFailure,
  UserAbortError,
} from "../../lib/errors.ts";
import { NEXT_STEPS } from "../../lib/next-steps.ts";
import type { SelectOptions } from "../../lib/prompts.ts";
import { runCommandEffect } from "../../test/lib/command.ts";
import {
  failureOf,
  fakePlatform,
  type FakePlatformOptions,
  SESSION_KEYCHAIN_KEY,
  storedSession,
} from "../../test/lib/platform.ts";
import { captureUi, frameClose, useCaptureLog } from "../../test/lib/stubs.ts";
import { switchEnvProgram } from "./switch-env.ts";

const CONFIG_DIR = "/clerk";
const CONFIG_PATH = `${CONFIG_DIR}/config.json`;
const STAGING_KEYCHAIN_KEY = "clerk-cli/oauth-access-token:staging";

const profile = (host: string): EnvProfileConfig => ({
  oauthClientId: `client_${host}`,
  oauthBaseUrl: `https://clerk.${host}.test`,
  platformApiUrl: `https://api.${host}.test`,
  backendApiUrl: `https://bapi.${host}.test`,
});

const PROFILES = { production: profile("production"), staging: profile("staging") };

function setup(options: FakePlatformOptions = {}) {
  return fakePlatform({
    env: { CLERK_CONFIG_DIR: CONFIG_DIR },
    files: { [CONFIG_PATH]: JSON.stringify({ profiles: {} }) },
    keychain: { [STAGING_KEYCHAIN_KEY]: storedSession() },
    ...options,
  });
}

const runSwitchEnv = (
  platform: ReturnType<typeof fakePlatform>,
  environment: string | undefined,
  mode: "human" | "agent" = "human",
) => runCommandEffect(switchEnvProgram(environment), platform.layer, mode);

const savedEnvironment = (platform: ReturnType<typeof fakePlatform>) =>
  (JSON.parse(platform.files[CONFIG_PATH] ?? "{}") as { environment?: string }).environment;

describe("switch-env", () => {
  const captured = useCaptureLog();
  let uiCapture: ReturnType<typeof captureUi>;

  beforeEach(() => {
    _setProfilesOverride(PROFILES);
    uiCapture = captureUi();
    uiCapture.install();
  });

  afterEach(() => {
    uiCapture.teardown();
    _setProfilesOverride(undefined);
    _resetMode();
  });

  test("prints the current and available environments in agent mode", async () => {
    const platform = setup();

    expect(await runSwitchEnv(platform, undefined, "agent")).toStrictEqual(Exit.succeed(undefined));

    expect(captured.err).toContain("Current environment: production");
    expect(captured.err).toContain("Available environments: production, staging");
    expect(platform.prompted).toStrictEqual([]);
    expect(savedEnvironment(platform)).toBeUndefined();
  });

  test("picks the environment from the picker in human mode", async () => {
    const asked: SelectOptions<unknown>[] = [];
    const platform = setup({
      select: async (options) => {
        asked.push(options);
        return "staging";
      },
    });

    expect(await runSwitchEnv(platform, undefined)).toStrictEqual(
      Exit.succeed(NEXT_STEPS.SWITCH_ENV),
    );

    expect(asked).toStrictEqual([
      {
        message: "Switch to environment:",
        choices: [
          { name: "production (current)", value: "production" },
          { name: "staging", value: "staging" },
        ],
        default: "production",
      },
    ]);
    expect(savedEnvironment(platform)).toBe("staging");
    expect(captured.out).toContain("Switched from production to staging.");
  });

  test("cancelling the picker leaves the frame open without switching", async () => {
    const platform = setup({ select: () => Promise.reject(new StartupUserAbortError()) });

    const exit = await runSwitchEnv(platform, undefined);

    expect(failureOf(exit)).toStrictEqual(new UserAbortError());
    expect(savedEnvironment(platform)).toBeUndefined();
    expect(uiCapture.out).toContain("Switching environment");
    expect(frameClose(uiCapture.out)).toBeUndefined();
  });

  test("refuses to prompt without a terminal on stdin in human mode", async () => {
    const platform = setup({ stdinIsTerminal: false });

    const error = failureOf(await runSwitchEnv(platform, undefined));

    expect(error).toStrictEqual(
      new NoInteractiveTerminalError({
        message:
          "No interactive terminal available — pass an environment name explicitly: `clerk switch-env <name>`",
      }),
    );
    expect(toFailure(error)).toMatchObject({ code: ERROR_CODE.NO_INTERACTIVE_TERMINAL });
    expect(platform.prompted).toStrictEqual([]);
    expect(frameClose(uiCapture.out)).toBeUndefined();
  });

  test("says there is nothing to switch to when only one environment is configured", async () => {
    _setProfilesOverride({ production: PROFILES.production });
    const platform = setup();

    expect(await runSwitchEnv(platform, undefined)).toStrictEqual(Exit.succeed(undefined));

    expect(captured.err).toContain("Current environment: production");
    expect(captured.err).toContain("Only one environment configured — nothing to switch to.");
    expect(platform.prompted).toStrictEqual([]);
    expect(frameClose(uiCapture.out)).toBe("Done");
  });

  test.each([["human" as const], ["agent" as const]])(
    "switches to a valid environment (%s mode)",
    async (mode) => {
      const platform = setup();

      expect(await runSwitchEnv(platform, "staging", mode)).toStrictEqual(
        Exit.succeed(NEXT_STEPS.SWITCH_ENV),
      );

      expect(savedEnvironment(platform)).toBe("staging");
      expect(captured.out).toContain("Switched from production to staging.");
    },
  );

  test("reports already being on the requested environment", async () => {
    const platform = setup();

    expect(await runSwitchEnv(platform, "production")).toStrictEqual(Exit.succeed(undefined));

    expect(captured.out).toContain("Already on production environment.");
    expect(savedEnvironment(platform)).toBeUndefined();
  });

  test("rejects an unknown environment", async () => {
    const platform = setup();

    const error = failureOf(await runSwitchEnv(platform, "nonexistent"));

    expect(error).toStrictEqual(
      new InvalidEnvironmentError({
        message: 'Unknown environment "nonexistent". Available environments: production, staging',
      }),
    );
    const legacy = toFailure(error);
    expect(legacy).toMatchObject({ kind: "cli" });
    expect(legacy).toMatchObject({ code: ERROR_CODE.INVALID_ENVIRONMENT });
    expect(savedEnvironment(platform)).toBeUndefined();
    // The frame is left open for the error that follows.
    expect(uiCapture.out).toContain("Switching environment");
    expect(frameClose(uiCapture.out)).toBeUndefined();
  });

  test("points at login when only the previous environment has credentials", async () => {
    const platform = setup({ keychain: { [SESSION_KEYCHAIN_KEY]: storedSession() } });

    await runSwitchEnv(platform, "staging");

    expect(captured.out).toContain("No credentials found for staging.");
    expect(uiCapture.out + captured.err).toContain("clerk auth login");
  });

  test("points at env pull when the new environment has credentials", async () => {
    const platform = setup();

    await runSwitchEnv(platform, "staging");

    expect(captured.out).not.toContain("No credentials found");
    expect(uiCapture.out + captured.err).toContain("clerk env pull");
    expect(frameClose(uiCapture.out)).toBe("Next steps");
  });
});
