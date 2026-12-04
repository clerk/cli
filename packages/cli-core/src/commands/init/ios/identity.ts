import { dirname, resolve } from "node:path";
import { DOMParser } from "@xmldom/xmldom";
import { Effect } from "effect";
import { bundleIdentifiersEqual } from "../../../lib/apple-native-identity.ts";
import { IOSIdentityRequiredError } from "../../../lib/errors.ts";
import type { PromptError } from "../../../lib/prompts.ts";
import { Plapi } from "../../../lib/plapi.ts";
import { snapshotFile } from "./files.ts";
import { resolveInstance, type InstanceEnvironment, type RemoteInput } from "./remote.ts";
import type { Inspection } from "./xcode.ts";
import { setupError } from "./types.ts";

export type RemoteSelection = Pick<RemoteInput, "applicationId" | "instanceId"> &
  Partial<Pick<RemoteInput, "bundleIdentifier" | "appIdPrefix">>;
export type IdentityPrompt = (
  field: "bundleIdentifier" | "appIdPrefix",
  message: string,
  suggestion?: string,
) => Effect.Effect<string, PromptError>;
export const validBundle = (value: string | undefined): value is string =>
  !!value && value.length <= 255 && /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(value);

// The CFBundleIdentifier an Info.plist declares: a string, `null` when the
// plist leaves it to the build settings, or undefined when it can't be relied on.
function plistBundleIdentifier(source: string, generated: boolean): string | null | undefined {
  try {
    if (/<!ENTITY/i.test(source)) return undefined;
    const xml = new DOMParser({
      errorHandler: () => {
        throw setupError("INVALID_PLIST_KEEP");
      },
    }).parseFromString(source, "text/xml");
    const root = xml.documentElement;
    const dictionary = Array.from(root.childNodes).filter((node) => node.nodeType === 1);
    if (root.tagName !== "plist" || dictionary.length !== 1 || dictionary[0]!.nodeName !== "dict")
      return undefined;
    const children = Array.from(dictionary[0]!.childNodes).filter((node) => node.nodeType === 1);
    const identifiers = children.filter(
      (node) => node.nodeName === "key" && node.textContent === "CFBundleIdentifier",
    );
    // A generated Info.plist fills CFBundleIdentifier from the build settings,
    // so a partial plist without it falls through to them.
    if (identifiers.length === 0 && generated) return null;
    if (identifiers.length !== 1) return undefined;
    const entry = children[children.indexOf(identifiers[0]!) + 1];
    if (entry?.nodeName !== "string") return undefined;
    return entry.textContent ?? "";
  } catch {
    return undefined;
  }
}

export const discoverBundleIdentifier = Effect.fn("ios.discoverBundleIdentifier")(function* (
  inspection: Inspection,
) {
  const values: string[] = [];
  for (const { settings, selection } of inspection.contexts) {
    if (settings.INFOPLIST_PREPROCESS === "YES") return undefined;
    let value = settings.INFOPLIST_KEY_CFBundleIdentifier;
    if (settings.INFOPLIST_FILE) {
      const plist = yield* snapshotFile(
        selection.root,
        resolve(
          settings.SRCROOT ?? resolve(selection.root, dirname(selection.project)),
          settings.INFOPLIST_FILE,
        ),
      ).pipe(Effect.option);
      if (plist._tag === "None") return undefined;
      const literal = plistBundleIdentifier(
        plist.value.source,
        settings.GENERATE_INFOPLIST_FILE === "YES",
      );
      if (literal === undefined) return undefined;
      if (literal !== null) {
        // Conflicting template and build-setting overrides need a caller decision.
        if (value && value !== literal) return undefined;
        value = literal;
      }
    } else if (settings.GENERATE_INFOPLIST_FILE !== "YES") return undefined;
    value = (value ?? settings.PRODUCT_BUNDLE_IDENTIFIER)
      ?.replaceAll("$(PRODUCT_BUNDLE_IDENTIFIER)", settings.PRODUCT_BUNDLE_IDENTIFIER ?? "")
      .replaceAll("${PRODUCT_BUNDLE_IDENTIFIER}", settings.PRODUCT_BUNDLE_IDENTIFIER ?? "");
    if (!validBundle(value)) return undefined;
    values.push(value);
  }
  return new Set(values).size === 1 ? values[0] : undefined;
});

