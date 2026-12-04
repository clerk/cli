/**
 * The CLI's own installs, for `clerk update` on the Effect code path: the
 * running version and its release channel, the npm registry's latest release,
 * every `clerk` on PATH and the package manager that owns each, and the
 * global install that replaces one.
 *
 * Ownership is decided by path: a resolved binary belongs to the package
 * manager whose install directory contains it. asdf shims are chased to the
 * real binary with `asdf which`.
 */

import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import { Clock, Context, type Duration, Effect, FileSystem, Layer, Option, Stream } from "effect";
import { HttpClientRequest } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { NPM_REGISTRY_URL, UPDATE_CACHE_FILE, UPDATE_PACKAGE_NAME } from "../startup/constants.ts";
import { optionalEnv } from "./environment.ts";
import { UpdateCheckError, UpdateInstallError, UsageError } from "./errors.ts";
import { ClerkHttpClient, isOkStatus } from "./fetch.ts";
import { Log } from "./log.ts";
import { pathLookup } from "./package-manager.ts";
import { inferChannelFromVersion } from "../startup/update-check.ts";
import { CURRENT_VERSION, IS_DEV_BUILD } from "../startup/version.ts";

// ── Types ────────────────────────────────────────────────────────────────────

/** How the CLI was installed globally. */
export type InstallOwner = "npm" | "bun" | "pnpm" | "yarn" | "homebrew";

/** Package directory for each package manager present on the system. */
export type InstallDirs = Partial<Record<InstallOwner, string>>;

/** A `clerk` install found on PATH. */
export type InstallTarget = {
  /** Path as it appears on PATH (shown to the user). */
  readonly displayPath: string;
  /** Underlying binary after asdf-shim resolution; equal to displayPath for non-shim targets. */
  readonly resolvedPath: string;
  readonly owner: InstallOwner | null;
};

/**
 * The binary this process is running. A platform slot with the build's
 * values as its default, so tests can stand in a release build.
 */
export const RunningBinary = Context.Reference<{
  readonly version: string;
  readonly isDevBuild: boolean;
  readonly execPath: string;
}>("clerk-cli/lib/RunningBinary", {
  defaultValue: () => ({
    version: CURRENT_VERSION,
    isDevBuild: IS_DEV_BUILD,
    execPath: process.execPath,
  }),
});

// ── Ownership decision ──────────────────────────────────────────────────────

export function isHomebrewPath(execPath: string): boolean {
  // Matches:
  //   /opt/homebrew/Cellar/clerk/...              (macOS Apple Silicon)
  //   /usr/local/Cellar/clerk/...                 (macOS Intel)
  //   /home/linuxbrew/.linuxbrew/Cellar/clerk/... (Linuxbrew)
  return /\/Cellar\/clerk\//.test(execPath);
}

/**
 * Maps a resolved binary path to its owning installer, or `null` if none
 * matches. Homebrew is checked first via its distinctive Cellar pattern. PM
 * dirs are matched with a trailing separator (so `/a/b` doesn't match
 * `/a/bother`); when multiple match due to nested prefixes, the longest match
 * wins.
 *
 * `null` is the refuse-rather-than-guess signal; callers must NOT default to
 * "npm" on no match.
 */
export function ownerOfBinary(binaryPath: string, installDirs: InstallDirs): InstallOwner | null {
  if (isHomebrewPath(binaryPath)) return "homebrew";

  // Windows paths are case-insensitive and can mix forward/back slashes after
  // realpath (e.g. `C:\…` vs `c:\…`). They can also come back with the Win32
  // extended-length prefix `\\?\` (realpath returns this for deep trees), or
  // the UNC variant `\\?\UNC\server\share\…` which is the same as
  // `\\server\share\…`. Normalize all of these before comparison.
  const target = normalizeWindowsPath(binaryPath);

  let best: { installer: InstallOwner; len: number } | null = null;
  for (const [pm, dir] of Object.entries(installDirs) as Array<[InstallOwner, string]>) {
    if (!dir) continue;
    const normalizedDir = normalizeWindowsPath(dir);
    const prefix = normalizedDir + sep;
    if (!target.startsWith(prefix)) continue;
    if (!best || normalizedDir.length > best.len) {
      best = { installer: pm, len: normalizedDir.length };
    }
  }
  return best?.installer ?? null;
}

