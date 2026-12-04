/**
 * The post-login claim of a keyless application, on the Effect service graph:
 * claim it into the account, link it to the project, and pull its env vars.
 */

import { join } from "node:path";
import { Effect, FileSystem, Option } from "effect";
import { envPullProgram } from "../commands/env/pull.ts";
import { buildDashboardUrl } from "../startup/environment.ts";
import { AutoLink } from "./autolink.ts";
import { ENV_FILE_CANDIDATES } from "./dotenv.ts";
import { Environment, optionalEnv } from "./environment.ts";
import { failureMessage, PlapiRequestError } from "./errors.ts";
import { Keyless } from "./keyless.ts";
import { Log } from "./log.ts";
import { type ClaimedApplication, Plapi, type PlapiFailure } from "./plapi.ts";
import { ProjectFiles } from "./project-files.ts";
import { Output } from "./ui.ts";

/**
 * An env file the key check couldn't read, so the claimed app's keys weren't written.
 */
type UnreadableEnv = { file: string; reason: string };

type Claimed = {
  status: "claimed";
  app: ClaimedApplication;
  /**
   * Whether the folder's link was saved. `linkError` says why not.
   */
  linked: boolean;
  linkError?: string;
  envPulled: boolean;
  unreadableEnv?: UnreadableEnv;
};
/**
 * The claim can never succeed with this token; the breadcrumb is cleared.
 */
type Terminal = { status: "not_found" | "no_organization" };
/**
 * The workspace is provisioned by an integration (Vercel Marketplace, Stripe),
 * so nothing can be claimed into it; the breadcrumb is kept for a retry from
 * another workspace. `longMessage` is the API's `long_message`, which names
 * the provider.
 */
type ManagedWorkspace = {
  status: "managed_workspace";
  longMessage: string | null;
  error: PlapiRequestError;
};
/**
 * The claim failed and kept its token. `kind` decides the advice.
 */
type Failed = { status: "failed"; error: PlapiFailure; kind: ClaimFailureKind };
type Skipped = { status: "not_keyless" };
/**
 * The claim succeeded but nothing was linked or written: linking and pulling
 * would pair another app's publishable key, found in each of `sources`, with
 * the claimed app's secret key.
 */
export type KeysMismatch = {
  status: "keys_mismatch";
  app: ClaimedApplication;
  sources: string[];
};

/**
 * How a post-login claim attempt ended.
 */
export type AutoclaimResult =
  | Claimed
  | Terminal
  | ManagedWorkspace
  | Failed
  | Skipped
  | KeysMismatch;

type ClaimAttempt =
  | { status: "claimed"; app: ClaimedApplication }
  | Terminal
  | ManagedWorkspace
  | Failed;

/**
 * PLAPI error code for a claim into a provider-managed workspace.
 */
const MANAGED_WORKSPACE_CODE = "accountless_application_managed_workspace";

const TERMINAL_BY_STATUS: Partial<Record<number, Terminal["status"]>> = {
  404: "not_found",
  403: "no_organization",
};

/**
 * Why a claim failed and kept its token: only `temporary` (a 5xx, a 429, a
 * network failure or an unreadable response) may pass on a retry, and the
 * `sign_in` and `api_key` advice omits `--app` because it would fail with the
 * same rejected credentials. With `CLERK_PLATFORM_API_KEY` set, a 401 rejects
 * that key, because the Platform API client uses it before any saved sign-in.
 */
export type ClaimFailureKind = "temporary" | "sign_in" | "api_key" | "cli" | "rejected";

/**
 * The kind of failure a refused request with `status` is.
 */
function refusalKind(status: number, apiKeySet: boolean): ClaimFailureKind {
  if (status >= 500 || status === 429) return "temporary";
  if (status === 401) return apiKeySet ? "api_key" : "sign_in";
  return "rejected";
}

