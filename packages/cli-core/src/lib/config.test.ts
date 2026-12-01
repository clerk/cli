import { describe, expect, it, vi } from "@effect/vitest";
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
import { captureLog, withLogLevel } from "../test/lib/effect.ts";
import { fakeHostCapability } from "../test/lib/host-capability.ts";
import { readConfig, setProfile, writeConfig } from "../startup/config.ts";
import { CliConfig } from "./config.ts";
import { ConfigError } from "./errors.ts";
import { Git } from "./git.ts";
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

/**
 * CliConfig over `fs`. The config dir is {@link CONFIG_DIR} unless given;
 * `null` leaves it unset, so the path falls back to `getConfigFile`.
 */
const configLayer = (
  fs: FileSystem.FileSystem,
  options: { envName?: string; configDir?: string | null } = {},
) =>
  CliConfig.layer.pipe(
    Layer.provide(Layer.succeed(FileSystem.FileSystem, fs)),
    Layer.provide(noGit),
    // Passes each file operation through. The live one probes the real disk
    // around `CONFIG_DIR` and warns about a sandbox in agent mode.
    Layer.provide(fakeHostCapability().layer),
    Layer.provide(
      fakeEnvironment({
        envName: options.envName ?? "production",
        configDir: Option.fromNullishOr(
          options.configDir === undefined ? CONFIG_DIR : options.configDir,
        ),
      }),
    ),
    Layer.provide(Log.layer),
  );

const run = <A, E>(
  fs: FileSystem.FileSystem,
  program: Effect.Effect<A, E, CliConfig>,
  options: { envName?: string; configDir?: string | null } = {},
) => Effect.exit(program.pipe(Effect.provide(configLayer(fs, options))));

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

/** The `log.*` output of a test, at debug level. */
const debugOutput = Effect.gen(function* () {
  yield* withLogLevel("debug");
  return yield* captureLog;
});

/**
 * A real temporary config directory, removed when the scope closes. The
 * legacy reader and writer find it through `CLERK_CONFIG_DIR` (stubbed for
 * the test), and so does CliConfig when given no config dir.
 */
