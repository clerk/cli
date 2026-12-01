import { describe, expect, it, test } from "@effect/vitest";
import { Effect } from "effect";
import { captureLog, runCommand } from "../../test/lib/effect.ts";
import { fakePlatform } from "../../test/lib/platform.ts";
import {
  buildOAuthProviderDescriptors,
  hasProviderRequiredCredentials,
  inspectNativeAppleConfiguration,
  providerFields,
  providerLabel,
  providerSetupIntro,
  showOAuthWalkthrough,
  type NativeAppleStatus,
  type OAuthProviderDescriptor,
} from "./providers.ts";
import type { IOSApplication, InstanceConfigSchema } from "../../lib/plapi.ts";

const oauthSchema = (properties: Record<string, unknown>) => ({
  type: "object",
  description: "OAuth SSO connection configuration",
  properties: {
    enabled: { type: "boolean", default: false },
    authenticatable: { type: "boolean", default: true },
    block_email_subaddresses: { type: "boolean", default: false },
    ...properties,
  },
});

const basicOAuthSchema = oauthSchema({
  client_id: { type: "string", description: "OAuth client ID" },
  client_secret: {
    type: "string",
    description: "OAuth client secret",
    "x-clerk-sensitive": true,
  },
});

const appleOAuthSchema = oauthSchema({
  client_id: { type: "string", description: "Apple Services ID" },
  client_secret: {
    type: "string",
    description: "Apple Private Key",
    "x-clerk-sensitive": true,
  },
  key_id: { type: "string", description: "Apple Key ID" },
  team_id: { type: "string", description: "Apple Team ID" },
  bundle_id: {
    type: "string",
    description: "iOS app Bundle ID for native Sign in with Apple",
  },
});

const schemaResponse = (properties: Record<string, unknown>): InstanceConfigSchema => ({
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://clerk.com/schemas/platform-config/2025-01-01",
  type: "object",
  properties: properties as InstanceConfigSchema["properties"],
});

function descriptorByProvider(
  descriptors: readonly OAuthProviderDescriptor[],
  provider: string,
): OAuthProviderDescriptor {
  const descriptor = descriptors.find((item) => item.provider === provider);
  if (!descriptor) throw new Error(`missing descriptor for ${provider}`);
  return descriptor;
}

function iosApplication(
  bundleId: string,
  appIdPrefix = "ABCDE12345",
  id = `ios_${appIdPrefix}_${bundleId}`,
): IOSApplication {
  return {
    object: "ios_application",
    id,
    app_id_prefix: appIdPrefix,
    bundle_id: bundleId,
  };
}

