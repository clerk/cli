import { afterEach, describe, expect, test } from "bun:test";
import { Effect, Option } from "effect";
import {
  _setProfilesOverride,
  DEFAULT_MCP_URL,
  type EnvProfileConfig,
  getCurrentEnv,
  getCurrentEnvName,
} from "../startup/environment.ts";
import { Environment, envConfigProvider } from "./environment.ts";

const build = (env: Record<string, string>) =>
  Effect.gen(function* () {
    return yield* Environment;
  }).pipe(Effect.provide(Environment.layer), Effect.provide(envConfigProvider(env)));

const resolve = (env: Record<string, string>) => Effect.runSync(build(env));

const OPTIONAL_OVERRIDES = [
  ["CLERK_PLATFORM_API_KEY", "platformApiKey", "ak_env"],
  ["CLERK_CONFIG_DIR", "configDir", "/fake-clerk"],
] as const;

const OAUTH_OVERRIDES = [
  ["CLERK_OAUTH_CLIENT_ID", "clientId", "client_local"],
  ["CLERK_OAUTH_SCOPES", "scopes", "profile email"],
] as const;

describe("Environment", () => {
  test("CLERK_PLATFORM_API_URL overrides the profile's Platform API URL", () => {
    expect(resolve({ CLERK_PLATFORM_API_URL: "http://localhost:4000" }).plapiBaseUrl).toBe(
      "http://localhost:4000",
    );
  });

  test("falls back to the active profile's Platform API URL", () => {
    expect(resolve({}).plapiBaseUrl).toBe(getCurrentEnv().platformApiUrl);
  });

  test("CLERK_BACKEND_API_URL overrides the profile's Backend API URL", () => {
    expect(resolve({ CLERK_BACKEND_API_URL: "http://localhost:3000" }).bapiBaseUrl).toBe(
      "http://localhost:3000",
    );
  });

  test("falls back to the active profile's Backend API URL", () => {
    expect(resolve({}).bapiBaseUrl).toBe(getCurrentEnv().backendApiUrl);
  });

  test.each([...OPTIONAL_OVERRIDES])("%s sets %s", (variable, field, value) => {
    expect(resolve({ [variable]: value })[field]).toStrictEqual(Option.some(value));
  });

  test.each([...OPTIONAL_OVERRIDES])("%s unset leaves %s none", (_, field) => {
    expect(resolve({})[field]).toStrictEqual(Option.none());
  });

  test.each([...OPTIONAL_OVERRIDES])("an empty %s leaves %s none", (variable, field) => {
    expect(resolve({ [variable]: "" })[field]).toStrictEqual(Option.none());
  });

  test.each([...OAUTH_OVERRIDES])(
    "%s overrides the profile's OAuth %s (%p)",
    (variable, field, value) => {
      expect(resolve({ [variable]: value }).oauth[field]).toBe(value);
    },
  );

  test("CLERK_OAUTH_BASE_URL overrides the profile's OAuth instance", () => {
    expect(resolve({ CLERK_OAUTH_BASE_URL: "http://localhost:5000" }).oauth.baseUrl).toBe(
      "http://localhost:5000",
    );
  });

  test("falls back to the active profile's OAuth instance and client", () => {
    const { oauthBaseUrl, oauthClientId } = getCurrentEnv();

    expect(resolve({}).oauth).toStrictEqual({
      clientId: oauthClientId,
      scopes: "",
      baseUrl: oauthBaseUrl,
    });
  });

  // Only the OAuth requests that need it fail (see token-exchange.test.ts).
  test("a malformed CLERK_OAUTH_BASE_URL still builds the layer", () => {
    expect(resolve({ CLERK_OAUTH_BASE_URL: "not a url" }).oauth.baseUrl).toBe("not a url");
  });

  test.each([
    [
      "CLERK_PLATFORM_API_URL",
      (environment: ReturnType<typeof resolve>) => environment.plapiBaseUrl,
    ],
    ["CLERK_BACKEND_API_URL", (environment: ReturnType<typeof resolve>) => environment.bapiBaseUrl],
    [
      "CLERK_OAUTH_CLIENT_ID",
      (environment: ReturnType<typeof resolve>) => environment.oauth.clientId,
    ],
  ])("a blank %s falls back to the profile", (variable, read) => {
    expect(read(resolve({ [variable]: "" }))).toBe(read(resolve({})));
    expect(read(resolve({ [variable]: "  " }))).toBe(read(resolve({})));
  });

  test("CLERK_MCP_URL overrides the MCP server URL, trimmed", () => {
    expect(resolve({ CLERK_MCP_URL: " http://localhost:8787/mcp " }).mcpUrl).toBe(
      "http://localhost:8787/mcp",
    );
  });

  test.each([
    ["unset", {}],
    ["blank", { CLERK_MCP_URL: "  " }],
  ])("CLERK_MCP_URL %s falls back to the profile's MCP URL", (_, env) => {
    expect(resolve(env).mcpUrl).toBe(getCurrentEnv().mcpUrl ?? DEFAULT_MCP_URL);
  });

  test("reports the active environment name", () => {
    expect(resolve({}).envName).toBe(getCurrentEnvName());
  });
});

