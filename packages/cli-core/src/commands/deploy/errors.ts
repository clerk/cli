/**
 * PLAPI deploy error mapping.
 *
 * The handbook (`2026-05-15 clerk-plapi-deploy-endpoints-handbook.md`) maps
 * HTTP status + `code` to a deterministic CLI action. This module is the
 * single place that translation lives; `mapDeployError` in `status.ts`
 * applies it to deploy PLAPI calls.
 */

import { ERROR_CODE, parseApiBody } from "../../startup/errors.ts";
import { DeployRequestError, type PlapiRequestError } from "../../lib/errors.ts";

export type TranslatePlapiErrorOptions = {
  /**
   * Replaces the 404 `resource_not_found` translation, which otherwise reads
   * as the application being gone. Requests for one of its domains pass this:
   * the application was read moments earlier, so the domain's status is what
   * is missing.
   */
  readonly onNotFound?: () => DeployRequestError;
};

/**
 * The {@link DeployRequestError} a deploy PLAPI failure becomes, or the error
 * itself when no translation applies.
 */
export function translatePlapiError(
  error: PlapiRequestError,
  options: TranslatePlapiErrorOptions = {},
): DeployRequestError | PlapiRequestError {
  const { status } = error;
  const { code, message, meta } = parseApiBody(status, error.body);

  if (status === 402 && code === "unsupported_subscription_plan_features") {
    return new DeployRequestError({
      message: planInsufficientMessage(meta),
      code: ERROR_CODE.PLAN_INSUFFICIENT,
      docsUrl: "https://clerk.com/pricing",
    });
  }

  if (status === 400 && code === "provider_domain_operation_not_allowed_for_api") {
    return new DeployRequestError({
      message:
        "The home URL points to a hosting provider's domain (e.g. *.vercel.app, *.replit.app). " +
        "`clerk deploy` sets up production through DNS records, so it needs a domain you can add them to.",
      code: ERROR_CODE.PROVIDER_DOMAIN_NOT_ALLOWED,
    });
  }

  if (status === 400 && code === "home_url_taken") {
    return new DeployRequestError({
      message:
        "Another instance is already using that home URL. Pick a different domain and run `clerk deploy` again.",
      code: ERROR_CODE.HOME_URL_TAKEN,
    });
  }

  if (status === 409 && code === "production_instance_exists") {
    // Reached only when the caller did not recover from it, as the wizard's
    // create does by resuming the existing deploy.
    // Surface a typed error so any future call site can branch on it.
    return new DeployRequestError({
      message:
        "This application already has a production instance. Run `clerk deploy` to resume the existing flow.",
      code: ERROR_CODE.PRODUCTION_INSTANCE_EXISTS,
    });
  }

  if (status === 404 && code === "resource_not_found") {
    if (options.onNotFound) return options.onNotFound();
    return new DeployRequestError({
      message:
        "Clerk couldn't find this application (it may have been deleted or your workspace no longer has access). " +
        "Run `clerk link` to re-link this directory.",
      code: ERROR_CODE.NOT_LINKED,
    });
  }

  if (status === 422 && code === "form_param_format_invalid") {
    const paramName = readParamName(meta);
    const baseMessage = message || "A request parameter was invalid.";
    return new DeployRequestError({
      message: paramName ? `${baseMessage} (parameter: ${paramName})` : baseMessage,
      code: ERROR_CODE.FORM_PARAM_INVALID,
    });
  }

  // Pass everything else through unchanged — the global handler prints the
  // PLAPI message with a "Platform API request failed" prefix.
  return error;
}

function planInsufficientMessage(meta: Record<string, unknown> | null): string {
  const features = readFeatures(meta);
  if (features.length === 0) {
    return (
      "Your subscription plan doesn't cover all the features enabled in your development instance. " +
      "Upgrade your plan from the Clerk Dashboard before deploying."
    );
  }
  return (
    "Your subscription plan doesn't cover these features enabled in development:\n" +
    features.map((f) => `  • ${f}`).join("\n") +
    "\n\nUpgrade your plan from the Clerk Dashboard or disable these features in development before deploying."
  );
}

function readFeatures(meta: Record<string, unknown> | null): string[] {
  if (!meta) return [];
  const features = meta.unsupported_features;
  if (!Array.isArray(features)) return [];
  return features.filter((f): f is string => typeof f === "string");
}

function readParamName(meta: Record<string, unknown> | null): string | undefined {
  if (!meta) return undefined;
  const value = meta.param_name;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
