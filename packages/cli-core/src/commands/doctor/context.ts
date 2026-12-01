import * as Clerk from "@distilled.cloud/clerk";
import { Effect, Option } from "effect";
import { Bapi } from "../../lib/bapi.ts";
import { CliConfig } from "../../lib/config.ts";
import { Credentials } from "../../lib/credentials.ts";
import { Environment } from "../../lib/environment.ts";
import { type InvalidKeyFormatError, failureMessage } from "../../lib/errors.ts";
import { Keyless } from "../../lib/keyless.ts";
import type { KeylessTarget } from "../../lib/keyless-target.ts";
import { resolveKeylessTarget } from "../../lib/keyless-target.ts";
import { Log } from "../../lib/log.ts";
import { Plapi } from "../../lib/plapi.ts";
import { errorMessage } from "../../startup/errors.ts";
import { authLoginProgram } from "../auth/login.ts";
import { envPullProgram } from "../env/pull.ts";
import { linkProgram } from "../link/link.ts";
import type { FixAction } from "./types.ts";

/** The identity of an unclaimed keyless application, fetched via its own secret key. */
export interface KeylessInstanceInfo {
  id: string | null;
  environmentType: string | null;
}

/**
 * The keyless fallback the rest of the CLI uses (see `lib/keyless-target.ts`),
 * and the malformed-local-key error resolving it ran into, if any. A key that
 * doesn't start with `sk_` is precisely the misconfiguration doctor exists to
 * diagnose, so it is kept as a diagnosable state that `checkLoggedIn` reports
 * once, by name, instead of crashing every keyless-aware check anonymously.
 */
export interface KeylessResolution {
  target: Option.Option<KeylessTarget>;
  keyError: Option.Option<InvalidKeyFormatError>;
}

/**
 * The commands doctor's `--fix` offers, each run inside doctor's frame.
 */
export const FIXES = {
  login: (): FixAction => ({
    label: "Log in with clerk auth login",
    run: authLoginProgram(),
  }),
  link: (): FixAction => ({
    label: "Link project with clerk link",
    run: linkProgram(),
  }),
  envPull: (cwd: string): FixAction => ({
    label: "Pull env vars with clerk env pull",
    run: envPullProgram({ cwd }),
  }),
};

/**
 * The state the checks share, for one diagnostic pass over `cwd`. Every
 * lookup is cached, outcome and all, so N checks asking the same question
 * share one credential read, one request, and one answer.
 */
export const makeDoctorContext = Effect.fn("doctor.context")(function* (cwd: string) {
  const credentials = yield* Credentials;
  const config = yield* CliConfig;
  const plapi = yield* Plapi;
  const bapi = yield* Bapi;
  const keyless = yield* Keyless;
  const log = yield* Log;
  const { platformApiKey } = yield* Environment;

  const hasAccountCredentials = yield* Effect.cached(credentials.hasAccountCredentials);
  const profile = yield* Effect.cached(config.resolveProfile(cwd));

  // Same resolution every other command uses: an explicit --app/link rules
  // keyless out, but account credentials alone don't (see keyless-target.ts).
  const keylessResolution = yield* Effect.cached(
    resolveKeylessTarget({ cwd }).pipe(
      Effect.map((target): KeylessResolution => ({ target, keyError: Option.none() })),
      Effect.catchTag("InvalidKeyFormatError", (error) =>
        Effect.succeed<KeylessResolution>({ target: Option.none(), keyError: Option.some(error) }),
      ),
    ),
  );

  const application = yield* Effect.cached(
    Effect.gen(function* () {
      if (!(yield* hasAccountCredentials)) return Option.none();
      const resolved = yield* profile;
      if (Option.isNone(resolved)) return Option.none();
      // Doctor only needs application and instance identity, so keep
      // secret keys out of this shared diagnostic context.
      return Option.some(
        yield* plapi.fetchApplication(resolved.value.profile.appId, { includeSecretKeys: false }),
      );
    }),
  );

  const noInstanceInfo = (message: string) =>
    Effect.as(
      log.debug(`doctor: could not fetch accountless instance info (${message})`),
      Option.none<KeylessInstanceInfo>(),
    );

  const keylessInstance = yield* Effect.cached(
    Effect.gen(function* () {
      const { target } = yield* keylessResolution;
      if (Option.isNone(target)) return Option.none<KeylessInstanceInfo>();
      return yield* bapi.run(Clerk.getInstance({}), target.value.secretKey).pipe(
        Effect.map((response) => {
          const body = response as { id?: string; environment_type?: string };
          return Option.some<KeylessInstanceInfo>({
            id: body.id ?? null,
            environmentType: body.environment_type ?? null,
          });
        }),
        // Naming the instance is a nice-to-have here — the checks that
        // actually need the target already have it via `keyless`. Defects
        // too: a null body throws reading it.
        Effect.catch((error) => noInstanceInfo(failureMessage(error))),
        Effect.catchDefect((defect) => noInstanceInfo(errorMessage(defect))),
      );
    }),
  );

  // peek, not read: `Keyless.read` clears a malformed file as a side effect,
  // and doctor must leave the project exactly as found. Read once, so two
  // checks can't print contradictory claim hints.
  const hasClaimBreadcrumb = yield* Effect.cached(Effect.map(keyless.peek(cwd), Option.isSome));

  return {
    cwd,
    /** PLAPI prefers this credential over any stored OAuth session. */
    hasPlatformAPIKey: Option.isSome(platformApiKey),
    /** OAuth or Platform API-key presence; does not perform a network request. */
    hasAccountCredentials,
    /**
     * Whether anything is stored in the credential store, without refreshing
     * it; an expired session still counts.
     */
    hasStoredCredentials: yield* Effect.cached(credentials.hasStoredCredentials),
    /**
     * Read-only, account-scoped Platform API request used to verify either
     * the stored OAuth session or a configured Platform API key without
     * depending on this project's link state.
     */
    verifyAccountAccess: yield* Effect.cached(Effect.asVoid(plapi.listApplications)),
    profile,
    /** The linked application, `None` without account credentials or a link. */
    application,
    keyless: keylessResolution,
    /** Best-effort identity of the keyless instance, for naming it in check output. */
    keylessInstance,
    hasClaimBreadcrumb,
  } as const;
});

export type DoctorContext = Effect.Success<ReturnType<typeof makeDoctorContext>>;
