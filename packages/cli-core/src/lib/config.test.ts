import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { Deferred, Effect, Exit, Fiber, FileSystem, Layer, Option, PlatformError } from "effect";
import { fakeEnvironment, inMemoryFileSystem } from "../test/lib/platform.ts";
import { useCaptureLog } from "../test/lib/stubs.ts";
import { _setConfigDir, readConfig, setProfile, writeConfig } from "../startup/config.ts";
import { CliConfig } from "./config.ts";
import { ConfigError } from "./errors.ts";
import { Git } from "./git.ts";
import { HostCapability } from "./host-execution.ts";
import { setLogLevel } from "../startup/log.ts";
import { Log } from "./log.ts";

const CONFIG_DIR = "/fake-clerk";
const CONFIG_PATH = `${CONFIG_DIR}/config.json`;

/**
 * A Git that finds no repository anywhere.
 */
const noGit = Layer.succeed(
  Git,
  Git.of({
    repoRoot: () => Effect.succeedNone,
    repoIdentifier: () => Effect.succeedNone,
    normalizedRemote: () => Effect.succeedNone,
    ensureGitignoreEntry: () => Effect.void,
    hasUncommittedChanges: () => Effect.succeed(false),
    fileStatus: () => Effect.succeed("unknown"),
    tracks: () => Effect.succeed(false),
  }),
);

const configLayer = (
  fs: FileSystem.FileSystem,
  options: { envName?: string; configDir?: string } = {},
) =>
  CliConfig.layer.pipe(
    Layer.provide(Layer.succeed(FileSystem.FileSystem, fs)),
    Layer.provide(noGit),
    Layer.provide(HostCapability.layer),
    Layer.provide(
      fakeEnvironment({
        envName: options.envName ?? "production",
        configDir: Option.fromNullishOr(options.configDir),
      }),
    ),
    Layer.provide(Log.layer),
  );

const run = <A, E>(
  fs: FileSystem.FileSystem,
  program: Effect.Effect<A, E, CliConfig>,
  options: { envName?: string; configDir?: string } = {},
) => Effect.runPromise(Effect.exit(program.pipe(Effect.provide(configLayer(fs, options)))));

const config = Effect.gen(function* () {
  return yield* CliConfig;
});

const read = Effect.gen(function* () {
  return yield* (yield* CliConfig).read;
});

const flags = Effect.gen(function* () {
  const config = yield* CliConfig;
  return {
    telemetryDisabled: yield* config.telemetryDisabled,
    telemetryNoticeShown: yield* config.telemetryNoticeShown,
  };
});

