/** Instance config schema entries for the OAuth providers the deploy tests configure. */

export const oauthSchema = (properties: Record<string, unknown>) => ({
  type: "object",
  description: "OAuth SSO connection configuration",
  properties: {
    enabled: { type: "boolean", default: false },
    authenticatable: { type: "boolean", default: true },
    block_email_subaddresses: { type: "boolean", default: false },
    ...properties,
  },
});

export const basicOAuthSchema = oauthSchema({
  client_id: { type: "string", description: "OAuth client ID" },
  client_secret: {
    type: "string",
    description: "OAuth client secret",
    "x-clerk-sensitive": true,
  },
});

export const appleOAuthSchema = oauthSchema({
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
