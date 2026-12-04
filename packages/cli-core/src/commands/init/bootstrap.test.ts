import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { UsageError } from "../../lib/errors.ts";
import { lookupFramework } from "../../startup/framework.ts";
import type { PackageManager } from "../../startup/package-manager.ts";
import type { MainServices } from "../../lib/runtime.ts";
import { captureLog, runCommand } from "../../test/lib/effect.ts";
import { failureOf, fakePlatform } from "../../test/lib/platform.ts";
import { BOOTSTRAP_REGISTRY } from "./bootstrap-registry.ts";
import {
  type BootstrapOverrides,
  findAvailableProjectName,
  promptAndBootstrap,
  resolvePackageManager,
  starterChoices,
} from "./bootstrap.ts";

function entryFor(dep: string) {
  const entry = BOOTSTRAP_REGISTRY.find((e) => e.dep === dep);
  if (!entry) throw new Error(`No bootstrap entry for dep: ${dep}`);
  return entry;
}

describe("BOOTSTRAP_REGISTRY", () => {
  const packageManagers = ["npm", "yarn", "pnpm", "bun"] as const;

  it("contains all 9 supported frameworks", () => {
    expect(BOOTSTRAP_REGISTRY).toHaveLength(9);
    const deps = BOOTSTRAP_REGISTRY.map((e) => e.dep);
    expect(deps).toContain("next");
    expect(deps).toContain("react");
    expect(deps).toContain("vue");
    expect(deps).toContain("react-router");
    expect(deps).toContain("astro");
    expect(deps).toContain("nuxt");
    expect(deps).toContain("@tanstack/react-start");
    expect(deps).toContain("vite");
    expect(deps).toContain("expo");
  });

  const REGISTRY_PM_PAIRS = BOOTSTRAP_REGISTRY.flatMap((entry) =>
    packageManagers.map((pm) => ({ dep: entry.dep, entry, pm })),
  );

  it.each(REGISTRY_PM_PAIRS)(
    "entry $dep produces a non-empty string[] for package manager $pm",
    ({ entry, pm }) => {
      const cmd = entry.buildCommand(pm, "test-app");
      expect(cmd.length).toBeGreaterThan(0);
      expect(cmd.every((arg) => typeof arg === "string")).toBe(true);
    },
  );

  it("Next.js uses project name as target directory", () => {
    const cmd = entryFor("next").buildCommand("bun", "my-cool-app");
    expect(cmd[0]).toBe("bunx");
    expect(cmd).toContain("create-next-app@latest");
    expect(cmd).toContain("my-cool-app");
    expect(cmd).toContain("--yes");
    expect(cmd).toContain("--skip-install");
    expect(cmd).toContain("--disable-git");

    expect(entryFor("next").buildCommand("npm", "app")[0]).toBe("npx");
  });

  it("React uses project name as target directory", () => {
    const cmd = entryFor("react").buildCommand("pnpm", "my-app");
    expect(cmd).toContain("create-vite@latest");
    expect(cmd).toContain("my-app");
    expect(cmd).toContain("--template");
    expect(cmd).toContain("react-ts");
  });

  it("Vue uses create-vite with vue-ts template", () => {
    const cmd = entryFor("vue").buildCommand("npm", "my-vue");
    expect(cmd).toContain("create-vite@latest");
    expect(cmd).toContain("my-vue");
    expect(cmd).toContain("vue-ts");
  });

  it("Nuxt uses create-nuxt with --no-modules to suppress interactive prompt", () => {
    const cmd = entryFor("nuxt").buildCommand("bun", "my-nuxt");
    expect(cmd).toContain("create-nuxt@latest");
    expect(cmd).toContain("my-nuxt");
    expect(cmd).toContain("--no-modules");
    expect(cmd).toContain("--no-install");
    expect(cmd).toContain("--no-gitInit");
    expect(cmd).toContain("--packageManager");
    expect(cmd).toContain("bun");
  });

  it("TanStack uses project name as positional arg", () => {
    const cmd = entryFor("@tanstack/react-start").buildCommand("yarn", "my-app");
    expect(cmd[0]).toBe("yarn");
    expect(cmd[1]).toBe("dlx");
    expect(cmd).toContain("@tanstack/cli@latest");
    expect(cmd).toContain("create");
    expect(cmd).toContain("my-app");
    expect(cmd).toContain("--framework");
    expect(cmd).toContain("react");
    expect(cmd).toContain("--no-install");
    expect(cmd).toContain("--no-git");
  });

  it("React Router uses project name as target", () => {
    const cmd = entryFor("react-router").buildCommand("npm", "my-rr");
    expect(cmd).toContain("create-react-router@latest");
    expect(cmd).toContain("my-rr");
    expect(cmd).toContain("--yes");
    expect(cmd).toContain("--no-install");
    expect(cmd).toContain("--no-git-init");
  });

  it("Astro uses --yes for basics template with --skip-houston", () => {
    const cmd = entryFor("astro").buildCommand("bun", "my-astro");
    expect(cmd).toContain("create-astro@latest");
    expect(cmd).toContain("my-astro");
    expect(cmd).toContain("--yes");
    expect(cmd).toContain("--skip-houston");
    expect(cmd).toContain("--no-install");
    expect(cmd).toContain("--no-git");
  });

  it("Expo uses create-expo-app with default template", () => {
    const cmd = entryFor("expo").buildCommand("bun", "my-expo");
    expect(cmd[0]).toBe("bunx");
    expect(cmd).toContain("create-expo-app@latest");
    expect(cmd).toContain("my-expo");
    expect(cmd).toContain("--template");
    expect(cmd).toContain("default");
    expect(cmd).toContain("--no-install");
    expect(cmd).toContain("--yes");
  });

  it("JavaScript uses create-vite with vanilla template", () => {
    const cmd = entryFor("vite").buildCommand("npm", "my-js-app");
    expect(cmd).toContain("create-vite@latest");
    expect(cmd).toContain("my-js-app");
    expect(cmd).toContain("--template");
    expect(cmd).toContain("vanilla");
    expect(cmd).not.toContain("vanilla-ts");
  });

  it("yarn runner splits into two tokens", () => {
    const cmd = entryFor("react").buildCommand("yarn", "app");
    expect(cmd[0]).toBe("yarn");
    expect(cmd[1]).toBe("dlx");
  });

  it("pnpm runner splits into two tokens", () => {
    const cmd = entryFor("react").buildCommand("pnpm", "app");
    expect(cmd[0]).toBe("pnpm");
    expect(cmd[1]).toBe("dlx");
  });
});