describe("CliConfig", () => {
  const captured = useCaptureLog();

  beforeEach(() => {
    _setConfigDir(CONFIG_DIR);
  });

  afterEach(() => {
    _setConfigDir(undefined);
    setLogLevel("info");
  });

  test("a missing file reads as the default config", async () => {
    expect(await run(inMemoryFileSystem({}), read)).toStrictEqual(Exit.succeed({ profiles: {} }));
  });

  test("unreadable JSON reads as the default config", async () => {
    expect(await run(inMemoryFileSystem({ [CONFIG_PATH]: "{not json" }), read)).toStrictEqual(
      Exit.succeed({ profiles: {} }),
    );
  });

  test("migrates the legacy bare auth object", async () => {
    const exit = await run(
      inMemoryFileSystem({
        [CONFIG_PATH]: JSON.stringify({ auth: { userId: "user_1" }, profiles: {} }),
      }),
      read,
    );

    expect(exit).toStrictEqual(
      Exit.succeed({
        profiles: {},
        environment: undefined,
        auth: { production: { userId: "user_1" } },
      }),
    );
  });

  test("path is the config file in the configured directory", async () => {
    const path = CliConfig.use((c) => Effect.succeed(c.path));

    expect(await run(inMemoryFileSystem({}), path)).toStrictEqual(Exit.succeed(CONFIG_PATH));
    expect(await run(inMemoryFileSystem({}), path, { configDir: "/elsewhere" })).toStrictEqual(
      Exit.succeed("/elsewhere/config.json"),
    );
  });

  test("logs the config read", async () => {
    setLogLevel("debug");

    await run(inMemoryFileSystem({}), read);

    expect(captured.err).toContain(`config: reading ${CONFIG_PATH}`);
  });

  test("both telemetry flags default to false", async () => {
    expect(await run(inMemoryFileSystem({}), flags)).toStrictEqual(
      Exit.succeed({ telemetryDisabled: false, telemetryNoticeShown: false }),
    );
  });

  test("exposes the stored telemetry flags", async () => {
    const exit = await run(
      inMemoryFileSystem({
        [CONFIG_PATH]: JSON.stringify({ telemetryDisabled: true, telemetryNoticeShown: true }),
      }),
      flags,
    );

    expect(exit).toStrictEqual(
      Exit.succeed({ telemetryDisabled: true, telemetryNoticeShown: true }),
    );
  });

  test("a failure to check for the file is a ConfigError", async () => {
    const fs = FileSystem.makeNoop({
      exists: (path) =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "FileSystem",
            method: "exists",
            pathOrDescriptor: path,
          }),
        ),
    });

    const exit = await run(fs, Effect.flip(read));

    const error = Exit.isSuccess(exit) ? exit.value : undefined;
    expect(error).toBeInstanceOf(ConfigError);
    expect(error?.path).toBe(CONFIG_PATH);
  });

  test("a config dir moves the file", async () => {
    const files: Record<string, string> = {};

    await run(
      inMemoryFileSystem(files),
      Effect.flatMap(config, (c) => c.setAuth({ userId: "user_1" })),
      { configDir: "/elsewhere" },
    );

    expect(Object.keys(files)).toStrictEqual(["/elsewhere/config.json"]);
  });

  test("writes pretty JSON with a trailing newline, logged under --verbose", async () => {
    setLogLevel("debug");
    const files: Record<string, string> = {};

    await run(
      inMemoryFileSystem(files),
      Effect.flatMap(config, (c) => c.write({ profiles: {} })),
    );

    expect(files[CONFIG_PATH]).toBe('{\n  "profiles": {}\n}\n');
    expect(captured.err).toContain(`config: writing ${CONFIG_PATH}`);
  });

  test("writes beside the config file and renames it into place", async () => {
    const files: Record<string, string> = { [CONFIG_PATH]: '{"profiles":{}}' };
    const fs = inMemoryFileSystem(files);
    const written: string[] = [];
    const recording = FileSystem.FileSystem.of({
      ...fs,
      writeFileString: (path, data, options) => {
        written.push(path);
        return fs.writeFileString(path, data, options);
      },
    });

    await run(
      recording,
      Effect.flatMap(config, (c) => c.write({ profiles: {}, telemetryNoticeShown: true })),
    );

    expect(written).toHaveLength(1);
    expect(written[0]).not.toBe(CONFIG_PATH);
    expect(written[0]?.startsWith(`${CONFIG_PATH}.`)).toBe(true);
    expect(Object.keys(files)).toEqual([CONFIG_PATH]);
    expect(JSON.parse(files[CONFIG_PATH] ?? "")).toStrictEqual({
      profiles: {},
      telemetryNoticeShown: true,
    });
  });

  test("a failed rename is a ConfigError and leaves no temporary file", async () => {
    const files: Record<string, string> = {};

    const exit = await run(
      inMemoryFileSystem(files, [], [CONFIG_PATH]),
      Effect.flip(Effect.flatMap(config, (c) => c.write({ profiles: {} }))),
    );

    const error = Exit.isSuccess(exit) ? exit.value : undefined;
    expect(error).toBeInstanceOf(ConfigError);
    expect(Object.keys(files)).toEqual([]);
  });

  test("writes through a symlinked config file and keeps the link", async () => {
    const files: Record<string, string> = { "/dotfiles/config.json": '{"profiles":{}}' };
    const links: Record<string, string> = { [CONFIG_PATH]: "/dotfiles/config.json" };

    await run(
      inMemoryFileSystem(files, [], [], [], links),
      Effect.flatMap(config, (c) => c.write({ profiles: {}, telemetryNoticeShown: true })),
    );

    expect(links).toStrictEqual({ [CONFIG_PATH]: "/dotfiles/config.json" });
    expect(Object.keys(files)).toEqual(["/dotfiles/config.json"]);
    expect(JSON.parse(files["/dotfiles/config.json"] ?? "")).toStrictEqual({
      profiles: {},
      telemetryNoticeShown: true,
    });
  });

  test("creates the target of a dangling config link, as a write through it would", async () => {
    const files: Record<string, string> = {};
    const links: Record<string, string> = { [CONFIG_PATH]: "/dotfiles/config.json" };

    await run(
      inMemoryFileSystem(files, [], [], [], links),
      Effect.flatMap(config, (c) => c.write({ profiles: {} })),
    );

    expect(links).toStrictEqual({ [CONFIG_PATH]: "/dotfiles/config.json" });
    expect(files).toStrictEqual({ "/dotfiles/config.json": '{\n  "profiles": {}\n}\n' });
  });

  test("keeps the config file's mode", async () => {
    const files: Record<string, string> = { [CONFIG_PATH]: '{"profiles":{}}' };
    const modes: Record<string, number> = { [CONFIG_PATH]: 0o600 };

    await run(
      inMemoryFileSystem(files, [], [], [], {}, modes),
      Effect.flatMap(config, (c) => c.write({ profiles: {} })),
    );

    expect(Object.keys(files)).toEqual([CONFIG_PATH]);
    expect(modes).toStrictEqual({ [CONFIG_PATH]: 0o600 });
  });

  test.each([
    ["0600", 0o600],
    ["0640", 0o640],
  ])("the temporary file is created at the config's mode %s, never wider", async (_, mode) => {
    const files: Record<string, string> = { [CONFIG_PATH]: '{"profiles":{}}' };
    const fs = inMemoryFileSystem(files, [], [], [], {}, { [CONFIG_PATH]: mode });
    // The mode each write leaves its file at, before anything else runs.
    const written: Array<[string, number]> = [];
    const observed = FileSystem.FileSystem.of({
      ...fs,
      writeFileString: (path, data, options) =>
        fs.writeFileString(path, data, options).pipe(
          Effect.andThen(fs.stat(path)),
          Effect.map((info) => written.push([path, info.mode])),
          Effect.orDie,
        ),
    });

    await run(
      observed,
      Effect.flatMap(config, (c) => c.write({ profiles: {} })),
    );

    expect(written).toHaveLength(1);
    expect(written[0]?.[0]).not.toBe(CONFIG_PATH);
    expect(written[0]?.[1]).toBe(mode);
  });

  test("a new config file keeps the default mode", async () => {
    const files: Record<string, string> = {};
    const modes: Record<string, number> = {};

    await run(
      inMemoryFileSystem(files, [], [], [], {}, modes),
      Effect.flatMap(config, (c) => c.write({ profiles: {} })),
    );

    expect(Object.keys(files)).toEqual([CONFIG_PATH]);
    expect(modes).toStrictEqual({});
  });

  test("an interrupted write leaves no temporary file", async () => {
    const files: Record<string, string> = { [CONFIG_PATH]: '{"profiles":{}}' };
    const fs = inMemoryFileSystem(files);

    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const renaming = yield* Deferred.make<void>();
        const stalled = FileSystem.FileSystem.of({
          ...fs,
          rename: () => Deferred.succeed(renaming, undefined).pipe(Effect.andThen(Effect.never)),
        });
        const fiber = yield* Effect.forkChild(
          Effect.flatMap(config, (c) => c.write({ profiles: {} })).pipe(
            Effect.provide(configLayer(stalled)),
          ),
        );
        yield* Deferred.await(renaming);
        expect(Object.keys(files)).toHaveLength(2);
        yield* Fiber.interrupt(fiber);
        return yield* Fiber.await(fiber);
      }),
    );

    expect(Exit.hasInterrupts(exit)).toBe(true);
    expect(Object.keys(files)).toEqual([CONFIG_PATH]);
  });

  test("setAuth records the active environment's account beside the others", async () => {
    const files = {
      [CONFIG_PATH]: JSON.stringify({ profiles: {}, auth: { production: { userId: "user_1" } } }),
    };

    await run(
      inMemoryFileSystem(files),
      Effect.flatMap(config, (c) => c.setAuth({ userId: "user_2" })),
      { envName: "staging" },
    );

    expect(JSON.parse(files[CONFIG_PATH]!)).toStrictEqual({
      profiles: {},
      auth: { production: { userId: "user_1" }, staging: { userId: "user_2" } },
    });
  });

  test("setEnvironment persists the chosen environment beside the rest of the config", async () => {
    const files = {
      [CONFIG_PATH]: JSON.stringify({ profiles: {}, auth: { production: { userId: "user_1" } } }),
    };

    const exit = await run(
      inMemoryFileSystem(files),
      Effect.flatMap(config, (c) => c.setEnvironment("staging")),
    );

    expect(exit).toStrictEqual(Exit.void);
    expect(JSON.parse(files[CONFIG_PATH]!)).toStrictEqual({
      profiles: {},
      auth: { production: { userId: "user_1" } },
      environment: "staging",
    });
  });

  test("auth reads only the active environment's account", async () => {
    const files = {
      [CONFIG_PATH]: JSON.stringify({ profiles: {}, auth: { production: { userId: "user_1" } } }),
    };
    const auth = Effect.flatMap(config, (c) => c.auth);

    expect(await run(inMemoryFileSystem(files), auth)).toStrictEqual(
      Exit.succeed(Option.some({ userId: "user_1" })),
    );
    expect(await run(inMemoryFileSystem(files), auth, { envName: "staging" })).toStrictEqual(
      Exit.succeed(Option.none()),
    );
  });

  test("clearAuth removes only the active environment's account", async () => {
    const files = {
      [CONFIG_PATH]: JSON.stringify({
        profiles: {},
        auth: { production: { userId: "user_1" }, staging: { userId: "user_2" } },
      }),
    };

    await run(
      inMemoryFileSystem(files),
      Effect.flatMap(config, (c) => c.clearAuth),
      { envName: "staging" },
    );

    expect(JSON.parse(files[CONFIG_PATH]!)).toStrictEqual({
      profiles: {},
      auth: { production: { userId: "user_1" } },
    });
  });

  test("clearAuth drops the auth section once it is empty", async () => {
    const files = {
      [CONFIG_PATH]: JSON.stringify({
        environment: "production",
        auth: { production: { userId: "user_1" } },
        profiles: {},
      }),
    };

    await run(
      inMemoryFileSystem(files),
      Effect.flatMap(config, (c) => c.clearAuth),
    );

    expect(files[CONFIG_PATH]).toBe('{\n  "environment": "production",\n  "profiles": {}\n}\n');
  });

  test("relayEntry reads the entry stored under a key", async () => {
    const files = {
      [CONFIG_PATH]: JSON.stringify({ profiles: {}, relay: { tunnel: { token: "c_AbCd123456" } } }),
    };

    expect(
      await run(
        inMemoryFileSystem(files),
        Effect.flatMap(config, (c) => c.relayEntry("tunnel")),
      ),
    ).toStrictEqual(Exit.succeed(Option.some({ token: "c_AbCd123456" })));
    expect(
      await run(
        inMemoryFileSystem(files),
        Effect.flatMap(config, (c) => c.relayEntry("other")),
      ),
    ).toStrictEqual(Exit.succeed(Option.none()));
  });

  test("relayEntry skips entries without a token", async () => {
    const files = {
      [CONFIG_PATH]: JSON.stringify({ profiles: {}, relay: { tunnel: { url: "x" } } }),
    };

    expect(
      await run(
        inMemoryFileSystem(files),
        Effect.flatMap(config, (c) => c.relayEntry("tunnel")),
      ),
    ).toStrictEqual(Exit.succeed(Option.none()));
  });

  test("setRelayEntry replaces one key and keeps the others", async () => {
    const files = {
      [CONFIG_PATH]: JSON.stringify({
        profiles: {},
        relay: { tunnel: { token: "c_old0000000" }, other: { token: "c_keep000000" } },
      }),
    };

    await run(
      inMemoryFileSystem(files),
      Effect.flatMap(config, (c) => c.setRelayEntry("tunnel", { token: "c_new0000000" })),
    );

    expect(JSON.parse(files[CONFIG_PATH]!)).toStrictEqual({
      profiles: {},
      relay: { tunnel: { token: "c_new0000000" }, other: { token: "c_keep000000" } },
    });
  });

  test("setRelayEntry creates the relay section", async () => {
    const files: Record<string, string> = {};

    await run(
      inMemoryFileSystem(files),
      Effect.flatMap(config, (c) => c.setRelayEntry("tunnel", { token: "c_AbCd123456" })),
    );

    expect(JSON.parse(files[CONFIG_PATH]!)).toStrictEqual({
      profiles: {},
      relay: { tunnel: { token: "c_AbCd123456" } },
    });
  });

  test("setTelemetryDisabled(true) persists the opt-out and sheds the machine id", async () => {
    const files = {
      [CONFIG_PATH]: JSON.stringify({ profiles: {}, machineUuid: "uuid_1" }),
    };

    await run(
      inMemoryFileSystem(files),
      Effect.flatMap(config, (c) => c.setTelemetryDisabled(true)),
    );

    expect(JSON.parse(files[CONFIG_PATH]!)).toStrictEqual({
      profiles: {},
      telemetryDisabled: true,
    });
    expect(await run(inMemoryFileSystem(files), flags)).toStrictEqual(
      Exit.succeed({ telemetryDisabled: true, telemetryNoticeShown: false }),
    );
  });

  test("setTelemetryDisabled(false) removes the flag entirely", async () => {
    const files = {
      [CONFIG_PATH]: JSON.stringify({ profiles: {}, telemetryDisabled: true }),
    };

    await run(
      inMemoryFileSystem(files),
      Effect.flatMap(config, (c) => c.setTelemetryDisabled(false)),
    );

    expect(JSON.parse(files[CONFIG_PATH]!)).toStrictEqual({ profiles: {} });
  });

  test("removeProfile removes only the profile under the path", async () => {
    const files = {
      [CONFIG_PATH]: JSON.stringify({
        profiles: {
          "github.com/acme/web": {
            workspaceId: "",
            appId: "app_1",
            instances: { development: "ins_1" },
          },
          "/elsewhere": { workspaceId: "", appId: "app_2", instances: { development: "ins_1" } },
        },
        auth: { production: { userId: "user_1" } },
      }),
    };

    await run(
      inMemoryFileSystem(files),
      Effect.flatMap(config, (c) => c.removeProfile("github.com/acme/web")),
    );

    expect(JSON.parse(files[CONFIG_PATH]!)).toStrictEqual({
      profiles: {
        "/elsewhere": { workspaceId: "", appId: "app_2", instances: { development: "ins_1" } },
      },
      auth: { production: { userId: "user_1" } },
    });
  });

  test("removeProfile leaves the config unchanged when nothing is linked under the path", async () => {
    const original = {
      profiles: {
        "/elsewhere": { workspaceId: "", appId: "app_2", instances: { development: "ins_1" } },
      },
    };
    const files = { [CONFIG_PATH]: JSON.stringify(original) };

    await run(
      inMemoryFileSystem(files),
      Effect.flatMap(config, (c) => c.removeProfile("/missing")),
    );

    expect(JSON.parse(files[CONFIG_PATH]!)).toStrictEqual(original);
  });

  test("moveProfile re-keys the profile under the new path", async () => {
    const files = {
      [CONFIG_PATH]: JSON.stringify({
        profiles: {
          "/repo": { workspaceId: "", appId: "app_1", instances: { development: "ins_1" } },
          "/elsewhere": { workspaceId: "", appId: "app_2", instances: { development: "ins_2" } },
        },
      }),
    };

    await run(
      inMemoryFileSystem(files),
      Effect.flatMap(config, (c) => c.moveProfile("/repo", "github.com/acme/web")),
    );

    expect(JSON.parse(files[CONFIG_PATH]!)).toStrictEqual({
      profiles: {
        "/elsewhere": { workspaceId: "", appId: "app_2", instances: { development: "ins_2" } },
        "github.com/acme/web": {
          workspaceId: "",
          appId: "app_1",
          instances: { development: "ins_1" },
        },
      },
    });
  });

  test("moveProfile doesn't write when nothing is linked under the old path", async () => {
    const original = JSON.stringify({ profiles: {} }, null, 4);
    const files = { [CONFIG_PATH]: original };

    await run(
      inMemoryFileSystem(files),
      Effect.flatMap(config, (c) => c.moveProfile("/missing", "github.com/acme/web")),
    );

    expect(files[CONFIG_PATH]).toBe(original);
  });

  describe("compatibility with the legacy config", () => {
    let configDir: string;

    beforeEach(async () => {
      configDir = await mkdtemp(join(tmpdir(), "clerk-config-effect-"));
      _setConfigDir(configDir);
    });

    afterEach(async () => {
      await rm(configDir, { recursive: true, force: true });
    });

    const realFs = () =>
      Effect.runPromise(
        Effect.gen(function* () {
          return yield* FileSystem.FileSystem;
        }).pipe(Effect.provide(BunFileSystem.layer)),
      );

    test("auth the Effect path wrote is read back by the legacy reader", async () => {
      await run(
        await realFs(),
        Effect.flatMap(config, (c) => c.setAuth({ userId: "user_effect" })),
      );

      expect((await readConfig()).auth).toStrictEqual({ production: { userId: "user_effect" } });
    });

    test("auth the Effect path cleared is gone for the legacy reader", async () => {
      await writeConfig({ profiles: {}, auth: { production: { userId: "user_legacy" } } });

      await run(
        await realFs(),
        Effect.flatMap(config, (c) => c.clearAuth),
      );

      expect((await readConfig()).auth).toBeUndefined();
    });

    test("a profile the Effect path removed is gone for the legacy reader", async () => {
      const profile = { workspaceId: "", appId: "app_1", instances: { development: "ins_1" } };
      await setProfile("/project", profile);
      await setProfile("/other", profile);

      await run(
        await realFs(),
        Effect.flatMap(config, (c) => c.removeProfile("/project")),
      );

      expect((await readConfig()).profiles).toStrictEqual({ "/other": profile });
    });

    test("a write through a symlinked config on disk keeps the link and updates its target", async () => {
      const real = join(configDir, "dotfiles", "config.json");
      await mkdir(dirname(real));
      await writeFile(real, '{"profiles":{}}');
      await symlink(real, join(configDir, "config.json"));

      await run(
        await realFs(),
        Effect.flatMap(config, (c) => c.setAuth({ userId: "user_effect" })),
      );

      expect((await lstat(join(configDir, "config.json"))).isSymbolicLink()).toBe(true);
      expect((await readConfig()).auth).toStrictEqual({ production: { userId: "user_effect" } });
      expect(await readdir(dirname(real))).toEqual(["config.json"]);
    });

    test("a write on disk keeps the config file's mode", async () => {
      await writeConfig({ profiles: {} });
      await chmod(join(configDir, "config.json"), 0o600);

      await run(
        await realFs(),
        Effect.flatMap(config, (c) => c.setAuth({ userId: "user_effect" })),
      );

      expect((await stat(join(configDir, "config.json"))).mode & 0o777).toBe(0o600);
    });

    test("a failed write on disk is a ConfigError and leaves no temporary file", async () => {
      // A folder in the config's place makes the rename fail.
      await mkdir(join(configDir, "config.json"));

      const exit = await run(
        await realFs(),
        Effect.flip(Effect.flatMap(config, (c) => c.write({ profiles: {} }))),
      );

      expect(Exit.isSuccess(exit) ? exit.value : undefined).toBeInstanceOf(ConfigError);
      expect(await readdir(configDir)).toEqual(["config.json"]);
    });

    test("auth the legacy path wrote is read by the Effect path", async () => {
      await writeConfig({ profiles: {}, auth: { production: { userId: "user_legacy" } } });

      expect(
        await run(
          await realFs(),
          Effect.flatMap(config, (c) => c.auth),
        ),
      ).toStrictEqual(Exit.succeed(Option.some({ userId: "user_legacy" })));
    });
  });
});
