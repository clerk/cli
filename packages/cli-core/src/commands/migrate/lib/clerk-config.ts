/**
 * The destination instance's live user settings: which identifiers it accepts
 * and requires, and which social providers it has enabled.
 *
 * Ported from the standalone migration-tool's `src/lib/clerk.ts`, rewritten
 * onto the CLI's own primitives: the FAPI host comes from BAPI `/v1/domains`
 * — a secret key is all `migrate import` is given — and the settings come from
 * the `Fapi` service rather than a bespoke fetch.
 */

import * as Clerk from "@distilled.cloud/clerk";
import { Effect } from "effect";
import { Bapi } from "../../../lib/bapi.ts";
import { failureMessage } from "../../../lib/errors.ts";
import type { UserSettingsJSON } from "../../../lib/fapi.ts";
import { Fapi } from "../../../lib/fapi.ts";
import { Log } from "../../../lib/log.ts";
import { errorMessage } from "../../../startup/errors.ts";
import { detectInstanceType } from "./instance.ts";
import { retryOn429 } from "./retry.ts";

/**
 * Supabase provider keys whose Clerk strategy is not simply `oauth_<key>`.
 *
 * Everything not listed here maps by prefix, which covers google, github,
 * discord, spotify, twitch, notion, figma, gitlab, bitbucket, and the rest.
 */
const CLERK_STRATEGY_ALIASES: Record<string, string> = {
  azure: "oauth_microsoft",
  twitter: "oauth_x",
  slack_oidc: "oauth_slack",
  fly: "oauth_fly",
};

/** Supabase's provider key as Clerk's OAuth strategy name. */
export function toClerkStrategy(provider: string): string {
  return CLERK_STRATEGY_ALIASES[provider] ?? `oauth_${provider}`;
}

/**
 * The OAuth strategies Clerk has built in: clerk_go's registration in
 * `api/shared/sso/oauth.go`, less the customer-specific ones. Nothing the CLI
 * can call lists them, and an instance's settings name only the providers it
 * has configured.
 *
 * ponytail: a copy of that list; check it there when Clerk adds a provider.
 */
const CLERK_OAUTH_STRATEGIES = new Set([
  "oauth_agentid",
  "oauth_apple",
  "oauth_atlassian",
  "oauth_bitbucket",
  "oauth_box",
  "oauth_coinbase",
  "oauth_discord",
  "oauth_dropbox",
  "oauth_facebook",
  "oauth_github",
  "oauth_gitlab",
  "oauth_google",
  "oauth_hubspot",
  "oauth_huggingface",
  "oauth_instagram",
  "oauth_line",
  "oauth_linear",
  "oauth_linkedin",
  "oauth_linkedin_oidc",
  "oauth_microsoft",
  "oauth_notion",
  "oauth_slack",
  "oauth_spotify",
  "oauth_tiktok",
  "oauth_twitch",
  "oauth_twitter",
  "oauth_vercel",
  "oauth_x",
  "oauth_xero",
]);

/**
 * True when Clerk offers a Supabase provider at all. One it doesn't (Figma,
 * Kakao, Keycloak, WorkOS, Zoom, Fly) can't be turned on, so the checks offer
 * no fix for it.
 */
export function clerkOffersProvider(provider: string): boolean {
  return CLERK_OAUTH_STRATEGIES.has(toClerkStrategy(provider));
}

/** Human label for a provider key, for report output. */
export function providerLabel(provider: string): string {
  const special: Record<string, string> = {
    github: "GitHub",
    gitlab: "GitLab",
    linkedin_oidc: "LinkedIn (OIDC)",
    slack_oidc: "Slack (OIDC)",
    twitter: "Twitter (X)",
    azure: "Microsoft (Azure)",
    workos: "WorkOS",
    fly: "Fly.io",
  };
  return special[provider] ?? provider.charAt(0).toUpperCase() + provider.slice(1);
}

