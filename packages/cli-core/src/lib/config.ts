/**
 * Effect counterpart to the config file helpers in `config.ts`. It reads and
 * writes the same format, so either path reads what the other wrote.
 */

import { dirname, join, resolve } from "node:path";
import { Context, Effect, FileSystem, Layer, Option, PlatformError, Schema } from "effect";
import {
  type Auth,
  type ClerkConfig,
  configTempPath,
  getConfigFile,
  MAX_LINK_HOPS,
  migrateRawConfig,
  type Profile,
  type RelayEntry,
} from "../startup/config.ts";
import { Environment } from "./environment.ts";
import { ConfigError } from "./errors.ts";
import { Git } from "./git.ts";
import { HostCapability } from "./host-execution.ts";
import { Log } from "./log.ts";

/**
 * A profile linked to a directory, and which key it was found under.
 */
export interface ResolvedProfile {
  readonly path: string;
  readonly profile: Profile;
  readonly resolvedVia: "remote" | "git-common-dir" | "directory";
  /**
   * The normalized remote, when the profile matched by another key.
   */
  readonly availableRemote: string | undefined;
}

const RawConfig = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));

/**
 * The CLI config file. A missing or malformed file reads as the default
 * config; only failing to check for, read, or write the file is a
 * {@link ConfigError}.
 */
