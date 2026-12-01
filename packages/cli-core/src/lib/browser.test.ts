import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import {
  fakePlatform,
  type FakePlatformOptions,
  type ProcessResult,
} from "../test/lib/platform.ts";
import { captureLog } from "../test/lib/effect.ts";
import { Browser } from "./browser.ts";

const OAUTH_URL = "https://example.com/oauth?client_id=abc&response_type=code&state=xyz";

/**
 * Only `installed` launchers exist; `outcomes` scripts how each one exits.
 */
const launchers =
  (installed: ReadonlyArray<string>, outcomes: Record<string, ProcessResult> = {}) =>
  ({ command }: { command: string }): ProcessResult =>
    installed.includes(command) ? (outcomes[command] ?? {}) : { notFound: true };

/** Opens `url` as `platform` would, with log output kept off the terminal. */
const open = Effect.fn("open")(function* (
  platform: NodeJS.Platform,
  options: FakePlatformOptions = {},
  url = OAUTH_URL,
) {
  yield* captureLog;
  const fake = fakePlatform(options);
  const result = yield* Effect.flatMap(Browser, (browser) => browser.open(url)).pipe(
    Effect.provide(Browser.layerFrom(platform).pipe(Layer.provide(fake.layer))),
  );
  return { result, spawned: fake.spawned, hostCapabilityCalls: fake.hostCapabilityCalls };
});

const WSL = { env: { WSL_DISTRO_NAME: "Ubuntu" } };

describe("Browser", () => {
  it.effect("win32: runs start through cmd.exe with the URL quoted so & is not a separator", () =>
    Effect.gen(function* () {
      const { result, spawned } = yield* open("win32");

      expect(result).toStrictEqual({ ok: true, launcher: "start" });
      expect(spawned).toStrictEqual([{ command: `start "" "${OAUTH_URL}"`, args: [] }]);
    }),
  );

  it.effect("darwin: passes the URL to open unquoted", () =>
    Effect.gen(function* () {
      const { result, spawned } = yield* open("darwin");

      expect(result).toStrictEqual({ ok: true, launcher: "open" });
      expect(spawned).toStrictEqual([{ command: "open", args: [OAUTH_URL] }]);
    }),
  );

  it.effect("linux: uses the first launcher on PATH", () =>
    Effect.gen(function* () {
      const { result, spawned } = yield* open("linux", {
        spawn: launchers(["gnome-open", "kde-open"]),
      });

      expect(result).toStrictEqual({ ok: true, launcher: "gnome-open" });
      expect(spawned.at(-1)).toStrictEqual({ command: "gnome-open", args: [OAUTH_URL] });
    }),
  );

  it.effect("WSL: prefers wslview when installed", () =>
    Effect.gen(function* () {
      const { result } = yield* open("linux", {
        ...WSL,
        spawn: launchers(["wslview", "powershell.exe"]),
      });

      expect(result).toStrictEqual({ ok: true, launcher: "wslview" });
    }),
  );

  it.effect("WSL: falls back to powershell.exe interop when wslview is missing", () =>
    Effect.gen(function* () {
      const { result, spawned } = yield* open("linux", {
        ...WSL,
        spawn: launchers(["powershell.exe"]),
      });

      expect(result).toStrictEqual({ ok: true, launcher: "powershell.exe" });
      // Single-quoted so `&` in the query string is not a PowerShell operator.
      expect(spawned.at(-1)).toStrictEqual({
        command: "powershell.exe",
        args: ["-NoProfile", "-NonInteractive", "-Command", `Start-Process '${OAUTH_URL}'`],
      });
    }),
  );

  it.effect("WSL: escapes single quotes in the URL for PowerShell", () =>
    Effect.gen(function* () {
      const { spawned } = yield* open(
        "linux",
        { env: { WSL_INTEROP: "/run/WSL/1_interop" }, spawn: launchers(["powershell.exe"]) },
        "https://example.com/path?q=it's",
      );

      expect(spawned.at(-1)?.args[3]).toBe("Start-Process 'https://example.com/path?q=it''s'");
    }),
  );

  it.effect("WSL: recognised from /proc/version when the env vars are absent", () =>
    Effect.gen(function* () {
      const { result } = yield* open("linux", {
        files: { "/proc/version": "Linux version 5.15.0-microsoft-standard-WSL2" },
        spawn: launchers(["wslview"]),
      });

      expect(result).toStrictEqual({ ok: true, launcher: "wslview" });
    }),
  );

  it.effect("WSL: reports no-launcher when neither wslview nor interop binaries resolve", () =>
    Effect.gen(function* () {
      const { result } = yield* open("linux", { ...WSL, spawn: launchers([]) });

      expect(result).toStrictEqual({ ok: false, reason: "no-launcher" });
    }),
  );

  it.effect(
    "a launcher that exits non-zero fails and is observed as a browser-launch failure",
    () =>
      Effect.gen(function* () {
        const { result, hostCapabilityCalls } = yield* open("linux", {
          spawn: launchers(["xdg-open"], { "xdg-open": { exitCode: 3 } }),
        });

        expect(result).toStrictEqual({ ok: false, reason: "spawn-failed" });
        expect(hostCapabilityCalls).toMatchObject([
          {
            capability: "browserLaunch",
            details: { operation: "open", target: OAUTH_URL, label: "xdg-open" },
            failure: expect.any(Error),
          },
        ]);
      }),
  );
});
