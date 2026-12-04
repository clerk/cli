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

import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { Effect, FileSystem, Option, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { optionalEnv } from "../../lib/environment.ts";
import { Log } from "../../lib/log.ts";
import { AI_AGENT_ENV_VARS, detectAiAgent, type EnvLike } from "../../startup/env-signals.ts";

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

/** What detection needs from the process running it: a spawner and a file system. */
type DetectServices = FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner | Log;

export interface DetectOptions {
  readonly cwd: string;
  /** The variables detection reads; defaults to {@link DETECT_ENV_VARS} read through `Config`. */
  readonly env?: EnvLike;
  readonly home?: string;
  /**
   * When the Claude Code session running init started, in ms since the epoch,
   * or `undefined` when unknown. Defaults to the start of the `CLAUDE_PID`
   * process, which Claude Code sets for the commands it runs.
   */
  readonly claudeSessionStart?: (
    env: EnvLike,
  ) => Effect.Effect<number | undefined, never, DetectServices>;
  /**
   * The folder the Claude Code session running init started in, or
   * `undefined` when unknown. Claude Code reads project plugins, settings, and
   * skills from there, which may not be where init runs. Defaults to the
   * working directory of the `CLAUDE_PID` process.
   */
  readonly claudeSessionFolder?: (
    env: EnvLike,
  ) => Effect.Effect<string | undefined, never, DetectServices>;
}

/** Every variable detection reads: the agent signals and the folders they relocate. */
export const DETECT_ENV_VARS = [
  ...AI_AGENT_ENV_VARS,
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_PID",
  "XDG_CONFIG_HOME",
] as const;

const readDetectEnv = Effect.gen(function* () {
  const env: EnvLike = {};
  for (const name of DETECT_ENV_VARS) env[name] = Option.getOrUndefined(yield* optionalEnv(name));
  return env;
});

/**
 * Splits `skills` into those the host agent already loads and those it's
 * missing. `None` when the host agent isn't recognized, in which case the
 * caller installs everything as before.
 */
export const findExistingSkills = Effect.fn("init.findExistingSkills")(function* (
  skills: readonly string[],
  options: DetectOptions,
) {
  const {
    cwd,
    home = homedir(),
    claudeSessionStart = claudeSessionStartFromPid,
    claudeSessionFolder = claudeSessionFolderFromPid,
  } = options;
  const env = options.env ?? (yield* readDetectEnv);
  const fs = yield* FileSystem.FileSystem;
  const log = yield* Log;
  const host = detectSkillsHost(env);
  if (!host) return Option.none<ExistingSkills>();

  // Claude Code reads project plugins, settings, and skills from the folder
  // its session started in, which may not be where init runs. When that
  // folder can't be read, none of them count.
  const projectRoot = host.claudePlugins ? yield* claudeSessionFolder(env) : cwd;

  const sources: { source: SkillSource; dir: string }[] = [];
  if (host.claudePlugins && projectRoot) {
    const sessionStart = yield* claudeSessionStart(env);
    for (const { plugin, skillsDir } of yield* enabledClaudePlugins(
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

  const exists = (path: string) => fs.exists(path).pipe(Effect.orElseSucceed(() => false));
  const present: ExistingSkills["present"] = [];
  const missing: string[] = [];
  for (const skill of skills) {
    const hit = yield* Effect.findFirst(sources, ({ dir }) => exists(join(dir, skill, "SKILL.md")));
    if (Option.isSome(hit)) present.push({ skill, source: hit.value.source });
    else missing.push(skill);
  }

  yield* log.debug(
    `skills: ${host.id} already has ${present.length}/${skills.length} (missing: ${missing.join(", ") || "none"})`,
  );
  return Option.some<ExistingSkills>({ host, present, missing });
});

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
const enabledClaudePlugins = Effect.fnUntraced(function* (
  cwd: string,
  env: EnvLike,
  home: string,
  sessionStart: number | undefined,
) {
  const log = yield* Log;
  const configDir = claudeConfigDir(env, home);
  const registryPath = join(configDir, "plugins", "installed_plugins.json");
  const registry = yield* readJson(registryPath);
  const plugins = isRecord(registry) && isRecord(registry.plugins) ? registry.plugins : undefined;
  if (!plugins) return [];

  // Most specific first: local overrides project overrides user.
  const settingsPaths = [
    join(cwd, ".claude", "settings.local.json"),
    join(cwd, ".claude", "settings.json"),
    join(configDir, "settings.json"),
  ];
  const settings = yield* Effect.forEach(settingsPaths, readJson);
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
    const changed = yield* Effect.findFirst(settingsPaths.slice(0, decidedBy + 1), (path) =>
      changedSince(path, sessionStart),
    );
    if (Option.isSome(changed)) {
      yield* log.debug(
        `skills: ${changed.value} changed after this session started, so ${plugin} may not be loaded`,
      );
      continue;
    }
    for (const install of installs as PluginInstall[]) {
      if (typeof install?.installPath !== "string" || !appliesTo(install, cwd)) continue;
      if (!loadedBy(install, sessionStart)) {
        yield* log.debug(
          `skills: ${plugin} was installed after this session started, so it isn't loaded yet`,
        );
        continue;
      }
      found.push({ plugin, skillsDir: join(install.installPath, "skills") });
    }
  }
  yield* log.debug(
    `skills: ${found.length} enabled Claude Code plugin install(s) in ${registryPath}`,
  );
  return found;
});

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
const changedSince = Effect.fnUntraced(function* (path: string, sessionStart: number | undefined) {
  if (sessionStart === undefined) return true;
  const fs = yield* FileSystem.FileSystem;
  for (const candidate of [path, dirname(path)]) {
    const info = yield* Effect.option(fs.stat(candidate));
    // Missing: fall back to its folder, then to unchanged. A file system that
    // can't say when it changed can't prove it didn't.
    if (Option.isSome(info)) {
      return Option.match(info.value.mtime, {
        onNone: () => true,
        onSome: (mtime) => mtime.getTime() > sessionStart,
      });
    }
  }
  return false;
});

/** Whether a session that started at `sessionStart` loaded this install. */
function loadedBy(install: PluginInstall, sessionStart: number | undefined): boolean {
  if (sessionStart === undefined || typeof install.installedAt !== "string") return false;
  const installedAt = Date.parse(install.installedAt);
  return Number.isFinite(installedAt) && installedAt <= sessionStart;
}

/** The output of a short-lived command, or `None` when it can't run or exits non-zero. */
const commandOutput = (command: string, args: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const handle = yield* spawner.spawn(ChildProcess.make(command, args, { stderr: "ignore" }));
      const [stdout, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(handle.stdout)), handle.exitCode],
        { concurrency: "unbounded" },
      );
      return exitCode === 0 ? Option.some(stdout) : Option.none<string>();
    }),
  ).pipe(
    Effect.timeoutOption("5 seconds"),
    Effect.map(Option.flatten),
    Effect.orElseSucceed(() => Option.none<string>()),
  );