export class CliConfig extends Context.Service<CliConfig>()("clerk-cli/lib/CliConfig", {
  make: Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const git = yield* Git;
    const host = yield* HostCapability;
    const { envName, configDir } = yield* Environment;
    const log = yield* Log;

    // Falls back to `getConfigFile`, so its test override applies to layers
    // built after it was set.
    const configPath = Option.match(configDir, {
      onNone: getConfigFile,
      onSome: (dir) => join(dir, "config.json"),
    });

    // The file a write through `path` lands on: its chain of symbolic links
    // followed to the end, which may not exist yet, as `open` would.
    const linkTarget = (
      path: string,
      hops = 0,
    ): Effect.Effect<string, PlatformError.PlatformError> =>
      hops >= MAX_LINK_HOPS
        ? Effect.fail(
            PlatformError.systemError({
              _tag: "Unknown",
              module: "FileSystem",
              method: "readLink",
              pathOrDescriptor: configPath,
              description: "too many levels of symbolic links",
            }),
          )
        : fs.readLink(path).pipe(
            Effect.matchEffect({
              onFailure: () => Effect.succeed(path),
              onSuccess: (link) => linkTarget(resolve(dirname(path), link), hops + 1),
            }),
          );

    const read = Effect.gen(function* () {
      yield* log.debug(`config: reading ${configPath}`);
      return yield* host
        .homeFs(
          { operation: "read", target: configPath, label: "CLI config directory" },
          Effect.gen(function* () {
            if (!(yield* fs.exists(configPath))) return { profiles: {} };
            return yield* fs.readFileString(configPath).pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(RawConfig)),
              Effect.map(migrateRawConfig),
              Effect.orElseSucceed((): ClerkConfig => ({ profiles: {} })),
            );
          }),
        )
        .pipe(Effect.mapError((cause) => new ConfigError({ path: configPath, cause })));
    });

    const write = Effect.fn("CliConfig.write")(function* (config: ClerkConfig) {
      yield* log.debug(`config: writing ${configPath}`);
      yield* host
        .homeFs(
          { operation: "write", target: configPath, label: "CLI config directory" },
          Effect.gen(function* () {
            yield* fs.makeDirectory(dirname(configPath), { recursive: true });
            // Renamed into place so a concurrent reader never sees a
            // truncated file (see `writeConfig`). Staged beside the file a
            // symlinked config points at, with that file's mode, so the
            // rename keeps the link and the permissions. Created with that
            // mode (see `writeConfig`); the chmod restores what the umask took.
            const target = yield* linkTarget(configPath);
            const temp = configTempPath(target);
            const mode = Option.map(
              yield* Effect.option(fs.stat(target)),
              (info) => info.mode & 0o7777,
            );
            const data = JSON.stringify(config, null, 2) + "\n";
            yield* fs
              .writeFileString(temp, data, { flag: "wx", mode: Option.getOrUndefined(mode) })
              .pipe(
                Effect.andThen(
                  Option.match(mode, {
                    onNone: () => Effect.void,
                    onSome: (mode) => fs.chmod(temp, mode),
                  }),
                ),
                Effect.andThen(fs.rename(temp, target)),
                // Also on interrupt; after the rename there is nothing left.
                Effect.ensuring(fs.remove(temp, { force: true }).pipe(Effect.ignore)),
              );
          }),
        )
        .pipe(Effect.mapError((cause) => new ConfigError({ path: configPath, cause })));
    });

    const setAuth = Effect.fn("CliConfig.setAuth")(function* (auth: Auth) {
      const config = yield* read;
      yield* write({ ...config, auth: { ...config.auth, [envName]: auth } });
    });

    const clearAuth = Effect.gen(function* () {
      // Spread and delete rather than rebuild, so the remaining keys keep
      // their order in the file.
      const config = { ...(yield* read) };
      if (config.auth) {
        const { [envName]: _cleared, ...remaining } = config.auth;
        if (Object.keys(remaining).length > 0) config.auth = remaining;
        else delete config.auth;
      }
      yield* write(config);
    });

    const setEnvironment = Effect.fn("CliConfig.setEnvironment")(function* (envName: string) {
      const config = yield* read;
      yield* write({ ...config, environment: envName });
    });

    const setTelemetryDisabled = Effect.fn("CliConfig.setTelemetryDisabled")(function* (
      disabled: boolean,
    ) {
      const config = { ...(yield* read) };
      if (disabled) {
        config.telemetryDisabled = true;
        // Opting out is an identity boundary: shed the machine id so a later
        // opt-in starts unlinkable from prior events.
        delete config.machineUuid;
      } else {
        delete config.telemetryDisabled;
      }
      yield* write(config);
    });

    const setProfile = Effect.fn("CliConfig.setProfile")(function* (
      path: string,
      profile: Profile,
    ) {
      const config = yield* read;
      yield* write({ ...config, profiles: { ...config.profiles, [path]: profile } });
    });

    const setRelayEntry = Effect.fn("CliConfig.setRelayEntry")(function* (
      key: string,
      entry: RelayEntry,
    ) {
      const config = yield* read;
      yield* write({ ...config, relay: { ...config.relay, [key]: entry } });
    });

    const removeProfile = Effect.fn("CliConfig.removeProfile")(function* (path: string) {
      const config = yield* read;
      const { [path]: _removed, ...profiles } = config.profiles;
      yield* write({ ...config, profiles });
    });

    const moveProfile = Effect.fn("CliConfig.moveProfile")(function* (
      oldPath: string,
      newPath: string,
    ) {
      const config = yield* read;
      const { [oldPath]: profile, ...profiles } = config.profiles;
      if (!profile) return;
      yield* write({ ...config, profiles: { ...profiles, [newPath]: profile } });
    });

    const resolveProfile = Effect.fn("CliConfig.resolveProfile")(function* (cwd: string) {
      const linked = (yield* read).profiles;

      // Try normalized remote URL first (cross-clone matching)
      const normalizedRemote = Option.getOrUndefined(yield* git.normalizedRemote(cwd));
      if (normalizedRemote !== undefined && linked[normalizedRemote]) {
        return Option.some<ResolvedProfile>({
          path: normalizedRemote,
          profile: linked[normalizedRemote],
          resolvedVia: "remote",
          availableRemote: undefined,
        });
      }

      // Try git repo identifier (shared across worktrees, backward compat)
      const repoId = Option.getOrUndefined(yield* git.repoIdentifier(cwd));
      if (repoId !== undefined && linked[repoId]) {
        return Option.some<ResolvedProfile>({
          path: repoId,
          profile: linked[repoId],
          resolvedVia: "git-common-dir",
          availableRemote: normalizedRemote,
        });
      }

      // Fall back to directory walking for backward compatibility
      let dir = cwd;
      while (true) {
        const profile = linked[dir];
        if (profile) {
          return Option.some<ResolvedProfile>({
            path: dir,
            profile,
            resolvedVia: "directory",
            availableRemote: normalizedRemote,
          });
        }
        const parent = join(dir, "..");
        if (parent === dir) return Option.none<ResolvedProfile>();
        dir = parent;
      }
    });

    return {
      /**
       * The config file's path, whether or not it exists.
       */
      path: configPath,
      read,
      write,
      /**
       * The account recorded for the active environment.
       */
      auth: Effect.map(read, (config) => Option.fromNullishOr(config.auth?.[envName])),
      setAuth,
      /**
       * Forget the active environment's account, dropping the `auth` section
       * once no environment has one.
       */
      clearAuth,
      /**
       * Persisted telemetry opt-out, set via `clerk telemetry disable`.
       */
      telemetryDisabled: Effect.map(read, (config) => config.telemetryDisabled === true),
      /**
       * Persist the telemetry opt-out, or remove it. Disabling also forgets
       * the machine id.
       */
      setTelemetryDisabled,
      telemetryNoticeShown: Effect.map(read, (config) => config.telemetryNoticeShown === true),
      /**
       * Persist `envName` as the environment later runs start in.
       */
      setEnvironment,
      /**
       * Link `profile` under `path` (a remote, repository identifier, or
       * directory), replacing any profile already there.
       */
      setProfile,
      /**
       * The `clerk webhooks listen` relay state stored under `key`.
       */
      relayEntry: (key: string) =>
        Effect.map(read, (config) => Option.fromNullishOr(config.relay?.[key])),
      /**
       * Store `entry` under `key`, replacing any relay state already there.
       */
      setRelayEntry,
      /**
       * Unlink the profile under `path`, if any.
       */
      removeProfile,
      /**
       * Re-key the profile under `oldPath` to `newPath`, if there is one.
       */
      moveProfile,
      /**
       * The profile linked to `cwd`: by the normalized git remote first, then
       * the repository identifier, then the nearest linked ancestor directory.
       */
      resolveProfile,
    } as const;
  }),
}) {
  static readonly layer: Layer.Layer<
    CliConfig,
    never,
    FileSystem.FileSystem | Git | HostCapability | Environment | Log
  > = Layer.effect(this, this.make);
}
