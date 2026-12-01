import { describe, expect, it } from "@effect/vitest";
import { Effect, type Layer, Option } from "effect";
import {
  DEFAULT_MCP_URL,
  type EnvProfileConfig,
  getCurrentEnv,
  getCurrentEnvName,
} from "../startup/environment.ts";
import { Environment, envConfigProvider } from "./environment.ts";

/** The {@link Environment} `layer` builds over `env`. */
const resolve = (
  env: Record<string, string>,
  layer: Layer.Layer<Environment> = Environment.layer,
) =>
  Effect.gen(function* () {
    return yield* Environment;
  }).pipe(Effect.provide(layer), Effect.provide(envConfigProvider(env)));

const OPTIONAL_OVERRIDES = [
  ["CLERK_PLATFORM_API_KEY", "platformApiKey", "ak_env"],
  ["CLERK_CONFIG_DIR", "configDir", "/fake-clerk"],
] as const;

const OAUTH_OVERRIDES = [
  ["CLERK_OAUTH_CLIENT_ID", "clientId", "client_local"],
  ["CLERK_OAUTH_SCOPES", "scopes", "profile email"],
] as const;

describe("Environment", () => {
  it.effect("CLERK_PLATFORM_API_URL overrides the profile's Platform API URL", () =>
    Effect.gen(function* () {
      expect(
        (yield* resolve({ CLERK_PLATFORM_API_URL: "http://localhost:4000" })).plapiBaseUrl,
      ).toBe("http://localhost:4000");
    }),
  );

  it.effect("falls back to the active profile's Platform API URL", () =>
    Effect.gen(function* () {
      expect((yield* resolve({})).plapiBaseUrl).toBe(getCurrentEnv().platformApiUrl);
    }),
  );

  it.effect("CLERK_BACKEND_API_URL overrides the profile's Backend API URL", () =>
    Effect.gen(function* () {
      expect((yield* resolve({ CLERK_BACKEND_API_URL: "http://localhost:3000" })).bapiBaseUrl).toBe(
        "http://localhost:3000",
      );
    }),
  );

  it.effect("falls back to the active profile's Backend API URL", () =>
    Effect.gen(function* () {
      expect((yield* resolve({})).bapiBaseUrl).toBe(getCurrentEnv().backendApiUrl);
    }),
  );

  it.effect.each([...OPTIONAL_OVERRIDES])("%s sets %s", ([variable, field, value]) =>
    Effect.gen(function* () {
      expect((yield* resolve({ [variable]: value }))[field]).toStrictEqual(Option.some(value));
    }),
  );

  it.effect.each([...OPTIONAL_OVERRIDES])("%s unset leaves %s none", ([, field]) =>
    Effect.gen(function* () {
      expect((yield* resolve({}))[field]).toStrictEqual(Option.none());
    }),
  );

  it.effect.each([...OPTIONAL_OVERRIDES])("an empty %s leaves %s none", ([variable, field]) =>
    Effect.gen(function* () {
      expect((yield* resolve({ [variable]: "" }))[field]).toStrictEqual(Option.none());
    }),
  );

  it.effect.each([...OAUTH_OVERRIDES])(
    "%s overrides the profile's OAuth %s (%p)",
    ([variable, field, value]) =>
      Effect.gen(function* () {
        expect((yield* resolve({ [variable]: value })).oauth[field]).toBe(value);
      }),
  );

  it.effect("CLERK_OAUTH_BASE_URL overrides the profile's OAuth instance", () =>
    Effect.gen(function* () {
      expect(
        (yield* resolve({ CLERK_OAUTH_BASE_URL: "http://localhost:5000" })).oauth.baseUrl,
      ).toBe("http://localhost:5000");
    }),
  );

  it.effect("falls back to the active profile's OAuth instance and client", () =>
    Effect.gen(function* () {
      const { oauthBaseUrl, oauthClientId } = getCurrentEnv();

      expect((yield* resolve({})).oauth).toStrictEqual({
        clientId: oauthClientId,
        scopes: "",
        baseUrl: oauthBaseUrl,
      });
    }),
  );

  // Only the OAuth requests that need it fail (see token-exchange.test.ts).
  it.effect("a malformed CLERK_OAUTH_BASE_URL still builds the layer", () =>
    Effect.gen(function* () {
      expect((yield* resolve({ CLERK_OAUTH_BASE_URL: "not a url" })).oauth.baseUrl).toBe(
        "not a url",
      );
    }),
  );

  it.effect.each<[string, (environment: Environment["Service"]) => string]>([
    ["CLERK_PLATFORM_API_URL", (environment: Environment["Service"]) => environment.plapiBaseUrl],
    ["CLERK_BACKEND_API_URL", (environment: Environment["Service"]) => environment.bapiBaseUrl],
    ["CLERK_OAUTH_CLIENT_ID", (environment: Environment["Service"]) => environment.oauth.clientId],
  ])("a blank %s falls back to the profile", ([variable, read]) =>
    Effect.gen(function* () {
      const fallback = read(yield* resolve({}));
      expect(read(yield* resolve({ [variable]: "" }))).toBe(fallback);
      expect(read(yield* resolve({ [variable]: "  " }))).toBe(fallback);
    }),
  );

  it.effect("CLERK_MCP_URL overrides the MCP server URL, trimmed", () =>
    Effect.gen(function* () {
      expect((yield* resolve({ CLERK_MCP_URL: " http://localhost:8787/mcp " })).mcpUrl).toBe(
        "http://localhost:8787/mcp",
      );
    }),
  );

  it.effect.each<[string, Record<string, string>]>([
    ["unset", {}],
    ["blank", { CLERK_MCP_URL: "  " }],
  ])("CLERK_MCP_URL %s falls back to the profile's MCP URL", ([, env]) =>
    Effect.gen(function* () {
      expect((yield* resolve(env)).mcpUrl).toBe(getCurrentEnv().mcpUrl ?? DEFAULT_MCP_URL);
    }),
  );

  it.effect("reports the active environment name", () =>
    Effect.gen(function* () {
      expect((yield* resolve({})).envName).toBe(getCurrentEnvName());
    }),
  );
});

