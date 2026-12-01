import { test, expect, describe } from "bun:test";
import { Effect, Exit } from "effect";
import { _resetMode } from "../../startup/mode.ts";
import { UsageError } from "../../lib/errors.ts";
import { lookupFramework } from "../../startup/framework.ts";
import type { PackageManager } from "../../startup/package-manager.ts";
import type { MainServices } from "../../lib/runtime.ts";
import { runCommandEffect } from "../../test/lib/command.ts";
import { failureOf, fakePlatform } from "../../test/lib/platform.ts";
import { useCaptureLog } from "../../test/lib/stubs.ts";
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

  test("contains all 9 supported frameworks", () => {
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

  test.each(REGISTRY_PM_PAIRS)(
    "entry $dep produces a non-empty string[] for package manager $pm",
    ({ entry, pm }) => {
      const cmd = entry.buildCommand(pm, "test-app");
      expect(cmd.length).toBeGreaterThan(0);
      expect(cmd.every((arg) => typeof arg === "string")).toBe(true);
    },
  );

  test("Next.js uses project name as target directory", () => {
    const cmd = entryFor("next").buildCommand("bun", "my-cool-app");
    expect(cmd[0]).toBe("bunx");
    expect(cmd).toContain("create-next-app@latest");
    expect(cmd).toContain("my-cool-app");
    expect(cmd).toContain("--yes");
    expect(cmd).toContain("--skip-install");
    expect(cmd).toContain("--disable-git");

    expect(entryFor("next").buildCommand("npm", "app")[0]).toBe("npx");
  });

  test("React uses project name as target directory", () => {
    const cmd = entryFor("react").buildCommand("pnpm", "my-app");
    expect(cmd).toContain("create-vite@latest");
    expect(cmd).toContain("my-app");
    expect(cmd).toContain("--template");
    expect(cmd).toContain("react-ts");
  });

  test("Vue uses create-vite with vue-ts template", () => {
    const cmd = entryFor("vue").buildCommand("npm", "my-vue");
    expect(cmd).toContain("create-vite@latest");
    expect(cmd).toContain("my-vue");
    expect(cmd).toContain("vue-ts");
  });

  test("Nuxt uses create-nuxt with --no-modules to suppress interactive prompt", () => {
    const cmd = entryFor("nuxt").buildCommand("bun", "my-nuxt");
    expect(cmd).toContain("create-nuxt@latest");
    expect(cmd).toContain("my-nuxt");
    expect(cmd).toContain("--no-modules");
    expect(cmd).toContain("--no-install");
    expect(cmd).toContain("--no-gitInit");
    expect(cmd).toContain("--packageManager");
    expect(cmd).toContain("bun");
  });

  test("TanStack uses project name as positional arg", () => {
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

  test("React Router uses project name as target", () => {
    const cmd = entryFor("react-router").buildCommand("npm", "my-rr");
    expect(cmd).toContain("create-react-router@latest");
    expect(cmd).toContain("my-rr");
    expect(cmd).toContain("--yes");
    expect(cmd).toContain("--no-install");
    expect(cmd).toContain("--no-git-init");
  });

  test("Astro uses --yes for basics template with --skip-houston", () => {
    const cmd = entryFor("astro").buildCommand("bun", "my-astro");
    expect(cmd).toContain("create-astro@latest");
    expect(cmd).toContain("my-astro");
    expect(cmd).toContain("--yes");
    expect(cmd).toContain("--skip-houston");
    expect(cmd).toContain("--no-install");
    expect(cmd).toContain("--no-git");
  });

  test("Expo uses create-expo-app with default template", () => {
    const cmd = entryFor("expo").buildCommand("bun", "my-expo");
    expect(cmd[0]).toBe("bunx");
    expect(cmd).toContain("create-expo-app@latest");
    expect(cmd).toContain("my-expo");
    expect(cmd).toContain("--template");
    expect(cmd).toContain("default");
    expect(cmd).toContain("--no-install");
    expect(cmd).toContain("--yes");
  });

  test("JavaScript uses create-vite with vanilla template", () => {
    const cmd = entryFor("vite").buildCommand("npm", "my-js-app");
    expect(cmd).toContain("create-vite@latest");
    expect(cmd).toContain("my-js-app");
    expect(cmd).toContain("--template");
    expect(cmd).toContain("vanilla");
    expect(cmd).not.toContain("vanilla-ts");
  });

  test("yarn runner splits into two tokens", () => {
    const cmd = entryFor("react").buildCommand("yarn", "app");
    expect(cmd[0]).toBe("yarn");
    expect(cmd[1]).toBe("dlx");
  });

  test("pnpm runner splits into two tokens", () => {
    const cmd = entryFor("react").buildCommand("pnpm", "app");
    expect(cmd[0]).toBe("pnpm");
    expect(cmd[1]).toBe("dlx");
  });
});

const BIN = "/usr/bin";

/** Run `program` over a fake platform holding `files`, with `onPath` executables on PATH. */
async function run<A, E>(
  program: Effect.Effect<A, E, MainServices>,
  { files = {}, onPath = [] }: { files?: Record<string, string>; onPath?: string[] } = {},
) {
  const binaries = onPath.map((name) => `${BIN}/${name}`);
  const platform = fakePlatform({
    env: { PATH: BIN },
    files: { ...files, ...Object.fromEntries(binaries.map((path) => [path, ""])) },
    executables: binaries,
  });
  const exit = await runCommandEffect(program, platform.layer, "agent");
  _resetMode();
  return exit;
}

describe("resolvePackageManager", () => {
  test.each<[string[], PackageManager]>([
    [["bun", "pnpm", "yarn", "npm"], "bun"],
    [["pnpm", "yarn"], "pnpm"],
    [["yarn", "npm"], "yarn"],
    [[], "npm"],
  ])("with %p on PATH picks %s", async (onPath, expected) => {
    expect(await run(resolvePackageManager, { onPath })).toStrictEqual(Exit.succeed(expected));
  });
});

describe("findAvailableProjectName", () => {
  test("returns the base name when no collision exists", async () => {
    expect(await run(findAvailableProjectName("/work", "my-app"))).toStrictEqual(
      Exit.succeed("my-app"),
    );
  });

  test("increments suffix until an unused name is found", async () => {
    const files = { "/work/my-app/package.json": "{}", "/work/my-app-2/package.json": "{}" };

    expect(await run(findAvailableProjectName("/work", "my-app"), { files })).toStrictEqual(
      Exit.succeed("my-app-3"),
    );
  });
});

describe("promptAndBootstrap", () => {
  useCaptureLog();

  test.each([
    ["skipConfirm", { skipConfirm: true }],
    [
      "skipConfirm with implicitBootstrap (--starter -y)",
      { skipConfirm: true, implicitBootstrap: true },
    ],
  ])("%s without a framework override is a usage error", async (_, overrides) => {
    const exit = await run(promptAndBootstrap("/work", undefined, overrides));

    expect(failureOf(exit)).toBeInstanceOf(UsageError);
    expect((failureOf(exit) as UsageError).message).toContain(
      "Non-interactive mode requires --framework",
    );
  });

  describe("a project name that is taken", () => {
    const cwd = "/work";
    const files = { "/work/taken/package.json": "{}" };

    /** What the name prompt's validate says about each of `names`. */
    async function validated(names: string[]) {
      const answers: Array<string | undefined> = [];
      const platform = fakePlatform({
        files: { ...files },
        text: async ({ validate }) => {
          answers.push(...names.map((name) => validate?.(name)));
          throw new Error("stop");
        },
      });
      await runCommandEffect(
        promptAndBootstrap(cwd, lookupFramework("next")!, {
          skipConfirm: false,
          implicitBootstrap: true,
          pmOverride: "npm",
        }),
        platform.layer,
        "human",
      );
      _resetMode();
      return answers;
    }

    test.each(["taken", "."])("is refused at the prompt when typed as %p", async (name) => {
      expect(await validated([name, "fresh"])).toEqual([
        `Directory '${name}' already exists. Pick a different name.`,
        undefined,
      ]);
    });

    test("a folder that appears while the prompt is open is project_dir_exists", async () => {
      // The listing is taken before the prompt; the path is checked again after it.
      const platform = fakePlatform({
        files: { ...files },
        text: async () => {
          platform.files["/work/late/package.json"] = "{}";
          return "late";
        },
      });
      const exit = await runCommandEffect(
        promptAndBootstrap(cwd, lookupFramework("next")!, {
          skipConfirm: false,
          implicitBootstrap: true,
          pmOverride: "npm",
        }),
        platform.layer,
        "human",
      );
      _resetMode();

      expect(failureOf(exit)).toMatchObject({
        code: "project_dir_exists",
        message: "Directory 'late' already exists. Pick a different name or remove it first.",
      });
      expect(platform.spawned).toEqual([]);
    });

    test.each(["", "  "])("is a usage error from a blank --name %p", async (name) => {
      const platform = fakePlatform({ files: { ...files } });
      const exit = await runCommandEffect(
        promptAndBootstrap(cwd, lookupFramework("next")!, {
          skipConfirm: true,
          pmOverride: "npm",
          nameOverride: name,
        }),
        platform.layer,
        "agent",
      );
      _resetMode();

      expect(failureOf(exit)).toMatchObject({ _tag: "UsageError" });
      expect(platform.spawned).toEqual([]);
    });

    test.each(["taken", "."])("is project_dir_exists from --name %p", async (name) => {
      const platform = fakePlatform({ files: { ...files } });
      const exit = await runCommandEffect(
        promptAndBootstrap(cwd, lookupFramework("next")!, {
          skipConfirm: true,
          pmOverride: "npm",
          nameOverride: name,
        }),
        platform.layer,
        "agent",
      );
      _resetMode();

      expect(failureOf(exit)).toMatchObject({
        code: "project_dir_exists",
        message: `Directory '${name}' already exists. Pick a different name or remove it first.`,
      });
      expect(platform.spawned).toEqual([]);
    });
  });
});

/**
 * Run `program` in human mode on a fake platform with or without Xcode, answering the framework
 * search with `answer` and recording the choices it offered.
 */
async function runStarter<A, E>(
  program: Effect.Effect<A, E, MainServices>,
  { xcode = false, answer }: { xcode?: boolean; answer?: string } = {},
) {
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
  const exit = await runCommandEffect(program, platform.layer, "human");
  _resetMode();
  return { exit, offered, spawned: platform.spawned };
}

const pickFromList: BootstrapOverrides = { skipConfirm: false, implicitBootstrap: true };

describe("promptAndBootstrap for native starters", () => {
  useCaptureLog();

  test.each([
    [true, ["iOS (SwiftUI)", "macOS (SwiftUI)"]],
    [false, []],
  ] as const)("with Xcode %p, the framework list adds %p", async (xcode, added) => {
    const { offered } = await runStarter(promptAndBootstrap("/work", undefined, pickFromList), {
      xcode,
    });

    expect(offered).toEqual([
      ...BOOTSTRAP_REGISTRY.map((entry) => entry.label),
      ...added,
      "Android (Jetpack Compose)",
    ]);
  });

  test("Apple flags stop a web starter before anything is generated", async () => {
    const { exit, spawned } = await runStarter(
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
  });

  test("--prebuilt-auth-ui stops a web starter picked from the list before anything is generated", async () => {
    const { exit, spawned } = await runStarter(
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
  });

  test("Android flags stop an Apple starter before anything is written", async () => {
    const { exit, spawned } = await runStarter(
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
  });

  // Native apps have no accountless setup, so these are rejected before any file is written.
  test.each(["--accountless", "--template", "--fresh"])(
    "%s stops an Apple starter before the project is created",
    async (flag) => {
      const { exit, spawned } = await runStarter(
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
    },
  );

  test("offers the Android starter everywhere, and the Apple ones only with Xcode", async () => {
    const names = async (xcode: boolean) => {
      const exit = await runCommandEffect(starterChoices, fakePlatform({ xcode }).layer, "human");
      _resetMode();
      if (Exit.isFailure(exit)) throw new Error(String(exit.cause));
      return exit.value.map((choice) => choice.name);
    };

    const without = await names(false);
    expect(without).toContain("Android (Jetpack Compose)");
    expect(without).not.toContain("iOS (SwiftUI)");
    const withXcode = await names(true);
    expect(withXcode).toContain("iOS (SwiftUI)");
    expect(withXcode.at(-1)).toBe("Android (Jetpack Compose)");
  });
});
