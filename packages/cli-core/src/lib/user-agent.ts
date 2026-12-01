/**
 * The outbound User-Agent for the Effect code path, built by the legacy
 * `buildUserAgent` and gated exactly like `resolveUserAgent` in
 * `startup/fetch.ts`.
 */

import { Context, Effect, Layer } from "effect";
import { CliConfig } from "./config.ts";
import { type EnvLike, optOutEnvVar } from "../startup/env-signals.ts";
import { migrateRequestsMarked } from "../startup/fetch.ts";
import { buildUserAgent } from "../startup/user-agent.ts";
import { IS_DEV_BUILD } from "../startup/version.ts";

/**
 * The User-Agent header value for a request tagged `tag` (`"plapi"`,
 * `"bapi"`, …). Whether it carries the analytics segments is computed on
 * first use and then reused for the rest of the run.
 */
export class UserAgent extends Context.Service<
  UserAgent,
  {
    forTag(tag: string): Effect.Effect<string>;
  }
>()("clerk-cli/lib/UserAgent") {
  /**
   * Build the User-Agent from an explicit env. `migrateMarked` reads whether
   * `clerk migrate` has marked this process's requests; tests pass their own.
   */
  static layerFrom(
    env: EnvLike,
    migrateMarked: () => boolean = migrateRequestsMarked,
  ): Layer.Layer<UserAgent, never, CliConfig> {
    return Layer.effect(
      UserAgent,
      Effect.gen(function* () {
        const config = yield* CliConfig;

        // The AIAgent and migrate segments exist purely for analytics, so
        // they honor the telemetry opt-outs (env vars and `clerk telemetry
        // disable`) and, like the events, stay absent from dev builds (unless
        // CLERK_TELEMETRY_URL lifts that) and until the disclosure notice has
        // been shown, CI exempt.
        const omitAnalytics = yield* Effect.cached(
          Effect.gen(function* () {
            if (optOutEnvVar(env) !== null) return true;
            if (IS_DEV_BUILD && !env.CLERK_TELEMETRY_URL) return true;
            const beforeDisclosure =
              !env.CI &&
              !(yield* config.telemetryNoticeShown.pipe(Effect.orElseSucceed(() => false)));
            if (beforeDisclosure) return true;
            return yield* config.telemetryDisabled.pipe(Effect.orElseSucceed(() => true));
          }),
        );

        const forTag = (tag: string) =>
          Effect.map(omitAnalytics, (omit) =>
            buildUserAgent(env, {
              agentToken: !omit,
              // Only Clerk's Backend API logs count migrations, so no other
              // host learns of one.
              migrate: migrateMarked() && tag === "bapi" && !omit,
            }),
          );
        return UserAgent.of({ forTag });
      }),
    );
  }

  /**
   * The User-Agent for this process's env.
   */
  static readonly layer: Layer.Layer<UserAgent, never, CliConfig> = UserAgent.layerFrom(
    process.env,
  );
}
