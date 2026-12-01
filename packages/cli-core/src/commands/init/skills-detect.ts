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
 * Claude Code loads plugins only when a session starts, so a plugin installed
 * after the session running init started doesn't count yet: init installs the
 * standalone skills, which Claude Code picks up mid-session.
 *
 * Anything uncertain counts as missing: an unrecognized host agent, an
 * unreadable registry, a plugin whose enabled state isn't recorded, a session
 * start or install time init can't read. A duplicate skill is a smaller
 * problem than an agent without one.
 */

import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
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
  /**
   * When the Claude Code session running init started, in ms since the epoch,
   * or `undefined` when unknown. Defaults to the start of the `CLAUDE_PID`
   * process, which Claude Code sets for the commands it runs.
   */
  claudeSessionStart?: (env: EnvLike) => number | undefined;
  /**
   * The folder the Claude Code session running init started in, or
   * `undefined` when unknown. Claude Code reads project plugins, settings, and
   * skills from there, which may not be where init runs. Defaults to the
   * working directory of the `CLAUDE_PID` process.
   */
  claudeSessionFolder?: (env: EnvLike) => string | undefined;
}

/**
 * Splits `skills` into those the host agent already loads and those it's
 * missing. Returns `undefined` when the host agent isn't recognized, in which
 * case the caller installs everything as before.
 */
