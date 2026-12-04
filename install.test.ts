import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const INSTALL_SCRIPT = join(import.meta.dirname, "install.sh");

async function runInstall(...args: string[]) {
  // Under the file's own temp dir (see `src/test/setup.ts`), so a case that gets
  // past argument parsing installs there, not into /usr/local/bin or ~/.local/bin.
  const sandbox = tmpdir();
  const proc = Bun.spawn(["bash", INSTALL_SCRIPT, ...args], {
    env: { ...process.env, HOME: join(sandbox, "home"), CLERK_INSTALL_DIR: join(sandbox, "bin") },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const exitCode = await proc.exited;
  return { stdout, stderr, exitCode };
}

describe("install.sh flag validation", () => {
  test("--version without a value exits with error", async () => {
    const { stderr, exitCode } = await runInstall("--version");
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("--version requires a value");
  });

  test("--version followed by another flag exits with error", async () => {
    const { stderr, exitCode } = await runInstall("--version", "--canary");
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("--version requires a value");
  });

  test("--install-dir without a value exits with error", async () => {
    const { stderr, exitCode } = await runInstall("--install-dir");
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("--install-dir requires a value");
  });

  test("--install-dir followed by another flag exits with error", async () => {
    const { stderr, exitCode } = await runInstall("--install-dir", "--local");
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("--install-dir requires a value");
  });

  test("--artifacts-dir without a value exits with error", async () => {
    const { stderr, exitCode } = await runInstall("--artifacts-dir");
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("--artifacts-dir requires a value");
  });

  test("--artifacts-dir followed by another flag exits with error", async () => {
    const { stderr, exitCode } = await runInstall("--artifacts-dir", "--canary");
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("--artifacts-dir requires a value");
  });
});
