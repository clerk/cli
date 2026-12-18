// Pure checks over the Platform config document. `critical` is the account-takeover
// kill chain and caps the grade at C. Composition rules and zxcvbn scores are
// intentionally absent: Clerk no longer recommends them (NIST 800-63B).

import { isRecord } from "../../lib/objects.ts";
import { discoverEnabledOAuthProviderSlugs, OAUTH_KEY_PREFIX } from "../../lib/oauth-config.ts";
import type { CheckDecision, CheckDef, ConfigPatch, InstanceConfig } from "./types.ts";

const DOCS = "https://clerk.com/docs/guides";
const DOCS_SIGN_IN_OPTIONS = `${DOCS}/configure/auth-strategies/sign-up-sign-in-options`;
const DOCS_PASSWORDS = `${DOCS}/secure/password-protection-and-rules`;
const DOCS_LOCKOUT = `${DOCS}/protect/user-lockout`;
const DOCS_SESSIONS = `${DOCS}/secure/session-options`;
const DOCS_RESTRICTIONS = `${DOCS}/secure/restricting-access`;
const FLOWS = `${DOCS}/development/custom-flows/authentication`;
const LEGACY_CAPTCHA = "auth_attack_protection.bot_protection.captcha_enabled";

// Backend minimum for session durations.
const MIN_SESSION_SECONDS = 300;
const DEFAULT_LIFETIME_SECONDS = 604800;
const MIN_PASSWORD_LENGTH = 8;

// Plan-gated in the Dashboard.
const MFA_FEATURE: Record<string, string> = {
  authenticator: "app:mfa_totp",
  sms: "app:mfa_phone_code",
  "backup-code": "app:mfa_backup_code",
};
const FEATURES_MFA = Object.values(MFA_FEATURE);
const FEATURES_PASSKEY = ["app:passkey"];
const FEATURES_LIFETIME = ["app:custom_session_duration"];

const rec = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});

function at(config: InstanceConfig, path: string): unknown {
  return path.split(".").reduce<unknown>((node, key) => rec(node)[key], config);
}

const flag = (config: InstanceConfig, path: string): boolean => at(config, path) === true;
const num = (config: InstanceConfig, path: string): number => {
  const value = at(config, path);
  return typeof value === "number" ? value : 0;
};
const list = (config: InstanceConfig, path: string): string[] => {
  const value = at(config, path);
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
};

function booleanCheck(
  path: string,
  opts: { invert?: boolean; labels?: [string, string] } = {},
): Pick<CheckDef, "path" | "evaluate"> {
  const [metLabel, unmetLabel] = opts.labels ?? ["Enabled", "Disabled"];
  return {
    path,
    evaluate({ config }) {
      const raw = flag(config, path);
      const met = opts.invert ? !raw : raw;
      return {
        met,
        current: met ? metLabel : unmetLabel,
        recommended: metLabel,
      };
    },
  };
}

const emailEnabled = (config: InstanceConfig): boolean =>
  flag(config, "auth_email.used_for_sign_up");
const passwordEnabled = (config: InstanceConfig): boolean => flag(config, "auth_password.enabled");
const phoneEnabled = (config: InstanceConfig): boolean =>
  flag(config, "auth_phone.used_for_sign_up");

const mfaAvailable = (config: InstanceConfig): boolean =>
  flag(config, "auth_multi_factor.authenticator_app.enabled") ||
  flag(config, "auth_phone.used_for_second_factor");

function passwordlessEnabled(config: InstanceConfig): boolean {
  const emailCode =
    flag(config, "auth_email.used_for_sign_in") &&
    list(config, "auth_email.sign_in_strategies").some((s) =>
      ["email_code", "email_link"].includes(s),
    );
  const phoneCode =
    flag(config, "auth_phone.used_for_sign_in") &&
    list(config, "auth_phone.sign_in_strategies").includes("phone_code");
  return (
    emailCode ||
    phoneCode ||
    flag(config, "auth_passkey.used_for_sign_in") ||
    flag(config, "auth_web3.used_for_sign_in") ||
    // authenticatable defaults to true in the provider schema, so only an explicit false opts out.
    discoverEnabledOAuthProviderSlugs(config).some(
      (provider) => at(config, `${OAUTH_KEY_PREFIX}${provider}.authenticatable`) !== false,
    )
  );
}

const union = (values: string[], value: string) =>
  values.includes(value) ? values : [...values, value];

