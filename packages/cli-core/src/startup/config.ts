/**
 * Config file management for the Clerk CLI config file.
 * Stores auth identity (per environment) and path-keyed project profiles.
 */

import { dirname, join, resolve } from "node:path";
import { chmod, mkdir, readlink, rename, rm, stat, writeFile } from "node:fs/promises";
import { CONFIG_FILE } from "./constants.ts";
import { getGitRepoIdentifier, getGitNormalizedRemote } from "./git.ts";
import { withHomeFsAccess } from "./host-execution.ts";
import { log } from "./log.ts";

let overrideConfigFile: string | undefined;

/** Test-only: override the config file path. Pass undefined to reset. */
export function _setConfigDir(dir: string | undefined): void {
  overrideConfigFile = dir ? join(dir, "config.json") : undefined;
}

export function getConfigFile(): string {
  return (
    overrideConfigFile ??
    (process.env.CLERK_CONFIG_DIR ? join(process.env.CLERK_CONFIG_DIR, "config.json") : CONFIG_FILE)
  );
}

interface Auth {
  userId: string;
}

interface Profile {
  workspaceId: string;
  appId: string;
  appName?: string;
  instances: {
    development: string;
    production?: string;
  };
}

export function profileLabel(profile: { appId: string; appName?: string }): string {
  return profile.appName ? `${profile.appName} (${profile.appId})` : profile.appId;
}

/** Persisted Svix relay state for `clerk webhooks listen`. */
interface RelayEntry {
  token: string;
}

interface ClerkConfig {
  environment?: string;
  auth?: Record<string, Auth>;
  profiles: Record<string, Profile>;
  relay?: Record<string, RelayEntry>;
  machineUuid?: string;
  telemetryNoticeShown?: boolean;
  telemetryDisabled?: boolean;
}

function defaultConfig(): ClerkConfig {
  return { profiles: {} };
}

/**
 * Migrate legacy config format where `auth` was a bare `{ userId }` object
 * into the new per-environment format `{ [envName]: { userId } }`.
 */
export function migrateRawConfig(raw: Record<string, unknown>): ClerkConfig {
  const config: ClerkConfig = {
    environment: raw.environment as string | undefined,
    profiles: (raw.profiles as Record<string, Profile>) ?? {},
  };

  if (typeof raw.machineUuid === "string") config.machineUuid = raw.machineUuid;
  if (raw.telemetryNoticeShown === true) config.telemetryNoticeShown = true;
  if (raw.telemetryDisabled === true) config.telemetryDisabled = true;

  if (raw.relay && typeof raw.relay === "object" && !Array.isArray(raw.relay)) {
    const relay: Record<string, RelayEntry> = {};
    for (const [key, val] of Object.entries(raw.relay as Record<string, unknown>)) {
      if (
        val &&
        typeof val === "object" &&
        !Array.isArray(val) &&
        typeof (val as Record<string, unknown>).token === "string"
      ) {
        relay[key] = val as RelayEntry;
      }
    }
    config.relay = relay;
  }

  if (raw.auth && typeof raw.auth === "object") {
    const auth = raw.auth as Record<string, unknown>;
    if (typeof auth.userId === "string") {
      // Old format: bare Auth object → assign to production
      config.auth = { production: { userId: auth.userId } };
    } else {
      config.auth = auth as Record<string, Auth>;
    }
  }

  return config;
}

export async function readConfig(): Promise<ClerkConfig> {
  const path = getConfigFile();
  log.debug(`config: reading ${path}`);
  return withHomeFsAccess(
    { operation: "read", target: path, label: "CLI config directory" },
    async () => {
      const file = Bun.file(path);
      if (!(await file.exists())) return defaultConfig();
      try {
        const raw = (await file.json()) as Record<string, unknown>;
        return migrateRawConfig(raw);
      } catch {
        return defaultConfig();
      }
    },
  );
}

