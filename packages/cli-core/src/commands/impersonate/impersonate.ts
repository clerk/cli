import { Effect } from "effect";
import { createActorToken } from "../../lib/actor-tokens.ts";
import { bold, cyan, dim } from "../../startup/color.ts";
import { Environment } from "../../lib/environment.ts";
import { BILLING_ERROR_REASON, ERROR_CODE } from "../../startup/errors.ts";
import {
  BapiRequestError,
  BillingError,
  UserAbortError,
  withBapiContext,
} from "../../lib/errors.ts";
import { Log } from "../../lib/log.ts";
import { answeredByYes, Prompts } from "../../lib/prompts.ts";
import { MainLayer, runCliEffect } from "../../lib/runtime.ts";
import { Output } from "../../lib/ui.ts";
import { Mode } from "../../lib/mode.ts";
import { launch } from "../open/dashboard.ts";
import {
  resolveUsersInstanceContext,
  type UsersInstanceContext,
} from "../users/interactive/instance-context.ts";
import { buildActorStamp, requireLoginEmail } from "./actor.ts";
import { resolveImpersonationTarget } from "./resolve-user.ts";

export type ImpersonateOptions = {
  user?: string;
  secretKey?: string;
  app?: string;
  instance?: string;
  actor?: string;
  expiresIn?: number;
  open?: boolean;
  print?: boolean;
  yes?: boolean;
  /** The directory to resolve the target from; defaults to the process's. */
  cwd?: string;
};

const DEFAULT_EXPIRES_IN_SECONDS = 3600;

function isProductionInstance(ctx: UsersInstanceContext): boolean {
  if (ctx.instanceLabel) return ctx.instanceLabel === "production";
  return ctx.secretKey.startsWith("sk_live_");
}

/**
 * The billing guardrail a failed actor-token request hit, if any.
 *
 * The impersonation add-on is bought per account, not per app/instance, so
 * `billingUrl` is deliberately the account-level billing page, not the
 * per-instance dashboard path.
 */
function toBillingError(error: BapiRequestError, billingUrl: string): BillingError | undefined {
  if (error.status === 402) {
    return new BillingError({
      message: "Impersonation is available as an add-on.",
      reason: BILLING_ERROR_REASON.PLAN_NOT_ENABLED,
      code: ERROR_CODE.IMPERSONATION_NOT_ENABLED,
      docsUrl: billingUrl,
    });
  }

  if (error.status === 422) {
    return new BillingError({
      message: "You've reached your impersonation limit this billing period.",
      reason: BILLING_ERROR_REASON.QUOTA_EXCEEDED,
      code: ERROR_CODE.IMPERSONATION_LIMIT_EXCEEDED,
      docsUrl: billingUrl,
    });
  }

  return undefined;
}

// The session was never created, so the caller still fails to exit non-zero
// after this — nudging only decides whether to actively open the billing page.
// Agent, --print, and non-TTY stay passive: the global handler already surfaces
// the URL, and we can't assume consent to open without a prompt or --yes.
const nudgeToBilling = Effect.fn("impersonate.nudgeToBilling")(function* (
  error: BillingError,
  options: ImpersonateOptions,
) {
  const url = error.docsUrl;
  if (!url || (yield* Mode).isAgent || options.print) return;

  const prompts = yield* Prompts;
  if (!options.yes && !prompts.stdinIsTerminal) return;

  const upgrade = yield* prompts.confirm({
    message: "Add more impersonations now?",
    default: true,
    answeredBy: answeredByYes(options.yes),
  });
  if (upgrade) {
    yield* launch(url);
  }
});

/**
 * `clerk impersonate [user]` as an Effect program.
 */
export const impersonateProgram = Effect.fn("impersonate")(function* (
  options: ImpersonateOptions = {},
) {
  const { isAgent } = yield* Mode;
  const log = yield* Log;
  const prompts = yield* Prompts;
  const loginEmail = yield* requireLoginEmail();

  const ctx = yield* resolveUsersInstanceContext({
    secretKey: options.secretKey,
    app: options.app,
    instance: options.instance,
    cwd: options.cwd ?? process.cwd(),
  });

  const userId = yield* resolveImpersonationTarget(options.user, ctx);
  const expiresIn = options.expiresIn ?? DEFAULT_EXPIRES_IN_SECONDS;
  const actor = buildActorStamp(loginEmail, options.actor);

  const appLabel = ctx.appLabel ?? ctx.appId ?? "this application";
  const instanceLabel = ctx.instanceLabel ?? ctx.instanceId ?? "this instance";

  // Agent mode proceeds without asking, as `--yes` does.
  const answered = options.yes || isAgent;
  if (!answered && isProductionInstance(ctx)) {
    yield* log.warn(
      "production — signs you in as this user and bypasses their MFA. may count against your monthly impersonation quota.",
    );
  }
  const proceed = yield* prompts.confirm({
    message: `Impersonate ${cyan(userId)} on ${bold(appLabel)} (${instanceLabel})?`,
    default: false,
    answeredBy: answeredByYes(answered),
  });
  if (!proceed) {
    return yield* new UserAbortError();
  }

  const billingUrl = `${(yield* Environment).dashboardUrl.replace(/\/$/, "")}/settings/billing`;
  const token = yield* (yield* Output)
    .withSpinner(
      "Creating impersonation session...",
      createActorToken(ctx.secretKey, {
        userId,
        actor: { sub: actor.sub, iss: actor.iss },
        expiresInSeconds: expiresIn,
      }),
    )
    .pipe(
      withBapiContext("Failed to create impersonation session"),
      Effect.catchTag("BapiRequestError", (error) =>
        Effect.gen(function* () {
          const billing = toBillingError(error, billingUrl);
          if (!billing) return yield* error;
          yield* nudgeToBilling(billing, options);
          return yield* billing;
        }),
      ),
    );

  if (isAgent) {
    return yield* log.data(
      JSON.stringify({
        url: token.url,
        id: token.id,
        userId,
        actor: { sub: actor.sub, iss: actor.iss },
        appId: ctx.appId,
        appLabel: ctx.appLabel,
        instanceId: ctx.instanceId,
        instanceLabel: ctx.instanceLabel,
        expiresInSeconds: expiresIn,
      }),
    );
  }

  // Always print the URL verbatim first, regardless of what happens next —
  // if --print/--open are both passed, --print wins (never opens).
  yield* log.data(token.url);
  // BAPI has no list endpoint for actor tokens, so this is the only moment a
  // human can learn the ID needed to revoke. Pin the same app/instance the
  // token was created on so the hint can't resolve a different target, and
  // include --user so the command still works after the token is accepted
  // (revoking then falls back to ending the impersonation session).
  const revokeTarget = [
    ` --user ${userId}`,
    ctx.appId ? ` --app ${ctx.appId}` : "",
    ctx.instanceId ? ` --instance ${ctx.instanceId}` : "",
  ].join("");
  yield* log.info(dim(`Revoke with: clerk imp revoke ${token.id}${revokeTarget}`));

  if (options.print) {
    return;
  }

  if (options.open) {
    return yield* launch(token.url);
  }

  if (!prompts.stdinIsTerminal) {
    return;
  }

  const shouldOpen = yield* prompts.confirm({
    message: "Press Enter to open in your browser (Ctrl+C to skip)",
    default: true,
  });
  if (shouldOpen) {
    yield* launch(token.url);
  }
});

/**
 * Commander action for `clerk impersonate`.
 */
export async function impersonate(options: ImpersonateOptions = {}): Promise<void> {
  await runCliEffect(impersonateProgram(options), MainLayer);
}
