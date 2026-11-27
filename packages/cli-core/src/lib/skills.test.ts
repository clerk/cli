import { afterEach, describe, expect, test } from "bun:test";
import { Effect, Exit, Option } from "effect";
import { _resetMode } from "../startup/mode.ts";
import { runCommandEffect } from "../test/lib/command.ts";
import { failureOf, fakePlatform, type FakePlatformOptions } from "../test/lib/platform.ts";
import { useCaptureLog } from "../test/lib/stubs.ts";
import { KNOWN_RUNNERS, type Runner } from "./package-manager.ts";
import { buildSkillsArgs, Skills } from "./skills.ts";

const CWD = "/project";
const BIN = "/usr/bin";

const runner = (id: Runner["id"]) => KNOWN_RUNNERS.find((r) => r.id === id)!;

/**
 * Run `use` with Skills built over a fake platform whose PATH is {@link BIN},
 * holding an executable for each of `onPath`.
 */
async function withSkills<A, E>(
  options: FakePlatformOptions & { onPath?: ReadonlyArray<string>; mode?: "human" | "agent" },
  use: (skills: Skills["Service"]) => Effect.Effect<A, E>,
) {
  const binaries = (options.onPath ?? []).map((name) => `${BIN}/${name}`);
  const platform = fakePlatform({
    ...options,
    env: { PATH: BIN },
    files: Object.fromEntries(binaries.map((path) => [path, ""])),
    executables: binaries,
  });
  const exit = await runCommandEffect(
    Effect.flatMap(Skills, use),
    platform.layer,
    options.mode ?? "human",
  );
  return { exit, platform };
}

const valueOf = <A, E>(exit: Exit.Exit<A, E>) => {
  if (!Exit.isSuccess(exit)) throw new Error(`expected success, got ${String(exit.cause)}`);
  return exit.value;
};

describe("Skills", () => {
  const captured = useCaptureLog();

  afterEach(() => _resetMode());

  describe("resolveRunner", () => {
    test("no runner on PATH warns with the package manager's runner and gives none", async () => {
      const { exit } = await withSkills({}, (skills) => skills.resolveRunner("pnpm", true));

      expect(Option.isNone(valueOf(exit))).toBe(true);
      expect(captured.err).toContain("No package runner found on PATH");
      expect(captured.err).toContain("pnpm dlx skills add <source>");
    });

    test("picks the package manager's runner without asking when not interactive", async () => {
      const { exit, platform } = await withSkills({ onPath: ["bunx", "npx"] }, (skills) =>
        skills.resolveRunner("npm", false),
      );

      expect(valueOf(exit)).toEqual(Option.some(runner("npx")));
      expect(platform.prompted).toEqual([]);
    });

    test("falls back to the first available runner when the preferred one is missing", async () => {
      const { exit } = await withSkills({ onPath: ["npx"] }, (skills) =>
        skills.resolveRunner("bun", false),
      );

      expect(valueOf(exit)).toEqual(Option.some(runner("npx")));
    });

    test("asks which runner to use when interactive and several are available", async () => {
      const { exit, platform } = await withSkills(
        { onPath: ["bunx", "npx"], selects: [runner("npx")] },
        (skills) => skills.resolveRunner("bun", true),
      );

      expect(valueOf(exit)).toEqual(Option.some(runner("npx")));
      expect(platform.prompted).toEqual(["Which package runner should install the skills?"]);
    });

    test("doesn't ask when only one runner is available", async () => {
      const { exit, platform } = await withSkills({ onPath: ["bunx"] }, (skills) =>
        skills.resolveRunner("npm", true),
      );

      expect(valueOf(exit)).toEqual(Option.some(runner("bunx")));
      expect(platform.prompted).toEqual([]);
    });
  });

  describe("add", () => {
    const install = (interactive: boolean) => (skills: Skills["Service"]) =>
      skills.add({
        runner: runner("bunx"),
        cwd: CWD,
        source: "clerk/skills",
        skills: ["clerk-billing"],
        interactive,
        label: "clerk-billing",
      });

    test("runs `skills add` unattended through the runner when not interactive", async () => {
      const { exit, platform } = await withSkills({}, install(false));

      expect(valueOf(exit)).toBe(true);
      expect(platform.spawned).toEqual([
        {
          command: "bunx",
          args: [
            "--package",
            "skills@latest",
            "--",
            "skills",
            "add",
            "clerk/skills",
            "--skill",
            "clerk-billing",
            "-y",
            "-g",
          ],
          cwd: CWD,
        },
      ]);
      expect(Bun.stripANSI(captured.err)).toContain("Installing `clerk-billing` with `bunx`...");
    });

    test("hands off to the skills CLI's own prompts when interactive", async () => {
      const { platform } = await withSkills({}, install(true));

      expect(platform.spawned[0]!.args).not.toContain("-y");
    });

    test("a failed install warns with the manual command and succeeds with false", async () => {
      const { exit } = await withSkills({ spawn: () => ({ exitCode: 1 }) }, install(false));

      expect(valueOf(exit)).toBe(false);
      expect(captured.err).toContain(
        "`clerk-billing` installation failed. You can install manually: `bunx skills add clerk/skills`",
      );
    });

    test("a runner that can't be spawned warns and succeeds with false", async () => {
      const { exit } = await withSkills({ spawn: () => ({ notFound: true }) }, install(false));

      expect(failureOf(exit)).toBeUndefined();
      expect(valueOf(exit)).toBe(false);
      expect(captured.err).toContain(
        "Could not run `bunx skills add clerk/skills`. You can install manually later.",
      );
    });
  });
});

describe("buildSkillsArgs", () => {
  const skills = ["clerk", "clerk-setup", "clerk-nextjs-patterns"];
  const upstream = "clerk/skills";

  test("interactive mode: no -y or -g, lets skills CLI take over", () => {
    const args = buildSkillsArgs(upstream, skills, true);
    expect(args).toEqual([
      "skills",
      "add",
      "clerk/skills",
      "--skill",
      "clerk",
      "--skill",
      "clerk-setup",
      "--skill",
      "clerk-nextjs-patterns",
    ]);
    expect(args).not.toContain("-y");
    expect(args).not.toContain("-g");
    expect(args).not.toContain("--agent");
    expect(args).not.toContain("--copy");
  });

  test("non-interactive mode: includes -y and -g for global auto-detect", () => {
    const args = buildSkillsArgs(upstream, skills, false);
    expect(args).toContain("-y");
    expect(args).toContain("-g");
    expect(args).not.toContain("--agent");
  });

  test("never passes --agent (lets skills CLI auto-detect)", () => {
    expect(buildSkillsArgs(upstream, skills, true)).not.toContain("--agent");
    expect(buildSkillsArgs(upstream, skills, false)).not.toContain("--agent");
  });

  test("empty skillNames omits --skill flags", () => {
    const args = buildSkillsArgs("clerk/skills", [], true);
    expect(args).toEqual(["skills", "add", "clerk/skills"]);
    expect(args).not.toContain("--skill");
  });
});