const tempConfigDir = Effect.acquireRelease(
  Effect.promise(async () => {
    const dir = await mkdtemp(join(tmpdir(), "clerk-config-effect-"));
    vi.stubEnv("CLERK_CONFIG_DIR", dir);
    return dir;
  }),
  (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
);

/** The real FileSystem. */
const realFs = Effect.gen(function* () {
  return yield* FileSystem.FileSystem;
}).pipe(Effect.provide(BunFileSystem.layer));

describe("CliConfig", () => {
  it.effect("a missing file reads as the default config", () =>
    Effect.gen(function* () {
      expect(yield* run(inMemoryFileSystem({}), read)).toStrictEqual(
        Exit.succeed({ profiles: {} }),
      );
    }),
  );

  it.effect("unreadable JSON reads as the default config", () =>
    Effect.gen(function* () {
      expect(yield* run(inMemoryFileSystem({ [CONFIG_PATH]: "{not json" }), read)).toStrictEqual(
        Exit.succeed({ profiles: {} }),
      );
    }),
  );

  it.effect("migrates the legacy bare auth object", () =>
    Effect.gen(function* () {
      const exit = yield* run(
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
    }),
  );

  it.effect("path is the config file in the configured directory", () =>
    Effect.gen(function* () {
      const path = CliConfig.use((c) => Effect.succeed(c.path));

      expect(yield* run(inMemoryFileSystem({}), path)).toStrictEqual(Exit.succeed(CONFIG_PATH));
      expect(yield* run(inMemoryFileSystem({}), path, { configDir: "/elsewhere" })).toStrictEqual(
        Exit.succeed("/elsewhere/config.json"),
      );
    }),
  );

  it.effect("logs the config read", () =>
    Effect.gen(function* () {
      const captured = yield* debugOutput;
      yield* run(inMemoryFileSystem({}), read);

      expect(captured.err).toContain(`config: reading ${CONFIG_PATH}`);
    }),
  );

  it.effect("both telemetry flags default to false", () =>
    Effect.gen(function* () {
      expect(yield* run(inMemoryFileSystem({}), flags)).toStrictEqual(
        Exit.succeed({ telemetryDisabled: false, telemetryNoticeShown: false }),
      );
    }),
  );

  it.effect("exposes the stored telemetry flags", () =>
    Effect.gen(function* () {
      const exit = yield* run(
        inMemoryFileSystem({
          [CONFIG_PATH]: JSON.stringify({ telemetryDisabled: true, telemetryNoticeShown: true }),
        }),
        flags,
      );

      expect(exit).toStrictEqual(
        Exit.succeed({ telemetryDisabled: true, telemetryNoticeShown: true }),
      );
    }),
  );

  it.effect("a failure to check for the file is a ConfigError", () =>
    Effect.gen(function* () {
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

      const exit = yield* run(fs, Effect.flip(read));

      const error = Exit.isSuccess(exit) ? exit.value : undefined;
      expect(error).toBeInstanceOf(ConfigError);
      expect(error?.path).toBe(CONFIG_PATH);
    }),
  );

  it.effect("a config dir moves the file", () =>
    Effect.gen(function* () {
      const files: Record<string, string> = {};

      yield* run(
        inMemoryFileSystem(files),
        Effect.flatMap(config, (c) => c.setAuth({ userId: "user_1" })),
        { configDir: "/elsewhere" },
      );

      expect(Object.keys(files)).toStrictEqual(["/elsewhere/config.json"]);
    }),
  );

  it.effect("writes pretty JSON with a trailing newline, logged under --verbose", () =>
    Effect.gen(function* () {
      const captured = yield* debugOutput;
      const files: Record<string, string> = {};

      yield* run(
        inMemoryFileSystem(files),
        Effect.flatMap(config, (c) => c.write({ profiles: {} })),
      );

      expect(files[CONFIG_PATH]).toBe('{\n  "profiles": {}\n}\n');
      expect(captured.err).toContain(`config: writing ${CONFIG_PATH}`);
    }),
  );

  it.effect("writes beside the config file and renames it into place", () =>
    Effect.gen(function* () {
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

      yield* run(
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
    }),
  );

  it.effect("a failed rename is a ConfigError and leaves no temporary file", () =>
    Effect.gen(function* () {
      const files: Record<string, string> = {};

      const exit = yield* run(
        inMemoryFileSystem(files, [], [CONFIG_PATH]),
        Effect.flip(Effect.flatMap(config, (c) => c.write({ profiles: {} }))),
      );

      const error = Exit.isSuccess(exit) ? exit.value : undefined;
      expect(error).toBeInstanceOf(ConfigError);
      expect(Object.keys(files)).toEqual([]);
    }),
  );

  it.effect("writes through a symlinked config file and keeps the link", () =>
    Effect.gen(function* () {
      const files: Record<string, string> = { "/dotfiles/config.json": '{"profiles":{}}' };
      const links: Record<string, string> = { [CONFIG_PATH]: "/dotfiles/config.json" };

      yield* run(
        inMemoryFileSystem(files, [], [], [], links),
        Effect.flatMap(config, (c) => c.write({ profiles: {}, telemetryNoticeShown: true })),
      );

      expect(links).toStrictEqual({ [CONFIG_PATH]: "/dotfiles/config.json" });
      expect(Object.keys(files)).toEqual(["/dotfiles/config.json"]);
      expect(JSON.parse(files["/dotfiles/config.json"] ?? "")).toStrictEqual({
        profiles: {},
        telemetryNoticeShown: true,
      });
    }),
  );

  it.effect("creates the target of a dangling config link, as a write through it would", () =>
    Effect.gen(function* () {
      const files: Record<string, string> = {};
      const links: Record<string, string> = { [CONFIG_PATH]: "/dotfiles/config.json" };

      yield* run(
        inMemoryFileSystem(files, [], [], [], links),
        Effect.flatMap(config, (c) => c.write({ profiles: {} })),
      );

      expect(links).toStrictEqual({ [CONFIG_PATH]: "/dotfiles/config.json" });
      expect(files).toStrictEqual({ "/dotfiles/config.json": '{\n  "profiles": {}\n}\n' });
    }),
  );

  it.effect("keeps the config file's mode", () =>
    Effect.gen(function* () {
      const files: Record<string, string> = { [CONFIG_PATH]: '{"profiles":{}}' };
      const modes: Record<string, number> = { [CONFIG_PATH]: 0o600 };

      yield* run(
        inMemoryFileSystem(files, [], [], [], {}, modes),
        Effect.flatMap(config, (c) => c.write({ profiles: {} })),
      );

      expect(Object.keys(files)).toEqual([CONFIG_PATH]);
      expect(modes).toStrictEqual({ [CONFIG_PATH]: 0o600 });
    }),
  );

  it.effect.each([
    ["0600", 0o600],
    ["0640", 0o640],
  ] as const)("the temporary file is created at the config's mode %s, never wider", ([, mode]) =>
    Effect.gen(function* () {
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

      yield* run(
        observed,
        Effect.flatMap(config, (c) => c.write({ profiles: {} })),
      );

      expect(written).toHaveLength(1);
      expect(written[0]?.[0]).not.toBe(CONFIG_PATH);
      expect(written[0]?.[1]).toBe(mode);
    }),
  );

  it.effect("a new config file keeps the default mode", () =>
    Effect.gen(function* () {
      const files: Record<string, string> = {};
      const modes: Record<string, number> = {};

      yield* run(
        inMemoryFileSystem(files, [], [], [], {}, modes),
        Effect.flatMap(config, (c) => c.write({ profiles: {} })),
      );

      expect(Object.keys(files)).toEqual([CONFIG_PATH]);
      expect(modes).toStrictEqual({});
    }),
  );

  it.effect("an interrupted write leaves no temporary file", () =>
    Effect.gen(function* () {
      const files: Record<string, string> = { [CONFIG_PATH]: '{"profiles":{}}' };
      const fs = inMemoryFileSystem(files);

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
      const exit = yield* Fiber.await(fiber);

      expect(Exit.hasInterrupts(exit)).toBe(true);
      expect(Object.keys(files)).toEqual([CONFIG_PATH]);
    }),
  );

  it.effect("setAuth records the active environment's account beside the others", () =>
    Effect.gen(function* () {
      const files = {
        [CONFIG_PATH]: JSON.stringify({ profiles: {}, auth: { production: { userId: "user_1" } } }),
      };

      yield* run(
        inMemoryFileSystem(files),
        Effect.flatMap(config, (c) => c.setAuth({ userId: "user_2" })),
        { envName: "staging" },
      );

      expect(JSON.parse(files[CONFIG_PATH]!)).toStrictEqual({
        profiles: {},
        auth: { production: { userId: "user_1" }, staging: { userId: "user_2" } },
      });
    }),
  );

  it.effect("setEnvironment persists the chosen environment beside the rest of the config", () =>
    Effect.gen(function* () {
      const files = {
        [CONFIG_PATH]: JSON.stringify({ profiles: {}, auth: { production: { userId: "user_1" } } }),
      };

      const exit = yield* run(
        inMemoryFileSystem(files),
        Effect.flatMap(config, (c) => c.setEnvironment("staging")),
      );

      expect(exit).toStrictEqual(Exit.void);
      expect(JSON.parse(files[CONFIG_PATH]!)).toStrictEqual({
        profiles: {},
        auth: { production: { userId: "user_1" } },
        environment: "staging",
      });
    }),
  );

  it.effect("auth reads only the active environment's account", () =>
    Effect.gen(function* () {
      const files = {
        [CONFIG_PATH]: JSON.stringify({ profiles: {}, auth: { production: { userId: "user_1" } } }),
      };
      const auth = Effect.flatMap(config, (c) => c.auth);

      expect(yield* run(inMemoryFileSystem(files), auth)).toStrictEqual(
        Exit.succeed(Option.some({ userId: "user_1" })),
      );
      expect(yield* run(inMemoryFileSystem(files), auth, { envName: "staging" })).toStrictEqual(
        Exit.succeed(Option.none()),
      );
    }),
  );

  it.effect("clearAuth removes only the active environment's account", () =>
    Effect.gen(function* () {
      const files = {
        [CONFIG_PATH]: JSON.stringify({
          profiles: {},
          auth: { production: { userId: "user_1" }, staging: { userId: "user_2" } },
        }),
      };

      yield* run(
        inMemoryFileSystem(files),
        Effect.flatMap(config, (c) => c.clearAuth),
        { envName: "staging" },
      );

      expect(JSON.parse(files[CONFIG_PATH]!)).toStrictEqual({
        profiles: {},
        auth: { production: { userId: "user_1" } },
      });
    }),
  );

  it.effect("clearAuth drops the auth section once it is empty", () =>
    Effect.gen(function* () {
      const files = {
        [CONFIG_PATH]: JSON.stringify({
          environment: "production",
          auth: { production: { userId: "user_1" } },
          profiles: {},
        }),
      };

      yield* run(
        inMemoryFileSystem(files),
        Effect.flatMap(config, (c) => c.clearAuth),
      );

      expect(files[CONFIG_PATH]).toBe('{\n  "environment": "production",\n  "profiles": {}\n}\n');
    }),
  );

  it.effect("relayEntry reads the entry stored under a key", () =>
    Effect.gen(function* () {
      const files = {
        [CONFIG_PATH]: JSON.stringify({
          profiles: {},
          relay: { tunnel: { token: "c_AbCd123456" } },
        }),
      };

      expect(
        yield* run(
          inMemoryFileSystem(files),
          Effect.flatMap(config, (c) => c.relayEntry("tunnel")),
        ),
      ).toStrictEqual(Exit.succeed(Option.some({ token: "c_AbCd123456" })));
      expect(
        yield* run(
          inMemoryFileSystem(files),
          Effect.flatMap(config, (c) => c.relayEntry("other")),
        ),
      ).toStrictEqual(Exit.succeed(Option.none()));
    }),
  );

  it.effect("relayEntry skips entries without a token", () =>
    Effect.gen(function* () {
      const files = {
        [CONFIG_PATH]: JSON.stringify({ profiles: {}, relay: { tunnel: { url: "x" } } }),
      };

      expect(
        yield* run(
          inMemoryFileSystem(files),
          Effect.flatMap(config, (c) => c.relayEntry("tunnel")),
        ),
      ).toStrictEqual(Exit.succeed(Option.none()));
    }),
  );

  it.effect("setRelayEntry replaces one key and keeps the others", () =>
    Effect.gen(function* () {
      const files = {
        [CONFIG_PATH]: JSON.stringify({
          profiles: {},
          relay: { tunnel: { token: "c_old0000000" }, other: { token: "c_keep000000" } },
        }),
      };

      yield* run(
        inMemoryFileSystem(files),
        Effect.flatMap(config, (c) => c.setRelayEntry("tunnel", { token: "c_new0000000" })),
      );

      expect(JSON.parse(files[CONFIG_PATH]!)).toStrictEqual({
        profiles: {},
        relay: { tunnel: { token: "c_new0000000" }, other: { token: "c_keep000000" } },
      });
    }),
  );

  it.effect("setRelayEntry creates the relay section", () =>
    Effect.gen(function* () {
      const files: Record<string, string> = {};

      yield* run(
        inMemoryFileSystem(files),
        Effect.flatMap(config, (c) => c.setRelayEntry("tunnel", { token: "c_AbCd123456" })),
      );

      expect(JSON.parse(files[CONFIG_PATH]!)).toStrictEqual({
        profiles: {},
        relay: { tunnel: { token: "c_AbCd123456" } },
      });
    }),
  );

  it.effect("setTelemetryDisabled(true) persists the opt-out and sheds the machine id", () =>
    Effect.gen(function* () {
      const files = {
        [CONFIG_PATH]: JSON.stringify({ profiles: {}, machineUuid: "uuid_1" }),
      };

      yield* run(
        inMemoryFileSystem(files),
        Effect.flatMap(config, (c) => c.setTelemetryDisabled(true)),
      );

      expect(JSON.parse(files[CONFIG_PATH]!)).toStrictEqual({
        profiles: {},
        telemetryDisabled: true,
      });
      expect(yield* run(inMemoryFileSystem(files), flags)).toStrictEqual(
        Exit.succeed({ telemetryDisabled: true, telemetryNoticeShown: false }),
      );
    }),
  );

  it.effect("setTelemetryDisabled(false) removes the flag entirely", () =>
    Effect.gen(function* () {
      const files = {
        [CONFIG_PATH]: JSON.stringify({ profiles: {}, telemetryDisabled: true }),
      };

      yield* run(
        inMemoryFileSystem(files),
        Effect.flatMap(config, (c) => c.setTelemetryDisabled(false)),
      );

      expect(JSON.parse(files[CONFIG_PATH]!)).toStrictEqual({ profiles: {} });
    }),
  );

  it.effect("removeProfile removes only the profile under the path", () =>
    Effect.gen(function* () {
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

      yield* run(
        inMemoryFileSystem(files),
        Effect.flatMap(config, (c) => c.removeProfile("github.com/acme/web")),
      );

      expect(JSON.parse(files[CONFIG_PATH]!)).toStrictEqual({
        profiles: {
          "/elsewhere": { workspaceId: "", appId: "app_2", instances: { development: "ins_1" } },
        },
        auth: { production: { userId: "user_1" } },
      });
    }),
  );

  it.effect("removeProfile leaves the config unchanged when nothing is linked under the path", () =>
    Effect.gen(function* () {
      const original = {
        profiles: {
          "/elsewhere": { workspaceId: "", appId: "app_2", instances: { development: "ins_1" } },
        },
      };
      const files = { [CONFIG_PATH]: JSON.stringify(original) };

      yield* run(
        inMemoryFileSystem(files),
        Effect.flatMap(config, (c) => c.removeProfile("/missing")),
      );

      expect(JSON.parse(files[CONFIG_PATH]!)).toStrictEqual(original);
    }),
  );

  it.effect("moveProfile re-keys the profile under the new path", () =>
    Effect.gen(function* () {
      const files = {
        [CONFIG_PATH]: JSON.stringify({
          profiles: {
            "/repo": { workspaceId: "", appId: "app_1", instances: { development: "ins_1" } },
            "/elsewhere": { workspaceId: "", appId: "app_2", instances: { development: "ins_2" } },
          },
        }),
      };

      yield* run(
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
    }),
  );

  it.effect("moveProfile doesn't write when nothing is linked under the old path", () =>
    Effect.gen(function* () {
      const original = JSON.stringify({ profiles: {} }, null, 4);
      const files = { [CONFIG_PATH]: original };

      yield* run(
        inMemoryFileSystem(files),
        Effect.flatMap(config, (c) => c.moveProfile("/missing", "github.com/acme/web")),
      );

      expect(files[CONFIG_PATH]).toBe(original);
    }),
  );

  describe("compatibility with the legacy config", () => {
    /** Runs `program` on the real disk, with the config dir unset. */
    const runOnDisk = <A, E>(program: Effect.Effect<A, E, CliConfig>) =>
      Effect.flatMap(realFs, (fs) => run(fs, program, { configDir: null }));

    it.effect("auth the Effect path wrote is read back by the legacy reader", () =>
      Effect.gen(function* () {
        yield* tempConfigDir;
        yield* runOnDisk(Effect.flatMap(config, (c) => c.setAuth({ userId: "user_effect" })));

        expect((yield* Effect.promise(() => readConfig())).auth).toStrictEqual({
          production: { userId: "user_effect" },
        });
      }),
    );

    it.effect("auth the Effect path cleared is gone for the legacy reader", () =>
      Effect.gen(function* () {
        yield* tempConfigDir;
        yield* Effect.promise(() =>
          writeConfig({ profiles: {}, auth: { production: { userId: "user_legacy" } } }),
        );

        yield* runOnDisk(Effect.flatMap(config, (c) => c.clearAuth));

        expect((yield* Effect.promise(() => readConfig())).auth).toBeUndefined();
      }),
    );

    it.effect("a profile the Effect path removed is gone for the legacy reader", () =>
      Effect.gen(function* () {
        yield* tempConfigDir;
        const profile = { workspaceId: "", appId: "app_1", instances: { development: "ins_1" } };
        yield* Effect.promise(() => setProfile("/project", profile));
        yield* Effect.promise(() => setProfile("/other", profile));

        yield* runOnDisk(Effect.flatMap(config, (c) => c.removeProfile("/project")));

        expect((yield* Effect.promise(() => readConfig())).profiles).toStrictEqual({
          "/other": profile,
        });
      }),
    );

    it.effect(
      "a write through a symlinked config on disk keeps the link and updates its target",
      () =>
        Effect.gen(function* () {
          const configDir = yield* tempConfigDir;
          const real = join(configDir, "dotfiles", "config.json");
          yield* Effect.promise(() => mkdir(dirname(real)));
          yield* Effect.promise(() => writeFile(real, '{"profiles":{}}'));
          yield* Effect.promise(() => symlink(real, join(configDir, "config.json")));

          yield* runOnDisk(Effect.flatMap(config, (c) => c.setAuth({ userId: "user_effect" })));

          expect(
            (yield* Effect.promise(() => lstat(join(configDir, "config.json")))).isSymbolicLink(),
          ).toBe(true);
          expect((yield* Effect.promise(() => readConfig())).auth).toStrictEqual({
            production: { userId: "user_effect" },
          });
          expect(yield* Effect.promise(() => readdir(dirname(real)))).toEqual(["config.json"]);
        }),
    );

    it.effect("a write on disk keeps the config file's mode", () =>
      Effect.gen(function* () {
        const configDir = yield* tempConfigDir;
        yield* Effect.promise(() => writeConfig({ profiles: {} }));
        yield* Effect.promise(() => chmod(join(configDir, "config.json"), 0o600));

        yield* runOnDisk(Effect.flatMap(config, (c) => c.setAuth({ userId: "user_effect" })));

        expect(
          (yield* Effect.promise(() => stat(join(configDir, "config.json")))).mode & 0o777,
        ).toBe(0o600);
      }),
    );

    it.effect("a failed write on disk is a ConfigError and leaves no temporary file", () =>
      Effect.gen(function* () {
        const configDir = yield* tempConfigDir;
        // A folder in the config's place makes the rename fail.
        yield* Effect.promise(() => mkdir(join(configDir, "config.json")));

        const exit = yield* runOnDisk(
          Effect.flip(Effect.flatMap(config, (c) => c.write({ profiles: {} }))),
        );

        expect(Exit.isSuccess(exit) ? exit.value : undefined).toBeInstanceOf(ConfigError);
        expect(yield* Effect.promise(() => readdir(configDir))).toEqual(["config.json"]);
      }),
    );

    it.effect("auth the legacy path wrote is read by the Effect path", () =>
      Effect.gen(function* () {
        yield* tempConfigDir;
        yield* Effect.promise(() =>
          writeConfig({ profiles: {}, auth: { production: { userId: "user_legacy" } } }),
        );

        expect(yield* runOnDisk(Effect.flatMap(config, (c) => c.auth))).toStrictEqual(
          Exit.succeed(Option.some({ userId: "user_legacy" })),
        );
      }),
    );
  });
});
