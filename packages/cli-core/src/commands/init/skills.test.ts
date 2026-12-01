import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as skillsLib from "../../lib/skills.ts";
import { _resetMode, setMode } from "../../mode.ts";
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
    expect(skillsToInstall(DEFAULTS, undefined)).toEqual(DEFAULTS);
  });

  test("installs only what the agent is missing", () => {
    expect(skillsToInstall(DEFAULTS, existing(["clerk-cli"], ["clerk-setup"]))).toEqual([
      "clerk-setup",
    ]);
  });
});

describe("formatExistingSkillsMessage", () => {
  test("says nothing when the agent has none of the skills or wasn't checked", () => {
    expect(formatExistingSkillsMessage(undefined)).toBeUndefined();
    expect(formatExistingSkillsMessage(existing([], DEFAULTS))).toBeUndefined();
  });

  test("names the plugin when it covers every skill", () => {
    expect(formatExistingSkillsMessage(existing(DEFAULTS, []))).toBe(
      "Skipping agent skills: Claude Code already has all 7 Clerk skills (from the `clerk@clerk-skills` plugin).",
    );
  });

  test("lists what's left to install when the agent has some", () => {
    const partial = existing(["clerk-cli"], ["clerk-setup"], {
      kind: "folder",
      path: ".claude/skills",
    });
    expect(formatExistingSkillsMessage(partial)).toBe(
      "Claude Code already has 1 of 2 Clerk skills (from `.claude/skills`). Installing the rest: clerk-setup.",
    );
  });
});

describe("installSkills", () => {
  useCaptureLog();
  let root: string;
  let runSkillsAdd: ReturnType<typeof spyOn>;
  let resolveSkillsRunner: ReturnType<typeof spyOn>;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "clerk-install-skills-"));
    setMode("agent");
    runSkillsAdd = spyOn(skillsLib, "runSkillsAdd").mockResolvedValue(true);
    resolveSkillsRunner = spyOn(skillsLib, "resolveSkillsRunner").mockResolvedValue({
      id: "npx",
      display: "npx",
    } as never);
  });

  afterEach(async () => {
    runSkillsAdd.mockRestore();
    resolveSkillsRunner.mockRestore();
    _resetMode();
    await rm(root, { recursive: true, force: true });
  });

  async function giveClaudeSkills(skills: readonly string[]): Promise<void> {
    for (const skill of skills) {
      await Bun.write(
        join(root, ".claude", "skills", skill, "SKILL.md"),
        `---\nname: ${skill}\n---\n`,
      );
    }
  }

  const install = () =>
    installSkills(root, "next", "npm", true, { env: { CLAUDECODE: "1" }, home: root });

  test("skips the install when the agent already has every skill", async () => {
    await giveClaudeSkills([...DEFAULTS, "clerk-nextjs-patterns"]);
    const result = await install();
    expect(result.outcome).toBe("already-present");
    expect(result.agent).toBe("claude-code");
    expect(result.alreadyPresent).toHaveLength(8);
    expect(runSkillsAdd).not.toHaveBeenCalled();
    expect(resolveSkillsRunner).not.toHaveBeenCalled();
  });

  test("installs only the missing skills", async () => {
    await giveClaudeSkills(DEFAULTS);
    const result = await install();
    expect(result).toMatchObject({ outcome: "installed", installed: ["clerk-nextjs-patterns"] });
    expect(runSkillsAdd.mock.calls[0]?.[3]).toEqual(["clerk-nextjs-patterns"]);
  });

  test("installs everything when the agent isn't recognized", async () => {
    await giveClaudeSkills(DEFAULTS);
    const result = await installSkills(root, "next", "npm", true, { env: {}, home: root });
    expect(result.agent).toBeUndefined();
    expect(result.installed).toEqual([...DEFAULTS, "clerk-nextjs-patterns"]);
  });

  test("reports a failed install", async () => {
    runSkillsAdd.mockResolvedValue(false);
    expect((await install()).outcome).toBe("failed");
  });
});

function existing(
  present: readonly string[],
  missing: readonly string[],
  source: SkillSource = { kind: "plugin", plugin: "clerk@clerk-skills" },
): ExistingSkills {
  return {
    host: detectSkillsHost({ CLAUDECODE: "1" })!,
    present: present.map((skill) => ({ skill, source })),
    missing: [...missing],
  };
}
