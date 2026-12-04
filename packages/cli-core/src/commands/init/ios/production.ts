import { Effect, Option } from "effect";
import { Environment } from "../../../lib/environment.ts";
import { failureMessage } from "../../../lib/errors.ts";
import { decodePublishableKey } from "../../../lib/fapi.ts";
import { quoteArg } from "../../../lib/json-body.ts";
import { Plapi } from "../../../lib/plapi.ts";
import { hasCapabilities, readEntitlements } from "./capabilities.ts";
import { discoverRemote } from "./identity.ts";
import { configuredPublishableKey, scanSwiftSources, type SwiftScan } from "./publishable-key.ts";
import { remoteActions } from "./remote.ts";
import type { Check } from "./sdk-health.ts";
import { parse } from "./types.ts";
import type { Inspection } from "./xcode.ts";

/** Entitlements as Xcode signs them: `$(SETTING)` and `${SETTING}` take the configuration's values. */
function expandSettings(source: string, settings: Record<string, string>): string {
  return source.replace(
    /\$(?:\(([A-Za-z_]\w*)\)|\{([A-Za-z_]\w*)\})/g,
    (match, paren: string | undefined, brace: string | undefined) => {
      const value = settings[(paren ?? brace)!];
      return value === undefined
        ? match
        : value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    },
  );
}

/**
 * Read-only checks that the app's non-Debug configurations are ready for the
 * production instance: its native registration, the Associated Domain in the
 * entitlements they sign with, and the publishable key they configure Clerk
 * with. Setup only ever configures development, so none of this is something
 * `clerk init` completes; each warning carries its own remedy.
 */
