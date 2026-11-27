/**
 * Cross-platform "open this URL in the user's browser".
 *
 * A single hard-coded launcher fails on headless Linux without xdg-utils, on
 * WSL (where xdg-open exists but doesn't launch the host browser), and on
 * Linux with `xdg-open` pointing at a broken handler. So this tries an ordered
 * list of candidate launchers per platform, moving on when the spawn reports
 * the binary missing, and answers whether one launched so the caller can show
 * the URL instead. For the auth flow that's critical, since the OAuth callback
 * cannot complete without the user reaching the URL.
 */

import { Context, Duration, Effect, FileSystem, Layer, Option } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { optionalEnv } from "./environment.ts";
import { HostCapability } from "./host-execution.ts";

/** Outcome of a `Browser.open` call. */
export type OpenResult =
  | { ok: true; launcher: string }
  | { ok: false; reason: "no-launcher" | "spawn-failed" };

/**
 * Candidate browser-launcher binaries per platform, in preference order.
 * The first one that exists on PATH wins.
 */
export const LAUNCHERS: Record<NodeJS.Platform, readonly string[]> = {
  darwin: ["open"],
  win32: ["start"],
  linux: ["xdg-open", "gnome-open", "kde-open", "sensible-browser"],
  // Other platforms (freebsd, openbsd, sunos, aix, android) get xdg-open as
  // a best guess.
  aix: ["xdg-open"],
  android: ["xdg-open"],
  freebsd: ["xdg-open"],
  haiku: ["xdg-open"],
  netbsd: ["xdg-open"],
  openbsd: ["xdg-open"],
  sunos: ["xdg-open"],
  cygwin: ["start"],
};

/**
 * Launcher chain for WSL (Windows Subsystem for Linux), where the goal is to
 * reach the *Windows host's* browser, not a Linux one:
 *
 *  1. `wslview` (from wslu) — purpose-built for this, but not always installed
 *  2. `powershell.exe` — present on PATH in every default WSL install via
 *     Windows interop (/mnt/c/...); `Start-Process <url>` opens the host's
 *     default browser
 *  3. `xdg-open` and friends — last resort, useful under WSLg with a Linux
 *     browser installed
 *
 * `explorer.exe` is deliberately absent: it opens URLs fine but always exits
 * with code 1, which our fast-non-zero-exit failure detection would misread
 * as a launch failure.
 */
export const WSL_LAUNCHERS = ["wslview", "powershell.exe", ...LAUNCHERS.linux] as const;

/**
 * Build the spawn command for a given launcher.
 *
 * - `start` (Windows): invoked via cmd.exe. The entire command is passed as a
 *   single string after `/c` so that cmd.exe parses it exactly as if typed at
 *   the prompt: `start "" "https://..."`. The empty `""` is the window title
 *   (otherwise `start` interprets a quoted URL as the title), and the URL is
 *   quoted so `&` in OAuth query strings is not treated as a cmd.exe command
 *   separator.
 * - `powershell.exe` (WSL interop): `Start-Process '<url>'` with the URL in
 *   single quotes so `&` is not treated as a PowerShell operator; embedded
 *   single quotes are doubled per PowerShell quoting rules.
 */
export function launchCommand(launcher: string, url: string): string[] {
  if (launcher === "start") return ["cmd.exe", "/c", `start "" "${url}"`];
  if (launcher === "powershell.exe") {
    return [
      "powershell.exe",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `Start-Process '${url.replace(/'/g, "''")}'`,
    ];
  }
  return [launcher, url];
}

/**
 * How long a launcher gets to fail. Real launchers hand off to the OS and
 * exit within a few ms; one still running after this is treated as success.
 * The case worth catching is a fast non-zero exit, as from `xdg-open` with
 * no display, which would otherwise leave the login waiting on a browser
 * that never opened.
 */
const LAUNCH_GRACE = Duration.millis(150);

/**
 * The launcher is not installed, so the next candidate is tried.
 */
const MISSING = "missing" as const;

const spawnFailed = () => Effect.succeed<OpenResult>({ ok: false, reason: "spawn-failed" });

/**
 * Opens URLs in the user's default browser.
 */
export class Browser extends Context.Service<
  Browser,
  {
    /**
     * Try to open `url`. Never fails: the caller shows the URL when the
     * result is not ok.
     */
    open(url: string): Effect.Effect<OpenResult>;
  }
>()("clerk-cli/lib/Browser") {
  /**
   * The browser launcher for `platform`.
   */
  static layerFrom(
    platform: NodeJS.Platform,
  ): Layer.Layer<
    Browser,
    never,
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | HostCapability
  > {
    return Layer.effect(
      Browser,
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fs = yield* FileSystem.FileSystem;
        const host = yield* HostCapability;
        const wslEnv = [yield* optionalEnv("WSL_DISTRO_NAME"), yield* optionalEnv("WSL_INTEROP")];

        // WSL2 sets `WSL_DISTRO_NAME` and `WSL_INTEROP`; older WSL1 and
        // sanitized environments are recognised by /proc/version.
        const isWsl = Effect.gen(function* () {
          if (platform !== "linux") return false;
          if (wslEnv.some(Option.exists((value) => value !== ""))) return true;
          return yield* fs.readFileString("/proc/version").pipe(
            Effect.map((version) => /microsoft/i.test(version)),
            Effect.orElseSucceed(() => false),
          );
        });

        /**
         * Spawn one launcher. `start` is a cmd.exe builtin, so its command
         * line runs through the shell, which Node passes to cmd.exe verbatim
         * so the quotes around the URL survive.
         */
        const spawn = (launcher: string, url: string) => {
          const ignore = { stdin: "ignore", stdout: "ignore", stderr: "ignore" } as const;
          if (launcher === "start") {
            const [, , commandLine] = launchCommand(launcher, url);
            return spawner.spawn(ChildProcess.make(commandLine!, [], { ...ignore, shell: true }));
          }
          const [command, ...args] = launchCommand(launcher, url);
          return spawner.spawn(ChildProcess.make(command!, args, ignore));
        };

        const launch = (launcher: string, url: string) =>
          Effect.scoped(
            Effect.gen(function* () {
              const handle = yield* spawn(launcher, url);
              // Detached from this run: closing the scope must not take the
              // browser the launcher started down with it.
              yield* handle.unref;
              const exited = yield* Effect.timeoutOption(handle.exitCode, LAUNCH_GRACE);
              if (Option.isSome(exited) && exited.value !== 0) {
                return yield* Effect.fail(new Error("spawn-failed"));
              }
              return { ok: true as const, launcher };
            }),
          ).pipe(
            Effect.catchTag("PlatformError", (error) =>
              error.reason._tag === "NotFound" ? Effect.succeed(MISSING) : Effect.fail(error),
            ),
          );

        const open = Effect.fn("Browser.open")(
          function* (url: string) {
            const candidates = (yield* isWsl)
              ? WSL_LAUNCHERS
              : (LAUNCHERS[platform] ?? ["xdg-open"]);
            for (const launcher of candidates) {
              const result = yield* host.browserLaunch(
                { operation: "open", target: url, label: launcher },
                launch(launcher, url),
              );
              if (result !== MISSING) return result;
            }
            return { ok: false as const, reason: "no-launcher" as const };
          },
          // Defects too: nothing here may fail the login.
          Effect.catch(spawnFailed),
          Effect.catchDefect(spawnFailed),
        );

        return Browser.of({ open });
      }),
    );
  }

  static readonly layer = Browser.layerFrom(process.platform);
}