const BIN = "/usr/bin";

/** Run `program` over a fake platform holding `files`, with `onPath` executables on PATH. */
const run = Effect.fn("run")(function* <A, E>(
  program: Effect.Effect<A, E, MainServices>,
  { files = {}, onPath = [] }: { files?: Record<string, string>; onPath?: string[] } = {},
) {
  yield* captureLog;
  const binaries = onPath.map((name) => `${BIN}/${name}`);
  const platform = fakePlatform({
    env: { PATH: BIN },
    files: { ...files, ...Object.fromEntries(binaries.map((path) => [path, ""])) },
    executables: binaries,
  });
  return yield* runCommand(program, platform.layer, "agent");
});

describe("resolvePackageManager", () => {
  it.effect.each<[string[], PackageManager]>([
    [["bun", "pnpm", "yarn", "npm"], "bun"],
    [["pnpm", "yarn"], "pnpm"],
    [["yarn", "npm"], "yarn"],
    [[], "npm"],
  ])("with %j on PATH picks %s", ([onPath, expected]) =>
    Effect.gen(function* () {
      expect(yield* run(resolvePackageManager, { onPath })).toStrictEqual(Exit.succeed(expected));
    }),
  );
});

describe("findAvailableProjectName", () => {
  it.effect("returns the base name when no collision exists", () =>
    Effect.gen(function* () {
      expect(yield* run(findAvailableProjectName("/work", "my-app"))).toStrictEqual(
        Exit.succeed("my-app"),
      );
    }),
  );

  it.effect("increments suffix until an unused name is found", () =>
    Effect.gen(function* () {
      const files = { "/work/my-app/package.json": "{}", "/work/my-app-2/package.json": "{}" };

      expect(yield* run(findAvailableProjectName("/work", "my-app"), { files })).toStrictEqual(
        Exit.succeed("my-app-3"),
      );
    }),
  );
});

