import { Effect, Option } from "effect";
import {
  type AuthCallback,
  AuthCallbackServer,
  type CallbackOutcome,
  LOOPBACK_HOST,
  parseCallback,
} from "../../lib/auth-callback-server.ts";
import {
  type AutoclaimResult,
  attemptAutoclaim,
  claimWarning,
  reportClaimed,
} from "../../lib/autoclaim.ts";
import { Browser } from "../../lib/browser.ts";
import { cyan, dim } from "../../startup/color.ts";
import { CliConfig } from "../../lib/config.ts";
import { AUTH_TIMEOUT_MS, CALLBACK_PATH, CLERK_CLIENT_CLI } from "../../startup/constants.ts";
import { Credentials, Session } from "../../lib/credentials.ts";
import { Environment } from "../../lib/environment.ts";
import { type AuthCallbackError, UserAbortError } from "../../lib/errors.ts";
import { ensureFirstApplication } from "../../lib/first-application.ts";
import { Log } from "../../lib/log.ts";
import { NEXT_STEPS } from "../../lib/next-steps.ts";
import { generateCodeChallenge, generateCodeVerifier, generateState } from "../../lib/pkce.ts";
import { answeredByYes, Prompts } from "../../lib/prompts.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Telemetry } from "../../lib/telemetry.ts";
import { TokenExchange, type UserInfo, userLabel } from "../../lib/token-exchange.ts";
import { Output } from "../../lib/ui.ts";
import { Mode } from "../../lib/mode.ts";

/**
 * Options for {@link login}.
 */
export interface LoginOptions {
  /**
   * Close with login's next steps. `init` and `link` pass `false` so their
   * own guidance isn't drowned out, and get "Done" instead.
   */
  showNextSteps?: boolean;
  /**
   * Re-authenticate without asking when a session already exists.
   */
  yes?: boolean;
  /**
   * `false` skips claiming the folder's keyless app after sign-in. `clerk link`
   * passes it because it claims right after signing in and must see the
   * claim's result itself.
   */
  claim?: boolean;
  /**
   * Refuse to link a claimed app when the folder holds another app's
   * publishable key. Only the `clerk auth login` command sets it; `clerk init`,
   * `clerk migrate` and `clerk doctor` must not.
   */
  checkClaimKeys?: boolean;
  /**
   * The project directory to claim a keyless app in and report the link of;
   * defaults to the process's.
   */
  cwd?: string;
}

/**
 * How the framed part of a login ended: signed in, or the user declined to
 * replace a working session.
 */
type SignInOutcome =
  | {
      readonly declined: false;
      readonly userInfo: UserInfo;
      readonly nextSteps: ReadonlyArray<string> | undefined;
    }
  | { readonly declined: true };

/**
 * The account behind a stored session that still works. Only counted when
 * the config records an account for this environment; any failure to verify
 * it reads as no session.
 */
const existingSession = Effect.gen(function* () {
  if (Option.isNone(yield* (yield* CliConfig).auth)) return Option.none<UserInfo>();
  const credentials = yield* Credentials;
  const exchange = yield* TokenExchange;
  return yield* credentials.validToken.pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeedNone,
        onSome: (token) => Effect.asSome(exchange.userInfo(token)),
      }),
    ),
    Effect.orElseSucceed(() => Option.none<UserInfo>()),
    Effect.catchDefect(() => Effect.succeedNone),
  );
});

/**
 * The paste-back prompt's question. It races the loopback redirect, so it is
 * often interrupted unanswered; test fakes name it to keep it open.
 */
export const PASTE_REDIRECT_PROMPT =
  "Signing in from another device? Paste the URL your browser ended up on";

/**
 * A pasted redirect URL read the way the loopback route reads a redirect:
 * its callback outcome (`undefined` when the value isn't a URL), and the
 * message to ask again with, `undefined` to accept it. The prompt's
 * validation and the step after it read the value through this alone.
 */
interface PastedRedirect {
  readonly outcome: CallbackOutcome | undefined;
  readonly retry: string | undefined;
}

const readPastedRedirect = (value: string | undefined, state: string): PastedRedirect => {
  const url = URL.parse(value?.trim() ?? "");
  if (!url) {
    return { outcome: undefined, retry: "Paste the full URL from your browser's address bar." };
  }

  const outcome = parseCallback(url, state);
  if (outcome.ok || outcome.error.reason._tag === "Denied") return { outcome, retry: undefined };
  if (outcome.error.reason._tag === "StateMismatch") {
    return {
      outcome,
      retry: "That URL is from a different sign-in attempt. Use the URL printed above.",
    };
  }
  return {
    outcome,
    retry:
      "That URL has no authorization code. Paste the full URL from your browser's address bar.",
  };
};