describe("Environment dashboard links", () => {
  const DASHBOARD = { CLERK_DASHBOARD_URL: "https://dashboard.clerk.test/" };

  it.effect("an instance's dashboard page, under the CLERK_DASHBOARD_URL override", () =>
    Effect.gen(function* () {
      expect((yield* resolve(DASHBOARD)).dashboardInstanceUrl("app_abc", "ins_xyz")).toBe(
        "https://dashboard.clerk.test/apps/app_abc/instances/ins_xyz",
      );
    }),
  );

  it.effect.each([
    ["users", "https://dashboard.clerk.test/apps/app_abc/instances/ins_xyz/users"],
    ["/api-keys/", "https://dashboard.clerk.test/apps/app_abc/instances/ins_xyz/api-keys"],
    [
      "platform/api-keys",
      "https://dashboard.clerk.test/apps/app_abc/instances/ins_xyz/platform/api-keys",
    ],
    ["", "https://dashboard.clerk.test/apps/app_abc/instances/ins_xyz"],
  ])("subpath %p links to %s", ([subpath, expected]) =>
    Effect.gen(function* () {
      expect((yield* resolve(DASHBOARD)).dashboardInstanceUrl("app_abc", "ins_xyz", subpath)).toBe(
        expected,
      );
    }),
  );

  it.effect("a claim link carries the encoded token", () =>
    Effect.gen(function* () {
      expect((yield* resolve(DASHBOARD)).claimUrl("tok/en=1")).toBe(
        "https://dashboard.clerk.test/apps/claim?token=tok%2Fen%3D1",
      );
    }),
  );

  it.effect("falls back to the active profile's dashboard", () =>
    Effect.gen(function* () {
      const profiles = {
        production: { ...profile("production"), dashboardUrl: "https://dashboard.production.test" },
      };

      expect((yield* resolve({}, Environment.layerFor("production", profiles))).dashboardUrl).toBe(
        "https://dashboard.production.test",
      );
    }),
  );

  it.effect("falls back to Clerk's hosted dashboard when the profile has none", () =>
    Effect.gen(function* () {
      const profiles = { production: profile("production") };

      expect(
        (yield* resolve({}, Environment.layerFor("production", profiles))).claimUrl("abc"),
      ).toBe("https://dashboard.clerk.com/apps/claim?token=abc");
    }),
  );
});

const profile = (host: string): EnvProfileConfig => ({
  oauthClientId: `client_${host}`,
  oauthBaseUrl: `https://clerk.${host}.test`,
  platformApiUrl: `https://api.${host}.test`,
  backendApiUrl: `https://bapi.${host}.test`,
});

describe("Environment profiles", () => {
  it.effect("lists the available environments", () =>
    Effect.gen(function* () {
      const profiles = { production: profile("production"), staging: profile("staging") };

      expect(
        (yield* resolve({}, Environment.layerFor("production", profiles))).availableEnvs,
      ).toStrictEqual(["production", "staging"]);
    }),
  );

  it.effect("layerFor resolves a named environment instead of the active one", () =>
    Effect.gen(function* () {
      const profiles = { production: profile("production"), staging: profile("staging") };

      const staging = yield* resolve({}, Environment.layerFor("staging", profiles));

      expect(staging).toMatchObject({
        envName: "staging",
        plapiBaseUrl: "https://api.staging.test",
        bapiBaseUrl: "https://bapi.staging.test",
        oauth: { clientId: "client_staging", baseUrl: "https://clerk.staging.test" },
      });
      expect(getCurrentEnvName()).toBe("production");
    }),
  );
});
