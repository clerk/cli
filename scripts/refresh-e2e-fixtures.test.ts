import { describe, expect, test } from "vitest";
import { mkdir, mkdtemp, readlink, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { fixtures } from "../test/e2e/fixtures.manifest.ts";
import type { FixtureConfig } from "../test/e2e/lib/types.ts";
import {
  copyProjectIntoFixture,
  normalizeProjectSymlinks,
  refreshFixtures,
} from "./refresh-e2e-fixtures.ts";

describe("react-router fixture scaffold command", () => {
  test("disables git initialization", () => {
    expect(fixtures["react-router"].scaffoldCmd).toContain("--no-git-init");
  });

  test("pins React Router fixture packages to v7", () => {
    expect(fixtures["react-router"].packageJsonOverrides).toEqual({
      dependencies: {
        "@react-router/node": "7.18.2",
        "@react-router/serve": "7.18.2",
        "react-router": "7.18.2",
      },
      devDependencies: {
        "@react-router/dev": "7.18.2",
      },
    });
  });
});

// The unit setup gives each file its own TMPDIR and removes it afterwards, so
// the temp dirs below need no cleanup.
describe("normalizeProjectSymlinks", () => {
  async function makeProject(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "normalize-symlinks-test-"));
    await Bun.write(join(dir, "AGENTS.md"), "# agents\n");
    return dir;
  }

  test("rewrites an absolute in-project link as relative", async () => {
    const dir = await makeProject();
    await symlink(join(dir, "AGENTS.md"), join(dir, "CLAUDE.md"));

    const dropped = await normalizeProjectSymlinks(dir);

    expect(dropped).toEqual([]);
    expect(await readlink(join(dir, "CLAUDE.md"))).toBe("AGENTS.md");
    expect(await Bun.file(join(dir, "CLAUDE.md")).text()).toBe("# agents\n");
  });

  test("rewrites an absolute link from a nested directory", async () => {
    const dir = await makeProject();
    await mkdir(join(dir, "docs"), { recursive: true });
    await symlink(join(dir, "AGENTS.md"), join(dir, "docs/CLAUDE.md"));

    await normalizeProjectSymlinks(dir);

    expect(await readlink(join(dir, "docs/CLAUDE.md"))).toBe(join("..", "AGENTS.md"));
    expect(await Bun.file(join(dir, "docs/CLAUDE.md")).text()).toBe("# agents\n");
  });

  test("leaves an already-relative link untouched", async () => {
    const dir = await makeProject();
    await symlink("AGENTS.md", join(dir, "CLAUDE.md"));

    const dropped = await normalizeProjectSymlinks(dir);

    expect(dropped).toEqual([]);
    expect(await readlink(join(dir, "CLAUDE.md"))).toBe("AGENTS.md");
  });

  test("drops a link pointing outside the project", async () => {
    const dir = await makeProject();
    const outside = await mkdtemp(join(tmpdir(), "normalize-symlinks-outside-"));
    await Bun.write(join(outside, "AGENTS.md"), "# elsewhere\n");
    await symlink(join(outside, "AGENTS.md"), join(dir, "CLAUDE.md"));

    const dropped = await normalizeProjectSymlinks(dir);

    expect(dropped).toHaveLength(1);
    expect(dropped[0]?.startsWith("CLAUDE.md -> ")).toBe(true);
    expect(await Bun.file(join(dir, "CLAUDE.md")).exists()).toBe(false);
  });

  test("drops a dangling link", async () => {
    const dir = await makeProject();
    await symlink("/tmp/clerk-fixture-astro-c7nceg/AGENTS.md", join(dir, "CLAUDE.md"));

    const dropped = await normalizeProjectSymlinks(dir);

    expect(dropped).toHaveLength(1);
    expect(await Bun.file(join(dir, "CLAUDE.md")).exists()).toBe(false);
  });

  test("leaves no absolute symlink behind anywhere in the tree", async () => {
    const dir = await makeProject();
    await mkdir(join(dir, "docs"), { recursive: true });
    await symlink(join(dir, "AGENTS.md"), join(dir, "CLAUDE.md"));
    await symlink(join(dir, "AGENTS.md"), join(dir, "docs/CLAUDE.md"));
    await symlink("AGENTS.md", join(dir, "RULES.md"));

    await normalizeProjectSymlinks(dir);

    const links = ["CLAUDE.md", "docs/CLAUDE.md", "RULES.md"];
    const targets = await Promise.all(links.map((link) => readlink(join(dir, link))));
    expect(targets.every((target) => !isAbsolute(target))).toBe(true);
  });
});

describe("copyProjectIntoFixture", () => {
  test("keeps normalized relative symlinks relative in the fixture", async () => {
    // GIVEN a scaffolded project whose absolute link was normalized
    const root = await mkdtemp(join(tmpdir(), "copy-fixture-test-"));
    const project = join(root, "project");
    const fixture = join(root, "fixture");
    await mkdir(project, { recursive: true });
    await Bun.write(join(project, "AGENTS.md"), "agents\n");
    await symlink(join(project, "AGENTS.md"), join(project, "CLAUDE.md"));
    await normalizeProjectSymlinks(project);

    // WHEN it is copied into the fixture directory
    await copyProjectIntoFixture(project, fixture);

    // THEN the link still points at the fixture's own file, not the temp project
    expect(await readlink(join(fixture, "CLAUDE.md"))).toBe("AGENTS.md");
  });
});

describe("refreshFixtures", () => {
  test("attempts every requested scaffold before reporting failures", async () => {
    const tmpRoot = await mkdtemp(join(tmpdir(), "refresh-fixtures-test-"));

    const attempts: string[] = [];
    const errors: unknown[] = [];
    const logger = {
      log: () => {},
      warn: () => {},
      error: (message: unknown) => errors.push(message),
    };
    const config = {
      scaffoldCmd: ["fake-scaffold"],
      clerkSdk: "@clerk/react",
      buildCmd: ["fake-build"],
      devCmd: ["fake-dev"],
    } satisfies FixtureConfig;

    const result = await refreshFixtures({
      entries: [
        ["first", config],
        ["second", config],
      ],
      fixturesDir: join(tmpRoot, "fixtures"),
      tmpRoot,
      logger,
      runScaffold: async (_command, cwd) => {
        attempts.push(basename(cwd));
        return {
          exitCode: 1,
          stderr: `${basename(cwd)} failed`,
          stdout: "",
        };
      },
    });

    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toMatch(/^clerk-fixture-first-/);
    expect(attempts[1]).toMatch(/^clerk-fixture-second-/);
    expect(result.failedFixtures).toEqual(["first", "second"]);
    expect(errors.at(-1)).toBe("❌ Fixture refresh failed for: first, second");
  });
});