const MFA_DECISION: CheckDecision = {
  flag: "factors",
  prompt: "Which second factors should users be able to enroll?",
  multiple: true,
  features: (values) => values.map((v) => MFA_FEATURE[v]!),
  options: [
    { value: "authenticator", label: "Authenticator app (TOTP)" },
    { value: "backup-code", label: "Backup codes" },
    { value: "sms", label: "SMS code" },
  ],
  defaults: () => ["authenticator", "backup-code"],
  validate(values, { config }) {
    if (
      values.includes("backup-code") &&
      !values.includes("authenticator") &&
      !values.includes("sms") &&
      !mfaAvailable(config)
    ) {
      return "Backup codes require another second factor. Include authenticator or sms in --factors.";
    }
  },
  patch(values, { config }) {
    const patch: ConfigPatch = {};
    const mfa: Record<string, unknown> = {};
    if (values.includes("authenticator")) mfa.authenticator_app = { enabled: true };
    if (values.includes("backup-code")) mfa.backup_code = { enabled: true };
    if (Object.keys(mfa).length) patch.auth_multi_factor = mfa;
    if (values.includes("sms")) {
      patch.auth_phone = {
        used_for_second_factor: true,
        second_factor_strategies: union(
          list(config, "auth_phone.second_factor_strategies"),
          "phone_code",
        ),
      };
    }
    return patch;
  },
};

const PASSWORDLESS_DECISION: CheckDecision = {
  flag: "strategy",
  prompt: "Which passwordless sign-in method should be offered?",
  multiple: false,
  features: ([strategy]) => (strategy === "passkey" ? FEATURES_PASSKEY : []),
  options: [
    { value: "email-code", label: "One-time code by email" },
    { value: "email-link", label: "Magic link by email" },
    { value: "phone-code", label: "One-time code by SMS" },
    { value: "passkey", label: "Passkeys" },
  ],
  // Prefer an identifier already collected so sign-up keeps its shape.
  defaults: ({ config }) =>
    emailEnabled(config) || flag(config, "auth_email.used_for_sign_in")
      ? ["email-code"]
      : phoneEnabled(config) || flag(config, "auth_phone.used_for_sign_in")
        ? ["phone-code"]
        : ["passkey"],
  patch([strategy], { config }) {
    if (strategy === "passkey") return { auth_passkey: { used_for_sign_in: true } };
    const section = strategy === "phone-code" ? "auth_phone" : "auth_email";
    const apiStrategy = strategy!.replace("-", "_");
    return {
      [section]: {
        used_for_sign_in: true,
        sign_in_strategies: union(list(config, `${section}.sign_in_strategies`), apiStrategy),
        // An identifier that signs users in must be verified at sign-up, or an
        // attacker can pre-register the victim's and inherit their session.
        ...(flag(config, `${section}.used_for_sign_up`) &&
          verifyAtSignUp(config, section, apiStrategy)),
      },
      // A link redeemed on another device would complete the attacker's attempt.
      ...(strategy === "email-link" && {
        auth_attack_protection: { email_link_require_same_client: true },
      }),
    };
  },
};

function verifyAtSignUp(config: InstanceConfig, section: string, fallback: string) {
  const strategies = list(config, `${section}.verification_strategies`);
  return {
    verify_at_sign_up: true,
    verification_strategies: strategies.length ? strategies : [fallback],
  };
}