export const discoverRemote = Effect.fn("ios.discoverRemote")(function* (
  input: RemoteSelection,
  inspection: Inspection,
  prompt?: IdentityPrompt,
  environment: InstanceEnvironment = "development",
) {
  const plapi = yield* Plapi;
  const instance = yield* resolveInstance(input, environment);
  const [native, applications] = yield* Effect.all(
    [
      plapi.getNativeSettings(instance.applicationId, instance.instanceId),
      plapi.listIOSApplications(instance.applicationId, instance.instanceId),
    ],
    { concurrency: "unbounded" },
  );
  const registrations = applications;
  const nativeEnabled = native.api_enabled;
  let bundleIdentifier = input.bundleIdentifier ?? (yield* discoverBundleIdentifier(inspection));
  let bundleSource = input.bundleIdentifier ? "explicit" : bundleIdentifier ? "xcode" : "missing";
  if (!bundleIdentifier && prompt) {
    bundleIdentifier = yield* prompt(
      "bundleIdentifier",
      "The Bundle ID is missing, customized, or differs across configurations. Enter the final Bundle ID to register:",
    );
    bundleSource = "confirmed";
  }
  if (bundleIdentifier !== undefined && !validBundle(bundleIdentifier))
    return yield* setupError("Supply a valid final Bundle ID.");
  const matches = bundleIdentifier
    ? registrations.filter((app) => bundleIdentifiersEqual(app.bundle_id, bundleIdentifier))
    : [];
  let appIdPrefix =
    input.appIdPrefix ?? (matches.length === 1 ? matches[0]!.app_id_prefix : undefined);
  let prefixSource = input.appIdPrefix
    ? "explicit"
    : appIdPrefix
      ? "clerk-registration"
      : "missing";
  const conflict =
    matches.length > 1 || matches.some((app) => appIdPrefix && app.app_id_prefix !== appIdPrefix);
  // Apple uses the Team ID as the App ID Prefix for every App ID created since 2011, so one
  // signing team across the inspected configurations is the best suggestion; a legacy prefix can still be entered.
  // macOS never supported legacy prefixes, so there the signing team is the prefix.
  const teams = new Set(inspection.contexts.map(({ settings }) => settings.DEVELOPMENT_TEAM ?? ""));
  const [team] = teams;
  const suggestedPrefix = teams.size === 1 && /^[A-Z0-9]{10}$/.test(team!) ? team : undefined;
  const macOS = inspection.contexts.every(({ selection }) => selection.sdk === "macosx");
  if (!appIdPrefix && bundleIdentifier && !conflict) {
    if (prompt && !(macOS && suggestedPrefix)) {
      appIdPrefix = yield* prompt(
        "appIdPrefix",
        suggestedPrefix
          ? `Which App ID Prefix should Clerk register for ${bundleIdentifier}?`
          : `Enter the 10-character Apple App ID Prefix for ${bundleIdentifier}:`,
        suggestedPrefix,
      );
      prefixSource = "confirmed";
    } else if (suggestedPrefix) {
      appIdPrefix = suggestedPrefix;
      prefixSource = "signing-team";
    }
  }
  const invalidPrefix = appIdPrefix !== undefined && !/^[A-Z0-9]{10}$/.test(appIdPrefix);
  if (invalidPrefix && prefixSource !== "clerk-registration")
    return yield* setupError("Supply a valid ten-character Apple App ID Prefix.");
  // The registration keeps precedence, but one made before the app moved to another team still
  // has the old team's prefix, and passkeys and password AutoFill then fail silently. On iOS an
  // explicit --app-id-prefix confirms a legacy prefix, so it never warns; a Mac App ID can't have
  // one, so there an explicit prefix that matches the stale registration still warns.
  const registeredPrefix =
    prefixSource === "clerk-registration" ||
    (macOS && prefixSource === "explicit" && matches.length === 1);
  const signingTeamMismatch =
    registeredPrefix &&
    !invalidPrefix &&
    !conflict &&
    suggestedPrefix !== undefined &&
    appIdPrefix !== suggestedPrefix;
  // The signing team rides along so doctor can check production against it: on macOS it's the
  // only valid prefix, while on iOS a legacy prefix is still possible.
  const prefixMismatch =
    signingTeamMismatch && bundleIdentifier && appIdPrefix
      ? {
          ...signingTeamMismatchWarning(
            bundleIdentifier,
            appIdPrefix,
            suggestedPrefix,
            macOS,
            environment,
          ),
          signingTeam: suggestedPrefix,
          macOS,
        }
      : undefined;
  const warnings = prefixMismatch ? [`${prefixMismatch.message} ${prefixMismatch.remedy}`] : [];
  const issues = [
    ...(!bundleIdentifier
      ? [
          "Confirm the final Bundle ID; Xcode's inspected configurations do not establish one ordinary value.",
        ]
      : []),
    ...(!appIdPrefix
      ? ["Supply the Apple App ID Prefix; no unique matching Clerk registration supplies it."]
      : []),
    ...(conflict
      ? ["Existing native registrations conflict; review them in the Clerk Dashboard."]
      : []),
    ...(invalidPrefix
      ? [
          "The matching Clerk registration has an invalid Apple App ID Prefix. Correct its ten-character prefix in the Clerk Dashboard, then retry.",
        ]
      : []),
  ];
  return {
    instance,
    nativeEnabled,
    registrations,
    bundleIdentifier,
    appIdPrefix,
    bundleSource,
    prefixSource,
    issues,
    warnings,
    prefixMismatch,
    context:
      bundleIdentifier && appIdPrefix && !conflict && !invalidPrefix
        ? { ...instance, bundleIdentifier, appIdPrefix }
        : undefined,
  };
});
export type IdentityDiscovery = Effect.Success<ReturnType<typeof discoverRemote>>;
export function describeIdentity(discovery: IdentityDiscovery) {
  return {
    nativeApiEnabled: discovery.nativeEnabled,
    registrations: discovery.registrations.map((app) => ({
      bundleIdentifier: app.bundle_id,
      appIdPrefix: app.app_id_prefix,
    })),
    bundleIdentifier: discovery.bundleIdentifier,
    appIdPrefix: discovery.appIdPrefix,
    bundleSource: discovery.bundleSource,
    prefixSource: discovery.prefixSource,
    issues: discovery.issues,
    warnings: discovery.warnings,
  };
}

