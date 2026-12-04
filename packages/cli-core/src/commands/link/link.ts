import { basename } from "node:path";
import { Effect, Option } from "effect";
import { AppPicker, appLabel } from "../../lib/app-picker.ts";
import {
  attemptAutoclaim,
  CLAIM_FAILURE_ADVICE,
  CLAIM_OTHER_APP_HINT,
  type AutoclaimResult,
  claimWarning,
  keysMismatchMessage,
  reportClaimed,
} from "../../lib/autoclaim.ts";
import { AutoLink, matchKeyToApp } from "../../lib/autolink.ts";
import { cyan, dim } from "../../startup/color.ts";
import { CliConfig, type ResolvedProfile } from "../../lib/config.ts";
import { Credentials } from "../../lib/credentials.ts";
import {
  InstanceNotFoundError,
  KeyPairMismatchError,
  PlapiRequestError,
  TokenExchangeError,
  UsageError,
  withApiContext,
} from "../../lib/errors.ts";
import { Git } from "../../lib/git.ts";
import { Keyless } from "../../lib/keyless.ts";
import { Log } from "../../lib/log.ts";
import { NEXT_STEPS } from "../../lib/next-steps.ts";
import { Plapi } from "../../lib/plapi.ts";
import type { Application, ClaimedApplication } from "../../lib/plapi.ts";
import { Prompts } from "../../lib/prompts.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Output } from "../../lib/ui.ts";
import { Mode } from "../../lib/mode.ts";
import { authLoginProgram } from "../auth/login.ts";

/**
 * Options for {@link link}.
 */
export interface LinkOptions {
  app?: string;
  skipIfLinked?: boolean;
  cwd?: string;
  /**
   * In agent mode without `--app` and no existing profile, auto-create a new
   * Clerk application with this name and link to it instead of failing with a
   * usage error. Used by `clerk init` to keep the authed-agent flow non-
   * interactive end-to-end.
   */
  createIfMissing?: string;
  /** Callers that continue setup themselves (native `clerk init`) skip link's own next steps. */
  showNextSteps?: boolean;
  /**
   * Claim the app a signed-out `clerk init` left a token for before listing
   * apps; set only by the `clerk link` command. Without it, signing in through
   * the login program still claims, unchecked.
   */
  claimKeylessApp?: boolean;
}

/**
 * Where the project in `cwd` is, and the profile already linked to it.
 */
interface LinkTarget {
  readonly cwd: string;
  /** The repository root, else `cwd`: the directory link reports. */
  readonly displayPath: string;
  readonly normalizedRemote: string | undefined;
  readonly existing: ResolvedProfile | undefined;
}

const printExistingStatus = Effect.fn("link.printExistingStatus")(function* (
  existing: ResolvedProfile,
  normalizedRemote: string | undefined,
) {
  const output = yield* Output;
  if (existing.resolvedVia === "remote") {
    yield* output.info(`Auto-linked via git remote (${dim(normalizedRemote ?? existing.path)})`);
    return;
  }
  const label = existing.profile.appName
    ? `${existing.profile.appName} (${existing.profile.appId})`
    : existing.profile.appId;
  yield* output.info(`Already linked to ${cyan(label)} in ${dim(existing.path)}`);
});

/**
 * Sign in first unless there is an account to act as: `CLERK_PLATFORM_API_KEY`
 * (which PLAPI requests use directly) or a stored session. `claim: false`
 * keeps the sign-in from claiming the folder's keyless app.
 */
const ensureAuth = Effect.fn("link.ensureAuth")(function* ({ claim }: { claim?: boolean } = {}) {
  if (yield* (yield* Credentials).hasAccountCredentials) return;
  yield* (yield* Output).info("Not logged in. Authenticating first...");
  yield* authLoginProgram({ showNextSteps: false, ...(claim === false && { claim }) });
});

const fetchApplication = Effect.fn("link.fetchApplication")(function* (applicationId: string) {
  return yield* (yield* Plapi)
    .fetchApplication(applicationId)
    .pipe(withApiContext("Failed to fetch application"));
});

/**
 * Offer to move a profile keyed by directory or repository onto the git
 * remote, then confirm a re-link. Resolves with whether to re-link.
 */