export const CHECKS: CheckDef[] = [
  {
    id: "bot-protection",
    title: "Bot sign-up protection",
    description: "Challenge suspicious sign-ups to block automated accounts.",
    severity: "critical",
    dashboardPath: "protect/protections",
    docsUrl: `${DOCS}/protect/bot-protection`,
    path: LEGACY_CAPTCHA,
    // Protect's sign-up challenge isn't in the config document; no patch, so legacy can't stack on it.
    unverifiedWhenUnmet: true,
    evaluate({ config }) {
      const legacy = flag(config, LEGACY_CAPTCHA);
      return {
        met: legacy,
        current: legacy ? "Legacy CAPTCHA on" : "Legacy CAPTCHA off",
        recommended: "Sign-up challenge on",
      };
    },
    manualRemedy:
      "Legacy CAPTCHA is off; Clerk Protect may be challenging sign-ups instead. Check the Protections page in the Clerk Dashboard.",
    customFlows: {
      note: "Custom sign-up flows must handle the sign-up challenge before it is turned on.",
      docsUrl: `${FLOWS}/bot-sign-up-protection#requirements`,
    },
  },
  {
    id: "breach-detection",
    title: "Breached password detection",
    description: "Reject passwords found in known data breaches (HaveIBeenPwned).",
    severity: "critical",
    dashboardPath: "user-authentication",
    docsUrl: DOCS_PASSWORDS,
    appliesTo: ({ config }) => passwordEnabled(config),
    ...booleanCheck("auth_password.disable_hibp", { invert: true }),
    patch: () => ({ auth_password: { disable_hibp: false } }),
  },
  {
    id: "user-lockout",
    title: "Brute-force lockout",
    description: "Lock accounts after repeated failed sign-in attempts.",
    severity: "critical",
    dashboardPath: "user-authentication",
    docsUrl: DOCS_LOCKOUT,
    ...booleanCheck("auth_attack_protection.user_lockout.enabled"),
    patch: () => ({ auth_attack_protection: { user_lockout: { enabled: true } } }),
  },
  {
    id: "device-trust",
    title: "Device trust",
    description:
      "Challenge sign-ins from unrecognized devices, a key defense against credential stuffing.",
    severity: "critical",
    dashboardPath: "user-authentication",
    docsUrl: `${DOCS}/protect/device-trust`,
    appliesTo: ({ config }) => passwordEnabled(config),
    ...booleanCheck("auth_password.device_trust.enabled"),
    patch: () => ({ auth_password: { device_trust: { enabled: true } } }),
    customFlows: {
      note: "Password sign-ins from a new device get a second-factor step that custom sign-in flows must handle.",
      docsUrl: `${FLOWS}/multi-factor-authentication`,
    },
  },
  {
    id: "mfa",
    title: "Two-factor authentication",
    description: "Offer a second factor (authenticator app, SMS, or backup codes) to your users.",
    severity: "critical",
    path: "auth_multi_factor",
    dashboardPath: "user-authentication",
    docsUrl: DOCS_SIGN_IN_OPTIONS,
    features: FEATURES_MFA,
    evaluate({ config }) {
      const met = mfaAvailable(config);
      return {
        met,
        current: met ? "Available" : "Not available",
        recommended: "Available",
      };
    },
    decision: MFA_DECISION,
    customFlows: {
      note: "Once users enroll, custom sign-in flows must handle the second-factor step.",
      docsUrl: `${FLOWS}/multi-factor-authentication`,
    },
  },
  {
    id: "passwordless-auth",
    title: "Passwordless authentication available",
    description:
      "Offer at least one passwordless sign-in method (passkey, email or SMS code, or social) so users are not limited to passwords.",
    severity: "critical",
    path: "auth_email.sign_in_strategies",
    dashboardPath: "user-authentication",
    docsUrl: DOCS_SIGN_IN_OPTIONS,
    evaluate({ config }) {
      const met = passwordlessEnabled(config);
      return {
        met,
        current: met ? "Available" : "None",
        recommended: "At least one",
      };
    },
    decision: PASSWORDLESS_DECISION,
  },
  {
    id: "email-verification",
    title: "Verify email at sign-up",
    description: "Require users to verify their email address before completing sign-up.",
    severity: "critical",
    dashboardPath: "user-authentication",
    docsUrl: DOCS_SIGN_IN_OPTIONS,
    appliesTo: ({ config }) => emailEnabled(config),
    ...booleanCheck("auth_email.verify_at_sign_up", { labels: ["Required", "Not required"] }),
    patch: ({ config }) => ({ auth_email: verifyAtSignUp(config, "auth_email", "email_code") }),
    customFlows: {
      note: "Custom sign-up flows must handle the email verification step.",
      docsUrl: `${FLOWS}/email-password`,
    },
  },

  {
    id: "breach-detection-sign-in",
    title: "Reject breached passwords on sign-in",
    description: "Force a password reset when an existing password is later found in a breach.",
    severity: "recommended",
    dashboardPath: "user-authentication",
    docsUrl: DOCS_PASSWORDS,
    appliesTo: ({ config }) => passwordEnabled(config),
    path: "auth_password.enforce_hibp_on_sign_in",
    evaluate({ config }) {
      const met =
        !flag(config, "auth_password.disable_hibp") &&
        flag(config, "auth_password.enforce_hibp_on_sign_in");
      return {
        met,
        current: met ? "Enabled" : "Disabled",
        recommended: "Enabled",
      };
    },
    patch: () => ({ auth_password: { disable_hibp: false, enforce_hibp_on_sign_in: true } }),
    customFlows: {
      note: "A breached password turns sign-in into a forced reset that custom flows must handle.",
      docsUrl: `${FLOWS}/forgot-password`,
    },
  },
  {
    id: "lockout-threshold",
    title: "Strict lockout threshold",
    description: "Lock accounts after 10 or fewer failed attempts.",
    severity: "recommended",
    path: "auth_attack_protection.user_lockout.max_attempts",
    dashboardPath: "user-authentication",
    docsUrl: DOCS_LOCKOUT,
    evaluate({ config }) {
      const enabled = flag(config, "auth_attack_protection.user_lockout.enabled");
      const raw = at(config, "auth_attack_protection.user_lockout.max_attempts");
      const attempts = typeof raw === "number" ? raw : undefined;
      return {
        met: enabled && attempts !== undefined && attempts <= 10,
        current: !enabled
          ? "Lockout disabled"
          : attempts === undefined
            ? "Threshold unknown"
            : `${attempts} attempts`,
        recommended: "10 or fewer",
      };
    },
    patch: () => ({
      auth_attack_protection: { user_lockout: { enabled: true, max_attempts: 10 } },
    }),
  },
  {
    id: "mfa-required",
    title: "Require two-factor authentication",
    description: "Force every user to set up a second factor, not just offer it.",
    severity: "recommended",
    dashboardPath: "user-authentication",
    docsUrl: DOCS_SIGN_IN_OPTIONS,
    blockedBy: "mfa",
    // Drives the setup-mfa task; required_for_sign_in is a different setting.
    ...booleanCheck("auth_multi_factor.required_for_sign_up", { labels: ["Required", "Optional"] }),
    patch: () => ({ auth_multi_factor: { required_for_sign_up: true } }),
    customFlows: {
      note: "Every sign-in gets a pending setup-mfa session task; custom flows that ignore tasks strand users.",
      docsUrl: `${FLOWS}/session-tasks`,
    },
  },
  {
    id: "passkeys",
    title: "Passkeys",
    description: "Offer phishing-resistant passkeys as a sign-in option for your users.",
    severity: "recommended",
    dashboardPath: "user-authentication",
    docsUrl: DOCS_SIGN_IN_OPTIONS,
    features: FEATURES_PASSKEY,
    ...booleanCheck("auth_passkey.used_for_sign_in"),
    patch: () => ({ auth_passkey: { used_for_sign_in: true } }),
  },
  {
    id: "phone-verification",
    title: "Verify phone at sign-up",
    description: "Require users to verify their phone number before completing sign-up.",
    severity: "recommended",
    dashboardPath: "user-authentication",
    docsUrl: DOCS_SIGN_IN_OPTIONS,
    appliesTo: ({ config }) => phoneEnabled(config),
    ...booleanCheck("auth_phone.verify_at_sign_up", { labels: ["Required", "Not required"] }),
    patch: ({ config }) => ({ auth_phone: verifyAtSignUp(config, "auth_phone", "phone_code") }),
    customFlows: {
      note: "Custom sign-up flows must handle the phone verification step.",
      docsUrl: `${FLOWS}/email-sms-otp`,
    },
  },
  {
    id: "password-min-length",
    title: "Minimum password length",
    description: `Require passwords of at least ${MIN_PASSWORD_LENGTH} characters.`,
    severity: "recommended",
    path: "auth_password.min_length",
    dashboardPath: "user-authentication",
    docsUrl: DOCS_PASSWORDS,
    appliesTo: ({ config }) => passwordEnabled(config),
    evaluate({ config }) {
      const length = num(config, "auth_password.min_length");
      return {
        met: length >= MIN_PASSWORD_LENGTH,
        current: `${length} characters`,
        recommended: `${MIN_PASSWORD_LENGTH} or more`,
      };
    },
    patch: () => ({ auth_password: { min_length: MIN_PASSWORD_LENGTH } }),
  },
  {
    id: "allowlist-on-sign-in",
    title: "Enforce allowlist and blocklist on sign-in",
    description:
      "Apply sign-up restrictions to sign-in too, so an identifier that is later blocked cannot keep signing in.",
    severity: "recommended",
    dashboardPath: "user-authentication",
    docsUrl: DOCS_RESTRICTIONS,
    appliesTo: ({ config }) =>
      flag(config, "auth_access_control.allowlist_enabled") ||
      flag(config, "auth_access_control.blocklist_enabled"),
    ...booleanCheck("auth_access_control.allowlist_blocklist_enforced_on_sign_in"),
    patch: () => ({ auth_access_control: { allowlist_blocklist_enforced_on_sign_in: true } }),
  },
  {
    id: "oauth-custom-credentials",
    title: "Custom OAuth credentials in production",
    description:
      "Use your own OAuth client credentials for social connections instead of Clerk's shared development credentials.",
    severity: "recommended",
    path: "connection_oauth_*.client_id",
    dashboardPath: "user-authentication",
    docsUrl: `${DOCS}/configure/auth-strategies/social-connections/overview`,
    appliesTo: ({ config, environmentType }) =>
      environmentType === "production" && discoverEnabledOAuthProviderSlugs(config).length > 0,
    evaluate({ config }) {
      const shared = discoverEnabledOAuthProviderSlugs(config).filter(
        (provider) => !at(config, `${OAUTH_KEY_PREFIX}${provider}.client_id`),
      );
      return {
        met: shared.length === 0,
        current: shared.length ? `Shared credentials: ${shared.join(", ")}` : "Custom credentials",
        recommended: "Custom credentials for every provider",
      };
    },
    manualRemedy:
      "Register an OAuth app with each provider and set `client_id` and `client_secret` on its `connection_oauth_<provider>` config key.",
  },

  {
    id: "session-lifetime",
    title: "Bounded session lifetime",
    description: "Expire sessions after a maximum lifetime instead of keeping them indefinitely.",
    severity: "good-to-have",
    dashboardPath: "sessions",
    docsUrl: DOCS_SESSIONS,
    features: FEATURES_LIFETIME,
    ...booleanCheck("session_settings.maximum_lifetime.enabled"),
    patch: ({ config }) => {
      const current = num(config, "session_settings.maximum_lifetime.duration_seconds");
      return {
        session_settings: {
          maximum_lifetime: {
            enabled: true,
            duration_seconds: Math.max(
              current >= MIN_SESSION_SECONDS ? current : DEFAULT_LIFETIME_SECONDS,
              flag(config, "session_settings.inactivity_timeout.enabled")
                ? num(config, "session_settings.inactivity_timeout.duration_seconds") +
                    MIN_SESSION_SECONDS
                : MIN_SESSION_SECONDS,
            ),
          },
        },
      };
    },
  },
  {
    id: "email-link-same-client",
    title: "Email-link same-client requirement",
    description: "Require magic links to be opened on the same device that requested them.",
    severity: "good-to-have",
    dashboardPath: "user-authentication",
    docsUrl: `${DOCS}/secure/best-practices/protect-email-links`,
    // Only meaningful where a magic link is actually sent.
    appliesTo: ({ config }) =>
      (emailEnabled(config) &&
        list(config, "auth_email.verification_strategies").includes("email_link")) ||
      (flag(config, "auth_email.used_for_sign_in") &&
        list(config, "auth_email.sign_in_strategies").includes("email_link")),
    ...booleanCheck("auth_attack_protection.email_link_require_same_client"),
    patch: () => ({ auth_attack_protection: { email_link_require_same_client: true } }),
  },
  {
    id: "block-disposable-email",
    title: "Block disposable email domains",
    description: "Reject sign-ups from throwaway email providers.",
    severity: "good-to-have",
    dashboardPath: "user-authentication",
    docsUrl: DOCS_RESTRICTIONS,
    appliesTo: ({ config }) => emailEnabled(config),
    ...booleanCheck("auth_access_control.block_disposable_email_domains"),
    patch: () => ({ auth_access_control: { block_disposable_email_domains: true } }),
  },
  {
    id: "block-email-subaddresses",
    title: "Block email subaddresses",
    description: 'Prevent abuse from "+alias" variations of the same email address.',
    severity: "good-to-have",
    dashboardPath: "user-authentication",
    docsUrl: DOCS_RESTRICTIONS,
    appliesTo: ({ config }) => emailEnabled(config),
    ...booleanCheck("auth_access_control.block_email_subaddresses"),
    patch: () => ({ auth_access_control: { block_email_subaddresses: true } }),
  },
];

export const CHECK_IDS: string[] = CHECKS.map((check) => check.id);

export function findCheck(id: string): CheckDef | undefined {
  return CHECKS.find((check) => check.id === id);
}