/**
 * Index of the candidate install that owns `execPath` (the currently-running
 * binary), or `-1` if none matches.
 *
 * Matching is by owning installer, not path equality: `PATH` exposes a
 * symlink/shim (e.g. `~/.bun/bin/clerk`) while `process.execPath` lands on the
 * platform binary beneath it (e.g.
 * `~/.bun/install/global/node_modules/@clerk/cli-<arch>/bin/clerk`). Both
 * resolve to the same owner under `installDirs`, which uniquely identifies
 * the install (each installer tracks one active dir).
 *
 * Inactive asdf-nodejs versions: when the running binary sits under an asdf
 * nodejs install that is NOT the shell's currently-active one,
 * `installDirs.npm` (from `npm root -g`) points at a sibling version, so
 * `ownerOfBinary(execPath, installDirs)` returns `null` and this helper
 * returns `-1`. Callers fall back to PATH order rather than mismatching
 * against the active version.
 */
export function findRunningInstallIndex(
  candidates: ReadonlyArray<{ resolvedPath: string }>,
  execPath: string,
  installDirs: InstallDirs,
): number {
  const execOwner = ownerOfBinary(execPath, installDirs);
  if (execOwner === null) return -1;
  return candidates.findIndex((c) => ownerOfBinary(c.resolvedPath, installDirs) === execOwner);
}

/**
 * Strips Win32 namespace prefixes (`\\?\` and `\\?\UNC\`), unifies slashes to
 * the platform separator, and lowercases on Windows. No-op on POSIX.
 */