const confirmRelink = Effect.fn("link.confirmRelink")(function* (
  existing: ResolvedProfile,
  target: LinkTarget,
  app: string | undefined,
) {
  const output = yield* Output;
  const prompts = yield* Prompts;
  yield* printExistingStatus(existing, target.normalizedRemote);

  if (existing.availableRemote) {
    yield* output.info(
      `We detected this is now a git repository with remote ${dim(existing.availableRemote)}.`,
    );
    const upgrade = yield* prompts.confirm({
      message: "Update the link to use the git remote? This shares it across clones and worktrees.",
      default: true,
    });
    if (upgrade) {
      yield* (yield* CliConfig).moveProfile(existing.path, existing.availableRemote);
      yield* output.info(`\nLink updated to use git remote (${cyan(existing.availableRemote)})`);
      return false;
    }
  }

  if (app) {
    yield* ensureAuth();
    const targetApp = yield* fetchApplication(app);
    return yield* prompts.confirm({
      message: `Re-link to ${cyan(appLabel(targetApp))}?`,
      default: false,
    });
  }

  return yield* prompts.confirm({ message: "Re-link to a different application?", default: false });
});

/**
 * Suggest the application one of the project's publishable keys belongs to.
 */
const detectApp = Effect.fn("link.detectApp")(function* (
  cwd: string,
  apps: ReadonlyArray<Application>,
) {
  const detectedKeys = yield* (yield* AutoLink).findClerkKeys(cwd);
  if (!detectedKeys.length) return Option.none<Application>();

  const match = matchKeyToApp(detectedKeys, apps);
  if (!match) return Option.none<Application>();

  yield* (yield* Output).info(`We found ${cyan(appLabel(match.app))} from ${dim(match.source)}.`);
  const useDetected = yield* (yield* Prompts).confirm({
    message: "Link to this application?",
    default: true,
  });
  return useDetected ? Option.some(match.app) : Option.none<Application>();
});

/**
 * Choose the application interactively: the detected one when `detectKeys`
 * and the user accepts it, else from the picker.
 */
const chooseApp = Effect.fn("link.chooseApp")(function* (target: LinkTarget, detectKeys: boolean) {
  const picker = yield* AppPicker;
  const apps = yield* picker.apps;

  if (apps.length > 0 && detectKeys) {
    const detected = yield* detectApp(target.cwd, apps);
    if (Option.isSome(detected)) return detected.value;
  }

  return yield* picker.pickOrCreate({
    apps,
    message: `Select a Clerk application to link ${dim(`(repo: ${basename(target.displayPath)})`)}`,
  });
});

/**
 * Everything inside the "Linking project" frame. Resolves with the next steps
 * to close with, or `undefined` for "Done".
 */
const linkSteps = Effect.fn("link.steps")(function* (
  target: LinkTarget,
  options: LinkOptions,
  claimedApp?: ClaimedApplication,
) {
  const output = yield* Output;
  const { isAgent } = yield* Mode;
  const { existing } = target;
  const targetsDifferentApp = Boolean(
    options.app && existing && options.app !== existing.profile.appId,
  );

  if (existing && isAgent) {
    yield* printExistingStatus(existing, target.normalizedRemote);
    if (!targetsDifferentApp) return undefined;
  } else if (existing) {
    const shouldRelink = yield* confirmRelink(existing, target, options.app);
    if (!shouldRelink) return undefined;
  }

  yield* ensureAuth();

  // A claimed app that didn't link is linked here, as `--app <its id>` would: a missing
  // development instance or a failed config write then reports its own error.
  const app =
    claimedApp ??
    (options.app
      ? yield* fetchApplication(options.app)
      : isAgent && options.createIfMissing
        ? yield* (yield* Plapi)
            .createApplication(options.createIfMissing)
            .pipe(withApiContext("Failed to create application"))
        : yield* chooseApp(target, !existing));

  const linked = yield* (yield* AutoLink).linkApp(app, target.cwd);
  if (Option.isNone(linked)) {
    return yield* new InstanceNotFoundError({
      message: "Application has no development instance",
    });
  }

  const label = app.name || app.application_id;
  yield* output.success(`Linked to ${cyan(label)} in ${dim(target.displayPath)}`);

  return options.showNextSteps === false ? undefined : NEXT_STEPS.LINK;
});