export async function findExistingSkills(
  skills: readonly string[],
  {
    cwd,
    env = process.env,
    home = homedir(),
    claudeSessionStart = claudeSessionStartFromPid,
    claudeSessionFolder = claudeSessionFolderFromPid,
  }: DetectOptions,
): Promise<ExistingSkills | undefined> {
  const host = detectSkillsHost(env);
  if (!host) return undefined;

  // Claude Code reads project plugins, settings, and skills from the folder
  // its session started in, which may not be where init runs. When that
  // folder can't be read, none of them count.
  const projectRoot = host.claudePlugins ? claudeSessionFolder(env) : cwd;

  const sources: { source: SkillSource; dir: string }[] = [];
  if (host.claudePlugins && projectRoot) {
    const sessionStart = claudeSessionStart(env);
    for (const { plugin, skillsDir } of await enabledClaudePlugins(
      projectRoot,
      env,
      home,
      sessionStart,
    )) {
      sources.push({ source: { kind: "plugin", plugin }, dir: skillsDir });
    }
  }
  for (const dir of host.globalDirs(env, home)) {
    sources.push({ source: { kind: "folder", path: tildify(dir, home) }, dir });
  }
  if (projectRoot) {
    for (const dir of host.projectDirs) {
      sources.push({ source: { kind: "folder", path: dir }, dir: join(projectRoot, dir) });
    }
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
  installedAt?: unknown;
}

/**
 * Plugins Claude Code has loaded in a session started in `cwd`: installed for
 * the user or for the project in `cwd`, enabled in the settings Claude Code
 * reads there, and installed and enabled before the session started.
 */
async function enabledClaudePlugins(
  cwd: string,
  env: EnvLike,
  home: string,
  sessionStart: number | undefined,
): Promise<{ plugin: string; skillsDir: string }[]> {
  const configDir = claudeConfigDir(env, home);
  const registryPath = join(configDir, "plugins", "installed_plugins.json");
  const registry = await readJson(registryPath);
  const plugins = isRecord(registry) && isRecord(registry.plugins) ? registry.plugins : undefined;
  if (!plugins) return [];

  // Most specific first: local overrides project overrides user.
  const settingsPaths = [
    join(cwd, ".claude", "settings.local.json"),
    join(cwd, ".claude", "settings.json"),
    join(configDir, "settings.json"),
  ];
  const settings = await Promise.all(settingsPaths.map(readJson));
  /** Index of the settings file that enables `plugin`, or -1 when none does. */
  const enabledBy = (plugin: string): number => {
    for (const [i, file] of settings.entries()) {
      const value =
        isRecord(file) && isRecord(file.enabledPlugins) ? file.enabledPlugins[plugin] : undefined;
      if (typeof value === "boolean") return value ? i : -1;
    }
    return -1;
  };

  const found: { plugin: string; skillsDir: string }[] = [];
  for (const [plugin, installs] of Object.entries(plugins)) {
    const decidedBy = enabledBy(plugin);
    if (!Array.isArray(installs) || decidedBy === -1) continue;
    // Claude Code reads enabledPlugins at session start too, so a plugin
    // enabled mid-session isn't loaded yet. A change since the session started
    // to the file that enables it, or to a more specific one that may have
    // dropped a disable, means it can't be proven loaded.
    const changed = settingsPaths
      .slice(0, decidedBy + 1)
      .find((path) => changedSince(path, sessionStart));
    if (changed) {
      log.debug(
        `skills: ${changed} changed after this session started, so ${plugin} may not be loaded`,
      );
      continue;
    }
    for (const install of installs as PluginInstall[]) {
      if (typeof install?.installPath !== "string" || !appliesTo(install, cwd)) continue;
      if (!loadedBy(install, sessionStart)) {
        log.debug(
          `skills: ${plugin} was installed after this session started, so it isn't loaded yet`,
        );
        continue;
      }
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
    // Claude Code loads a project plugin only when started in that folder, not a subfolder.
    return resolve(install.projectPath) === resolve(cwd);
  }
  return false;
}

/**
 * Whether `path` changed after `sessionStart`, or the start is unknown. A
 * missing file counts as changed when its folder did, since deleting it then
 * may have dropped an override Claude Code read at session start.
 */
function changedSince(path: string, sessionStart: number | undefined): boolean {
  if (sessionStart === undefined) return true;
  for (const candidate of [path, dirname(path)]) {
    try {
      return statSync(candidate).mtimeMs > sessionStart;
    } catch {
      // Missing: fall back to its folder, then to unchanged.
    }
  }
  return false;
}

/** Whether a session that started at `sessionStart` loaded this install. */
function loadedBy(install: PluginInstall, sessionStart: number | undefined): boolean {
  if (sessionStart === undefined || typeof install.installedAt !== "string") return false;
  const installedAt = Date.parse(install.installedAt);
  return Number.isFinite(installedAt) && installedAt <= sessionStart;
}

/**
 * Start of the Claude Code process from `CLAUDE_PID`, using `ps` elapsed time
 * (`[[dd-]hh:]mm:ss` on macOS and Linux). `undefined` when there's no PID or
 * `ps` can't report it, for example on Windows.
 */
export function claudeSessionStartFromPid(env: EnvLike): number | undefined {
  const pid = env.CLAUDE_PID?.trim();
  if (!pid || !/^\d+$/.test(pid)) return undefined;
  try {
    // Read the clock first, so the estimate errs earlier, never later.
    const sampledAt = Date.now();
    const proc = Bun.spawnSync(["ps", "-o", "etime=", "-p", pid], { stderr: "ignore" });
    if (proc.exitCode !== 0) return undefined;
    const elapsed = parseElapsed(proc.stdout.toString().trim());
    return elapsed === undefined ? undefined : sampledAt - elapsed;
  } catch {
    return undefined;
  }
}

/**
 * Working directory of the Claude Code process from `CLAUDE_PID`, which is the
 * folder its session started in. Reads `/proc` on Linux and `lsof` elsewhere.
 * `undefined` when there's no PID or neither can report it, for example on
 * Windows.
 */
export function claudeSessionFolderFromPid(env: EnvLike): string | undefined {
  const pid = env.CLAUDE_PID?.trim();
  if (!pid || !/^\d+$/.test(pid)) return undefined;
  try {
    return realpathSync(`/proc/${pid}/cwd`);
  } catch {
    // No /proc: fall back to lsof.
  }
  try {
    const proc = Bun.spawnSync(["lsof", "-a", "-p", pid, "-d", "cwd", "-Fn"], {
      stderr: "ignore",
    });
    if (proc.exitCode !== 0) return undefined;
    const line = proc.stdout
      .toString()
      .split("\n")
      .find((l) => l.startsWith("n/"));
    return line?.slice(1);
  } catch {
    return undefined;
  }
}

/** `[[dd-]hh:]mm:ss` to milliseconds, rounded up a second so a same-second install still counts as later. */
export function parseElapsed(text: string): number | undefined {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(text);
  if (!match) return undefined;
  const [, days = "0", hours = "0", minutes, seconds] = match;
  const total = ((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(seconds);
  return (total + 1) * 1000;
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