/**
 * Apple uses the Team ID as the prefix of current App IDs, so after a team switch the prefix
 * changes. iOS App IDs can still carry a legacy prefix; macOS App IDs never could.
 */
export function signingTeamMismatchWarning(
  bundleIdentifier: string,
  registeredPrefix: string,
  signingTeam: string,
  macOS: boolean,
  environment: InstanceEnvironment = "development",
): { message: string; remedy: string } {
  const production = environment === "production";
  const registration = `Clerk's ${production ? "production " : ""}native registration for ${bundleIdentifier} uses App ID Prefix ${registeredPrefix}, but the app is signed by team ${signingTeam}.`;
  const dashboard = `under Native applications ${production ? "on the production instance " : ""}in the Clerk Dashboard`;
  const broken =
    "passkeys and password AutoFill (and device attestation, if you use it) fail until";
  // Either side can be wrong: the Bundle ID belongs to one team, so look up which.
  const lookUp = `Look up ${bundleIdentifier} under Identifiers in Apple Developer.`;
  const otherTeam = "If it belongs to another team, select that team in Xcode.";
  return macOS
    ? {
        message: `${registration} Mac App IDs always use the Team ID as their prefix, so the registration and the signing team disagree, and ${broken} they match.`,
        remedy: `${lookUp} If it belongs to team ${signingTeam}, edit that registration's App ID Prefix to ${signingTeam} ${dashboard}. ${otherTeam}`,
      }
    : {
        message: `${registration} If the app moved to that team, its App ID Prefix has probably changed, and ${broken} the registration matches.`,
        remedy: `${lookUp} ${otherTeam} Then compare its App ID Prefix with ${registeredPrefix}: if it differs (usually it's ${signingTeam}), edit that registration's App ID Prefix to match ${dashboard}. Only if team ${signingTeam} owns it and its prefix is still ${registeredPrefix}, a legacy prefix, ${production ? "the production registration is right as it is" : `rerun with --app-id-prefix ${registeredPrefix} to confirm it`}.`,
      };
}
/** The identity can't be settled without the caller; `--json` reports what was found. */
export const identityRequired = (discovery: IdentityDiscovery) =>
  new IOSIdentityRequiredError({
    message: discovery.issues.join(" "),
    identity: describeIdentity(discovery),
  });