function normalizeWindowsPath(p: string): string {
  if (process.platform !== "win32") return p;
  let out = p;
  if (out.startsWith("\\\\?\\UNC\\")) out = "\\\\" + out.slice(8);
  else if (out.startsWith("\\\\?\\")) out = out.slice(4);
  return out.toLowerCase().replace(/\//g, sep);
}

// ── asdf paths ───────────────────────────────────────────────────────────────

// asdf shims are bash scripts, not symlinks. `realpath` returns the shim
// itself, so ownerOfBinary can't match it against an installer's package dir.
// `asdf which` is the only way to chase the shim to the real binary.

export function isAsdfShimPath(path: string, asdfDataDir: string): boolean {
  return path.startsWith(join(asdfDataDir, "shims") + sep);
}

export function asdfPluginFromPath(path: string, asdfDataDir: string): string | null {
  const prefix = join(asdfDataDir, "installs") + sep;
  if (!path.startsWith(prefix)) return null;
  const plugin = path.slice(prefix.length).split(sep)[0];
  return plugin || null;
}

// ── Install commands ────────────────────────────────────────────────────────

// Human-facing upgrade-Clerk commands. Intentionally NOT built from
// `pmInstallCommand`: that helper adds `--ignore-pnpmfile` / `--ignore-scripts`
// to defend `clerk init`'s spawn in attacker-controlled cwd. Those flags
// don't belong in an upgrade hint a user copy-pastes to install the trusted
// `clerk` package globally — postinstall scripts are how some PMs link the
// binary into PATH.
const GLOBAL_UPDATE_COMMANDS = {
  bun: ["bun", "add", "-g"],
  pnpm: ["pnpm", "add", "-g"],
  npm: ["npm", "install", "-g"],
  yarn: ["yarn", "global", "add"],
} satisfies Record<Exclude<InstallOwner, "homebrew">, ReadonlyArray<string>>;

/** The global install that updates `installer`'s clerk, as argv. */
function globalInstallArgs(installer: InstallOwner, packageSpec: string): ReadonlyArray<string> {
  // Homebrew installs whatever its tap publishes; it can't pin a version.
  if (installer === "homebrew") return ["brew", "upgrade", UPDATE_PACKAGE_NAME];
  return [...GLOBAL_UPDATE_COMMANDS[installer], packageSpec];
}

/** Human-readable install/update command for the given installer. */
export function globalInstallCommand(installer: InstallOwner, packageSpec: string): string {
  return globalInstallArgs(installer, packageSpec).join(" ");
}

// ── Service ──────────────────────────────────────────────────────────────────

const REGISTRY_TIMEOUT = "1500 millis";

// 1500ms matches the registry timeout.
const PM_PROBE_TIMEOUT = "1500 millis";

const isNonEmpty = (value: string) => value !== "";

/**
 * The CLI's installs, and the update that replaces one.
 */
export class Installer extends Context.Service<Installer>()("clerk-cli/lib/Installer", {
  make: Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const log = yield* Log;
    const registry = (yield* ClerkHttpClient).client("update-check");
    const running = yield* RunningBinary;
    const channelOverride = Option.filter(yield* optionalEnv("CLERK_UPDATE_CHANNEL"), isNonEmpty);
    const lookup = yield* pathLookup;
    const bunRoot = Option.filter(yield* optionalEnv("BUN_INSTALL"), isNonEmpty).pipe(
      Option.getOrElse(() => join(homedir(), ".bun")),
    );
    const asdfDataDir = Option.filter(yield* optionalEnv("ASDF_DATA_DIR"), isNonEmpty).pipe(
      Option.getOrElse(() => join(homedir(), ".asdf")),
    );

    /**
     * Run a process to completion with stdin detached. Fails only when it
     * could not be spawned.
     */
    const run = (
      command: string,
      args: ReadonlyArray<string>,
      options: ChildProcess.CommandOptions = {},
    ) =>
      Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(
            ChildProcess.make(command, args, { stdin: "ignore", ...options }),
          );
          const [stdout, stderr, exitCode] = yield* Effect.all(
            [
              Stream.mkString(Stream.decodeText(handle.stdout)),
              Stream.mkString(Stream.decodeText(handle.stderr)),
              handle.exitCode,
            ],
            { concurrency: "unbounded" },
          );
          return { stdout, stderr, exitCode: exitCode as number };
        }),
      );

    /** `realpath` that returns the input path unchanged on any error. */
    const safeRealpath = (path: string) => fs.realPath(path).pipe(Effect.orElseSucceed(() => path));

    // ── Versions ──

    const latestVersion = Effect.fn("Installer.latestVersion")(function* (
      channel: string,
      options?: { readonly timeout?: Duration.Input },
    ) {
      const url = `${NPM_REGISTRY_URL}${encodeURIComponent(UPDATE_PACKAGE_NAME)}`;
      const data = yield* Effect.gen(function* () {
        const response = yield* registry.execute(
          HttpClientRequest.get(url).pipe(
            HttpClientRequest.setHeader("Accept", "application/vnd.npm.install-v1+json"),
          ),
        );
        if (!isOkStatus(response)) {
          return yield* new UpdateCheckError({
            reason: { _tag: "Status", status: response.status },
          });
        }
        return yield* response.json;
      }).pipe(
        Effect.timeout(options?.timeout ?? REGISTRY_TIMEOUT),
        // A registry that answered badly already says so; anything else (a
        // failed connection, the timeout, an unreadable body) is unreachable.
        Effect.mapError((error) =>
          error instanceof UpdateCheckError
            ? error
            : new UpdateCheckError({ reason: { _tag: "Unreachable" } }),
        ),
      );

      const malformed = new UpdateCheckError({ reason: { _tag: "Malformed" } });
      if (!data || typeof data !== "object") return yield* malformed;
      const distTags: unknown = (data as Record<string, unknown>)["dist-tags"];
      if (typeof distTags !== "object" || distTags === null) return yield* malformed;
      const version: unknown = (distTags as Record<string, unknown>)[channel];
      if (version === undefined) {
        return yield* new UsageError({ message: `Release channel "${channel}" does not exist.` });
      }
      if (typeof version !== "string" || version.length === 0) return yield* malformed;
      return version;
    });

    const writeUpdateCache = Effect.fn("Installer.writeUpdateCache")(function* (
      latest: string,
      distTag: string,
    ) {
      const checkedAt = yield* Clock.currentTimeMillis;
      yield* fs.makeDirectory(dirname(UPDATE_CACHE_FILE), { recursive: true }).pipe(
        Effect.andThen(
          fs.writeFileString(UPDATE_CACHE_FILE, JSON.stringify({ checkedAt, latest, distTag })),
        ),
        Effect.catch((error) => log.debug(`Failed to write update cache: ${error}`)),
      );
    });

    // ── Installs on this machine ──

    /**
     * Symlink-resolved absolute paths to every `clerk` binary on PATH, in
     * PATH order. Duplicates (same realpath reached via two PATH entries) are
     * collapsed; first occurrence wins so PATH order is preserved.
     */
    const findOnPath = Effect.gen(function* () {
      const resolved: string[] = [];
      for (const candidate of yield* lookup(UPDATE_PACKAGE_NAME)) {
        const real = yield* Effect.option(fs.realPath(candidate));
        if (Option.isNone(real)) continue;
        if (!resolved.includes(real.value)) resolved.push(real.value);
      }
      return resolved;
    }).pipe(Effect.withSpan("Installer.findOnPath"));

    /**
     * Run a package-manager probe with stdin detached and a hard timeout,
     * capturing trimmed stdout on success. `None` on any failure (spawn
     * error, nonzero exit, timeout, empty output).
     *
     * `COREPACK_ENABLE_DOWNLOAD_PROMPT=0` makes corepack-shimmed PMs error out
     * instead of prompting to download on first use; the timeout guards
     * against slow shims and alias scripts that hang anyway.
     */
    const probePmDir = (command: string, args: ReadonlyArray<string>) =>
      run(command, args, {
        stderr: "ignore",
        env: { COREPACK_ENABLE_DOWNLOAD_PROMPT: "0" },
        extendEnv: true,
      }).pipe(
        Effect.timeout(PM_PROBE_TIMEOUT),
        Effect.option,
        Effect.map(
          Option.flatMap(({ exitCode, stdout }) =>
            exitCode === 0
              ? Option.some(stdout.trim()).pipe(Option.filter(isNonEmpty))
              : Option.none(),
          ),
        ),
      );

    const probeDir = (command: string, args: ReadonlyArray<string>, subdir = "") =>
      Effect.flatMap(probePmDir(command, args), (dir) =>
        Option.isSome(dir)
          ? Effect.asSome(safeRealpath(join(dir.value, subdir)))
          : Effect.succeedNone,
      );

    const bunPackageDir = Effect.gen(function* () {
      const dir = join(bunRoot, "install", "global", "node_modules");
      const info = yield* Effect.option(fs.stat(dir));
      if (Option.isNone(info) || info.value.type !== "Directory") return Option.none<string>();
      return Option.some(yield* safeRealpath(dir));
    });

    /**
     * Packages directory for each PM present on the system: the parent of the
     * `@clerk/cli-<arch>/` package folder, NOT the shim or bin dir. Bun's
     * `bun pm bin -g` returns the shim dir (`~/.bun/bin`), which never matches
     * a resolved platform binary, so its install dir is used directly.
     *
     * PMs not present on the system (nonzero exit, no output) are omitted.
     */
    const packageDirs = Effect.gen(function* () {
      const [npm, pnpm, yarn, bun] = yield* Effect.all(
        [
          // `npm root -g` reports the actual global node_modules dir on both
          // platforms (POSIX: `<prefix>/lib/node_modules`; Windows:
          // `<prefix>\node_modules`, no `lib` segment).
          probeDir("npm", ["root", "-g"]),
          probeDir("pnpm", ["root", "-g"]),
          probeDir("yarn", ["global", "dir"], "node_modules"),
          bunPackageDir,
        ],
        { concurrency: "unbounded" },
      );
      const out: InstallDirs = {};
      if (Option.isSome(npm)) out.npm = npm.value;
      if (Option.isSome(pnpm)) out.pnpm = pnpm.value;
      if (Option.isSome(yarn)) out.yarn = yarn.value;
      if (Option.isSome(bun)) out.bun = bun.value;
      return out;
    }).pipe(Effect.withSpan("Installer.packageDirs"));

    /** Returns `path` unchanged when not a shim, asdf is missing, or resolution fails. */
    const resolveAsdfShim = (path: string) =>
      Effect.gen(function* () {
        if (!isAsdfShimPath(path, asdfDataDir)) return path;
        const name = path.slice((join(asdfDataDir, "shims") + sep).length).split(sep)[0];
        if (!name) return path;
        const result = yield* Effect.option(run("asdf", ["which", name]));
        if (Option.isNone(result) || result.value.exitCode !== 0) return path;
        const real = result.value.stdout.trim();
        if (!real) return path;
        return yield* safeRealpath(real);
      });

    /**
     * Every `clerk` install on PATH, with the one that owns the running
     * binary first.
     *
     * The binary the user just invoked is the authoritative update target:
     * shell hash caches (zsh/bash) and PATH ordering quirks (asdf shims before
     * `~/.bun/bin`) can make a fresh PATH walk disagree with what actually
     * ran, leaving `clerk -v` unchanged after an "Updated" message because a
     * different install got the upgrade. When the running binary isn't on
     * PATH (invoked by absolute path, PATH mutated mid-session), PATH order
     * stands.
     */
    const discoverInstalls = Effect.fn("Installer.discoverInstalls")(function* (
      installDirs: InstallDirs,
    ) {
      const [onPath, runningResolved] = yield* Effect.all(
        [findOnPath, safeRealpath(running.execPath)],
        { concurrency: "unbounded" },
      );
      const resolved = yield* Effect.forEach(onPath, resolveAsdfShim, {
        concurrency: "unbounded",
      });

      // Dedupe by resolvedPath: a shim and its resolved target shouldn't both appear.
      const unique: Array<{ displayPath: string; resolvedPath: string }> = [];
      onPath.forEach((displayPath, i) => {
        const resolvedPath = resolved[i]!;
        if (unique.some((c) => c.resolvedPath === resolvedPath)) return;
        unique.push({ displayPath, resolvedPath });
      });

      const runningIdx = findRunningInstallIndex(unique, runningResolved, installDirs);
      const reordered =
        runningIdx > 0
          ? [unique[runningIdx]!, ...unique.slice(0, runningIdx), ...unique.slice(runningIdx + 1)]
          : unique;

      // Fallback when PATH discovery yields nothing: use the running binary.
      // `resolvedPath` gets the realpath'd variant so ownerOfBinary sees the
      // same form (e.g. `/private/var/...` on macOS) that PM install dirs use —
      // otherwise an unresolved `/var/...` execPath would fail owner matching.
      const effective =
        reordered.length > 0
          ? reordered
          : [{ displayPath: running.execPath, resolvedPath: runningResolved }];

      yield* log.debug(
        `update: primary=${effective[0]!.resolvedPath} (runningIdx=${runningIdx}, execPath=${runningResolved})`,
      );

      const toTarget = (c: { displayPath: string; resolvedPath: string }): InstallTarget => ({
        displayPath: c.displayPath,
        resolvedPath: c.resolvedPath,
        owner: ownerOfBinary(c.resolvedPath, installDirs),
      });

      return { primary: toTarget(effective[0]!), others: effective.slice(1).map(toTarget) };
    });

    // ── Updating ──

    /** The installed Homebrew clerk version, `None` on failure. */
    const installedBrewVersion = Effect.gen(function* () {
      const result = yield* run("brew", ["list", "--versions", UPDATE_PACKAGE_NAME]);
      if (result.exitCode !== 0) return Option.none<string>();
      // Output shape: "clerk 0.8.4 0.8.5" (package name + one or more versions).
      // The last token is the most recently installed version that brew will use.
      const tokens = result.stdout.trim().split(/\s+/);
      return tokens.length >= 2 ? Option.fromUndefinedOr(tokens.at(-1)) : Option.none<string>();
    }).pipe(Effect.orElseSucceed(() => Option.none<string>()));

    /**
     * Replace `installer`'s clerk with `packageSpec` through a global install.
     * The package manager swaps the binary itself, so an interrupt kills the
     * install and leaves whatever the package manager left in place.
     */
    const install = Effect.fn("Installer.install")(function* (
      installer: InstallOwner,
      packageSpec: string,
      targetVersion: string,
    ) {
      const [command, ...args] = globalInstallArgs(installer, packageSpec);
      const hint = globalInstallCommand(installer, packageSpec);
      const notFound = new UpdateInstallError({ reason: { _tag: "InstallerNotFound", installer } });

      const result = yield* run(command!, args).pipe(
        Effect.catchTag("PlatformError", (error) =>
          error.reason._tag === "NotFound"
            ? Effect.fail(notFound)
            : Effect.fail(
                new UpdateInstallError({ reason: { _tag: "Failed", stderr: error.message } }),
              ),
        ),
      );
      if (result.exitCode !== 0) {
        yield* log.debug(`update: ${hint} exited ${result.exitCode}: ${result.stderr.trim()}`);
        if (result.stderr.includes("EACCES") || result.stderr.includes("permission denied")) {
          return yield* new UpdateInstallError({ reason: { _tag: "PermissionDenied", hint } });
        }
        if (result.exitCode === 127 || result.stderr.includes("not found")) return yield* notFound;
        return yield* new UpdateInstallError({
          reason: { _tag: "Failed", stderr: result.stderr.trim() },
        });
      }

      // Homebrew installs whatever version its tap currently publishes,
      // ignoring the packageSpec pin. When the tap lags the npm release,
      // `brew upgrade` exits 0 but leaves the old version in place. Verify
      // post-install and surface the mismatch so the user isn't left with a
      // stale binary believing the update succeeded.
      if (installer === "homebrew") {
        const installed = yield* installedBrewVersion;
        if (Option.isSome(installed) && installed.value !== targetVersion) {
          return yield* new UpdateInstallError({
            reason: {
              _tag: "StaleTap",
              installed: installed.value,
              expected: targetVersion,
              packageSpec,
            },
          });
        }
      }
    });

    return {
      /**
       * The running binary's version, build kind, and path.
       */
      running,
      /**
       * `CLERK_UPDATE_CHANNEL`, else the channel the running version was
       * released on.
       */
      channel: Option.getOrElse(channelOverride, () => inferChannelFromVersion(running.version)),
      /**
       * The version `channel`'s dist-tag points at on the npm registry,
       * giving the registry `timeout` (1500ms by default) to answer.
       */
      latestVersion,
      /**
       * Record `latest` as the newest release, so the update notification
       * stays quiet until the cache expires. Best-effort.
       */
      writeUpdateCache,
      packageDirs,
      discoverInstalls,
      /**
       * The asdf plugin (e.g. `nodejs`) whose install tree holds `path`.
       */
      asdfPlugin: (path: string) => Option.fromNullOr(asdfPluginFromPath(path, asdfDataDir)),
      /**
       * Regenerate an asdf plugin's shims. Modern asdf-nodejs reshims on npm
       * install, older ones don't. Best-effort.
       */
      asdfReshim: (plugin: string) => Effect.ignore(run("asdf", ["reshim", plugin])),
      install,
    } as const;
  }),
}) {
  static readonly layer: Layer.Layer<
    Installer,
    never,
    ChildProcessSpawner.ChildProcessSpawner | ClerkHttpClient | FileSystem.FileSystem | Log
  > = Layer.effect(this, this.make);
}
