/**
 * Finds the Clerk skills the agent running `clerk init` can already use, so
 * init installs only the ones it's missing.
 *
 * Non-interactive `skills add -y -g` installs into the agent it's running
 * inside (plus the agents that read the shared `~/.agents/skills` folder), so
 * that host agent is the one checked here. A skill counts as present when the
 * agent would load it from:
 *
 * - an enabled Claude Code plugin whose `skills/<name>/SKILL.md` exists. Both
 *   `claude plugin install` and the `plugins` CLI record installs in
 *   `<claude config dir>/plugins/installed_plugins.json` and enable them in
 *   `enabledPlugins`, so the check doesn't depend on the marketplace's name;
 * - a global or project skills folder the agent reads, as `<name>/SKILL.md`.
 *   These are the folders the `skills` CLI writes to.
 *
 * Anything uncertain counts as missing: an unrecognized host agent, an
 * unreadable registry, a plugin whose enabled state isn't recorded. A
 * duplicate skill is a smaller problem than an agent without one.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { detectAiAgent, type EnvLike } from "../../lib/env-signals.ts";
import { log } from "../../lib/log.ts";

export interface SkillsHost {
  /** The `skills` CLI's `--agent` id. */
  id: string;
  displayName: string;
  /** Global skill folders the agent reads. */
  globalDirs: (env: EnvLike, home: string) => string[];
  /** Project skill folders the agent reads, relative to the project. */
  projectDirs: readonly string[];
  /** Whether the agent loads Claude Code plugins. */
  claudePlugins?: boolean;
}

function claudeConfigDir(env: EnvLike, home: string): string {
  return env.CLAUDE_CONFIG_DIR?.trim() || join(home, ".claude");
}

// Keyed by `detectAiAgent`. Folders match the `skills` CLI's agent table
// (docs/agents.md in vercel-labs/skills). Agents left out install as before.
const HOSTS: Record<string, SkillsHost> = {
  claude_code: {
    id: "claude-code",
    displayName: "Claude Code",
    globalDirs: (env, home) => [join(claudeConfigDir(env, home), "skills")],
    projectDirs: [".claude/skills"],
    claudePlugins: true,
  },
  codex_cli: {
    id: "codex",
    displayName: "Codex",
    globalDirs: (_env, home) => [join(home, ".agents", "skills")],
    projectDirs: [".agents/skills"],
  },
  cursor: {
    id: "cursor",
    displayName: "Cursor",
    globalDirs: (_env, home) => [join(home, ".cursor", "skills")],
    projectDirs: [".agents/skills"],
  },
  gemini_cli: {
    id: "gemini-cli",
    displayName: "Gemini CLI",
    globalDirs: (_env, home) => [join(home, ".gemini", "skills")],
    projectDirs: [".agents/skills"],
  },
  open_code: {
    id: "opencode",
    displayName: "OpenCode",
    globalDirs: (env, home) => [
      join(env.XDG_CONFIG_HOME?.trim() || join(home, ".config"), "opencode", "skills"),
    ],
    projectDirs: [".agents/skills"],
  },
  cline: {
    id: "cline",
    displayName: "Cline",
    globalDirs: (_env, home) => [join(home, ".agents", "skills")],
    projectDirs: [".agents/skills"],
  },
};

/** The agent running this command, when init knows where it reads skills from. */
export function detectSkillsHost(env: EnvLike): SkillsHost | undefined {
  return HOSTS[detectAiAgent(env)];
}

export type SkillSource = { kind: "plugin"; plugin: string } | { kind: "folder"; path: string };

export interface ExistingSkills {
  host: SkillsHost;
  /** Requested skills the host already loads, with where each comes from. */
  present: { skill: string; source: SkillSource }[];
  /** Requested skills the host doesn't load yet, in request order. */
  missing: string[];
}

export interface DetectOptions {
  cwd: string;
  env?: EnvLike;
  home?: string;
}

/**
 * Splits `skills` into those the host agent already loads and those it's
 * missing. Returns `undefined` when the host agent isn't recognized, in which
 * case the caller installs everything as before.
 */
