import { mkdir, mkdtemp, rm, symlink, utimes } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import * as BunPath from "@effect/platform-bun/BunPath";
import { Effect, Layer, Option } from "effect";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { Log } from "../../lib/log.ts";
import { captureLog } from "../../test/lib/effect.ts";
import {
  claudeSessionFolderFromPid,
  claudeSessionStartFromPid,
  type DetectOptions,
  detectSkillsHost,
  findExistingSkills,
  parseElapsed,
} from "./skills-detect.ts";

// Detection reads real folders and runs `ps`/`lsof`: what's on disk is the behaviour under test.
const live = Layer.mergeAll(
  BunFileSystem.layer,
  BunChildProcessSpawner.layer.pipe(
    Layer.provide(Layer.mergeAll(BunFileSystem.layer, BunPath.layer)),
  ),
  Log.layer,
);
const run = async <A>(effect: Effect.Effect<A, never, Layer.Success<typeof live>>): Promise<A> =>
  Effect.runPromise(Effect.scoped(Effect.andThen(captureLog, effect)).pipe(Effect.provide(live)));
const detect = async (skills: readonly string[], options: DetectOptions) =>
  Option.getOrUndefined(await run(findExistingSkills(skills, options)));

const SKILLS = ["clerk-cli", "clerk-setup", "clerk-nextjs-patterns"];
const CLAUDE = { CLAUDECODE: "1" };
const PLUGIN = "clerk@clerk-skills";
const INSTALLED_AT = "2026-11-01T12:00:00.000Z";
const SESSION_START = Date.parse("2026-11-02T09:00:00.000Z");

describe("detectSkillsHost", () => {
  test.each([
    [{ CLAUDECODE: "1" }, "claude-code"],
    [{ CODEX_THREAD_ID: "t" }, "codex"],
    [{ CURSOR_AGENT: "1" }, "cursor"],
    [{ GEMINI_CLI: "1" }, "gemini-cli"],
    [{ OPENCODE: "1" }, "opencode"],
    [{ CLINE_ACTIVE: "true" }, "cline"],
  ])("recognizes %o as %s", (env, id) => {
    expect(detectSkillsHost(env)?.id).toBe(id);
  });

  test.each([[{}], [{ OPENCLAW_SHELL: "tui-local" }]])(
    "returns undefined for %o, which init doesn't know the skill folders of",
    (env) => {
      expect(detectSkillsHost(env)).toBeUndefined();
    },
  );
});