export const auditProduction = Effect.fn("ios.auditProduction")(function* (
  inspection: Inspection,
  remote: {
    applicationId: string;
    appIdPrefix?: string;
    /** The user picked the inspected configurations with `--xcode-configuration`. */
    configurationSelected?: boolean;
  },
) {
  const { applicationId } = remote;
  const application = yield* (yield* Plapi).fetchApplication(applicationId, {
    includeSecretKeys: false,
  });
  const production = application.instances.find(
    (instance) => instance.environment_type === "production",
  );
  if (!production)
    return [
      {
        name: "Production instance",
        status: "pass",
        message:
          "No production instance yet. Release checks for its registration, Associated Domain, and publishable key start after `clerk deploy`.",
      },
    ] satisfies Check[];
  const contexts = inspection.contexts.filter(
    (context) => context.selection.configuration !== "Debug",
  );
  if (!contexts.length) {
    // Without --xcode-configuration only Debug and Release are inspected, so a release
    // configuration with another name (Production, AppStore) would otherwise pass unchecked.
    const others = inspection.uncheckedConfigurations.filter((name) => name !== "Debug");
    if (!remote.configurationSelected && others.length)
      return [
        {
          name: "Production instance",
          status: "warn",
          message: `Nothing was checked against production: only Debug was inspected, and the target's other configurations are ${others.join(", ")}.`,
          remedy: `Run clerk doctor --xcode-configuration ${quoteArg(others[0]!)} to check it against production.`,
        },
      ] satisfies Check[];
    return [
      {
        name: "Production instance",
        status: "pass",
        message: remote.configurationSelected
          ? "Production checks cover non-Debug configurations. Rerun without --xcode-configuration, or with a release configuration."
          : "The target has only a Debug configuration, so there's nothing to check against production.",
      },
    ] satisfies Check[];
  }
  // A missing key is reported as unreadable, like a malformed one.
  const decodedProduction = yield* Effect.result(
    decodePublishableKey(production.publishable_key ?? ""),
  );
  if (decodedProduction._tag === "Failure")
    return [
      {
        name: "Production instance",
        status: "warn",
        message: `The production instance's publishable key could not be read: ${failureMessage(decodedProduction.failure)}`,
        remedy:
          "Check the production instance's API keys in the Clerk Dashboard, then rerun clerk doctor.",
      },
    ] satisfies Check[];
  const host = decodedProduction.success.fapiHost;
  const environment = yield* Environment;
  const dashboard = (path: string) =>
    environment.dashboardInstanceUrl(applicationId, production.instance_id, path);
  const configurations = contexts.map((context) => context.selection.configuration).join(", ");
  const checks: Check[] = [];

  const registration = "Production native registration";
  const registrationRemedy = `Register the app and enable Native API for production at ${dashboard("native-applications")}`;
  checks.push(
    ...(yield* Effect.gen(function* () {
      const discovery = yield* discoverRemote(
        { applicationId, instanceId: production.instance_id, appIdPrefix: remote.appIdPrefix },
        { ...inspection, contexts },
        undefined,
        "production",
      );
      const found: Check[] = [];
      if (!discovery.context)
        found.push({
          name: registration,
          status: "warn",
          message: `${configurations}: ${discovery.issues.join(" ")}`,
          remedy: registrationRemedy,
        });
      else {
        const { bundleIdentifier, appIdPrefix } = discovery.context;
        const actions = yield* remoteActions(
          discovery.context,
          discovery.nativeEnabled,
          discovery.registrations,
        );
        found.push(
          actions.length
            ? {
                name: registration,
                status: "warn",
                message: [
                  actions.includes("register-application") &&
                    `${bundleIdentifier} (App ID Prefix ${appIdPrefix}) isn't registered on the production instance.`,
                  actions.includes("enable-native-api") &&
                    "Native API is disabled on the production instance.",
                ]
                  .filter(Boolean)
                  .join(" "),
                remedy: registrationRemedy,
              }
            : {
                name: registration,
                status: "pass",
                message: `${bundleIdentifier} is registered on the production instance with App ID Prefix ${appIdPrefix}, and Native API is enabled.`,
              },
        );
      }
      // With no prefix to check against, discovery takes production's own registration, which can
      // still differ from the team signing the release build.
      if (discovery.prefixMismatch)
        found.push({
          name: "Production App ID Prefix",
          status: "warn",
          message: `${configurations}: ${discovery.prefixMismatch.message}`,
          remedy: `${discovery.prefixMismatch.remedy} The production registrations are at ${dashboard("native-applications")}`,
        });
      return found;
    }).pipe(
      Effect.catch((error) =>
        Effect.succeed<Check[]>([
          {
            name: registration,
            status: "warn",
            message: `The production native registration could not be checked: ${failureMessage(error)}`,
            remedy: registrationRemedy,
          },
        ]),
      ),
    )),
  );

  const domain = `webcredentials:${host}`;
  for (const context of contexts) {
    const configuration = context.selection.configuration;
    const check = yield* readEntitlements(context).pipe(
      Effect.flatMap((source) =>
        source === undefined
          ? Effect.succeed<Pick<Check, "status" | "message">>({
              status: "warn",
              message: `${configuration} signs without an entitlements file, so it lacks ${domain}.`,
            })
          : parse(() => hasCapabilities(expandSettings(source, context.settings), domain)).pipe(
              Effect.map((present): Pick<Check, "status" | "message"> =>
                present
                  ? { status: "pass", message: `${configuration} entitlements include ${domain}.` }
                  : {
                      status: "warn",
                      message: `${configuration} entitlements don't include ${domain}, so passkeys and credential AutoFill won't work against production.`,
                    },
              ),
            ),
      ),
      Effect.orElseSucceed((): Pick<Check, "status" | "message"> => ({
        status: "warn",
        message: `${configuration} entitlements could not be read; check its Associated Domains in Xcode.`,
      })),
    );
    checks.push({
      name: `Production associated domain: ${configuration}`,
      ...check,
      remedy: `In Xcode's Signing & Capabilities, add ${domain} to Associated Domains for ${configuration}. An entitlements file shared with Debug can list both the development and production domains.`,
    });
  }

  let scan: SwiftScan | undefined;
  for (const context of contexts) {
    const configuration = context.selection.configuration;
    scan ??= yield* scanSwiftSources(inspection);
    const configured = yield* configuredPublishableKey(context, scan);
    const name = `Production publishable key: ${configuration}`;
    const remedy = `Build ${configuration} with the production publishable key from ${dashboard("api-keys")}.`;
    if (configured.status === "unresolved") {
      checks.push({
        name,
        status: "warn",
        message: `Not verified: ${configured.reason}. Confirm ${configuration} builds pass the production instance's publishable key to Clerk.configure.`,
        remedy,
      });
      continue;
    }
    // Keys are compared, never printed.
    const decoded = yield* Effect.option(decodePublishableKey(configured.key));
    const message = Option.isNone(decoded)
      ? `${configuration} configures Clerk with a malformed publishable key (from ${configured.source}).`
      : configured.key === production.publishable_key
        ? ""
        : decoded.value.instanceType === "development"
          ? `${configuration} uses a development publishable key (from ${configured.source}), so its builds sign in against the development instance.`
          : `${configuration} uses the production publishable key of a different instance (${decoded.value.fapiHost}, from ${configured.source}).`;
    checks.push(
      message
        ? { name, status: "warn", message, remedy }
        : {
            name,
            status: "pass",
            message: `${configuration} uses the production instance's publishable key (from ${configured.source}).`,
          },
    );
  }
  return checks;
});
