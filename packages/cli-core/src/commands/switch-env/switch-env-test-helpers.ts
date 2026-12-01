/**
 * Test-only: the environment profiles live in Effect-free startup module state
 * (`startup/environment.ts`), which `Environment` reads when its layer is
 * built, so no layer can stand in for them.
 */
import { Effect, type Scope } from "effect";
import { _setProfilesOverride, type EnvProfileConfig } from "../../startup/environment.ts";

/** A profile whose endpoints all live under `host`. */
export const profile = (host: string): EnvProfileConfig => ({
  oauthClientId: `client_${host}`,
  oauthBaseUrl: `https://clerk.${host}.test`,
  platformApiUrl: `https://api.${host}.test`,
  backendApiUrl: `https://bapi.${host}.test`,
});

/** Uses `profiles` instead of the build's profiles until the scope closes. */
export const withProfiles = (
  profiles: Record<string, EnvProfileConfig>,
): Effect.Effect<void, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() => _setProfilesOverride(profiles)),
    () => Effect.sync(() => _setProfilesOverride(undefined)),
  );