/**
 * {@link linkSteps} in its own "Linking project" frame, nested inside the
 * caller's (init, doctor --fix, migrate) when one is open.
 */
const linkInFrame = Effect.fn("link.frame")(
  function* (target: LinkTarget, options: LinkOptions) {
    return yield* linkSteps(target, options);
  },
  (program) =>
    Output.use((output) =>
      output.withGutter("Linking project", program, {
        nextSteps: (steps) => steps,
        leaveOpen: true,
        nested: true,
      }),
    ),
);

type ClaimOutcome =
  | { kind: "linked"; nextSteps: ReadonlyArray<string> | undefined }
  | { kind: "claimed_unlinked"; app: ClaimedApplication }
  | { kind: "not_claimed" };

/**
 * Puts the advice in the API error's prefix, so the agent JSON carries it in
 * `message` next to the API's own code, printed once: "<advice> (<status>): <reason>".
 */
const withAdvice = (error: PlapiRequestError, advice: string) =>
  new PlapiRequestError({ ...error, context: advice.replace(/\.$/, "") });

/**
 * Fail with a claim failure that kept its token: no picker or app list can
 * show the app the token claims.
 */
const claimFailure = Effect.fn("link.claimFailure")(function* (
  result: Extract<AutoclaimResult, { status: "failed" }>,
) {
  const { error, kind } = result;
  // The CLI's own errors (an expired session, a malformed key) already say what to do.
  if (kind === "cli" || error._tag === "AuthRequiredError") return yield* error;
  if (error instanceof PlapiRequestError) {
    return yield* withAdvice(error, CLAIM_FAILURE_ADVICE[kind]);
  }
  // A refused token refresh is an API failure too, so it carries the advice
  // the same way.
  if (error._tag === "TokenExchangeError" && error.reason._tag === "Refused") {
    return yield* new TokenExchangeError({
      ...error,
      context: CLAIM_FAILURE_ADVICE[kind].replace(/\.$/, ""),
    });
  }
  // A network failure is reported like any other, so its advice can only go in a warning.
  yield* (yield* Log).warn(CLAIM_FAILURE_ADVICE[kind]);
  return yield* error;
});

/**
 * Claim the app a signed-out `clerk init` left a token for in `cwd`.
 * `linked` when the claim linked the folder, `claimed_unlinked` when link must
 * link the claimed app itself, `not_claimed` (after printing why) when the
 * token is spent and link carries on as usual. Fails on a key mismatch, and on
 * a failure that keeps the token.
 */
const claimKeylessApp = Effect.fn("link.claimKeylessApp")(function* (
  cwd: string,
  options: LinkOptions,
) {
  // The login program would claim on its own and swallow a key mismatch as a warning.
  yield* ensureAuth({ claim: false });
  const result = yield* attemptAutoclaim(cwd, { checkKeys: true });

  switch (result.status) {
    case "keys_mismatch":
      return yield* new KeyPairMismatchError({ message: keysMismatchMessage(result) });
    case "failed":
      return yield* claimFailure(result);
    case "managed_workspace":
      return yield* withAdvice(
        result.error,
        `Unable to claim - ${result.longMessage ?? "this workspace is managed by an integration provider."} ` +
          `Switch to a workspace you own and rerun \`clerk link\`, ${CLAIM_OTHER_APP_HINT}`,
      );
    case "claimed": {
      yield* reportClaimed(result);
      if (!result.linked) {
        return { kind: "claimed_unlinked", app: result.app } satisfies ClaimOutcome;
      }
      const nextSteps =
        options.showNextSteps === false
          ? undefined
          : result.envPulled
            ? NEXT_STEPS.AUTOCLAIMED
            : NEXT_STEPS.AUTOCLAIMED_NO_ENV;
      return { kind: "linked", nextSteps } satisfies ClaimOutcome;
    }
    default: {
      const warning = claimWarning(result);
      if (warning) yield* (yield* Log).warn(warning);
      return { kind: "not_claimed" } satisfies ClaimOutcome;
    }
  }
});