describe("deploy OAuth provider descriptors", () => {
  test("builds a descriptor for public providers from schema and shared metadata", () => {
    const result = buildOAuthProviderDescriptors(
      ["discord"],
      schemaResponse({ connection_oauth_discord: basicOAuthSchema }),
    );

    expect(result.unsupported).toEqual([]);
    const discord = descriptorByProvider(result.supported, "discord");
    expect(discord.label).toBe("Discord");
    expect(discord.configKey).toBe("connection_oauth_discord");
    expect(discord.docsUrl).toContain("/discord");
    expect(discord.fields.map((field) => field.key)).toEqual(["client_id", "client_secret"]);
    expect(discord.fields.map((field) => field.label)).toEqual(["Client ID", "Client Secret"]);
    expect(discord.fields[1]).toMatchObject({ secret: true });
    expect(discord.requiredCredentialKeys).toEqual(["client_id", "client_secret"]);
  });

  test("supports schema-compatible providers without a static deploy allowlist", () => {
    const result = buildOAuthProviderDescriptors(
      ["google", "example_schema_provider"],
      schemaResponse({
        connection_oauth_google: basicOAuthSchema,
        connection_oauth_example_schema_provider: basicOAuthSchema,
      }),
    );

    expect(result.supported.map((item) => item.provider)).toEqual([
      "google",
      "example_schema_provider",
    ]);
    expect(result.unsupported).toEqual([]);
  });

  test("Google descriptor exposes manual and JSON credential sources", () => {
    const result = buildOAuthProviderDescriptors(
      ["google"],
      schemaResponse({
        connection_oauth_google: oauthSchema({
          client_id: { type: "string", description: "Google OAuth client ID" },
          client_secret: {
            type: "string",
            description: "Google OAuth client secret",
            "x-clerk-sensitive": true,
          },
          show_account_selector_prompt: {
            type: "boolean",
            description: "Whether to show the account selector prompt during OAuth flow",
            default: false,
          },
        }),
      }),
    );

    const google = descriptorByProvider(result.supported, "google");
    expect(google.credentialSources).toEqual(["manual", "google-json"]);
    expect(google.fields.map((field) => field.key)).toEqual(["client_id", "client_secret"]);
    expect(result.unsupported).toEqual([]);
  });

  test("marks missing schema as unsupported", () => {
    const result = buildOAuthProviderDescriptors(["discord"], schemaResponse({}));

    expect(result.supported).toEqual([]);
    expect(result.unsupported).toEqual(["discord"]);
  });

  test("uses enum fields for provider-specific select prompts", () => {
    const result = buildOAuthProviderDescriptors(
      ["linear"],
      schemaResponse({
        connection_oauth_linear: oauthSchema({
          client_id: { type: "string", description: "Linear OAuth client ID" },
          client_secret: {
            type: "string",
            description: "Linear OAuth client secret",
            "x-clerk-sensitive": true,
          },
          actor: {
            type: "string",
            description: "Actor type for Linear OAuth token",
            enum: ["user", "application"],
            default: "user",
          },
        }),
      }),
    );

    const linear = descriptorByProvider(result.supported, "linear");
    expect(linear.fields).toContainEqual({
      key: "actor",
      label: "Actor",
      description: "Actor type for Linear OAuth token",
      type: "select",
      options: ["user", "application"],
      defaultValue: "user",
      secret: false,
      filePath: false,
    });
  });

  test("applies Apple production credential overrides", () => {
    const result = buildOAuthProviderDescriptors(
      ["apple"],
      schemaResponse({ connection_oauth_apple: appleOAuthSchema }),
    );

    const apple = descriptorByProvider(result.supported, "apple");
    expect(apple.fields.map((field) => field.key)).toEqual([
      "client_id",
      "team_id",
      "key_id",
      "client_secret",
    ]);
    expect(apple.fields.map((field) => field.label)).toEqual([
      "Apple Services ID",
      "Apple Team ID",
      "Apple Key ID",
      "Apple Private Key - path to .p8 file",
    ]);
    expect(apple.fields.find((field) => field.key === "client_secret")).toMatchObject({
      filePath: true,
      label: "Apple Private Key - path to .p8 file",
    });
    expect(apple.requiredCredentialKeys).toEqual([
      "client_id",
      "team_id",
      "key_id",
      "client_secret",
    ]);
  });

  describe("native-only Apple readiness", () => {
    const apple = descriptorByProvider(
      buildOAuthProviderDescriptors(
        ["apple"],
        schemaResponse({ connection_oauth_apple: appleOAuthSchema }),
      ).supported,
      "apple",
    );
    const connection = { enabled: true, authenticatable: true, bundle_id: "com.example.app" };
    const registered = [iosApplication("com.example.app")];

    test.each([
      { name: "an exact registration", apps: registered, expected: "ready" },
      {
        name: "duplicate registrations under one prefix",
        apps: [
          iosApplication("com.example.app", "PREFIX_ONE", "ios_a"),
          iosApplication("com.example.app", "PREFIX_ONE", "ios_b"),
        ],
        expected: "ready",
      },
      {
        name: "no registration",
        apps: [iosApplication("com.example.other")],
        expected: "registration-missing",
      },
      {
        name: "registrations under two prefixes",
        apps: [
          iosApplication("com.example.app", "PREFIX_ONE"),
          iosApplication("com.example.app", "PREFIX_TWO"),
        ],
        expected: "registration-ambiguous",
      },
      {
        name: "a registration that differs in case",
        apps: [iosApplication("COM.EXAMPLE.APP")],
        expected: "registration-bundle-case-mismatch",
      },
      {
        name: "Native API disabled",
        apps: registered,
        apiEnabled: false,
        expected: "native-api-disabled",
      },
      {
        name: "a connection that cannot authenticate",
        apps: registered,
        override: { authenticatable: false },
        expected: "authentication-disabled",
      },
      {
        name: "a disabled connection",
        apps: registered,
        override: { enabled: false },
        expected: "authentication-disabled",
      },
    ])("reports $expected for $name", ({ apps, apiEnabled = true, override = {}, expected }) => {
      expect(
        inspectNativeAppleConfiguration(
          { connection_oauth_apple: { ...connection, ...override } },
          apple,
          apps,
          { object: "native_settings", api_enabled: apiEnabled },
        ),
      ).toEqual({ status: expected as NativeAppleStatus, bundleId: "com.example.app" });
    });

    test.each(["client_id", "client_secret", "team_id", "key_id"])(
      "treats Apple with %s as hosted, like the backend",
      (key) => {
        expect(
          inspectNativeAppleConfiguration(
            { connection_oauth_apple: { ...connection, [key]: "value" } },
            apple,
            registered,
            { object: "native_settings", api_enabled: true },
          ),
        ).toBeUndefined();
      },
    );
  });

  test("keeps compatibility prompt labels only for behavioral overrides", () => {
    expect(providerFields("google").map((field) => field.label)).toEqual([
      "Client ID",
      "Client Secret",
    ]);
    expect(providerFields("microsoft").map((field) => field.label)).toEqual([
      "Client ID",
      "Client Secret",
    ]);
    expect(providerFields("apple").map((field) => field.label)).toEqual([
      "Apple Services ID",
      "Apple Team ID",
      "Apple Key ID",
      "Apple Private Key - path to .p8 file",
    ]);
    expect(providerFields("linear").map((field) => field.label)).toEqual([
      "Client ID",
      "Client Secret",
    ]);
  });

  describe("required credentials", () => {
    const google = () =>
      descriptorByProvider(
        buildOAuthProviderDescriptors(
          ["google"],
          schemaResponse({ connection_oauth_google: basicOAuthSchema }),
        ).supported,
        "google",
      );

    test("real values count as configured", () => {
      expect(
        hasProviderRequiredCredentials(
          {
            connection_oauth_google: {
              enabled: true,
              client_id: "client.apps.googleusercontent.com",
              client_secret: "fake-client-secret",
            },
          },
          google(),
        ),
      ).toBe(true);
    });

    // `oauth.setup`'s payload holds `<key>` under each credential key for the
    // user to replace. A file saved before they did must not read as done.
    test.each([
      { client_id: "<client_id>", client_secret: "fake-client-secret" },
      { client_id: "client.apps.googleusercontent.com", client_secret: "<client_secret>" },
    ])("an oauth.setup placeholder does not count as configured (%o)", (credentials) => {
      expect(
        hasProviderRequiredCredentials(
          { connection_oauth_google: { enabled: true, ...credentials } },
          google(),
        ),
      ).toBe(false);
    });
  });

  test("providerLabel falls back to title-cased unknown slugs", () => {
    expect(providerLabel("linkedin_oidc")).toBe("LinkedIn");
    expect(providerLabel("new_provider")).toBe("New Provider");
  });
});