describe("Environment dashboard links", () => {
  afterEach(() => {
    _setProfilesOverride(undefined);
  });

  const DASHBOARD = { CLERK_DASHBOARD_URL: "https://dashboard.clerk.test/" };

  test("an instance's dashboard page, under the CLERK_DASHBOARD_URL override", () => {
    expect(resolve(DASHBOARD).dashboardInstanceUrl("app_abc", "ins_xyz")).toBe(
      "https://dashboard.clerk.test/apps/app_abc/instances/ins_xyz",
    );
  });

  test.each([
    ["users", "https://dashboard.clerk.test/apps/app_abc/instances/ins_xyz/users"],
    ["/api-keys/", "https://dashboard.clerk.test/apps/app_abc/instances/ins_xyz/api-keys"],
    [
      "platform/api-keys",
      "https://dashboard.clerk.test/apps/app_abc/instances/ins_xyz/platform/api-keys",
    ],
    ["", "https://dashboard.clerk.test/apps/app_abc/instances/ins_xyz"],
  ])("subpath %p links to %s", (subpath, expected) => {
    expect(resolve(DASHBOARD).dashboardInstanceUrl("app_abc", "ins_xyz", subpath)).toBe(expected);
  });

  test("a claim link carries the encoded token", () => {
    expect(resolve(DASHBOARD).claimUrl("tok/en=1")).toBe(
      "https://dashboard.clerk.test/apps/claim?token=tok%2Fen%3D1",
    );
  });

  test("falls back to the active profile's dashboard", () => {
    _setProfilesOverride({
      production: { ...profile("production"), dashboardUrl: "https://dashboard.production.test" },
    });

    expect(resolve({}).dashboardUrl).toBe("https://dashboard.production.test");
  });

  test("falls back to Clerk's hosted dashboard when the profile has none", () => {
    _setProfilesOverride({ production: profile("production") });

    expect(resolve({}).claimUrl("abc")).toBe("https://dashboard.clerk.com/apps/claim?token=abc");
  });
});

const profile = (host: string): EnvProfileConfig => ({
  oauthClientId: `client_${host}`,
  oauthBaseUrl: `https://clerk.${host}.test`,
  platformApiUrl: `https://api.${host}.test`,
  backendApiUrl: `https://bapi.${host}.test`,
});

describe("Environment profiles", () => {
  afterEach(() => {
    _setProfilesOverride(undefined);
  });

  test("lists the available environments", () => {
    _setProfilesOverride({ production: profile("production"), staging: profile("staging") });

    expect(resolve({}).availableEnvs).toStrictEqual(["production", "staging"]);
  });

  test("layerFor resolves a named environment instead of the active one", () => {
    _setProfilesOverride({ production: profile("production"), staging: profile("staging") });

    const staging = Effect.runSync(
      Effect.gen(function* () {
        return yield* Environment;
      }).pipe(
        Effect.provide(Environment.layerFor("staging")),
        Effect.provide(envConfigProvider({})),
      ),
    );

    expect(staging).toMatchObject({
      envName: "staging",
      plapiBaseUrl: "https://api.staging.test",
      bapiBaseUrl: "https://bapi.staging.test",
      oauth: { clientId: "client_staging", baseUrl: "https://clerk.staging.test" },
    });
    expect(getCurrentEnvName()).toBe("production");
  });
});