/**
 * `clerk link` in a folder holding a signed-out `clerk init`'s claim token:
 * claim the app and link it, else carry on with the usual flow, all in one
 * "Linking project" frame.
 */
const claimThenLink = Effect.fn("link.claimThenLink")(
  function* (target: LinkTarget, options: LinkOptions) {
    const { isAgent } = yield* Mode;
    const outcome = yield* claimKeylessApp(target.cwd, options);
    if (outcome.kind === "linked") return outcome.nextSteps;
    if (outcome.kind === "claimed_unlinked") {
      return yield* linkSteps(target, options, outcome.app);
    }

    if (options.skipIfLinked || isAgent) {
      const autolinked = yield* (yield* AutoLink).autolink(target.cwd);
      if (Option.isSome(autolinked)) return undefined;
    }
    if (isAgent && !options.createIfMissing) {
      return yield* new UsageError({
        message:
          "Cannot select an application in agent mode. Pass --app <id>, or run `clerk apps list --json` and retry.",
      });
    }
    return yield* linkSteps(target, options);
  },
  (program) =>
    Output.use((output) =>
      output.withGutter("Linking project", program, {
        nextSteps: (steps) => steps,
        leaveOpen: true,
        nested: true,
      }),
    ),
);

/**
 * The link that linking `cwd` to `app` would replace, if any. Inside a Git repository a link is
 * stored for the whole repository (by remote, else by its Git directory), so relinking any folder
 * in it moves every project there to `app`. Outside one, only a link stored for `cwd` itself is
 * replaced. A `newProject` doesn't exist yet, so outside a repository it never replaces one.
 */
export const replacedLink = Effect.fn("link.replacedLink")(function* (
  cwd: string,
  app: string,
  { newProject = false }: { newProject?: boolean } = {},
) {
  const existing = Option.getOrUndefined(yield* (yield* CliConfig).resolveProfile(cwd));
  if (!existing || existing.profile.appId === app) return undefined;
  const repoRoot = Option.getOrUndefined(yield* (yield* Git).repoRoot(cwd));
  if (!repoRoot && (newProject || existing.path !== cwd)) return undefined;
  return {
    appId: existing.profile.appId,
    appName: existing.profile.appName || undefined,
    scope: repoRoot ?? cwd,
  };
});

/**
 * `clerk link` as an Effect program.
 */
export const linkProgram = Effect.fn("link")(function* (options: LinkOptions = {}) {
  const git = yield* Git;
  const { isAgent } = yield* Mode;
  const cwd = options.cwd ?? process.cwd();

  const repoRoot = yield* git.repoRoot(cwd);
  const normalizedRemote = Option.getOrUndefined(yield* git.normalizedRemote(cwd));
  const existing = Option.getOrUndefined(yield* (yield* CliConfig).resolveProfile(cwd));
  const target: LinkTarget = {
    cwd,
    displayPath: Option.getOrElse(repoRoot, () => cwd),
    normalizedRemote,
    existing,
  };
  const targetsDifferentApp = options.app && existing && options.app !== existing.profile.appId;

  if (existing && options.skipIfLinked && !targetsDifferentApp) {
    yield* printExistingStatus(existing, normalizedRemote);
    return;
  }

  if (options.claimKeylessApp && !existing && !options.app) {
    const breadcrumb = yield* (yield* Keyless).read(cwd);
    if (Option.isSome(breadcrumb)) {
      yield* claimThenLink(target, options);
      return;
    }
  }

  if (!existing && !options.app && (options.skipIfLinked || isAgent)) {
    const autolinked = yield* (yield* AutoLink).autolink(cwd);
    if (Option.isSome(autolinked)) return;
  }

  if (isAgent && !existing && !options.app && !options.createIfMissing) {
    return yield* new UsageError({
      message:
        "Cannot select an application in agent mode. Pass --app <id>, or run `clerk apps list --json` and retry.",
    });
  }

  yield* linkInFrame(target, options);
});

/**
 * Commander action for `clerk link`, and the entry point `init` and `doctor`
 * call mid-flow. Inside an open frame, link draws none of its own.
 */
export async function link(options: LinkOptions = {}): Promise<void> {
  await runCliEffect(linkProgram(options), MainLayer);
}
