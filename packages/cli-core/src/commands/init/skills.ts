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
 */

import { Effect, Option } from "effect";
import { Mode } from "../../lib/mode.ts";
import { Log } from "../../lib/log.ts";
import { answeredByYes, Prompts } from "../../lib/prompts.ts";
import { Skills } from "../../lib/skills.ts";
import type { ProjectContext } from "./frameworks/types.ts";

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

export const installSkills = Effect.fn("init.installSkills")(function* (
  cwd: string,
  frameworkDep: string | undefined,
  packageManager: ProjectContext["packageManager"] | undefined,
  skipPrompt: boolean,
) {
  const { isHuman } = yield* Mode;
  const skills = yield* Skills;
  const log = yield* Log;
  const upstreamSkills = resolveUpstreamSkills(frameworkDep);
  const frameworkSkills = getFrameworkSkills(frameworkDep);

  // `skipPrompt` is `-y` or agent mode, which install without asking.
  const install = yield* (yield* Prompts).confirm({
    message: formatSkillsPromptMessage(frameworkSkills),
    default: true,
    answeredBy: answeredByYes(skipPrompt || !isHuman),
  });
  if (!install) return;

  const interactive = isHuman && !skipPrompt;

  // Detect runner after the user accepts — no point probing PATH if they decline.
  const runner = yield* skills.resolveRunner(packageManager, interactive);
  if (Option.isNone(runner)) return;

  yield* log.debug(`skills: upstream install — ${upstreamSkills.join(", ")}`);
  const upstreamOk = yield* skills.add({
    runner: runner.value,
    cwd,
    source: UPSTREAM_SKILLS_SOURCE,
    skills: upstreamSkills,
    interactive,
    label: formatSkillsSummary(frameworkSkills),
  });

  if (upstreamOk) {
    yield* log.blank;
    yield* log.success("Agent skills installed. AI agents now have Clerk context in this project.");
  }
});
