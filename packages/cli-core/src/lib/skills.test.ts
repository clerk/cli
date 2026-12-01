import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Option } from "effect";
import { captureLog, runCommand } from "../test/lib/effect.ts";
import { failureOf, fakePlatform, type FakePlatformOptions } from "../test/lib/platform.ts";
import { KNOWN_RUNNERS, type Runner } from "./package-manager.ts";
import { buildSkillsArgs, Skills } from "./skills.ts";

const CWD = "/project";
const BIN = "/usr/bin";

const runner = (id: Runner["id"]) => KNOWN_RUNNERS.find((r) => r.id === id)!;

/**
 * Run `use` with Skills built over a fake platform whose PATH is {@link BIN},
 * holding an executable for each of `onPath`.
 */
const withSkills = Effect.fn("withSkills")(function* <A, E>(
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
  const exit = yield* runCommand(
    Effect.flatMap(Skills, use),
    platform.layer,
    options.mode ?? "human",
  );
  return { exit, platform };
});

const valueOf = <A, E>(exit: Exit.Exit<A, E>) => {
  if (!Exit.isSuccess(exit)) throw new Error(`expected success, got ${String(exit.cause)}`);
  return exit.value;
};

describe("Skills", () => {
  describe("resolveRunner", () => {
    it.effect("no runner on PATH warns with the package manager's runner and gives none", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { exit } = yield* withSkills({}, (skills) => skills.resolveRunner("pnpm", true));

        expect(Option.isNone(valueOf(exit))).toBe(true);
        expect(captured.err).toContain("No package runner found on PATH");
        expect(captured.err).toContain("pnpm dlx skills add <source>");
      }),
    );

    it.effect("picks the package manager's runner without asking when not interactive", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit, platform } = yield* withSkills({ onPath: ["bunx", "npx"] }, (skills) =>
          skills.resolveRunner("npm", false),
        );

        expect(valueOf(exit)).toEqual(Option.some(runner("npx")));
        expect(platform.prompted).toEqual([]);
      }),
    );

    it.effect("falls back to the first available runner when the preferred one is missing", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit } = yield* withSkills({ onPath: ["npx"] }, (skills) =>
          skills.resolveRunner("bun", false),
        );

        expect(valueOf(exit)).toEqual(Option.some(runner("npx")));
      }),
    );

    it.effect("asks which runner to use when interactive and several are available", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit, platform } = yield* withSkills(
          { onPath: ["bunx", "npx"], selects: [runner("npx")] },
          (skills) => skills.resolveRunner("bun", true),
        );

        expect(valueOf(exit)).toEqual(Option.some(runner("npx")));
        expect(platform.prompted).toEqual(["Which package runner should install the skills?"]);
      }),
    );

    it.effect("doesn't ask when only one runner is available", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { exit, platform } = yield* withSkills({ onPath: ["bunx"] }, (skills) =>
          skills.resolveRunner("npm", true),
        );

        expect(valueOf(exit)).toEqual(Option.some(runner("bunx")));
        expect(platform.prompted).toEqual([]);
      }),
    );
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

    it.effect("runs `skills add` unattended through the runner when not interactive", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { exit, platform } = yield* withSkills({}, install(false));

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
      }),
    );

    it.effect("hands off to the skills CLI's own prompts when interactive", () =>
      Effect.gen(function* () {
        yield* captureLog;
        const { platform } = yield* withSkills({}, install(true));

        expect(platform.spawned[0]!.args).not.toContain("-y");
      }),
    );

    it.effect("a failed install warns with the manual command and succeeds with false", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { exit } = yield* withSkills({ spawn: () => ({ exitCode: 1 }) }, install(false));

        expect(valueOf(exit)).toBe(false);
        expect(captured.err).toContain(
          "`clerk-billing` installation failed. You can install manually: `bunx skills add clerk/skills`",
        );
      }),
    );

    it.effect("a runner that can't be spawned warns and succeeds with false", () =>
      Effect.gen(function* () {
        const captured = yield* captureLog;
        const { exit } = yield* withSkills({ spawn: () => ({ notFound: true }) }, install(false));

        expect(failureOf(exit)).toBeUndefined();
        expect(valueOf(exit)).toBe(false);
        expect(captured.err).toContain(
          "Could not run `bunx skills add clerk/skills`. You can install manually later.",
        );
      }),
    );
  });
});

describe("buildSkillsArgs", () => {
  const skills = ["clerk", "clerk-setup", "clerk-nextjs-patterns"];
  const upstream = "clerk/skills";

  it("interactive mode: no -y or -g, lets skills CLI take over", () => {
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

  it("non-interactive mode: includes -y and -g for global auto-detect", () => {
    const args = buildSkillsArgs(upstream, skills, false);
    expect(args).toContain("-y");
    expect(args).toContain("-g");
    expect(args).not.toContain("--agent");
  });

  it("never passes --agent (lets skills CLI auto-detect)", () => {
    expect(buildSkillsArgs(upstream, skills, true)).not.toContain("--agent");
    expect(buildSkillsArgs(upstream, skills, false)).not.toContain("--agent");
  });

  it("empty skillNames omits --skill flags", () => {
    const args = buildSkillsArgs("clerk/skills", [], true);
    expect(args).toEqual(["skills", "add", "clerk/skills"]);
    expect(args).not.toContain("--skill");
  });
});
