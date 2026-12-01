/**
 * The active Clerk infrastructure environment, for the Effect code path.
 *
 * Env overrides are read through Effect `Config`; the active profile set by
 * `setCurrentEnv()` in the pre-action hook is the fallback, so this layer
 * must be built after that hook has run.
 */

import { Config, ConfigProvider, Context, Effect, Layer, Option } from "effect";
import {
  DEFAULT_DASHBOARD_URL,
  dashboardClaimUrl,
  dashboardInstanceUrl,
  DEFAULT_MCP_URL,
  type EnvProfileConfig,
  getAvailableEnvs,
  getCurrentEnvName,
  getEnvProfile,
} from "../startup/environment.ts";

/**
 * The `ConfigProvider` for Effect `Config` reads on the CLI path: the process
 * environment, or `env` when given. A variable set to `""` reaches the provider
 * as set; {@link optionalEnv} is what reads a blank one as unset.
 */
export const envConfigProvider = (env?: Record<string, string>): Layer.Layer<never> =>
  ConfigProvider.layer(
    Effect.sync(() => ConfigProvider.fromEnv({ env, preserveEmptyStrings: true })),
  );

/**
 * An environment variable, `None` when it is unset or blank. A set value is
 * returned as it is, untrimmed.
 */
export const optionalEnv = (name: string): Effect.Effect<Option.Option<string>> =>
  // A plain string can only be missing, which `option` already absorbs.
  Config.option(Config.String(name)).pipe(
    Effect.map(Option.filter((value) => value.trim() !== "")),
    Effect.orDie,
  );

/**
 * The OAuth client the CLI signs in as, and its instance's endpoints.
 */
export interface OAuthClient {
  readonly clientId: string;
  /**
   * Requested scopes, from `CLERK_OAUTH_SCOPES`; empty for the client's defaults.
   */
  readonly scopes: string;
  /**
   * The instance the endpoints live on, from `CLERK_OAUTH_BASE_URL` or the
   * profile. Not parsed here: `TokenExchange` resolves each endpoint when it
   * is called, so a malformed override fails only the OAuth requests.
   */
  readonly baseUrl: string;
}

/**
 * {@link Environment} for the environment named `envName`, from `profiles`
 * when given (falling back to production's, as the build's profiles do), else
 * from the build's profiles.
 */
const makeFor = (envName: string, profiles?: Readonly<Record<string, EnvProfileConfig>>) =>
  Effect.gen(function* () {
    const profile = profiles ? (profiles[envName] ?? profiles.production!) : getEnvProfile(envName);
    const plapiBaseUrl = yield* optionalEnv("CLERK_PLATFORM_API_URL");
    const bapiBaseUrl = yield* optionalEnv("CLERK_BACKEND_API_URL");
    const platformApiKey = yield* optionalEnv("CLERK_PLATFORM_API_KEY");
    const configDir = yield* optionalEnv("CLERK_CONFIG_DIR");
    const oauthBaseUrl = yield* optionalEnv("CLERK_OAUTH_BASE_URL");
    const oauthClientId = yield* optionalEnv("CLERK_OAUTH_CLIENT_ID");
    const oauthScopes = yield* optionalEnv("CLERK_OAUTH_SCOPES");
    const mcpUrl = yield* optionalEnv("CLERK_MCP_URL");
    const dashboardOverride = yield* optionalEnv("CLERK_DASHBOARD_URL");
    const dashboardUrl = Option.getOrElse(
      dashboardOverride,
      () => profile.dashboardUrl ?? DEFAULT_DASHBOARD_URL,
    );
    const oauth: OAuthClient = {
      clientId: Option.getOrElse(oauthClientId, () => profile.oauthClientId),
      scopes: Option.getOrElse(oauthScopes, () => ""),
      baseUrl: Option.getOrElse(oauthBaseUrl, () => profile.oauthBaseUrl),
    };
    return {
      plapiBaseUrl: Option.getOrElse(plapiBaseUrl, () => profile.platformApiUrl),
      bapiBaseUrl: Option.getOrElse(bapiBaseUrl, () => profile.backendApiUrl),
      /**
       * `CLERK_PLATFORM_API_KEY`, `None` when unset or blank. Its format is
       * checked where it's used, so a bad key fails only PLAPI requests.
       */
      platformApiKey,
      /**
       * `CLERK_CONFIG_DIR`, `None` when unset or blank.
       */
      configDir,
      oauth,
      /**
       * The dashboard host: `CLERK_DASHBOARD_URL`, else the profile's, else
       * Clerk's hosted dashboard.
       */
      dashboardUrl,
      /**
       * The dashboard page for one instance of an app, optionally a page under
       * it (`users`, `platform/api-keys`, ...).
       */
      dashboardInstanceUrl: (appId: string, instanceId: string, subpath?: string) =>
        dashboardInstanceUrl(dashboardUrl, appId, instanceId, subpath),
      /**
       * The one-time claim page for an unclaimed keyless application.
       */
      claimUrl: (claimToken: string) => dashboardClaimUrl(dashboardUrl, claimToken),
      /**
       * The remote MCP server: `CLERK_MCP_URL` (local worker dev, e.g.
       * `http://localhost:8787/mcp`) > the profile's `mcpUrl` (carried by
       * `switch-env`) > Clerk's hosted server, which applies even when a
       * build-time profile omits `mcpUrl`. Not validated here; `clerk mcp
       * install` rejects a malformed value.
       */
      mcpUrl:
        Option.getOrElse(mcpUrl, () => "").trim() || profile.mcpUrl?.trim() || DEFAULT_MCP_URL,
      envName,
      /**
       * Every environment this build has a profile for.
       */
      availableEnvs: (profiles
        ? Object.keys(profiles)
        : getAvailableEnvs()) as ReadonlyArray<string>,
    } as const;
  });

/**
 * Resolved API targets, env overrides, OAuth client and environment name for
 * this run.
 */
export class Environment extends Context.Service<Environment>()("clerk-cli/lib/Environment", {
  make: Effect.suspend(() => makeFor(getCurrentEnvName())),
}) {
  static readonly layer: Layer.Layer<Environment> = Layer.effect(this, this.make);

  /**
   * The environment named `envName` rather than the active one, e.g. to read
   * another environment's credentials. `profiles` replaces the build's
   * profiles, for tests.
   */
  static layerFor(
    envName: string,
    profiles?: Readonly<Record<string, EnvProfileConfig>>,
  ): Layer.Layer<Environment> {
    return Layer.effect(this, makeFor(envName, profiles));
  }
}
