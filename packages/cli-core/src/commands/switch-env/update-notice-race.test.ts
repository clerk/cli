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
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { vi } from "vitest";
import { log } from "../../startup/log.ts";
import { stubStderr } from "../../startup/terminal-test-helpers.ts";
import { captureLog, runCommand } from "../../test/lib/effect.ts";
import { fakePlatform } from "../../test/lib/platform.ts";
import { switchEnvProgram } from "./switch-env.ts";
import { profile, withProfiles } from "./switch-env-test-helpers.ts";

const CURSOR_SHOW = "\x1b[?25h";
const NOTICE = "⬆  Update available: 3.0.1 → 3.1.0";

describe("switch-env update-notice race", () => {
  // Real timers: the outro animation runs on the wall clock.
  it.live(
    "output printed after the command resolves lands below the finished animation",
    () =>
      Effect.gen(function* () {
        yield* withProfiles({ production: profile("production"), staging: profile("staging") });
        // The gradient renderer reads the terminal and colour support straight
        // off `process`, before any service could stand in for them.
        stubStderr({ isTTY: true });
        vi.stubEnv("CI", undefined);
        vi.stubEnv("NO_COLOR", undefined);
        vi.stubEnv("FORCE_COLOR", undefined);
        vi.stubEnv("COLORTERM", "truecolor");
        const captured = yield* captureLog;
        const platform = fakePlatform({
          env: { CLERK_CONFIG_DIR: "/clerk" },
          keychain: { "clerk-cli/oauth-access-token:staging": "some-token" },
        });
        // The runner has no TTY, but the bug only shows in human mode.
        yield* runCommand(switchEnvProgram("staging"), platform.layer, "human");
        // The postAction hook prints the update notice as soon as the action's
        // promise resolves — reproduce that exact ordering.
        log.warn(NOTICE);
        // On fixed code the animation completed before the program resolved, so
        // this returns immediately; on a regression it waits (bounded) for the
        // orphaned animation's trailing frames so the ordering assertion below
        // fails with a precise message instead of a missing-cursor-restore -1.
        for (let waited = 0; !captured.err.includes(CURSOR_SHOW) && waited < 2_000; waited += 25) {
          yield* Effect.sleep("25 millis");
        }

        const err = captured.err;
        const cursorRestoredAt = err.lastIndexOf(CURSOR_SHOW);
        const noticeAt = err.indexOf(NOTICE);
        expect(cursorRestoredAt).toBeGreaterThanOrEqual(0);
        expect(noticeAt).toBeGreaterThan(cursorRestoredAt);
      }),
    10_000,
  );
});