describe("providerSetupIntro", () => {
  test.each([
    [
      "google",
      "Production Google sign-in requires custom OAuth credentials from Google Cloud Console.",
    ],
    ["github", "Production GitHub sign-in requires custom OAuth credentials."],
    ["microsoft", "Production Microsoft sign-in requires custom OAuth credentials."],
    [
      "apple",
      "Production Apple sign-in requires an Apple Services ID, Team ID, Key ID, and private key file.",
    ],
    ["linear", "Production Linear sign-in requires custom OAuth credentials."],
  ])("introduces %s with its setup copy and docs", (provider, setupCopy) => {
    expect(providerSetupIntro(provider).map((line) => Bun.stripANSI(line))).toEqual([
      `Configure ${providerLabel(provider)} OAuth for production`,
      setupCopy,
      `Reference: https://clerk.com/docs/authentication/social-connections/${provider}`,
    ]);
  });
});

describe("showOAuthWalkthrough", () => {
  const walkthrough = Effect.fn("walkthrough")(function* (
    provider: string,
    customDomain?: string,
    platform = fakePlatform(),
  ) {
    const captured = yield* captureLog;
    yield* runCommand(
      showOAuthWalkthrough(provider, "example.com", customDomain),
      platform.layer,
      "human",
    );
    return Bun.stripANSI(captured.err);
  });

  it.effect("the consent-screen TIP is Google-only", () =>
    Effect.gen(function* () {
      const github = yield* walkthrough("github", "https://clerk.example.com");
      const google = yield* walkthrough("google", "https://clerk.example.com");

      expect(github).toContain("Configure your GitHub OAuth app");
      expect(github).not.toContain("consent screen's app name");
      expect(google).toContain("consent screen's app name");
      expect(google).not.toContain("undefined");
    }),
  );

  it.effect("prints the guide's URL when no browser opens", () =>
    Effect.gen(function* () {
      const err = yield* walkthrough(
        "github",
        undefined,
        fakePlatform({ spawn: () => ({ exitCode: 1 }) }),
      );

      expect(err).toContain(
        "Open the setup guide: https://clerk.com/docs/authentication/social-connections/github",
      );
    }),
  );
});