describe("findExistingSkills", () => {
  let root: string;
  let home: string;
  let cwd: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "clerk-skills-detect-"));
    home = join(root, "home");
    cwd = join(root, "project");
    await mkdir(cwd, { recursive: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function writeSkill(dir: string, name: string): Promise<void> {
    await Bun.write(join(dir, name, "SKILL.md"), `---\nname: ${name}\n---\n`);
  }

  /** Writes Claude Code settings as they were when the session started. */
  async function writeSettings(path: string, settings: unknown): Promise<void> {
    await Bun.write(path, JSON.stringify(settings));
    const before = new Date(SESSION_START - 60_000);
    await utimes(path, before, before);
  }

  async function installPlugin(
    skills: readonly string[],
    {
      configDir = join(home, ".claude"),
      enabled = true as boolean | undefined,
      install = {} as Record<string, unknown>,
    } = {},
  ): Promise<string> {
    const installPath = join(configDir, "plugins", "cache", "clerk-skills", "clerk", "1.0.0");
    for (const skill of skills) await writeSkill(join(installPath, "skills"), skill);
    await Bun.write(
      join(configDir, "plugins", "installed_plugins.json"),
      JSON.stringify({
        version: 2,
        plugins: {
          [PLUGIN]: [
            { scope: "user", installPath, version: "1.0.0", installedAt: INSTALLED_AT, ...install },
          ],
        },
      }),
    );
    if (enabled !== undefined) {
      await writeSettings(join(configDir, "settings.json"), {
        enabledPlugins: { [PLUGIN]: enabled },
      });
    }
    return installPath;
  }

  const find = (env: Record<string, string> = CLAUDE, sessionFolder: string | null = cwd) =>
    detect(SKILLS, {
      cwd,
      env,
      home,
      claudeSessionStart: () => Effect.succeed(SESSION_START),
      claudeSessionFolder: () => Effect.succeed(sessionFolder ?? undefined),
    });

  test("returns undefined when the agent running init isn't recognized", async () => {
    await writeSkill(join(home, ".claude", "skills"), "clerk-setup");
    expect(await find({})).toBeUndefined();
  });

  test("reports every skill missing when the agent has none", async () => {
    const result = await find();
    expect(result?.host.id).toBe("claude-code");
    expect(result?.present).toEqual([]);
    expect(result?.missing).toEqual(SKILLS);
  });

  test("finds skills from an enabled Claude Code plugin", async () => {
    await installPlugin(SKILLS);
    const result = await find();
    expect(result?.missing).toEqual([]);
    expect(result?.present.map((p) => p.source)).toEqual(
      SKILLS.map(() => ({ kind: "plugin", plugin: PLUGIN })),
    );
  });

  test("installs what an older plugin version doesn't ship", async () => {
    await installPlugin(["clerk-cli", "clerk-setup"]);
    expect((await find())?.missing).toEqual(["clerk-nextjs-patterns"]);
  });

  test("ignores a plugin that's disabled or whose enabled state isn't recorded", async () => {
    await installPlugin(SKILLS, { enabled: false });
    expect((await find())?.missing).toEqual(SKILLS);

    await installPlugin(SKILLS, { enabled: undefined });
    await rm(join(home, ".claude", "settings.json"));
    expect((await find())?.missing).toEqual(SKILLS);
  });

  test("lets project settings override the user's enabled plugins", async () => {
    await installPlugin(SKILLS);
    await writeSettings(join(cwd, ".claude", "settings.json"), {
      enabledPlugins: { [PLUGIN]: false },
    });
    expect((await find())?.missing).toEqual(SKILLS);

    await writeSettings(join(cwd, ".claude", "settings.local.json"), {
      enabledPlugins: { [PLUGIN]: true },
    });
    expect((await find())?.missing).toEqual([]);
  });

  test("counts a project-scoped plugin only in its project's own folder", async () => {
    await installPlugin(SKILLS, { install: { scope: "project", projectPath: cwd } });
    expect((await find())?.missing).toEqual([]);

    // Claude Code started in a subfolder doesn't load the parent project's plugin.
    await installPlugin(SKILLS, { install: { scope: "project", projectPath: root } });
    expect((await find())?.missing).toEqual(SKILLS);

    await installPlugin(SKILLS, {
      install: { scope: "project", projectPath: join(root, "other") },
    });
    expect((await find())?.missing).toEqual(SKILLS);

    await installPlugin(SKILLS, { install: { scope: "local" } });
    expect((await find())?.missing).toEqual(SKILLS);
  });

  test("reads the plugin registry from CLAUDE_CONFIG_DIR", async () => {
    const configDir = join(root, "claude-config");
    await installPlugin(SKILLS, { configDir });
    expect((await find({ ...CLAUDE, CLAUDE_CONFIG_DIR: configDir }))?.missing).toEqual([]);
    // Claude Code with the default config dir doesn't load it.
    expect((await find())?.missing).toEqual(SKILLS);
  });

  test("ignores a registry it can't read", async () => {
    await Bun.write(join(home, ".claude", "plugins", "installed_plugins.json"), "{not json");
    expect((await find())?.missing).toEqual(SKILLS);
  });

  test("finds skills an earlier install linked into the global skills folder", async () => {
    // `skills add -g` keeps the files in ~/.agents/skills and links them into ~/.claude/skills.
    await writeSkill(join(home, ".agents", "skills"), "clerk-cli");
    await mkdir(join(home, ".claude", "skills"), { recursive: true });
    await symlink(
      join(home, ".agents", "skills", "clerk-cli"),
      join(home, ".claude", "skills", "clerk-cli"),
    );

    const result = await find();
    expect(result?.present).toEqual([
      { skill: "clerk-cli", source: { kind: "folder", path: "~/.claude/skills" } },
    ]);
    expect(result?.missing).toEqual(["clerk-setup", "clerk-nextjs-patterns"]);
  });

  test("finds skills in the project's skills folder", async () => {
    for (const skill of SKILLS) await writeSkill(join(cwd, ".claude", "skills"), skill);
    const result = await find();
    expect(result?.missing).toEqual([]);
    expect(result?.present[0]?.source).toEqual({ kind: "folder", path: ".claude/skills" });
  });

  test("needs a SKILL.md, not only the folder", async () => {
    await mkdir(join(home, ".claude", "skills", "clerk-cli"), { recursive: true });
    expect((await find())?.missing).toEqual(SKILLS);
  });

  test("checks the folders of the agent that's running, not Claude Code's", async () => {
    await installPlugin(SKILLS);
    await writeSkill(join(home, ".claude", "skills"), "clerk-cli");
    await writeSkill(join(home, ".agents", "skills"), "clerk-setup");

    const result = await find({ CODEX_THREAD_ID: "t" });
    expect(result?.host.id).toBe("codex");
    expect(result?.present.map((p) => p.skill)).toEqual(["clerk-setup"]);
    expect(result?.missing).toEqual(["clerk-cli", "clerk-nextjs-patterns"]);
  });

  test("doesn't count a plugin installed after this session started, which Claude Code hasn't loaded", async () => {
    await installPlugin(SKILLS, { install: { installedAt: "2026-11-02T09:05:00.000Z" } });
    expect((await find())?.missing).toEqual(SKILLS);
  });

  test("doesn't count a plugin enabled in settings changed after this session started", async () => {
    await installPlugin(SKILLS);
    // Rewriting the file gives it a current mtime, after SESSION_START.
    await Bun.write(
      join(home, ".claude", "settings.json"),
      JSON.stringify({ enabledPlugins: { [PLUGIN]: true } }),
    );
    expect((await find())?.missing).toEqual(SKILLS);
  });

  test("doesn't count a plugin when a more specific settings file changed after this session started", async () => {
    await installPlugin(SKILLS);
    // The project disabled the plugin at session start, then dropped that entry mid-session.
    await Bun.write(join(cwd, ".claude", "settings.json"), JSON.stringify({}));
    expect((await find())?.missing).toEqual(SKILLS);
  });

  test("doesn't count a plugin when a more specific settings file was deleted after this session started", async () => {
    await installPlugin(SKILLS);
    // The project's settings file is gone, and its folder changed after the session started.
    await mkdir(join(cwd, ".claude"), { recursive: true });
    expect((await find())?.missing).toEqual(SKILLS);
  });

  test("checks project plugins and skills against the folder Claude Code started in", async () => {
    // Claude Code started in `other`, then ran init in `cwd`.
    const other = join(root, "other");
    await installPlugin(SKILLS, { install: { scope: "project", projectPath: cwd } });
    await writeSkill(join(cwd, ".claude", "skills"), "clerk-cli");
    expect((await find(CLAUDE, other))?.missing).toEqual(SKILLS);

    await installPlugin(SKILLS, { install: { scope: "project", projectPath: other } });
    expect((await find(CLAUDE, other))?.missing).toEqual([]);
  });

  test("reads project settings from the folder Claude Code started in", async () => {
    const other = join(root, "other");
    await installPlugin(SKILLS);
    await writeSettings(join(other, ".claude", "settings.json"), {
      enabledPlugins: { [PLUGIN]: false },
    });
    expect((await find(CLAUDE, other))?.missing).toEqual(SKILLS);
  });

  test("counts only global skills when the folder Claude Code started in is unknown", async () => {
    await installPlugin(SKILLS);
    await writeSkill(join(cwd, ".claude", "skills"), "clerk-cli");
    await writeSkill(join(home, ".claude", "skills"), "clerk-setup");
    const result = await find(CLAUDE, null);
    expect(result?.present.map((p) => p.skill)).toEqual(["clerk-setup"]);
    expect(result?.missing).toEqual(["clerk-cli", "clerk-nextjs-patterns"]);
  });

  test("doesn't count a plugin when the session start or install time is unknown", async () => {
    await installPlugin(SKILLS);
    const unknownStart = await detect(SKILLS, {
      cwd,
      env: CLAUDE,
      home,
      claudeSessionStart: () => Effect.succeed(undefined),
      claudeSessionFolder: () => Effect.succeed(cwd),
    });
    expect(unknownStart?.missing).toEqual(SKILLS);
    await installPlugin(SKILLS, { install: { installedAt: undefined } });
    expect((await find())?.missing).toEqual(SKILLS);
  });
});

