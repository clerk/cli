import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { dirname, join } from "node:path";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";

const {
  readConfig,
  writeConfig,
  setProfile,
  resolveProfile,
  ensureMachineUuid,
  getTelemetryDisabled,
  getTelemetryNoticeShown,
  markTelemetryNoticeShown,
  _setConfigDir,
} = await import("./config.ts");

describe("config", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "clerk-config-test-"));
    _setConfigDir(tempDir);
  });

  afterEach(async () => {
    _setConfigDir(undefined);
    await rm(tempDir, { recursive: true, force: true });
  });

  test("readConfig returns defaults when no file exists", async () => {
    const config = await readConfig();
    expect(config).toEqual({ profiles: {} });
  });

  test("writeConfig and readConfig roundtrip", async () => {
    const config = {
      auth: { production: { userId: "user_123" } },
      profiles: {
        "/path/to/project": {
          workspaceId: "org_abc",
          appId: "app_def",
          instances: { development: "ins_ghi" },
        },
      },
    };
    await writeConfig(config);
    const result = await readConfig();
    expect(result.auth).toEqual(config.auth);
    expect(result.profiles).toEqual(config.profiles);
  });

  test("a read during writeConfig sees the old or the new config, never a partial file", async () => {
    // Large enough that the write isn't a single syscall.
    const profiles = (tag: string) =>
      Object.fromEntries(
        Array.from({ length: 20_000 }, (_, i) => [
          `/project/${tag}/${i}`,
          { workspaceId: "org_abc", appId: `app_${i}`, instances: { development: "ins_ghi" } },
        ]),
      );
    const before = { profiles: profiles("old"), telemetryNoticeShown: true };
    const after = { profiles: profiles("new"), telemetryNoticeShown: true };
    await writeConfig(before);

    let done = false;
    const writing = writeConfig(after).finally(() => {
      done = true;
    });
    const seen: boolean[] = [];
    while (!done) {
      seen.push((await readConfig()).telemetryNoticeShown === true);
    }
    await writing;

    expect(seen.every(Boolean)).toBe(true);
    expect((await readConfig()).profiles).toEqual(after.profiles);
  });

  test("writeConfig leaves no temporary file behind", async () => {
    await writeConfig({ profiles: {} });
    const { readdir } = await import("node:fs/promises");
    expect(await readdir(tempDir)).toEqual(["config.json"]);
  });

  test("writeConfig writes through a symlinked config and keeps the link", async () => {
    const real = join(tempDir, "dotfiles", "config.json");
    await mkdir(dirname(real));
    await writeFile(real, '{"profiles":{}}');
    await symlink(real, join(tempDir, "config.json"));

    await writeConfig({ profiles: {}, telemetryNoticeShown: true });

    expect((await lstat(join(tempDir, "config.json"))).isSymbolicLink()).toBe(true);
    expect(JSON.parse(await readFile(real, "utf8"))).toStrictEqual({
      profiles: {},
      telemetryNoticeShown: true,
    });
    expect(await readdir(dirname(real))).toEqual(["config.json"]);
  });

  test("writeConfig creates the target of a dangling config link, as a write through it would", async () => {
    const real = join(tempDir, "dotfiles", "config.json");
    await mkdir(dirname(real));
    await symlink("dotfiles/config.json", join(tempDir, "config.json"));

    await writeConfig({ profiles: {} });

    expect((await lstat(join(tempDir, "config.json"))).isSymbolicLink()).toBe(true);
    expect(JSON.parse(await readFile(real, "utf8"))).toStrictEqual({ profiles: {} });
  });

  test("writeConfig keeps the config file's mode", async () => {
    await writeConfig({ profiles: {} });
    await chmod(join(tempDir, "config.json"), 0o600);

    await writeConfig({ profiles: {}, telemetryNoticeShown: true });

    expect((await stat(join(tempDir, "config.json"))).mode & 0o777).toBe(0o600);
  });

  test("writeConfig never exposes the config's contents wider than its mode", async () => {
    await writeConfig({ profiles: {} });
    await chmod(join(tempDir, "config.json"), 0o600);

    // The temporary file's mode as soon as its contents are on disk, before
    // the chmod that follows could narrow it.
    const staged: number[] = [];
    await writeConfig(
      { profiles: {}, telemetryNoticeShown: true },
      { afterStage: async (temp) => void staged.push((await stat(temp)).mode & 0o777) },
    );

    expect(staged).toHaveLength(1);
    expect(staged[0]! & ~0o600).toBe(0);
    expect((await stat(join(tempDir, "config.json"))).mode & 0o777).toBe(0o600);
  });

  test("a failed writeConfig leaves no temporary file behind", async () => {
    // A folder in the config's place makes the rename fail.
    await mkdir(join(tempDir, "config.json"));

    await expect(writeConfig({ profiles: {} })).rejects.toThrow();

    expect(await readdir(tempDir)).toEqual(["config.json"]);
  });

  test("readConfig migrates legacy auth format", async () => {
    // Write old-format config directly
    const legacyConfig = {
      auth: { userId: "user_legacy" },
      profiles: {},
    };
    await Bun.write(`${tempDir}/config.json`, JSON.stringify(legacyConfig));
    const result = await readConfig();
    expect(result.auth).toEqual({ production: { userId: "user_legacy" } });
  });

  test("resolveProfile finds exact match", async () => {
    await setProfile("/projects/my-app", {
      workspaceId: "org_1",
      appId: "app_1",
      instances: { development: "ins_1" },
    });
    const result = await resolveProfile("/projects/my-app");
    expect(result?.path).toBe("/projects/my-app");
    expect(result?.profile.appId).toBe("app_1");
  });

  test("resolveProfile walks up parent directories", async () => {
    await setProfile("/projects/my-app", {
      workspaceId: "org_1",
      appId: "app_1",
      instances: { development: "ins_1" },
    });
    const result = await resolveProfile("/projects/my-app/src/components");
    expect(result?.path).toBe("/projects/my-app");
  });

  test("resolveProfile returns undefined when no match", async () => {
    const result = await resolveProfile("/some/random/path");
    expect(result).toBeUndefined();
  });

  describe("telemetry config", () => {
    test("ensureMachineUuid generates once and persists", async () => {
      const first = await ensureMachineUuid();
      expect(first).toMatch(/^[0-9a-f-]{36}$/);
      const second = await ensureMachineUuid();
      expect(second).toBe(first);
    });

    test("machineUuid survives readConfig round-trip with other fields", async () => {
      const uuid = await ensureMachineUuid();
      await setProfile("/p", { workspaceId: "", appId: "app_1", instances: { development: "i" } });
      const config = await readConfig();
      expect(config.machineUuid).toBe(uuid);
    });

    test("markTelemetryNoticeShown returns true exactly once", async () => {
      expect(await markTelemetryNoticeShown()).toBe(true);
      expect(await markTelemetryNoticeShown()).toBe(false);
    });

    test("getTelemetryNoticeShown peeks without mutating", async () => {
      expect(await getTelemetryNoticeShown()).toBe(false);
      expect(await getTelemetryNoticeShown()).toBe(false);
      await markTelemetryNoticeShown();
      expect(await getTelemetryNoticeShown()).toBe(true);
    });

    test("getTelemetryDisabled reads the persisted opt-out", async () => {
      expect(await getTelemetryDisabled()).toBe(false);
      await writeConfig({ ...(await readConfig()), telemetryDisabled: true });
      expect(await getTelemetryDisabled()).toBe(true);
    });

    test("telemetryDisabled survives a round-trip with other config writes", async () => {
      await writeConfig({ ...(await readConfig()), telemetryDisabled: true });
      await setProfile("/p", { workspaceId: "", appId: "app_1", instances: { development: "i" } });
      expect(await getTelemetryDisabled()).toBe(true);
    });
  });
});