describe("promptAndBootstrap", () => {
  it.effect.each<[string, BootstrapOverrides]>([
    ["skipConfirm", { skipConfirm: true }],
    [
      "skipConfirm with implicitBootstrap (--starter -y)",
      { skipConfirm: true, implicitBootstrap: true },
    ],
  ])("%s without a framework override is a usage error", ([, overrides]) =>
    Effect.gen(function* () {
      const exit = yield* run(promptAndBootstrap("/work", undefined, overrides));

      expect(failureOf(exit)).toBeInstanceOf(UsageError);
      expect((failureOf(exit) as UsageError).message).toContain(
        "Non-interactive mode requires --framework",
      );
    }),
  );

  describe("a project name that is taken", () => {
    const cwd = "/work";
    const files = { "/work/taken/package.json": "{}" };

    /** What the name prompt's validate says about each of `names`. */
    const validated = Effect.fn("validated")(function* (names: string[]) {
      yield* captureLog;
      const answers: Array<string | undefined> = [];
      const platform = fakePlatform({
        files: { ...files },
        text: async ({ validate }) => {
          answers.push(...names.map((name) => validate?.(name)));
          throw new Error("stop");
        },
      });
      yield* runCommand(
        promptAndBootstrap(cwd, lookupFramework("next")!, {
          skipConfirm: false,
          implicitBootstrap: true,
          pmOverride: "npm",
        }),
        platform.layer,
        "human",
      );
      return answers;
    });

    it.effect.each(["taken", "."])("is refused at the prompt when typed as %j", (name) =>
      Effect.gen(function* () {
        expect(yield* validated([name, "fresh"])).toEqual([
          `Directory '${name}' already exists. Pick a different name.`,
          undefined,
        ]);
      }),
    );

    it.effect("a folder that appears while the prompt is open is project_dir_exists", () =>
      Effect.gen(function* () {
        // The listing is taken before the prompt; the path is checked again after it.
        const platform = fakePlatform({
          files: { ...files },
          text: async () => {
            platform.files["/work/late/package.json"] = "{}";
            return "late";
          },
        });
        yield* captureLog;
        const exit = yield* runCommand(
          promptAndBootstrap(cwd, lookupFramework("next")!, {
            skipConfirm: false,
            implicitBootstrap: true,
            pmOverride: "npm",
          }),
          platform.layer,
          "human",
        );

        expect(failureOf(exit)).toMatchObject({
          code: "project_dir_exists",
          message: "Directory 'late' already exists. Pick a different name or remove it first.",
        });
        expect(platform.spawned).toEqual([]);
      }),
    );

    it.effect.each(["", "  "])("is a usage error from a blank --name %j", (name) =>
      Effect.gen(function* () {
        const platform = fakePlatform({ files: { ...files } });
        yield* captureLog;
        const exit = yield* runCommand(
          promptAndBootstrap(cwd, lookupFramework("next")!, {
            skipConfirm: true,
            pmOverride: "npm",
            nameOverride: name,
          }),
          platform.layer,
          "agent",
        );

        expect(failureOf(exit)).toMatchObject({ _tag: "UsageError" });
        expect(platform.spawned).toEqual([]);
      }),
    );

    it.effect.each(["taken", "."])("is project_dir_exists from --name %j", (name) =>
      Effect.gen(function* () {
        const platform = fakePlatform({ files: { ...files } });
        yield* captureLog;
        const exit = yield* runCommand(
          promptAndBootstrap(cwd, lookupFramework("next")!, {
            skipConfirm: true,
            pmOverride: "npm",
            nameOverride: name,
          }),
          platform.layer,
          "agent",
        );

        expect(failureOf(exit)).toMatchObject({
          code: "project_dir_exists",
          message: `Directory '${name}' already exists. Pick a different name or remove it first.`,
        });
        expect(platform.spawned).toEqual([]);
      }),
    );
  });
});

/**
 * Run `program` in human mode on a fake platform with or without Xcode, answering the framework
 * search with `answer` and recording the choices it offered.
 */
const runStarter = Effect.fn("runStarter")(function* <A, E>(
  program: Effect.Effect<A, E, MainServices>,
  { xcode = false, answer }: { xcode?: boolean; answer?: string } = {},
) {
  yield* captureLog;
  const offered: string[] = [];
  const platform = fakePlatform({
    xcode,
    search: async ({ source }) => {
      const choices = await source(undefined);
      offered.push(...choices.map((choice) => (choice as { name: string }).name));
      if (answer === undefined) throw new Error("stop");
      return answer;
    },
  });
  const exit = yield* runCommand(program, platform.layer, "human");
  return { exit, offered, spawned: platform.spawned };
});