/**
 * Wait for the authorization code from whichever channel delivers it first:
 * the loopback redirect, or, when someone is at an interactive terminal, the
 * redirect URL pasted back by hand. The paste path is for machines without a
 * browser: the user signs in on another device, where the redirect to
 * `127.0.0.1` fails to load, and copies that URL from the address bar.
 *
 * Pasting is as safe as the redirect: the URL passes the same state check, and
 * the code is useless without the PKCE verifier, which never leaves this
 * process. Never log the pasted value; it carries the authorization code.
 */
const firstAuthorizationCode = Effect.fn("auth.login.code")(function* (
  callback: Effect.Effect<AuthCallback, AuthCallbackError>,
  state: string,
) {
  const output = yield* Output;
  const prompts = yield* Prompts;
  const { isHuman } = yield* Mode;

  // No paste prompt for agents, pipes, or CI: there is no one to paste, and
  // they keep the loopback-only wait.
  if (!isHuman || !prompts.stdinIsTerminal) {
    const { code } = yield* output.withSpinner("Waiting for authentication...", callback);
    return code;
  }

  const pasted = prompts
    .text({
      message: PASTE_REDIRECT_PROMPT,
      placeholder: "http://127.0.0.1:…",
      validate: (value) => readPastedRedirect(value, state).retry,
    })
    .pipe(
      Effect.flatMap((value) => {
        const { outcome } = readPastedRedirect(value, state);
        // Validation only accepts a URL, so a prompt that answers anything
        // else has skipped it.
        if (!outcome) return Effect.die(new Error("The pasted redirect skipped validation."));
        // Validation lets an OAuth error through on purpose: a denied consent
        // ends the login, the same as it does on the loopback path.
        return outcome.ok ? Effect.succeed(outcome.code) : Effect.fail(outcome.error);
      }),
    );

  // Whichever settles first decides the login; the other is interrupted,
  // which closes the prompt or ends the loopback wait.
  return yield* Effect.raceFirst(
    Effect.map(callback, ({ code }) => code),
    pasted,
  );
});

/**
 * The browser half of the authorization code flow: send the user to the
 * authorize endpoint and wait for the code on the loopback callback server,
 * or pasted back from another device.
 * The server lives for this scope only, so it stops and frees its port on
 * every way out of it, including as soon as the code has arrived.
 */
const awaitAuthorizationCode = Effect.fn("auth.login.authorize")(function* (codeChallenge: string) {
  const output = yield* Output;
  const log = yield* Log;
  const telemetry = yield* Telemetry;

  const state = generateState();

  const { port, callback } = yield* (yield* AuthCallbackServer).start(state);
  // RFC 8252 §7.3: the loopback IP literal (not `localhost`) and the port the
  // server bound, which the authorization server must accept whatever it is.
  // Built once so the token request's `redirect_uri` is identical to the
  // authorize request's (RFC 6749 §4.1.3).
  const redirectUri = `http://${LOOPBACK_HOST}:${port}${CALLBACK_PATH}`;

  const { oauth } = yield* Environment;
  const authorizeUrl = yield* (yield* TokenExchange).authorizeUrl;
  authorizeUrl.searchParams.set("client_id", oauth.clientId);
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("scope", oauth.scopes);
  authorizeUrl.searchParams.set("state", state);
  authorizeUrl.searchParams.set("code_challenge", codeChallenge);
  // RFC 7636 §7.2 and RFC 9700 §2.1.1: always S256, never `plain`.
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("clerk_client", CLERK_CLIENT_CLI);

  // Printed unconditionally: a launcher can exit 0 without anything visibly
  // opening (WSL, headless shells), and the flow can't complete unless the
  // user reaches this URL. Safe to display — the token exchange also requires
  // the PKCE code verifier, which never leaves this process.
  const urlString = authorizeUrl.toString();
  yield* output.info(
    `Opening your browser to sign in. If it doesn't open, use this URL:\n  ${cyan(urlString)}`,
  );
  const opened = yield* (yield* Browser).open(urlString);
  if (!opened.ok) {
    yield* log.warn(
      `Could not open your browser automatically ${dim(`(${opened.reason})`)}. Open the URL above to continue.`,
    );
  }

  const timeoutMinutes = Math.round(AUTH_TIMEOUT_MS / 60_000);
  yield* output.info(`Waiting for authentication (timeout in ${timeoutMinutes}m)...`);

  yield* telemetry.setStage("awaiting_callback");
  const code = yield* firstAuthorizationCode(callback, state);
  return { code, redirectUri };
}, Effect.scoped);

