/**
 * Accountless application templates and claim links, shared by `clerk init`'s
 * registration and its Effect program (`lib/keyless.ts`), so registering
 * the command doesn't load Effect.
 */

/**
 * Application shapes the accountless endpoint can pre-configure at creation
 * time — auth strategies, organizations, and billing are set server-side before
 * the first key is ever used.
 */
export const KEYLESS_TEMPLATES = ["b2b-saas", "b2c-saas", "native", "waitlist"] as const;

export type KeylessTemplate = (typeof KEYLESS_TEMPLATES)[number];

/** The claim token in an accountless application's claim URL. */
export function parseClaimToken(claimUrl: string): string {
  // WHATWG URL rejects bare relative paths without a base; use example.invalid (RFC 6761)
  const base = claimUrl.startsWith("http") ? undefined : "https://example.invalid";
  const token = new URL(claimUrl, base).searchParams.get("token");
  if (!token) throw new Error(`No token parameter in claim URL: ${claimUrl}`);
  return token;
}
