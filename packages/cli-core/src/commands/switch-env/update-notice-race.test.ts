/**
 * Repro for the garbled "Update available" output reported in Slack: the
 * next-steps outro animation parks the cursor on the header line for ~450ms,
 * so anything printed after the command's promise resolves (the postAction
 * update notice) must not run until the animation has finished. If the command
 * resolves early, the notice lands mid-block and overwrites the step lines.
 *
 * Unlike switch-env.test.ts this file deliberately uses the REAL spinner and
 * gradient output on a forced-interactive TTY so the animation actually runs.
 */
import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { _resetMode } from "../../startup/mode.ts";
import { _setProfilesOverride, type EnvProfileConfig } from "../../startup/environment.ts";
import { log } from "../../startup/log.ts";
import { runCommandEffect } from "../../test/lib/command.ts";
import { fakePlatform } from "../../test/lib/platform.ts";
import { useCaptureLog } from "../../test/lib/stubs.ts";
import { switchEnvProgram } from "./switch-env.ts";

const profile = (host: string): EnvProfileConfig => ({
  oauthClientId: `client_${host}`,
  oauthBaseUrl: `https://clerk.${host}.test`,
  platformApiUrl: `https://api.${host}.test`,
  backendApiUrl: `https://bapi.${host}.test`,
});

const CURSOR_SHOW = "\x1b[?25h";
const NOTICE = "⬆  Update available: 3.0.1 → 3.1.0";

describe("switch-env update-notice race", () => {
  const captured = useCaptureLog();
  const ENV_KEYS = ["CI", "NO_COLOR", "FORCE_COLOR", "COLORTERM"] as const;
  let savedTTY: boolean | undefined;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    _setProfilesOverride({ production: profile("production"), staging: profile("staging") });
    savedTTY = process.stderr.isTTY;
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    Object.defineProperty(process.stderr, "isTTY", { value: true, configurable: true });
    for (const k of ENV_KEYS) delete process.env[k];
    process.env.COLORTERM = "truecolor";
  });

  afterEach(() => {
    _setProfilesOverride(undefined);
    _resetMode();
    Object.defineProperty(process.stderr, "isTTY", { value: savedTTY, configurable: true });
    for (const k of ENV_KEYS) {
      if (savedEnv[k] == null) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  test("output printed after the command resolves lands below the finished animation", async () => {
    const platform = fakePlatform({
      env: { CLERK_CONFIG_DIR: "/clerk" },
      keychain: { "clerk-cli/oauth-access-token:staging": "some-token" },
    });
    // The runner has no TTY, but the bug only shows in human mode.
    await runCommandEffect(switchEnvProgram("staging"), platform.layer, "human");
    // The postAction hook prints the update notice as soon as the action's
    // promise resolves — reproduce that exact ordering.
    log.warn(NOTICE);
    // On fixed code the animation completed before the program resolved, so
    // this returns immediately; on a regression it waits (bounded) for the
    // orphaned animation's trailing frames so the ordering assertion below
    // fails with a precise message instead of a missing-cursor-restore -1.
    const deadline = Date.now() + 2_000;
    while (!captured.err.includes(CURSOR_SHOW) && Date.now() < deadline) {
      await Bun.sleep(25);
    }

    const err = captured.err;
    const cursorRestoredAt = err.lastIndexOf(CURSOR_SHOW);
    const noticeAt = err.indexOf(NOTICE);
    expect(cursorRestoredAt).toBeGreaterThanOrEqual(0);
    expect(noticeAt).toBeGreaterThan(cursorRestoredAt);
  }, 10_000);
});
