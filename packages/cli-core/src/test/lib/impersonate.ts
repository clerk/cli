/**
 * A fake Clerk backend for the `clerk impersonate` command tests: a signed-in
 * operator, the users backend from {@link usersPlatform} with `cwd` linked to
 * `app_linked`'s development instance, and a scriptable browser launcher.
 */

import {
  jsonResponse,
  type ProcessResult,
  type RecordedRequest,
  SESSION_KEYCHAIN_KEY,
  storedSession,
} from "./platform.ts";
import {
  DEV_INSTANCE,
  LINKED_PROFILE,
  USERS_CWD,
  usersPlatform,
  type UsersPlatformOptions,
} from "./users.ts";

export const OPERATOR_EMAIL = "admin@example.com";

export interface ImpersonatePlatformOptions extends UsersPlatformOptions {
  /** Whether a `clerk auth login` session is stored; defaults to true. */
  readonly signedIn?: boolean;
  /** The response to OAuth `/oauth/userinfo`; defaults to {@link OPERATOR_EMAIL}. */
  readonly userInfo?: () => Response;
  /** Whether launching the browser fails. */
  readonly browserFails?: boolean;
}

/**
 * The path of `request`'s URL.
 */
export const pathOf = (request: RecordedRequest) => new URL(request.url).pathname;

/**
 * A fake platform for the impersonate commands. `respond` answers what the
 * users backend and the userinfo endpoint don't.
 */
export function impersonatePlatform(options: ImpersonatePlatformOptions = {}) {
  const {
    signedIn = true,
    userInfo = () => jsonResponse({ email: OPERATOR_EMAIL, sub: "user_admin" }),
    browserFails = false,
    respond,
    ...rest
  } = options;
  const platform = usersPlatform({
    profiles: { [USERS_CWD]: LINKED_PROFILE },
    apps: { app_linked: [DEV_INSTANCE] },
    keychain: signedIn ? { [SESSION_KEYCHAIN_KEY]: storedSession() } : {},
    spawn: ({ command }): ProcessResult | undefined => {
      if (command === "git") return { exitCode: 128, stderr: "fatal: not a git repository" };
      return browserFails ? { exitCode: 3 } : undefined;
    },
    respond: (request) => {
      if (pathOf(request) === "/oauth/userinfo") return userInfo();
      return respond?.(request);
    },
    ...rest,
  });
  return {
    platform,
    /** Every prompt shown, without colour. */
    prompted: () => platform.prompted.map((message) => Bun.stripANSI(message)),
    /** Every URL handed to the browser launcher. */
    opened: () =>
      platform.spawned.filter(({ command }) => command !== "git").map(({ args }) => args.at(-1)),
    /** Every BAPI request, as `METHOD /path?query`. */
    bapiCalls: () =>
      platform.requests
        .filter(
          (request) => pathOf(request).startsWith("/v1/") && !request.url.includes("/platform/"),
        )
        .map((request) => {
          const url = new URL(request.url);
          return `${request.method} ${url.pathname}${url.search}`;
        }),
  };
}