export async function findExistingSkills(
  skills: readonly string[],
  { cwd, env = process.env, home = homedir() }: DetectOptions,
): Promise<ExistingSkills | undefined> {
  const host = detectSkillsHost(env);
  if (!host) return undefined;

  const sources: { source: SkillSource; dir: string }[] = [];
  if (host.claudePlugins) {
    for (const { plugin, skillsDir } of await enabledClaudePlugins(cwd, env, home)) {
      sources.push({ source: { kind: "plugin", plugin }, dir: skillsDir });
    }
  }
  for (const dir of host.globalDirs(env, home)) {
    sources.push({ source: { kind: "folder", path: tildify(dir, home) }, dir });
  }
  for (const dir of host.projectDirs) {
    sources.push({ source: { kind: "folder", path: dir }, dir: join(cwd, dir) });
  }

  const present: ExistingSkills["present"] = [];
  const missing: string[] = [];
  for (const skill of skills) {
    const hit = sources.find(({ dir }) => existsSync(join(dir, skill, "SKILL.md")));
    if (hit) present.push({ skill, source: hit.source });
    else missing.push(skill);
  }

  log.debug(
    `skills: ${host.id} already has ${present.length}/${skills.length} (missing: ${missing.join(", ") || "none"})`,
  );
  return { host, present, missing };
}

interface PluginInstall {
  scope?: unknown;
  installPath?: unknown;
  projectPath?: unknown;
}

/**
 * Plugins Claude Code loads in `cwd`: installed for the user, or for a project
 * `cwd` is inside, and enabled in the settings Claude Code reads there.
 */
async function enabledClaudePlugins(
  cwd: string,
  env: EnvLike,
  home: string,
): Promise<{ plugin: string; skillsDir: string }[]> {
  const configDir = claudeConfigDir(env, home);
  const registryPath = join(configDir, "plugins", "installed_plugins.json");
  const registry = await readJson(registryPath);
  const plugins = isRecord(registry) && isRecord(registry.plugins) ? registry.plugins : undefined;
  if (!plugins) return [];

  // Most specific first: local overrides project overrides user.
  const settings = await Promise.all(
    [
      join(cwd, ".claude", "settings.local.json"),
      join(cwd, ".claude", "settings.json"),
      join(configDir, "settings.json"),
    ].map(readJson),
  );
  const isEnabled = (plugin: string): boolean => {
    for (const file of settings) {
      const value =
        isRecord(file) && isRecord(file.enabledPlugins) ? file.enabledPlugins[plugin] : undefined;
      if (typeof value === "boolean") return value;
    }
    return false;
  };

  const found: { plugin: string; skillsDir: string }[] = [];
  for (const [plugin, installs] of Object.entries(plugins)) {
    if (!Array.isArray(installs) || !isEnabled(plugin)) continue;
    for (const install of installs as PluginInstall[]) {
      if (typeof install?.installPath !== "string" || !appliesTo(install, cwd)) continue;
      found.push({ plugin, skillsDir: join(install.installPath, "skills") });
    }
  }
  log.debug(`skills: ${found.length} enabled Claude Code plugin install(s) in ${registryPath}`);
  return found;
}

function appliesTo(install: PluginInstall, cwd: string): boolean {
  if (install.scope === "user") return true;
  if (
    (install.scope === "project" || install.scope === "local") &&
    typeof install.projectPath === "string"
  ) {
    const rel = relative(resolve(install.projectPath), resolve(cwd));
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  }
  return false;
}

function tildify(path: string, home: string): string {
  return path.startsWith(home + sep) ? `~${path.slice(home.length)}` : path;
}

async function readJson(path: string): Promise<unknown> {
  try {
    return await Bun.file(path).json();
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Human-readable "where from" for a skill source, for status lines. */
export function describeSkillSource(source: SkillSource): string {
  return source.kind === "plugin" ? `the \`${source.plugin}\` plugin` : `\`${source.path}\``;
}