describe("parseElapsed", () => {
  test.each([
    ["00:05", 6_000],
    ["01:02:03", (3723 + 1) * 1000],
    ["2-00:00:00", (172_800 + 1) * 1000],
  ])("reads %s", (text, ms) => {
    expect(parseElapsed(text)).toBe(ms);
  });

  test("rejects anything else", () => {
    expect(parseElapsed("")).toBeUndefined();
    expect(parseElapsed("soon")).toBeUndefined();
  });
});

describe("claudeSessionStartFromPid", () => {
  test("reads the start of the CLAUDE_PID process", async () => {
    const start = await run(claudeSessionStartFromPid({ CLAUDE_PID: String(process.pid) }));
    if (process.platform === "win32") return expect(start).toBeUndefined();
    expect(start).toBeLessThanOrEqual(Date.now());
    expect(start).toBeGreaterThan(Date.now() - 10 * 60_000);
  });

  test.each([
    [{}],
    [{ CLAUDE_PID: "" }],
    [{ CLAUDE_PID: "12; rm -rf /" }],
    [{ CLAUDE_PID: "999999999" }],
  ])("returns undefined for %o", async (env) => {
    expect(await run(claudeSessionStartFromPid(env))).toBeUndefined();
  });
});

describe("claudeSessionFolderFromPid", () => {
  test("reads the working directory of the CLAUDE_PID process", async () => {
    const folder = await run(claudeSessionFolderFromPid({ CLAUDE_PID: String(process.pid) }));
    if (process.platform === "win32") return expect(folder).toBeUndefined();
    expect(folder).toBe(realpathSync(process.cwd()));
  });

  test.each([[{}], [{ CLAUDE_PID: "not-a-pid" }]])("returns undefined for %o", async (env) => {
    expect(await run(claudeSessionFolderFromPid(env))).toBeUndefined();
  });
});
