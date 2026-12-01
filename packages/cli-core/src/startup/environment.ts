/**
 * Environment profile management for the Clerk CLI.
 *
 * Supports switching between Clerk infrastructure environments (e.g. production, staging).
 * Environment profiles are injected at build time via CLI_ENV_PROFILES and contain
 * the OAuth client ID, OAuth base URL, Platform API URL, and Backend API URL for each env.
 *
 * During local development (when CLI_ENV_PROFILES is not defined), profiles are loaded
 * from .env-profiles.json at the repo root, falling back to hardcoded defaults.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { log } from "./log.ts";

export interface EnvProfileConfig {
  oauthClientId: string;
  oauthBaseUrl: string;
  platformApiUrl: string;
  backendApiUrl: string;
  dashboardUrl?: string;
  mcpUrl?: string;
}

/** Clerk's hosted remote MCP server — the default for every environment. */
export const DEFAULT_MCP_URL = "https://mcp.clerk.com/mcp";

/**
 * Fallback for builds without CLI_ENV_PROFILES or a .env-profiles.json (e.g. a
 * local `bun run build:compile`). Mirrors the production profile that release
 * builds inject; the OAuth client ID is public and ships in every release binary.
 */
export const DEFAULT_PROFILES: Record<string, EnvProfileConfig> = {
  production: {
    oauthClientId: "x7Fzlnxuu5I6UUa4",
    oauthBaseUrl: "https://clerk.clerk.com",
    platformApiUrl: "https://api.clerk.com",
    backendApiUrl: "https://api.clerk.com",
    dashboardUrl: "https://dashboard.clerk.com",
    mcpUrl: DEFAULT_MCP_URL,
  },
};

let currentEnvName: string | undefined;
let profilesSourceLogged = false;
let profilesOverride: Record<string, EnvProfileConfig> | undefined;

/**
 * Test-only: use `profiles` instead of the build's profiles. Pass undefined
 * to reset.
 */
export function _setProfilesOverride(profiles: Record<string, EnvProfileConfig> | undefined): void {
  profilesOverride = profiles;
}

function loadFileProfiles(): Record<string, EnvProfileConfig> | undefined {
  // Try repo root (cwd) first, then fall back to path relative to this source file
  const candidates = [
    join(process.cwd(), ".env-profiles.json"),
    join(import.meta.dirname, "..", "..", "..", "..", ".env-profiles.json"),
  ];
  for (const path of candidates) {
    try {
      const content = readFileSync(path, "utf-8");
      const profiles = JSON.parse(content) as Record<string, EnvProfileConfig>;
      if (!profilesSourceLogged) {
        profilesSourceLogged = true;
        log.debug(`env: profiles from ${path} (${Object.keys(profiles).join(", ")})`);
      }
      return profiles;
    } catch {
      continue;
    }
  }
  return undefined;
}

function getProfiles(): Record<string, EnvProfileConfig> {
  if (profilesOverride) return profilesOverride;
  if (typeof CLI_ENV_PROFILES !== "undefined" && CLI_ENV_PROFILES) {
    if (!profilesSourceLogged) {
      profilesSourceLogged = true;
      log.debug(
        `env: profiles from compile-time CLI_ENV_PROFILES (${Object.keys(CLI_ENV_PROFILES).join(", ")})`,
      );
    }
    return CLI_ENV_PROFILES;
  }
  const fileProfiles = loadFileProfiles();
  if (fileProfiles) {
    return fileProfiles;
  }
  if (!profilesSourceLogged) {
    profilesSourceLogged = true;
    log.debug(
      `env: profiles from defaults — no CLI_ENV_PROFILES and no .env-profiles.json (${Object.keys(DEFAULT_PROFILES).join(", ")})`,
    );
  }
  return DEFAULT_PROFILES;
}

/**
 * Set the active environment. Called during CLI initialization from config,
 * or by the switch-env command.
 */
export function setCurrentEnv(name: string): void {
  const profiles = getProfiles();
  if (!profiles[name]) {
    const available = Object.keys(profiles).join(", ");
    throw new Error(`Unknown environment "${name}". Available environments: ${available}`);
  }
  currentEnvName = name;
  const profile = profiles[name]!;
  const platformApiUrl = process.env.CLERK_PLATFORM_API_URL ?? profile.platformApiUrl;
  log.debug(`env: active environment is "${name}" (platformApiUrl=${platformApiUrl})`);
}

/** Get the name of the active environment. Defaults to "production". */
export function getCurrentEnvName(): string {
  return currentEnvName ?? "production";
}

/** Get the profile config for the active environment. */
export function getCurrentEnv(): EnvProfileConfig {
  return getEnvProfile(getCurrentEnvName());
}

/** Get the profile config for `name`, or production's when it has none. */
export function getEnvProfile(name: string): EnvProfileConfig {
  const profiles = getProfiles();
  return profiles[name] ?? profiles.production!;
}

/** List all available environment names. */
export function getAvailableEnvs(): string[] {
  return Object.keys(getProfiles());
}

/** Check if an environment name is valid. */
export function isValidEnv(name: string): boolean {
  return name in getProfiles();
}

// ── Derived config from the active environment profile ──────────────────────

export function getPlapiBaseUrl(): string {
  return process.env.CLERK_PLATFORM_API_URL ?? getCurrentEnv().platformApiUrl;
}

/** Clerk's hosted dashboard, for profiles that don't name one. */
export const DEFAULT_DASHBOARD_URL = "https://dashboard.clerk.com";

export function getDashboardUrl(): string {
  return process.env.CLERK_DASHBOARD_URL ?? getCurrentEnv().dashboardUrl ?? DEFAULT_DASHBOARD_URL;
}

/**
 * {@link buildDashboardUrl} against the dashboard at `dashboardUrl`, shared
 * with the Effect `Environment`.
 */
export function dashboardInstanceUrl(
  dashboardUrl: string,
  appId: string,
  instanceId: string,
  subpath?: string,
): string {
  const host = dashboardUrl.replace(/\/$/, "");
  const base = `${host}/apps/${appId}/instances/${instanceId}`;
  if (!subpath) return base;
  const cleaned = subpath.replace(/^\//, "").replace(/\/$/, "");
  return cleaned ? `${base}/${cleaned}` : base;
}

/**
 * The one-time claim page for an unclaimed keyless application, on the
 * dashboard at `dashboardUrl`.
 */
export function dashboardClaimUrl(dashboardUrl: string, claimToken: string): string {
  const host = dashboardUrl.replace(/\/$/, "");
  return `${host}/apps/claim?token=${encodeURIComponent(claimToken)}`;
}

/**
 * Dashboard deep link for one instance of an app, optionally to a page under
 * it (`domains`, `users`, ...). Lives here rather than in the `open` command
 * so copy modules can build links without importing a command's module graph.
 */
export function buildDashboardUrl(appId: string, instanceId: string, subpath?: string): string {
  return dashboardInstanceUrl(getDashboardUrl(), appId, instanceId, subpath);
}
