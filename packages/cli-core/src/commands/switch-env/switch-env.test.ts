import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { ERROR_CODE, UserAbortError as StartupUserAbortError } from "../../startup/errors.ts";
import {
  InvalidEnvironmentError,
  NoInteractiveTerminalError,
  toFailure,
  UserAbortError,
} from "../../lib/errors.ts";
import { NEXT_STEPS } from "../../lib/next-steps.ts";
import type { SelectOptions } from "../../lib/prompts.ts";
import { captureLog, captureUi, runCommand } from "../../test/lib/effect.ts";
import {
  failureOf,
  fakePlatform,
  type FakePlatformOptions,
  SESSION_KEYCHAIN_KEY,
  storedSession,
} from "../../test/lib/platform.ts";
import { frameClose } from "../../test/lib/stubs.ts";
import { switchEnvProgram } from "./switch-env.ts";
import { profile, withProfiles } from "./switch-env-test-helpers.ts";

const CONFIG_DIR = "/clerk";
const CONFIG_PATH = `${CONFIG_DIR}/config.json`;
const STAGING_KEYCHAIN_KEY = "clerk-cli/oauth-access-token:staging";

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
) => runCommand(switchEnvProgram(environment), platform.layer, mode);

const savedEnvironment = (platform: ReturnType<typeof fakePlatform>) =>
  (JSON.parse(platform.files[CONFIG_PATH] ?? "{}") as { environment?: string }).environment;

/**
 * Both profiles (or `profiles`), with `log.*` and `ui.*` output captured.
 */
const world = (profiles: typeof PROFILES | Partial<typeof PROFILES> = PROFILES) =>
  Effect.gen(function* () {
    yield* withProfiles(profiles);
    const ui = yield* captureUi;
    const captured = yield* captureLog;
    return { captured, ui };
  });

describe("switch-env", () => {
  it.effect("prints the current and available environments in agent mode", () =>
    Effect.gen(function* () {
      const { captured } = yield* world();
      const platform = setup();

      expect(yield* runSwitchEnv(platform, undefined, "agent")).toStrictEqual(
        Exit.succeed(undefined),
      );

      expect(captured.err).toContain("Current environment: production");
      expect(captured.err).toContain("Available environments: production, staging");
      expect(platform.prompted).toStrictEqual([]);
      expect(savedEnvironment(platform)).toBeUndefined();
    }),
  );

  it.effect("picks the environment from the picker in human mode", () =>
    Effect.gen(function* () {
      const { captured } = yield* world();
      const asked: SelectOptions<unknown>[] = [];
      const platform = setup({
        select: async (options) => {
          asked.push(options);
          return "staging";
        },
      });

      expect(yield* runSwitchEnv(platform, undefined)).toStrictEqual(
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
    }),
  );

  it.effect("cancelling the picker leaves the frame open without switching", () =>
    Effect.gen(function* () {
      const { ui } = yield* world();
      const platform = setup({ select: () => Promise.reject(new StartupUserAbortError()) });

      const exit = yield* runSwitchEnv(platform, undefined);

      expect(failureOf(exit)).toStrictEqual(new UserAbortError());
      expect(savedEnvironment(platform)).toBeUndefined();
      expect(ui.out).toContain("Switching environment");
      expect(frameClose(ui.out)).toBeUndefined();
    }),
  );

  it.effect("refuses to prompt without a terminal on stdin in human mode", () =>
    Effect.gen(function* () {
      const { ui } = yield* world();
      const platform = setup({ stdinIsTerminal: false });

      const error = failureOf(yield* runSwitchEnv(platform, undefined));

      expect(error).toStrictEqual(
        new NoInteractiveTerminalError({
          message:
            "No interactive terminal available — pass an environment name explicitly: `clerk switch-env <name>`",
        }),
      );
      expect(toFailure(error)).toMatchObject({ code: ERROR_CODE.NO_INTERACTIVE_TERMINAL });
      expect(platform.prompted).toStrictEqual([]);
      expect(frameClose(ui.out)).toBeUndefined();
    }),
  );

  it.effect("says there is nothing to switch to when only one environment is configured", () =>
    Effect.gen(function* () {
      const { captured, ui } = yield* world({ production: PROFILES.production });
      const platform = setup();

      expect(yield* runSwitchEnv(platform, undefined)).toStrictEqual(Exit.succeed(undefined));

      expect(captured.err).toContain("Current environment: production");
      expect(captured.err).toContain("Only one environment configured — nothing to switch to.");
      expect(platform.prompted).toStrictEqual([]);
      expect(frameClose(ui.out)).toBe("Done");
    }),
  );

  it.effect.each([["human" as const], ["agent" as const]])(
    "switches to a valid environment (%s mode)",
    ([mode]) =>
      Effect.gen(function* () {
        const { captured } = yield* world();
        const platform = setup();

        expect(yield* runSwitchEnv(platform, "staging", mode)).toStrictEqual(
          Exit.succeed(NEXT_STEPS.SWITCH_ENV),
        );

        expect(savedEnvironment(platform)).toBe("staging");
        expect(captured.out).toContain("Switched from production to staging.");
      }),
  );

  it.effect("reports already being on the requested environment", () =>
    Effect.gen(function* () {
      const { captured } = yield* world();
      const platform = setup();

      expect(yield* runSwitchEnv(platform, "production")).toStrictEqual(Exit.succeed(undefined));

      expect(captured.out).toContain("Already on production environment.");
      expect(savedEnvironment(platform)).toBeUndefined();
    }),
  );

  it.effect("rejects an unknown environment", () =>
    Effect.gen(function* () {
      const { ui } = yield* world();
      const platform = setup();

      const error = failureOf(yield* runSwitchEnv(platform, "nonexistent"));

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
      expect(ui.out).toContain("Switching environment");
      expect(frameClose(ui.out)).toBeUndefined();
    }),
  );

  it.effect("points at login when only the previous environment has credentials", () =>
    Effect.gen(function* () {
      const { captured, ui } = yield* world();
      const platform = setup({ keychain: { [SESSION_KEYCHAIN_KEY]: storedSession() } });

      yield* runSwitchEnv(platform, "staging");

      expect(captured.out).toContain("No credentials found for staging.");
      expect(ui.out + captured.err).toContain("clerk auth login");
    }),
  );

  it.effect("points at env pull when the new environment has credentials", () =>
    Effect.gen(function* () {
      const { captured, ui } = yield* world();
      const platform = setup();

      yield* runSwitchEnv(platform, "staging");

      expect(captured.out).not.toContain("No credentials found");
      expect(ui.out + captured.err).toContain("clerk env pull");
      expect(frameClose(ui.out)).toBe("Next steps");
    }),
  );
});