export function claimFailureKind(error: PlapiFailure, apiKeySet: boolean): ClaimFailureKind {
  switch (error._tag) {
    case "AuthRequiredError":
      return "sign_in";
    case "InvalidKeyFormatError":
    case "PlapiUnexpectedResponseError":
    case "UsageError":
      return "cli";
    case "PlapiRequestError":
      return refusalKind(error.status, apiKeySet);
    // The token refresh the claim's request needed.
    case "TokenExchangeError":
      switch (error.reason._tag) {
        // The CLI's own message, "Run `clerk auth login` to re-authenticate",
        // is the advice.
        case "MissingRefreshToken":
          return "cli";
        case "Refused":
          return refusalKind(error.reason.status, apiKeySet);
        case "Failed":
          return "temporary";
      }
    // An unreadable credentials file surfaced as the file system's own error,
    // which reads as temporary.
    case "CredentialStoreError":
    case "PlapiResponseError":
    case "HttpClientError":
      return "temporary";
  }
}

const classifyClaimError = Effect.fn("Autoclaim.classify")(function* (
  error: PlapiFailure,
): Effect.fn.Return<ClaimAttempt, never, Log | Environment> {
  const log = yield* Log;

  if (error._tag === "PlapiRequestError") {
    if (error.status === 403 && error.code === MANAGED_WORKSPACE_CODE) {
      yield* log.debug(
        `Claim returned 403 ${MANAGED_WORKSPACE_CODE}: classified as managed_workspace`,
      );
      return {
        status: "managed_workspace",
        longMessage: error.longMessage,
        error,
      } satisfies ManagedWorkspace;
    }

    const status = TERMINAL_BY_STATUS[error.status];
    if (status) {
      yield* log.debug(`Claim returned ${error.status}: classified as ${status}`);
      return { status } satisfies Terminal;
    }
  }

  yield* log.debug(`Autoclaim failed: ${failureMessage(error)}`);
  const { platformApiKey } = yield* Environment;
  const kind = claimFailureKind(error, Option.isSome(platformApiKey));
  return { status: "failed", error, kind } satisfies Failed;
});

/**
 * The key as a framework reads it: cutting at the first whitespace drops
 * trailing spaces and an inline `# comment`, safe because publishable keys
 * contain no spaces; then surrounding quotes go.
 */
function normalizeKey(value: string): string {
  const token = value.trim().split(/\s/)[0] ?? "";
  const quote = token[0];
  if ((quote === '"' || quote === "'") && token.length >= 2 && token.at(-1) === quote) {
    return token.slice(1, -1);
  }
  return token;
}

/**
 * What the key check found: the sources of another app's publishable key, or
 * an env file it couldn't read.
 */
type KeyCheck = { sources: string[] } | { unreadable: UnreadableEnv };

const NO_MISMATCH: KeyCheck = { sources: [] };

const isDevelopment = (instance: { environment_type: string }) =>
  instance.environment_type === "development";

/**
 * Where the folder holds a publishable key for another app, or the first env
 * file that couldn't be read: an unreadable file matters only when nothing
 * mismatches, because it could hide a key. `.env.development` is checked
 * although `clerk env pull` never writes it, because it outranks `.env` in
 * development.
 */
