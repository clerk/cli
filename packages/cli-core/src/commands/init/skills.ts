/**
 * Install Clerk agent skills after scaffolding.
 *
 * The upstream skills (`clerk-cli`, `clerk-setup`, `clerk-custom-ui`,
 * `clerk-backend-api`, `clerk-orgs`, `clerk-testing`, `clerk-webhooks`,
 * plus framework-specific skills when any match) ship from the
 * upstream `clerk/skills` repo and version independently of the CLI.
 *
 * The skills CLI itself handles agent auto-detection and scope selection:
 * in interactive mode we hand off entirely (no `--agent` / `-y`), so the
 * user gets the native picker. In non-interactive mode we pass `-y -g`
 * so it runs unattended with global scope and auto-detected agents.
 *
 * Before either, init checks which of the skills the agent running it already
 * loads (from the Clerk plugin or an earlier install, see `skills-detect.ts`)
 * and installs only the rest.
 */

import { isHuman } from "../../mode.js";
import { log } from "../../lib/log.js";
import { confirm } from "../../lib/prompts.js";
import { resolveSkillsRunner, runSkillsAdd } from "../../lib/skills.js";
import type { ProjectContext } from "./frameworks/types.js";
import {
  type DetectOptions,
  type ExistingSkills,
  describeSkillSource,
  findExistingSkills,
} from "./skills-detect.js";

/** Upstream skills from clerk/skills — installed on every project. */
const DEFAULT_UPSTREAM_SKILLS = [
  "clerk-cli",
  "clerk-setup",
  "clerk-custom-ui",
  "clerk-backend-api",
  "clerk-orgs",
  "clerk-testing",
  "clerk-webhooks",
];

// Express/Fastify have no entry — their skill is clerk-backend-api, which is a default.
const FRAMEWORK_SKILL_MAP: Record<string, readonly string[]> = {
  next: ["clerk-nextjs-patterns"],
  react: ["clerk-react-patterns"],
  "react-router": ["clerk-react-router-patterns"],
  vue: ["clerk-vue-patterns"],
  nuxt: ["clerk-nuxt-patterns"],
  astro: ["clerk-astro-patterns"],
  "@tanstack/react-start": ["clerk-tanstack-patterns"],
  // clerk-expo covers both setup and patterns; it absorbed clerk-expo-patterns upstream.
  expo: ["clerk-expo"],
};

// Guard against accidental overlap: Set.add() silently deduplicates, masking dead entries.
for (const [dep, skills] of Object.entries(FRAMEWORK_SKILL_MAP)) {
  for (const skill of skills) {
    if (DEFAULT_UPSTREAM_SKILLS.includes(skill)) {
      throw new Error(
        `FRAMEWORK_SKILL_MAP['${dep}'] includes '${skill}', which is already in DEFAULT_UPSTREAM_SKILLS. Remove it from the map.`,
      );
    }
  }
}

/** Source for upstream framework-pattern skills. */
const UPSTREAM_SKILLS_SOURCE = "clerk/skills";

export function resolveUpstreamSkills(frameworkDep: string | undefined): string[] {
  const skills = new Set(DEFAULT_UPSTREAM_SKILLS);
  for (const skill of getFrameworkSkills(frameworkDep)) {
    skills.add(skill);
  }
  return [...skills];
}

export function getFrameworkSkills(frameworkDep: string | undefined): readonly string[] {
  return (frameworkDep && FRAMEWORK_SKILL_MAP[frameworkDep]) || [];
}

function formatSkillsSummary(frameworkSkills: readonly string[]): string {
  const framework = frameworkSkills.map((skill) => ` + ${skill.replace(/^clerk-/, "")}`).join("");
  return `clerk-cli + core + features${framework}`;
}

export function formatSkillsPromptMessage(frameworkSkills: readonly string[]): string {
  return `Install agent skills? (${formatSkillsSummary(frameworkSkills)})`;
}

/** What init did about agent skills, for callers that report it. */
export interface SkillsInstallResult {
  outcome: "installed" | "already-present" | "declined" | "unavailable" | "failed";
  /** The `skills` CLI id of the agent running init, when it was recognized. */
  agent?: string;
  /** Skills init asked the `skills` CLI to install. */
  installed: string[];
  /** Skills the agent already had, which init left alone. */
  alreadyPresent: ExistingSkills["present"];
}

/** The skills still to install: everything when the host agent wasn't checked. */
export function skillsToInstall(
  requested: readonly string[],
  existing: ExistingSkills | undefined,
): string[] {
  return existing ? existing.missing : [...requested];
}

/** One status line about skills the host agent already had, or `undefined` when none. */
export function formatExistingSkillsMessage(
  existing: ExistingSkills | undefined,
): string | undefined {
  if (!existing || existing.present.length === 0) return undefined;
  const { host, present, missing } = existing;
  const sources = [...new Set(present.map(({ source }) => describeSkillSource(source)))];
  const from = `from ${sources.join(" and ")}`;
  if (missing.length === 0) {
    return `Skipping agent skills: ${host.displayName} already has all ${present.length} Clerk skills (${from}).`;
  }
  return `${host.displayName} already has ${present.length} of ${present.length + missing.length} Clerk skills (${from}). Installing the rest: ${missing.join(", ")}.`;
}

export async function installSkills(
  cwd: string,
  frameworkDep: string | undefined,
  packageManager: ProjectContext["packageManager"] | undefined,
  skipPrompt: boolean,
  detect: Omit<DetectOptions, "cwd"> = {},
): Promise<SkillsInstallResult> {
  const upstreamSkills = resolveUpstreamSkills(frameworkDep);
  const frameworkSkills = getFrameworkSkills(frameworkDep);

  const existing = await findExistingSkills(upstreamSkills, { cwd, ...detect });
  const toInstall = skillsToInstall(upstreamSkills, existing);
  const result = (
    outcome: SkillsInstallResult["outcome"],
    installed: string[] = [],
  ): SkillsInstallResult => ({
    outcome,
    agent: existing?.host.id,
    installed,
    alreadyPresent: existing?.present ?? [],
  });

  const existingMessage = formatExistingSkillsMessage(existing);
  if (existingMessage) {
    log.blank();
    log.info(existingMessage);
  }
  if (toInstall.length === 0) return result("already-present");

  const partial = toInstall.length < upstreamSkills.length;
  const label = partial ? toInstall.join(" + ") : formatSkillsSummary(frameworkSkills);

  if (isHuman() && !skipPrompt) {
    const install = await confirm({
      message: partial
        ? `Install agent skills? (${label})`
        : formatSkillsPromptMessage(frameworkSkills),
      default: true,
    });
    if (!install) return result("declined");
  }

  const interactive = isHuman() && !skipPrompt;

  // Detect runner after the user accepts — no point probing PATH if they decline.
  const runner = await resolveSkillsRunner(packageManager, interactive);
  if (!runner) return result("unavailable");

  log.debug(`skills: upstream install — ${toInstall.join(", ")}`);
  const upstreamOk = await runSkillsAdd(
    runner,
    cwd,
    UPSTREAM_SKILLS_SOURCE,
    toInstall,
    interactive,
    label,
  );
  if (!upstreamOk) return result("failed");

  log.blank();
  log.success("Agent skills installed. AI agents now have Clerk context in this project.");
  return result("installed", toInstall);
}