/** A unique sibling of `path` to stage an atomic write in. */
export function configTempPath(path: string): string {
  return `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
}

/** How many symbolic links a config write follows before failing, as Linux's `open` does. */
export const MAX_LINK_HOPS = 40;

/**
 * The file a write through `path` lands on: its chain of symbolic links
 * followed to the end, which may not exist yet, as `open` would.
 */
async function linkTarget(path: string): Promise<string> {
  let current = path;
  for (let hops = 0; hops < MAX_LINK_HOPS; hops++) {
    const link = await readlink(current).catch(() => undefined);
    if (link === undefined) return current;
    current = resolve(dirname(current), link);
  }
  throw Object.assign(new Error(`ELOOP: too many symbolic links, open '${path}'`), {
    code: "ELOOP",
    path,
  });
}

export interface WriteConfigHooks {
  /**
   * Called with the temporary file's path once its contents are written and
   * before anything else touches it, so a test can check how exposed the
   * staged tokens are. Production callers never pass it.
   */
  readonly afterStage?: (temp: string) => Promise<void>;
}

export async function writeConfig(
  config: ClerkConfig,
  hooks: WriteConfigHooks = {},
): Promise<void> {
  const path = getConfigFile();
  log.debug(`config: writing ${path}`);
  await withHomeFsAccess(
    { operation: "write", target: path, label: "CLI config directory" },
    async () => {
      await mkdir(dirname(path), { recursive: true });
      // Written beside the config and renamed over it, so a concurrent reader
      // (the telemetry flushes read while another writes the machine id) sees
      // the old file or the new one, never a truncated one. Staged beside the
      // file a symlinked config points at, with that file's mode, so the
      // rename keeps the link and the permissions. The temp file is created
      // with that mode, so the tokens it holds are never more exposed than
      // the config; the chmod then restores any bits the umask removed.
      const target = await linkTarget(path);
      const temp = configTempPath(target);
      const mode = await stat(target).then(
        (info) => info.mode & 0o7777,
        () => undefined,
      );
      try {
        await writeFile(temp, JSON.stringify(config, null, 2) + "\n", { mode, flag: "wx" });
        await hooks.afterStage?.(temp);
        if (mode !== undefined) await chmod(temp, mode);
        await rename(temp, target);
      } finally {
        await rm(temp, { force: true });
      }
    },
  );
}

export async function getEnvironment(): Promise<string | undefined> {
  const config = await readConfig();
  return config.environment;
}

export async function setProfile(path: string, profile: Profile): Promise<void> {
  const config = await readConfig();
  config.profiles[path] = profile;
  await writeConfig(config);
}

/** Persistent random machine id for telemetry. Generated on first use. */
export async function ensureMachineUuid(): Promise<string> {
  const config = await readConfig();
  if (config.machineUuid) return config.machineUuid;
  config.machineUuid = crypto.randomUUID();
  await writeConfig(config);
  return config.machineUuid;
}

/** Read-only peek at the notice flag (the User-Agent gating needs it). */
export async function getTelemetryNoticeShown(): Promise<boolean> {
  const config = await readConfig();
  return config.telemetryNoticeShown === true;
}

/** Flip the one-time telemetry notice flag. Returns true only on the transition. */
export async function markTelemetryNoticeShown(): Promise<boolean> {
  const config = await readConfig();
  if (config.telemetryNoticeShown) return false;
  config.telemetryNoticeShown = true;
  await writeConfig(config);
  return true;
}

/** Persisted telemetry opt-out, set via `clerk telemetry disable`. */
export async function getTelemetryDisabled(): Promise<boolean> {
  const config = await readConfig();
  return config.telemetryDisabled === true;
}

type ResolvedVia = "remote" | "git-common-dir" | "directory";

export async function resolveProfile(cwd: string): Promise<
  | {
      path: string;
      profile: Profile;
      resolvedVia: ResolvedVia;
      availableRemote?: string;
    }
  | undefined
> {
  const config = await readConfig();

  // Try normalized remote URL first (cross-clone matching)
  const normalizedRemote = await getGitNormalizedRemote(cwd);
  if (normalizedRemote && config.profiles[normalizedRemote]) {
    return {
      path: normalizedRemote,
      profile: config.profiles[normalizedRemote],
      resolvedVia: "remote",
    };
  }

  // For non-remote matches, include availableRemote when a remote URL exists
  const fallbackFields = normalizedRemote ? { availableRemote: normalizedRemote } : {};

  // Try git repo identifier (shared across worktrees, backward compat)
  const repoId = await getGitRepoIdentifier(cwd);
  if (repoId && config.profiles[repoId]) {
    return {
      path: repoId,
      profile: config.profiles[repoId],
      resolvedVia: "git-common-dir",
      ...fallbackFields,
    };
  }

  // Fall back to directory walking for backward compatibility
  let dir = cwd;
  while (true) {
    const profile = config.profiles[dir];
    if (profile) {
      return { path: dir, profile, resolvedVia: "directory", ...fallbackFields };
    }
    const parent = join(dir, "..");
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

interface AppContextOptions {
  app?: string;
  instance?: string;
  cwd?: string;
}

export type { Auth, Profile, ClerkConfig, AppContextOptions, RelayEntry };
