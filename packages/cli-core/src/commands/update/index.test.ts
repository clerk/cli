import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { rehashCommand, removedPathAdvice, resolveTargets } from "./index.ts";

describe.skipIf(process.platform === "win32")("resolveTargets (Homebrew layout)", () => {
  let sandbox: string;
  let binDir: string;
  let cellarBin: string;
  let real: string;
  let savedPath: string | undefined;

  beforeEach(async () => {
    savedPath = process.env.PATH;
    sandbox = await realpath(await mkdtemp(join(tmpdir(), "clerk-update-")));
    cellarBin = join(sandbox, "Cellar", "clerk", "3.4.0", "bin");
    binDir = join(sandbox, "bin");
    await mkdir(cellarBin, { recursive: true });
    await mkdir(binDir);
    real = join(cellarBin, "clerk");
    await writeFile(real, "#!/bin/sh\necho fake");
    await chmod(real, 0o755);
    await symlink(real, join(binDir, "clerk"));
  });

  afterEach(async () => {
    process.env.PATH = savedPath;
    await rm(sandbox, { recursive: true, force: true });
  });

  test("displays the PATH symlink and matches the installer on the Cellar binary", async () => {
    process.env.PATH = binDir;
    const { primary, others } = await resolveTargets(real, {});
    expect(primary).toEqual({
      displayPath: join(binDir, "clerk"),
      resolvedPath: real,
      owner: "homebrew",
    });
    expect(others).toEqual([]);
  });

  test("a Cellar bin dir ahead of the symlink on PATH wins, since the shell runs that one", async () => {
    process.env.PATH = `${cellarBin}${delimiter}${binDir}`;
    const { primary, others } = await resolveTargets(real, {});
    expect(primary.displayPath).toBe(real);
    expect(primary.owner).toBe("homebrew");
    expect(others).toEqual([]);
  });
});

describe("rehashCommand", () => {
  let saved: { SHELL?: string; FISH_VERSION?: string };

  beforeEach(() => {
    saved = { SHELL: process.env.SHELL, FISH_VERSION: process.env.FISH_VERSION };
    delete process.env.FISH_VERSION;
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test.skipIf(process.platform === "win32").each([
    ["/bin/zsh", "hash -r"],
    ["/bin/bash", "hash -r"],
    ["/bin/tcsh", "rehash"],
    ["/opt/homebrew/bin/fish", null],
    ["/usr/bin/pwsh", null],
  ])("%s -> %p", (shell, expected) => {
    process.env.SHELL = shell;
    expect(rehashCommand()).toBe(expected);
  });
});

describe("removedPathAdvice", () => {
  let sandbox: string;

  beforeEach(async () => {
    sandbox = await mkdtemp(join(tmpdir(), "clerk-advice-"));
  });

  afterEach(async () => {
    await rm(sandbox, { recursive: true, force: true });
  });

  test("a removed folder on PATH: drop the folder from PATH", () => {
    const dir = join(sandbox, "Cellar", "clerk", "3.4.0", "bin");
    expect(removedPathAdvice(join(dir, "clerk"), "hash -r")).toBe(
      `Remove \`${dir}\` from your PATH, then run \`hash -r\` or open a new shell.`,
    );
  });

  test("a dangling link in a surviving folder: fix the link, keep the folder", () => {
    const link = join(sandbox, "clerk");
    expect(removedPathAdvice(link, null)).toBe(
      `Delete or relink \`${link}\`, then open a new shell.`,
    );
  });
});