/**
 * The authorization code flow with PKCE, through the loopback callback server.
 */
const performOAuthFlow = Effect.fn("auth.login.oauthFlow")(function* () {
  const output = yield* Output;
  const telemetry = yield* Telemetry;
  const exchange = yield* TokenExchange;
  const session = yield* Session;

  const codeVerifier = generateCodeVerifier();
  const { code, redirectUri } = yield* awaitAuthorizationCode(generateCodeChallenge(codeVerifier));

  // Snapshotted here: the authorization code has arrived, so the store still
  // holds the outgoing session and is about to be overwritten. Reading any
  // earlier widens the window for another process to rotate the refresh token
  // out from under the revocation; reading any later returns the session we
  // just created and would revoke the grant we are in the middle of minting.
  const previousSession = yield* session.snapshotForRevocation;

  yield* telemetry.setStage("token_exchange");
  const token = yield* output.withSpinner(
    "Completing authentication...",
    exchange.exchangeCode({ code, codeVerifier, redirectUri }),
  );

  yield* telemetry.setStage("store");
  yield* session.persist(token);

  const userInfo = yield* exchange.userInfo(token.access_token);
  yield* (yield* CliConfig).setAuth({ userId: userInfo.userId });

  return { userInfo, previousSession };
});

const handleAutoclaim = Effect.fn("auth.login.autoclaim")(function* (
  cwd: string,
  checkKeys: boolean,
) {
  const result = yield* attemptAutoclaim(cwd, { checkKeys });

  if (result.status === "claimed") {
    yield* reportClaimed(result, { unlinkedHint: "Run `clerk link` to finish setup." });
  }

  const warning = claimWarning(result);
  if (warning) yield* (yield* Log).warn(warning);

  return result;
});

const loginNextSteps = Effect.fn("auth.login.nextSteps")(function* (
  result: AutoclaimResult,
  cwd: string,
) {
  switch (result.status) {
    case "claimed":
      if (!result.linked) return NEXT_STEPS.AUTOCLAIM_MANUAL_LINK;
      return result.envPulled ? NEXT_STEPS.AUTOCLAIMED : NEXT_STEPS.AUTOCLAIMED_NO_ENV;
    case "failed":
      switch (result.kind) {
        case "temporary":
          return NEXT_STEPS.AUTOCLAIM_RETRY;
        case "api_key":
          return NEXT_STEPS.AUTOCLAIM_API_KEY;
        case "cli":
          // The CLI's own error repeats on every run, and `--app` would hit it
          // too. With the API key set it is usually that key's format;
          // otherwise the error's own message is the only step.
          return Option.isSome((yield* Environment).platformApiKey)
            ? NEXT_STEPS.AUTOCLAIM_API_KEY
            : undefined;
        case "sign_in":
          return NEXT_STEPS.AUTOCLAIM_SIGN_IN;
        case "rejected":
          return NEXT_STEPS.AUTOCLAIM_REJECTED;
      }
      break;
    case "managed_workspace":
      return NEXT_STEPS.AUTOCLAIM_SWITCH_WORKSPACE;
    case "keys_mismatch":
      return NEXT_STEPS.AUTOCLAIM_KEYS_MISMATCH;
    case "not_found":
    case "no_organization":
      return NEXT_STEPS.AUTOCLAIM_MANUAL_LINK;
    case "not_keyless":
      break;
  }

  const linked = yield* (yield* CliConfig).resolveProfile(cwd);
  if (Option.isNone(linked)) return NEXT_STEPS.LOGIN;

  const { profile } = linked.value;
  const appLabel = profile.appName
    ? `\`${profile.appName}\` (${profile.appId})`
    : `\`${profile.appId}\``;
  yield* (yield* Output).success(`Linked to ${appLabel}`);
  return NEXT_STEPS.LOGIN_LINKED;
});

/**
 * Sign in through the browser, confirming first when `existing` is a working
 * session, and retire the session it replaces. `None` when the user declines
 * to replace it.
 */