/**
 * The Frontend API host of the instance a secret key addresses.
 *
 * `/v1/instance` carries no publishable key — for any instance, linked or not
 * — so the primary domain's `frontend_api_url` is the only route from a secret
 * key to the host its settings live behind. Every instance has at least one
 * domain; satellites share the primary's Frontend API, so ordering only
 * matters for tidiness.
 */
const fetchFapiHost = Effect.fn("migrate.fetchFapiHost")(function* (secretKey: string) {
  const body = yield* (yield* Bapi).run(Clerk.listDomains({}), secretKey);
  const domains = (body as { data?: unknown })?.data;
  if (!Array.isArray(domains)) return null;

  const primary =
    domains.find((domain) => !(domain as { is_satellite?: boolean }).is_satellite) ?? domains[0];
  const frontendApiUrl = (primary as { frontend_api_url?: unknown })?.frontend_api_url;
  if (typeof frontendApiUrl !== "string" || !frontendApiUrl) return null;

  return new URL(frontendApiUrl).host;
});

/**
 * Fetches the user settings for the instance a secret key addresses.
 *
 * Succeeds with `null` when they could not be read. Callers must treat `null`
 * as "unknown" rather than as "nothing is enabled" — the import checks say so
 * and skip the checks that need them.
 */
export const fetchInstanceSettings = Effect.fn("migrate.fetchInstanceSettings")(function* (
  secretKey: string,
) {
  const fapi = yield* Fapi;
  const log = yield* Log;
  const unreadable = (message: string) =>
    Effect.as(log.debug(`migrate: could not read instance settings: ${message}`), null);
  return yield* Effect.gen(function* () {
    // A 429 is retried: under load, a missing settings read would let the
    // checks pass users the instance then refuses one create at a time.
    const fapiHost = yield* retryOn429(fetchFapiHost(secretKey));
    if (!fapiHost) {
      yield* log.debug("migrate: no domain on this instance named a Frontend API URL");
      return null;
    }

    // Development FAPI rejects an environment request without a dev browser JWT.
    const jwt =
      detectInstanceType(secretKey) === "dev"
        ? yield* retryOn429(fapi.bootstrapDevBrowser(fapiHost))
        : undefined;
    return yield* retryOn429(fapi.userSettings(fapiHost, jwt ? { jwt } : {}));
  }).pipe(
    Effect.catch((error) => unreadable(failureMessage(error))),
    // Defects too: a `/v1/domains` body with a null domain or a URL that
    // doesn't parse throws reading it, and leaves the settings unknown.
    Effect.catchDefect((defect) => unreadable(errorMessage(defect))),
  );
});

/** The enabled social strategies (`oauth_google`, …) in a settings payload. */
export function enabledSocialProviders(settings: UserSettingsJSON): string[] {
  const enabled = Object.entries(settings.social ?? {})
    .filter(([, value]) => value?.enabled)
    .map(([strategy]) => strategy);
  // The legacy Twitter strategy signs a Twitter user in as well as X does.
  return enabled.includes("oauth_twitter") ? [...enabled, "oauth_x"] : enabled;
}

/**
 * How many users the destination instance already holds.
 *
 * Measured against the instance's user limit for the headroom: unfiltered,
 * this is the count Clerk's own quota check reads, though from a replica, so
 * it can trail creates made a moment ago.
 *
 * Succeeds with `null` when the count could not be read — an unknown count
 * must not be reported as zero.
 */
export const fetchUserCount = Effect.fn("migrate.fetchUserCount")(function* (secretKey: string) {
  const log = yield* Log;
  // A 429 is retried, as the settings read is: a missing count checks a dev
  // instance's quota as if it were empty.
  return yield* retryOn429((yield* Bapi).run(Clerk.getUsersCount({}), secretKey)).pipe(
    Effect.map((body) => {
      const total = (body as { total_count?: unknown })?.total_count;
      return typeof total === "number" ? total : null;
    }),
    Effect.catch((error) =>
      Effect.as(
        log.debug(`migrate: could not read the instance's user count: ${failureMessage(error)}`),
        null,
      ),
    ),
  );
});
