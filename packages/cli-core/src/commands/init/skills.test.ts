import { afterEach, describe, expect, test } from "bun:test";
import { Effect, Exit, Option } from "effect";
import { _resetMode } from "../../startup/mode.ts";
import { runCommandEffect } from "../../test/lib/command.ts";
import { fakePlatform, type SpawnedCommand } from "../../test/lib/platform.ts";
import { useCaptureLog } from "../../test/lib/stubs.ts";
import {
  formatExistingSkillsMessage,
  formatSkillsPromptMessage,
  getFrameworkSkills,
  installSkills,
  resolveUpstreamSkills,
  skillsToInstall,
} from "./skills.ts";
import { detectSkillsHost, type ExistingSkills, type SkillSource } from "./skills-detect.ts";

const DEFAULTS = [
  "clerk-cli",
  "clerk-setup",
  "clerk-custom-ui",
  "clerk-backend-api",
  "clerk-orgs",
  "clerk-testing",
  "clerk-webhooks",
];

describe("resolveUpstreamSkills", () => {
  test("returns the 7 defaults when no framework is detected", () => {
    expect(resolveUpstreamSkills(undefined)).toEqual(DEFAULTS);
  });

  test("appends the framework skill for a known dep", () => {
    expect(resolveUpstreamSkills("next")).toEqual([...DEFAULTS, "clerk-nextjs-patterns"]);
  });

  test("appends the clerk-expo skill for expo", () => {
    expect(resolveUpstreamSkills("expo")).toEqual([...DEFAULTS, "clerk-expo"]);
  });

  test("returns just the defaults for express (clerk-backend-api is already a default)", () => {
    expect(resolveUpstreamSkills("express")).toEqual(DEFAULTS);
  });

  test("returns just the defaults for fastify (clerk-backend-api is already a default)", () => {
    expect(resolveUpstreamSkills("fastify")).toEqual(DEFAULTS);
  });

  test("returns just the defaults for an unknown framework dep", () => {
    expect(resolveUpstreamSkills("svelte")).toEqual(DEFAULTS);
  });
});

describe("formatSkillsPromptMessage", () => {
  test("summarizes without framework skills", () => {
    expect(formatSkillsPromptMessage([])).toBe(
      "Install agent skills? (clerk-cli + core + features)",
    );
  });

  test("strips the clerk- prefix from the framework skill", () => {
    expect(formatSkillsPromptMessage(["clerk-nextjs-patterns"])).toBe(
      "Install agent skills? (clerk-cli + core + features + nextjs-patterns)",
    );
  });

  test("lists every framework skill when a dep maps to more than one", () => {
    expect(formatSkillsPromptMessage(["clerk-first", "clerk-second"])).toBe(
      "Install agent skills? (clerk-cli + core + features + first + second)",
    );
  });

  test("lists only expo for an expo project", () => {
    expect(formatSkillsPromptMessage(getFrameworkSkills("expo"))).toBe(
      "Install agent skills? (clerk-cli + core + features + expo)",
    );
  });
});

describe("skillsToInstall", () => {
  test("installs everything when the agent wasn't checked", () => {
    expect(skillsToInstall(DEFAULTS, Option.none())).toEqual(DEFAULTS);
  });

  test("installs only what the agent is missing", () => {
    expect(skillsToInstall(DEFAULTS, existing(["clerk-cli"], ["clerk-setup"]))).toEqual([
      "clerk-setup",
    ]);
  });
});

describe("formatExistingSkillsMessage", () => {
  test.each([
    ["wasn't checked", Option.none<ExistingSkills>()],
    ["has none of the skills", existing([], DEFAULTS)],
  ])("says nothing when the agent %s", (_, skills) => {
    expect(formatExistingSkillsMessage(skills)).toStrictEqual(Option.none());
  });

  test("names the plugin when it covers every skill", () => {
    expect(formatExistingSkillsMessage(existing(DEFAULTS, []))).toStrictEqual(
      Option.some(
        "Skipping agent skills: Claude Code already has all 7 Clerk skills (from the `clerk@clerk-skills` plugin).",
      ),
    );
  });

  test("lists what's missing when the agent has some", () => {
    const partial = existing(["clerk-cli"], ["clerk-setup"], {
      kind: "folder",
      path: ".claude/skills",
    });
    expect(formatExistingSkillsMessage(partial)).toStrictEqual(
      Option.some(
        "Claude Code already has 1 of 2 Clerk skills (from `.claude/skills`). Missing: clerk-setup.",
      ),
    );
  });
});

describe("installSkills", () => {
  useCaptureLog();
  const HOME = "/home/dev";
  const NPX = "/usr/bin/npx";

  afterEach(() => _resetMode());

  const claudeSkills = (skills: readonly string[]) =>
    Object.fromEntries(
      skills.map((skill) => [
        `${HOME}/.claude/skills/${skill}/SKILL.md`,
        `---\nname: ${skill}\n---\n`,
      ]),
    );

  /**
   * Run `installSkills` for a Next.js project in agent mode, with `npx` on PATH, the given
   * skills in Claude Code's global folder, and `skills add` exiting `exitCode`.
   */
  async function install(
    skills: readonly string[],
    { env = { CLAUDECODE: "1" } as Record<string, string>, exitCode = 0 } = {},
  ) {
    const platform = fakePlatform({
      env: { ...env, PATH: "/usr/bin" },
      files: { ...claudeSkills(skills), [NPX]: "" },
      executables: [NPX],
      spawn: (command: SpawnedCommand) =>
        command.args.includes("skills") ? { exitCode } : undefined,
    });
    const exit = await runCommandEffect(
      installSkills("/project", "next", "npm", true, {
        home: HOME,
        claudeSessionFolder: () => Effect.succeed("/project"),
      }),
      platform.layer,
      "agent",
    );
    if (!Exit.isSuccess(exit)) throw new Error(`expected success, got ${String(exit.cause)}`);
    const adds = platform.spawned.filter((command) => command.args.includes("skills"));
    return { result: exit.value, adds };
  }

  test("skips the install when the agent already has every skill", async () => {
    const { result, adds } = await install([...DEFAULTS, "clerk-nextjs-patterns"]);
    expect(result.outcome).toBe("already-present");
    expect(result.agent).toBe("claude-code");
    expect(result.alreadyPresent).toHaveLength(8);
    expect(adds).toEqual([]);
  });

  test("installs only the missing skills", async () => {
    const { result, adds } = await install(DEFAULTS);
    expect(result).toMatchObject({ outcome: "installed", installed: ["clerk-nextjs-patterns"] });
    expect(adds).toHaveLength(1);
    expect(adds[0]?.args.filter((arg) => arg.startsWith("clerk-"))).toEqual([
      "clerk-nextjs-patterns",
    ]);
  });

  test("installs everything when the agent isn't recognized", async () => {
    const { result } = await install(DEFAULTS, { env: {} });
    expect(result.agent).toBeUndefined();
    expect(result.installed).toEqual([...DEFAULTS, "clerk-nextjs-patterns"]);
  });

  test("reports a failed install", async () => {
    const { result } = await install([], { exitCode: 1 });
    expect(result.outcome).toBe("failed");
  });
});

function existing(
  present: readonly string[],
  missing: readonly string[],
  source: SkillSource = { kind: "plugin", plugin: "clerk@clerk-skills" },
): Option.Option<ExistingSkills> {
  return Option.some({
    host: detectSkillsHost({ CLAUDECODE: "1" })!,
    present: present.map((skill) => ({ skill, source })),
    missing: [...missing],
  });
}