const signInThroughBrowser = Effect.fn("auth.login.browser")(function* (
  existing: Option.Option<UserInfo>,
  yes: boolean | undefined,
) {
  const output = yield* Output;
  const telemetry = yield* Telemetry;

  if (Option.isSome(existing)) {
    const reauthenticate = yield* (yield* Prompts).confirm({
      message: `You're already logged in as ${userLabel(existing.value)}. Re-authenticate?`,
      default: false,
      answeredBy: answeredByYes(yes),
    });
    // Declining closes the frame with "Done" before the abort: the session
    // the user chose to keep is fine, so there is nothing to run again.
    if (!reauthenticate) return Option.none<UserInfo>();
  }

  // `previousSession` comes from the credential store, not from
  // `existing`: the latter is the result of a network round trip whose
  // errors are all swallowed, so a transient failure there would silently
  // orphan a live grant instead of revoking it. The store is the authority
  // on whether there is anything to revoke.
  const { userInfo, previousSession } = yield* performOAuthFlow();

  // Revoked only after the replacement is safely stored: doing it up front
  // would leave the user with no session at all if the flow were abandoned.
  if (Option.isSome(previousSession)) {
    const outcome = yield* output.withSpinner(
      "Revoking previous session...",
      (yield* TokenExchange).revoke(previousSession.value.refreshToken, "refresh_token"),
    );
    if (outcome === "failed") {
      yield* (yield* Log).warn(
        "Signed in, but the previous session could not be revoked with Clerk. Revoke it from the dashboard if it may have been exposed.",
      );
    }
  }

  // Best-effort: ensure the user has at least one application so downstream
  // commands (clerk link, clerk init) have something to operate on.
  yield* telemetry.setStage("first_application");
  yield* output.withSpinner("Setting up your default application...", ensureFirstApplication);

  yield* output.bar;
  return Option.some(userInfo);
});

/**
 * Everything inside the "Signing in" frame.
 */
const signIn = Effect.fn("auth.login.signIn")(
  function* (options: LoginOptions) {
    const { showNextSteps = true, yes, claim = true, checkClaimKeys = false } = options;
    const cwd = options.cwd ?? process.cwd();
    const output = yield* Output;
    const telemetry = yield* Telemetry;
    const { isHuman } = yield* Mode;

    yield* telemetry.setStage("session_check");
    const existing = yield* output.withSpinner("Checking session...", existingSession);

    // Outside human mode, a working session is kept rather than replaced.
    const signedIn =
      Option.isSome(existing) && !isHuman ? existing : yield* signInThroughBrowser(existing, yes);
    if (Option.isNone(signedIn)) return { declined: true } satisfies SignInOutcome;
    const userInfo = signedIn.value;

    yield* telemetry.setStage("done");
    yield* output.success(`Logged in as ${userLabel(userInfo)}`);

    const claimResult: AutoclaimResult = claim
      ? yield* handleAutoclaim(cwd, checkClaimKeys)
      : { status: "not_keyless" };
    const nextSteps = showNextSteps ? yield* loginNextSteps(claimResult, cwd) : undefined;
    return { declined: false, userInfo, nextSteps } satisfies SignInOutcome;
  },
  (program) =>
    Output.use((output) =>
      output.withGutter("Signing in", program, {
        nextSteps: (outcome: SignInOutcome) => (outcome.declined ? undefined : outcome.nextSteps),
        // A failed or cancelled sign-in leaves the frame open for the error.
        leaveOpen: true,
        // Inside init, link, doctor --fix and migrate, sign-in draws its own
        // frame nested in theirs.
        nested: true,
      }),
    ),
);

/**
 * `clerk auth login` as an Effect program, resolving with the signed-in user.
 *
 * `init` and `link` call this mid-flow and share the one process-global
 * telemetry stage. Login's own markers are worth having while it runs, but
 * on success the caller's stage comes back so the rest of *their* work isn't
 * reported as `done`. On a failure the login stage stands: that is genuinely
 * where the run stopped.
 */
export const authLoginProgram = Effect.fn("auth.login")(function* (options: LoginOptions = {}) {
  const telemetry = yield* Telemetry;
  const callerStage = yield* telemetry.stage;

  const outcome = yield* signIn(options);
  if (outcome.declined) return yield* new UserAbortError();
  if (callerStage) yield* telemetry.setStage(callerStage);
  return outcome.userInfo;
});

/**
 * Commander action for `clerk auth login`, and the entry point `init`, `link`,
 * and `doctor` call mid-flow. Inside an open frame, login draws none of its
 * own.
 */
export async function login(options: LoginOptions = {}): Promise<UserInfo> {
  return runCliEffect(authLoginProgram(options), MainLayer);
}