const checkLocalKeys = Effect.fn("Autoclaim.checkLocalKeys")(function* (
  app: ClaimedApplication,
  cwd: string,
) {
  // Deserialized API JSON: a claim response without instances must not fail here.
  const expected = app.instances?.find(isDevelopment)?.publishable_key;
  if (!expected) return NO_MISMATCH;

  const fs = yield* FileSystem.FileSystem;
  const log = yield* Log;
  const name = yield* (yield* ProjectFiles).publishableKeyName(cwd);
  const sources: string[] = [];
  let unreadable: UnreadableEnv | undefined;

  const exported = normalizeKey(Option.getOrElse(yield* optionalEnv(name), () => ""));
  if (exported && exported !== expected) sources.push(`${name} env var`);

  // Its own pattern, not `parseEnvFile`, which reads a CRLF line, an indented
  // line or spaces around `=` as a comment; frameworks read all three as
  // entries. `name` is an identifier, so it needs no escaping.
  const entry = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=\\s*(.*)$`);

  for (const file of ENV_FILE_CANDIDATES) {
    const path = join(cwd, file);
    const read = yield* Effect.gen(function* () {
      if (!(yield* fs.exists(path))) return { content: undefined };
      return { content: yield* fs.readFileString(path) };
    }).pipe(Effect.catch((error) => Effect.succeed({ error: error.message })));

    if ("error" in read) {
      yield* log.debug(`autoclaim: could not read ${file}: ${read.error}`);
      unreadable ??= { file, reason: read.error };
      continue;
    }
    if (read.content === undefined) continue;

    const lines = read.content.replace(/\r\n?/g, "\n").split("\n");
    const foreign = lines.some((line) => {
      const match = entry.exec(line);
      if (!match) return false;
      const value = normalizeKey(match[1] ?? "");
      return value !== "" && value !== expected;
    });
    if (foreign) sources.push(file);
  }

  const check: KeyCheck = sources.length > 0 || !unreadable ? { sources } : { unreadable };
  return check;
});

const NO_DEV_INSTANCE = "the application has no development instance";

// Claim has already succeeded on the server and the breadcrumb is cleared, so
// a local link failure must not surface as a failed login.
const tryLinkApp = (app: ClaimedApplication, cwd: string) =>
  AutoLink.use((autoLink) => autoLink.linkApp(app, cwd)).pipe(
    Effect.map((linked): Pick<Claimed, "linked" | "linkError"> =>
      Option.isSome(linked) ? { linked: true } : { linked: false, linkError: NO_DEV_INSTANCE },
    ),
    Effect.catch((error) =>
      Effect.succeed<Pick<Claimed, "linked" | "linkError">>({
        linked: false,
        linkError: failureMessage(error),
      }),
    ),
  );

// Pulls into `cwd`, the folder the key check read, not the process's working directory.
const tryPullEnv = (cwd: string) =>
  envPullProgram({ cwd }).pipe(
    Effect.as(true),
    Effect.catch((error) =>
      Log.use((log) => log.debug(`Auto env pull failed: ${failureMessage(error)}`)).pipe(
        Effect.as(false),
      ),
    ),
  );

/**
 * Claim the keyless application a signed-out `clerk init` left a token for in
 * `cwd`, then link it and pull its env vars. Never fails: every outcome,
 * including a failed claim, link, or pull, is a result. `checkKeys` refuses to
 * link when the folder holds another app's publishable key.
 */
export const attemptAutoclaim = Effect.fn("Autoclaim.attempt")(function* (
  cwd: string,
  { checkKeys }: { checkKeys: boolean },
) {
  const keyless = yield* Keyless;

  const breadcrumb = yield* keyless.read(cwd);
  if (Option.isNone(breadcrumb)) return { status: "not_keyless" } satisfies AutoclaimResult;

  const appName = yield* (yield* ProjectFiles).projectName(cwd);
  const result = yield* (yield* Plapi).claimApplication(breadcrumb.value.claimToken, appName).pipe(
    Effect.map((app): ClaimAttempt => ({ status: "claimed", app })),
    Effect.catch(classifyClaimError),
  );

  if (result.status === "failed" || result.status === "managed_workspace") {
    return result satisfies AutoclaimResult;
  }

  yield* keyless.clear(cwd);

  if (result.status !== "claimed") return result satisfies AutoclaimResult;

  const check = checkKeys ? yield* checkLocalKeys(result.app, cwd) : NO_MISMATCH;
  if ("sources" in check && check.sources.length > 0) {
    return {
      status: "keys_mismatch",
      app: result.app,
      sources: check.sources,
    } satisfies AutoclaimResult;
  }
  const link = yield* tryLinkApp(result.app, cwd);
  if ("unreadable" in check) {
    return {
      ...result,
      ...link,
      envPulled: false,
      unreadableEnv: check.unreadable,
    } satisfies AutoclaimResult;
  }
  const envPulled = link.linked && (yield* tryPullEnv(cwd));
  return { ...result, ...link, envPulled } satisfies AutoclaimResult;
});

const CLAIM_WARNINGS: Partial<Record<AutoclaimResult["status"], string>> = {
  not_found:
    "Claim token is no longer valid - the application may have been claimed from the dashboard.",
  no_organization: "Unable to claim - your account does not have an active organization.",
};

export const CLAIM_OTHER_APP_HINT =
  "or run `clerk link --app <app_id>` to link a different application.";

/**
 * What `clerk link` and `clerk auth login` advise for each kind of failed
 * claim. A `cli` failure has none: its own message is the advice.
 */
export const CLAIM_FAILURE_ADVICE: Record<Exclude<ClaimFailureKind, "cli">, string> = {
  temporary:
    "Couldn't claim the application `clerk init` created because of a temporary error. " +
    `Rerun \`clerk link\` to retry, ${CLAIM_OTHER_APP_HINT}`,
  sign_in:
    "Clerk rejected the saved sign-in while claiming the application `clerk init` created. " +
    "Run `clerk auth login` to sign in again, then rerun `clerk link`.",
  api_key:
    "Clerk rejected `CLERK_PLATFORM_API_KEY` while claiming the application `clerk init` created. " +
    "Fix or unset it, then rerun `clerk link`.",
  rejected:
    "Clerk rejected the claim of the application `clerk init` created. " +
    "Run `clerk link --app <app_id>` with the application this folder should use.",
};

export function keysMismatchMessage(result: KeysMismatch): string {
  const { app, sources } = result;
  const label = app.name ? `\`${app.name}\` (${app.application_id})` : `\`${app.application_id}\``;
  const holder =
    sources.length === 1
      ? `${sources[0]} holds a publishable key`
      : `${sources.slice(0, -1).join(", ")} and ${sources.at(-1)} hold publishable keys`;
  return (
    `Claimed application ${label} into your account, but ${holder} for a different application, ` +
    "so this folder wasn't linked and its keys weren't changed. " +
    "Run `clerk link --app <app_id>` with the application this folder should use."
  );
}

/**
 * The warning `clerk auth login` and `clerk link` print for a claim that
 * didn't link the folder.
 */
export function claimWarning(result: AutoclaimResult): string | undefined {
  switch (result.status) {
    case "managed_workspace":
      // The API message already names the provider and says what to do.
      return `Unable to claim - ${result.longMessage ?? "this workspace is managed by an integration provider."}`;
    case "keys_mismatch":
      return keysMismatchMessage(result);
    case "failed": {
      const { error, kind } = result;
      if (kind === "cli") return failureMessage(error);
      if (kind !== "rejected") return CLAIM_FAILURE_ADVICE[kind];
      const reason =
        error instanceof PlapiRequestError
          ? ` (${error.status}): ${failureMessage(error)}`
          : `: ${failureMessage(error)}`;
      return `${CLAIM_FAILURE_ADVICE.rejected} Clerk's reason${reason}`;
    }
    default:
      return CLAIM_WARNINGS[result.status];
  }
}

/**
 * Prints what a successful claim did. `unlinkedHint` follows the warning when
 * the folder wasn't linked; `clerk link` passes none because it goes on to
 * link the claimed app itself.
 */
export const reportClaimed = Effect.fn("Autoclaim.reportClaimed")(function* (
  result: Claimed,
  { unlinkedHint }: { unlinkedHint?: string } = {},
) {
  const output = yield* Output;
  const log = yield* Log;
  const label = result.app.name || result.app.application_id;
  yield* output.success(
    result.linked
      ? `Claimed and linked application: \`${label}\``
      : `Claimed application: \`${label}\``,
  );
  // First time this app has a home in an account; say where it is.
  // Deserialized API JSON; a missing array must not fail a claim that
  // already succeeded server-side.
  const development = result.app.instances?.find(isDevelopment);
  if (development) {
    // URL on its own line: with it, the sentence is wider than the frame.
    yield* output.info("Your app now lives in your Clerk account:");
    yield* output.info(
      `  ${buildDashboardUrl(result.app.application_id, development.instance_id)}`,
    );
  }
  if (!result.linked && unlinkedHint) {
    yield* log.warn(`This folder wasn't linked: ${result.linkError}. ${unlinkedHint}`);
  }
  if (result.unreadableEnv) {
    const { file, reason } = result.unreadableEnv;
    yield* log.warn(
      `Couldn't read ${file} to check its publishable key (${reason}), so this folder's keys weren't written. ` +
        "Run `clerk env pull` once the file is fixed.",
    );
  }
});