const pickFromList: BootstrapOverrides = { skipConfirm: false, implicitBootstrap: true };

describe("promptAndBootstrap for native starters", () => {
  it.effect.each([
    [true, ["iOS (SwiftUI)", "macOS (SwiftUI)"]],
    [false, []],
  ] as const)("with Xcode %j, the framework list adds %j", ([xcode, added]) =>
    Effect.gen(function* () {
      const { offered } = yield* runStarter(promptAndBootstrap("/work", undefined, pickFromList), {
        xcode,
      });

      expect(offered).toEqual([
        ...BOOTSTRAP_REGISTRY.map((entry) => entry.label),
        ...added,
        "Android (Jetpack Compose)",
      ]);
    }),
  );

  it.effect("Apple flags stop a web starter before anything is generated", () =>
    Effect.gen(function* () {
      const { exit, spawned } = yield* runStarter(
        promptAndBootstrap("/work", undefined, {
          ...pickFromList,
          apple: { flags: ["--bundle-id"] },
        }),
        { xcode: true, answer: "next" },
      );

      expect(failureOf(exit)).toBeInstanceOf(UsageError);
      expect((failureOf(exit) as UsageError).message).toBe(
        "--bundle-id applies only to iOS and macOS apps.",
      );
      expect(spawned).toEqual([]);
    }),
  );

  it.effect(
    "--prebuilt-auth-ui stops a web starter picked from the list before anything is generated",
    () =>
      Effect.gen(function* () {
        const { exit, spawned } = yield* runStarter(
          promptAndBootstrap("/work", undefined, {
            ...pickFromList,
            nativeFlags: ["--prebuilt-auth-ui"],
          }),
          { xcode: true, answer: "next" },
        );

        expect((failureOf(exit) as UsageError).message).toBe(
          "--prebuilt-auth-ui applies only to iOS, macOS, and Android apps.",
        );
        expect(spawned).toEqual([]);
      }),
  );

  it.effect("Android flags stop an Apple starter before anything is written", () =>
    Effect.gen(function* () {
      const { exit, spawned } = yield* runStarter(
        promptAndBootstrap("/work", lookupFramework("ios")!, {
          skipConfirm: true,
          nameOverride: "MyApp",
          android: { flags: ["--android-package"] },
        }),
        { xcode: true },
      );

      expect((failureOf(exit) as UsageError).message).toBe(
        "--android-package applies only to Android apps.",
      );
      expect(spawned).toEqual([]);
    }),
  );

  // Native apps have no accountless setup, so these are rejected before any file is written.
  it.effect.each(["--accountless", "--template", "--fresh"])(
    "%s stops an Apple starter before the project is created",
    (flag) =>
      Effect.gen(function* () {
        const { exit, spawned } = yield* runStarter(
          promptAndBootstrap("/work", lookupFramework("ios")!, {
            skipConfirm: true,
            nameOverride: "MyApp",
            accountlessFlags: [flag],
          }),
          { xcode: true },
        );

        expect((failureOf(exit) as UsageError).message).toBe(
          `${flag} applies only to accountless web setup; iOS, macOS, and Android apps link a Clerk application instead.`,
        );
        expect(spawned).toEqual([]);
      }),
  );

  it.effect("offers the Android starter everywhere, and the Apple ones only with Xcode", () =>
    Effect.gen(function* () {
      const names = (xcode: boolean) =>
        Effect.gen(function* () {
          const exit = yield* runCommand(starterChoices, fakePlatform({ xcode }).layer, "human");
          if (Exit.isFailure(exit)) return yield* Effect.die(new Error(String(exit.cause)));
          return exit.value.map((choice) => choice.name);
        });

      const without = yield* names(false);
      expect(without).toContain("Android (Jetpack Compose)");
      expect(without).not.toContain("iOS (SwiftUI)");
      const withXcode = yield* names(true);
      expect(withXcode).toContain("iOS (SwiftUI)");
      expect(withXcode.at(-1)).toBe("Android (Jetpack Compose)");
    }),
  );
});