const claudePid = (env: EnvLike) => {
  const pid = env.CLAUDE_PID?.trim();
  return pid && /^\d+$/.test(pid) ? pid : undefined;
};

/**
 * Start of the Claude Code process from `CLAUDE_PID`, using `ps` elapsed time
 * (`[[dd-]hh:]mm:ss` on macOS and Linux). `undefined` when there's no PID or
 * `ps` can't report it, for example on Windows.
 */
export const claudeSessionStartFromPid = Effect.fnUntraced(function* (env: EnvLike) {
  const pid = claudePid(env);
  if (!pid) return undefined;
  // Read the clock first, so the estimate errs earlier, never later.
  const sampledAt = Date.now();
  const output = yield* commandOutput("ps", ["-o", "etime=", "-p", pid]);
  if (Option.isNone(output)) return undefined;
  const elapsed = parseElapsed(output.value.trim());
  return elapsed === undefined ? undefined : sampledAt - elapsed;
});

/**
 * Working directory of the Claude Code process from `CLAUDE_PID`, which is the
 * folder its session started in. Reads `/proc` on Linux and `lsof` elsewhere.
 * `undefined` when there's no PID or neither can report it, for example on
 * Windows.
 */
export const claudeSessionFolderFromPid = Effect.fnUntraced(function* (env: EnvLike) {
  const pid = claudePid(env);
  if (!pid) return undefined;
  const fs = yield* FileSystem.FileSystem;
  const proc = yield* Effect.option(fs.realPath(`/proc/${pid}/cwd`));
  if (Option.isSome(proc)) return proc.value;
  // No /proc: fall back to lsof.
  const output = yield* commandOutput("lsof", ["-a", "-p", pid, "-d", "cwd", "-Fn"]);
  if (Option.isNone(output)) return undefined;
  const line = output.value.split("\n").find((l) => l.startsWith("n/"));
  return line?.slice(1);
});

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

const JsonValue = Schema.fromJsonString(Schema.Unknown);

/** The parsed JSON at `path`, or `undefined` when it's missing or unreadable. */
const readJson = (path: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* Schema.decodeUnknownEffect(JsonValue)(yield* fs.readFileString(path));
  }).pipe(Effect.orElseSucceed((): unknown => undefined));

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Human-readable "where from" for a skill source, for status lines. */
export function describeSkillSource(source: SkillSource): string {
  return source.kind === "plugin" ? `the \`${source.plugin}\` plugin` : `\`${source.path}\``;
}
